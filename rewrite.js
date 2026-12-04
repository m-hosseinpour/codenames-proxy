#!/usr/bin/env node
// Serves codenames.game through your own domain so it stays playable where the game is blocked.
//
// Caddy puts the blocked origin behind a proxy (see caddy/site.caddyfile), but the game client opens
// its realtime connection to https://server-discord.gke.codenames.game — a host name baked into the
// bundle that the server also hands out as a ?serverURL= query parameter. That websocket bypasses
// Caddy, so "Enter Game" spins forever. This service therefore serves the HTML document with one
// extra inline script at the top of <head> that wraps window.WebSocket and rewrites that host to
// this domain:
//
//   new WebSocket("wss://server-discord.gke.codenames.game/3/socket.io/...")
//   -> new WebSocket("wss://your.domain/3/socket.io/...")
//
// Caddy answers those /<namespace>/socket.io/ paths with the real game server. Patching the
// constructor covers every caller, including chunks that are lazily imported from the CDN after the
// page loads — no response rewrite on this side can reach those.
//
// It also serves images and fonts under /_cdn/, /themes/ and /_avatar: large responses from the
// origin are routinely cut after ~80 KB here, so they are fetched in 32 KB ranges and stitched back
// together. The rest of the page's assets, RSC payloads, POSTs and the websocket stay on Caddy's
// reverse_proxy path.
//
// Configuration (environment):
//   PUBLIC_BASE        required; the public URL this service is reachable on, e.g. https://game.example.com
//   LISTEN_HOST:PORT   optional; default 127.0.0.1:8090, meant for a local reverse proxy only
//   UPSTREAM_PROXY_URL optional; HTTP proxy used to reach the blocked site, default http://127.0.0.1:8317
//   DISABLE_FLAG       optional; while this file exists every page answers 503

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const tls = require('node:tls');
const zlib = require('node:zlib');

const SITE = 'codenames.game';
const SOCKET_HOST = 'server-discord.gke.codenames.game';
const CDN = 'cdn2.codenames.game';
const AVATAR_HOST = 'cdn.discordapp.com';
const AVATAR_PROXY = 'https://content-api.codenames.game/image-proxy?url=';
const PLAUSIBLE_HOST = 'plausible.cge.as';
const PLAUSIBLE_PREFIX = '/_plausible';
// Large responses from the origin are routinely cut after ~80 KB on this network, so assets are
// fetched in smaller ranges and stitched back together. The cache keeps a repeat round free.
const ASSET_CHUNK = 32 * 1024;
const ASSET_TIMEOUT_MS = 2500;
const ASSET_ATTEMPTS = 3;
const ASSET_CONCURRENCY = 6;
const ASSET_CACHE_LIMIT = 64 * 1024 * 1024;
const ASSET_EXT = /\.(?:avif|webp|png|jpe?g|gif|svg|ico|bmp|woff2?|ttf|otf)(?:[?#]|$)/i;
const CDN_URL = /https?:\/\/cdn2\.codenames\.game\/[^\s"'<>)\\,]+/gi;
const ASSET_CACHE = new Map();
let assetCacheBytes = 0;

const PUBLIC_BASE = process.env.PUBLIC_BASE || '';
if (!PUBLIC_BASE) {
	console.error('PUBLIC_BASE is required, e.g. PUBLIC_BASE=https://game.example.com');
	process.exit(1);
}
const PUBLIC_HOST = new URL(PUBLIC_BASE).host;
const LISTEN = {
	host: process.env.LISTEN_HOST || '127.0.0.1',
	port: Number(process.env.LISTEN_PORT || 8090),
};
const UPSTREAM_PROXY = new URL(process.env.UPSTREAM_PROXY_URL || 'http://127.0.0.1:8317');
// Owner's kill switch: while this file exists every page request answers 503. Toggled by ./toggle.
const DISABLE_FLAG = process.env.DISABLE_FLAG || path.join(os.homedir(), '.config', 'codenames-proxy', 'disabled');
const TIMEOUT_MS = 20000;
const ATTEMPTS = 2;

const DROP_RESPONSE_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding', 'proxy-authenticate']);
const FORWARD_REQUEST_HEADERS = ['cookie', 'accept', 'accept-language', 'user-agent', 'referer', 'x-forwarded-for'];

// Installed before any application script runs. It points the websocket at this domain and routes
// image URLs that are either blocked (Discord avatars) or too large to survive one direct download
// (CDN assets) through this service. Kept dependency-free and quiet: it must not throw into the page.
const SHIM = String.raw`<script>(function(){
var O=window.WebSocket;
if(O){
  function f(u){try{if(typeof u!=="string")u=String(u);if(u.indexOf("${SOCKET_HOST}")===-1)return u;return u.replace("${SOCKET_HOST}",location.host);}catch(e){return u;}}
  function W(u,p){return p===undefined?new O(f(u)):new O(f(u),p);}
  W.prototype=O.prototype;W.CONNECTING=0;W.OPEN=1;W.CLOSING=2;W.CLOSED=3;window.WebSocket=W;
}
var CDN="https://${CDN}/",AV="https://${AVATAR_HOST}/",AP="/_avatar?url=",EXT=${ASSET_EXT};
function a(u){
  if(typeof u!=="string")return u;
  try{return u.replace(/https:\/\/cdn2\.codenames\.game\/[^\s"')\\,]+|https:\/\/cdn\.discordapp\.com\/[^\s"')\\,]+/g,function(m){
    if(m.indexOf(CDN)===0){var r=m.slice(CDN.length);return EXT.test(r)?"/_cdn/"+r:m;}
    if(m.indexOf(AV)===0)return AP+encodeURIComponent(m);
    return m;
  });}catch(e){return u;}
}
function patch(p,n){try{var d=Object.getOwnPropertyDescriptor(p,n);if(!d||!d.set)return;Object.defineProperty(p,n,{configurable:true,enumerable:d.enumerable,get:d.get,set:function(v){try{v=a(v);}catch(e){}d.set.call(this,v);}});}catch(e){}}
patch(HTMLImageElement.prototype,"src");patch(HTMLImageElement.prototype,"srcset");patch(HTMLSourceElement.prototype,"srcset");patch(HTMLLinkElement.prototype,"href");
["background","backgroundImage","borderImage","maskImage","webkitMaskImage","listStyleImage","content","cssText"].forEach(function(n){patch(CSSStyleDeclaration.prototype,n);});
var seen=new WeakSet();
function cssName(n){return n.replace(/[A-Z]/g,function(m){return"-"+m.toLowerCase();}).replace(/^webkit-/,"-webkit-");}
function patchStyle(s){try{if(!s||seen.has(s))return s;seen.add(s);["background","backgroundImage","borderImage","maskImage","webkitMaskImage","listStyleImage","content"].forEach(function(n){try{Object.defineProperty(s,n,{configurable:true,enumerable:true,get:function(){try{return s.getPropertyValue(cssName(n));}catch(e){return"";}},set:function(v){try{v=a(v);var m=/^(.*?)\s*!important\s*$/i.exec(v);s.setProperty(cssName(n),m?m[1]:v,m?"important":"");}catch(e){}}});}catch(e){}});}catch(e){}return s;}
function patchStyleGetter(c){try{var d=Object.getOwnPropertyDescriptor(c,"style");if(!d||!d.get)return;Object.defineProperty(c,"style",{configurable:true,enumerable:d.enumerable,get:function(){return patchStyle(d.get.call(this));},set:d.set});}catch(e){}}
if(window.HTMLElement)patchStyleGetter(HTMLElement.prototype);
if(window.SVGElement)patchStyleGetter(SVGElement.prototype);
try{var sp=CSSStyleDeclaration.prototype.setProperty;CSSStyleDeclaration.prototype.setProperty=function(n,v,p){if(typeof v==="string")try{v=a(v);}catch(e){}return sp.call(this,n,v,p);};}catch(e){}
try{var sa=Element.prototype.setAttribute;Element.prototype.setAttribute=function(n,v){if(typeof v==="string"&&(n==="src"||n==="srcset"||n==="style"||n==="href"))try{v=a(v);}catch(e){}return sa.call(this,n,v);};}catch(e){}
})();</script>`;

const DISABLED_PAGE = `<!doctype html><meta charset="utf-8"><title>Disabled</title>
<body style="font:16px/1.6 system-ui;margin:3rem auto;max-width:32rem;padding:0 1rem">
<h1 style="font-size:1.2rem">This site is disabled</h1>
<p>Turn it back on with <code>./toggle on</code> on the server.</p>
</body>`;

// The origin is blocked from this network, so it is reached through the configured HTTP proxy.
function openTunnel(host, timeout = TIMEOUT_MS) {
	return new Promise((resolve, reject) => {
		const req = http.request({
			host: UPSTREAM_PROXY.hostname,
			port: UPSTREAM_PROXY.port || 80,
			method: 'CONNECT',
			path: `${host}:443`,
			headers: { host: `${host}:443` },
			timeout,
		});
		req.on('connect', (res, socket) => {
			if (res.statusCode !== 200) {
				socket.destroy();
				reject(new Error(`proxy CONNECT ${res.statusCode}`));
				return;
			}
			const secure = tls.connect({ socket, servername: host, ALPNProtocols: ['http/1.1'] }, () => resolve(secure));
			secure.on('error', reject);
		});
		req.on('timeout', () => req.destroy(new Error('proxy timeout')));
		req.on('error', reject);
		req.end();
	});
}

// Plain HTTP/1.1 over the TLS socket the tunnel already established. Node ignores a createConnection
// given in the request options when `agent` is false, so it goes on an explicit agent: without that
// it dials the origin on port 80 in clear text and the site answers 308 to https.
function exchange(host, requestPath, headers, socket, { method = 'GET', body = null, timeout = TIMEOUT_MS, allowPartial = false } = {}) {
	return new Promise((resolve, reject) => {
		let finishPartial = null;
		const agent = new http.Agent({ keepAlive: false, maxSockets: 1 });
		agent.createConnection = () => socket;
		const request = http.request({
			method,
			host,
			path: requestPath,
			headers: { ...headers, host },
			timeout,
			agent,
			setHost: false,
		});
		request.on('response', (res) => {
			const chunks = [];
			let settled = false;
			const finish = (partial) => {
				if (settled) return;
				settled = true;
				resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), partial });
			};
			finishPartial = () => {
				if (allowPartial) finish(true);
				else if (!settled) {
					settled = true;
					reject(new Error('upstream closed early'));
				}
			};
			res.on('data', (chunk) => chunks.push(chunk));
			res.on('end', () => finish(false));
			// A dropped connection still leaves a valid prefix of a range response, which the asset
			// fetcher can continue from instead of downloading the whole file again. Documents must
			// never be served truncated, so they reject instead.
			res.on('aborted', () => finishPartial());
			res.on('close', () => { if (!res.complete) finishPartial(); });
			res.on('error', (error) => { if (!settled) { settled = true; reject(error); } });
		});
		request.on('timeout', () => {
			if (finishPartial) finishPartial();
			request.destroy(new Error('upstream timeout'));
		});
		request.on('error', reject);
		request.end(body === null ? undefined : body);
	});
}

function get(host, requestPath, headers, socket, timeout = TIMEOUT_MS, allowPartial = false) {
	return exchange(host, requestPath, headers, socket, { timeout, allowPartial });
}

// A reset proxy CONNECT and a stalled origin response were both seen while testing; one retry keeps a
// single bad socket from failing a whole page load.
async function withRetry(attempt, attempts = ATTEMPTS) {
	for (let attemptNumber = 1; ; attemptNumber += 1) {
		try {
			return await attempt();
		} catch (error) {
			if (attemptNumber >= attempts) throw error;
			console.warn(`upstream attempt ${attemptNumber} failed: ${error.message}`);
		}
	}
}

function decode(body, encoding) {
	switch (encoding) {
		case 'gzip':
		case 'x-gzip':
			return zlib.gunzipSync(body);
		case 'deflate':
			return zlib.inflateSync(body);
		case 'br':
			return zlib.brotliDecompressSync(body);
		default:
			return body;
	}
}

function cacheGet(key) {
	const entry = ASSET_CACHE.get(key);
	if (!entry) return undefined;
	ASSET_CACHE.delete(key);
	ASSET_CACHE.set(key, entry);
	return entry;
}

function cachePut(key, entry) {
	if (entry.body.length > ASSET_CACHE_LIMIT / 4) return;
	const previous = ASSET_CACHE.get(key);
	if (previous) assetCacheBytes -= previous.body.length;
	ASSET_CACHE.set(key, entry);
	assetCacheBytes += entry.body.length;
	while (assetCacheBytes > ASSET_CACHE_LIMIT) {
		const oldest = ASSET_CACHE.entries().next().value;
		if (!oldest) break;
		ASSET_CACHE.delete(oldest[0]);
		assetCacheBytes -= oldest[1].body.length;
	}
}

// Returns the upstream host/path for a proxied asset, or null when the request is not an asset this
// service knows how to fetch. Host names are fixed, so the caller cannot use it as an open proxy.
function assetTarget(requestPath) {
	if (requestPath.startsWith('/_cdn/')) {
		const upstreamPath = requestPath.slice('/_cdn'.length);
		if (!ASSET_EXT.test(upstreamPath)) return null;
		return { host: CDN, path: upstreamPath };
	}
	if (requestPath.startsWith('/themes/')) {
		if (!ASSET_EXT.test(requestPath)) return null;
		return { host: SITE, path: requestPath };
	}
	if (requestPath === '/_avatar' || requestPath.startsWith('/_avatar?')) {
		const raw = new URL(requestPath, `https://${PUBLIC_HOST}`).searchParams.get('url');
		if (!raw) return null;
		let target;
		try {
			target = new URL(raw);
		} catch {
			return null;
		}
		if (target.protocol !== 'https:' || target.hostname !== AVATAR_HOST || target.username || target.password || (target.port && target.port !== '443')) return null;
		return { host: 'content-api.codenames.game', path: `/image-proxy?url=${encodeURIComponent(raw)}` };
	}
	return null;
}

function contentRange(response) {
	const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(String(response.headers['content-range'] || '').trim());
	if (!match) throw new Error('upstream sent an invalid Content-Range');
	return { start: Number(match[1]), end: Number(match[2]), total: Number(match[3]) };
}

async function requestRange(target, headers, start, end) {
	return withRetry(async () => {
		const socket = await openTunnel(target.host, ASSET_TIMEOUT_MS);
		try {
			const response = await get(target.host, target.path, { ...headers, range: `bytes=${start}-${end}` }, socket, ASSET_TIMEOUT_MS, true);
			if (response.status === 206 && response.body.length === 0) throw new Error('upstream sent an empty range');
			return response;
		} finally {
			socket.destroy();
		}
	}, ASSET_ATTEMPTS);
}

// A range can be cut short part-way, so it always resumes from the bytes actually received instead
// of downloading the range again from its start.
async function fetchRange(target, headers, start, end) {
	const parts = [];
	let position = start;
	while (position <= end) {
		const response = await requestRange(target, headers, position, end);
		if (response.status !== 206) throw new Error(`upstream answered ${response.status} to a range request`);
		const range = contentRange(response);
		if (range.start !== position) throw new Error(`upstream range started at ${range.start}, expected ${position}`);
		if (response.body.length === 0) throw new Error('upstream sent an empty range');
		parts.push(response.body);
		position += response.body.length;
	}
	const body = Buffer.concat(parts);
	if (body.length !== end - start + 1) throw new Error('upstream sent a short range');
	return body;
}

async function fetchAsset(target) {
	const headers = {
		accept: '*/*',
		'accept-encoding': 'identity',
		referer: `https://${SITE}/`,
		'user-agent': `codenames-proxy (${PUBLIC_BASE})`,
	};
	const first = await requestRange(target, headers, 0, ASSET_CHUNK - 1);
	if (first.status === 200) {
		const expected = Number(first.headers['content-length']);
		if (first.partial && Number.isFinite(expected) && first.body.length < expected) {
			throw new Error('upstream truncated a non-range response');
		}
		return { status: 200, headers: first.headers, body: first.body };
	}
	if (first.status !== 206) return { status: first.status, headers: first.headers, body: first.body };
	const firstRange = contentRange(first);
	if (firstRange.start !== 0) throw new Error(`upstream range started at ${firstRange.start}, expected 0`);
	const total = firstRange.total;
	const ranges = [];
	for (let start = first.body.length; start < total; start += ASSET_CHUNK) {
		ranges.push([start, Math.min(start + ASSET_CHUNK - 1, total - 1)]);
	}
	const results = new Array(ranges.length);
	let next = 0;
	const worker = async () => {
		for (;;) {
			const index = next;
			next += 1;
			if (index >= ranges.length) return;
			results[index] = await fetchRange(target, headers, ranges[index][0], ranges[index][1]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(ASSET_CONCURRENCY, ranges.length) }, worker));
	const body = Buffer.concat([first.body, ...results]);
	if (body.length !== total) throw new Error('upstream sent an incomplete asset');
	return { status: 200, headers: first.headers, body };
}

async function handleAsset(req, res) {
	const target = assetTarget(req.url);
	if (!target) {
		send(res, 404, { 'content-type': 'text/plain; charset=utf-8' }, Buffer.from('not found\n'));
		return;
	}
	const key = `${target.host}${target.path}`;
	let entry = cacheGet(key);
	if (!entry) {
		const upstream = await fetchAsset(target);
		if (upstream.status !== 200) {
			send(res, upstream.status, { 'content-type': upstream.headers['content-type'] || 'text/plain; charset=utf-8' }, upstream.body);
			return;
		}
		entry = {
			body: upstream.body,
			type: upstream.headers['content-type'] || 'application/octet-stream',
			cacheControl: upstream.headers['cache-control'] || 'public, max-age=86400',
			etag: upstream.headers.etag,
			lastModified: upstream.headers['last-modified'],
		};
		cachePut(key, entry);
	}
	const headers = {
		'content-type': entry.type,
		'cache-control': entry.cacheControl,
		'access-control-allow-origin': '*',
	};
	if (entry.etag) headers.etag = entry.etag;
	if (entry.lastModified) headers['last-modified'] = entry.lastModified;
	send(res, 200, headers, entry.body);
}

const PLAUSIBLE_PATHS = new Set(['/js/script.js', '/api/event']);

// The analytics script is blocked from the same network as the game. It is only served for the two
// fixed paths the script uses, so this stays a fixed-host proxy rather than an open one.
function plausibleTarget(requestPath) {
	if (!requestPath.startsWith(`${PLAUSIBLE_PREFIX}/`)) return null;
	const parsed = new URL(requestPath, `https://${PUBLIC_HOST}`);
	if (!PLAUSIBLE_PATHS.has(parsed.pathname.slice(PLAUSIBLE_PREFIX.length))) return null;
	return { host: PLAUSIBLE_HOST, path: requestPath.slice(PLAUSIBLE_PREFIX.length) };
}

function readBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on('data', (chunk) => {
			size += chunk.length;
			if (size > 64 * 1024) {
				req.destroy();
				reject(new Error('request body too large'));
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => resolve(Buffer.concat(chunks)));
		req.on('error', reject);
	});
}

async function handlePlausible(req, res, target) {
	const body = req.method === 'POST' ? await readBody(req) : null;
	const headers = {
		'accept-encoding': 'identity',
		'content-type': req.headers['content-type'] || 'text/plain',
		'user-agent': req.headers['user-agent'] || `codenames-proxy (${PUBLIC_BASE})`,
	};
	if (body) headers['content-length'] = String(body.length);
	const socket = await openTunnel(target.host);
	try {
		const upstream = await exchange(target.host, target.path, headers, socket, { method: req.method, body });
		send(res, upstream.status, upstream.headers, upstream.body);
	} finally {
		socket.destroy();
	}
}

function rewriteDocument(text) {
	// The preconnect hints point at the blocked host; harmless but pointless if left alone.
	let out = text.replaceAll(SOCKET_HOST, PUBLIC_HOST);
	// Only images and fonts go through the asset proxy; the app's JS and CSS chunks stay on the CDN.
	out = out.replace(CDN_URL, (url) => {
		if (!ASSET_EXT.test(url)) return url;
		return `/_cdn/${url.replace(/^https?:\/\/cdn2\.codenames\.game\//i, '')}`;
	});
	// Analytics is blocked too. Serve the script through this origin and point its event endpoint at
	// the proxied path: Plausible otherwise derives it from the script's origin as /api/event.
	out = out.replace(
		/<script([^>]*?)src="https:\/\/plausible\.cge\.as\/js\/script\.js"/i,
		`<script$1src="https://${PUBLIC_HOST}${PLAUSIBLE_PREFIX}/js/script.js" data-api="${PLAUSIBLE_PREFIX}/api/event"`,
	);
	out = out.replaceAll(`https://${PLAUSIBLE_HOST}`, `https://${PUBLIC_HOST}`);
	if (!out.includes('<head')) {
		console.warn('document had no <head>; the websocket shim was not injected');
		return out;
	}
	return out.replace(/<head([^>]*)>/i, `<head$1>${SHIM}`);
}

function forwardRequestHeaders(req) {
	const headers = { 'accept-encoding': 'identity' };
	for (const field of FORWARD_REQUEST_HEADERS) {
		if (req.headers[field]) headers[field] = req.headers[field];
	}
	// Caddy's reverse_proxy normally supplies these; without them the origin treats the request as
	// plain HTTP and answers 308 to https.
	headers['x-forwarded-proto'] = 'https';
	if (req.headers.host) headers['x-forwarded-host'] = req.headers.host;
	return headers;
}

function send(res, status, headers, body) {
	const out = { ...headers };
	for (const field of DROP_RESPONSE_HEADERS) delete out[field];
	out['content-length'] = String(body.length);
	res.writeHead(status, out);
	res.end(res.req.method === 'HEAD' ? undefined : body);
}

async function fetchDocument(req) {
	const socket = await openTunnel(SITE);
	try {
		return await get(SITE, req.url, forwardRequestHeaders(req), socket);
	} finally {
		socket.destroy();
	}
}

async function handleDocument(req, res) {
	const upstream = await withRetry(() => fetchDocument(req));
	const headers = { ...upstream.headers };

	if (upstream.status === 304 || upstream.body.length === 0) {
		send(res, upstream.status, headers, upstream.body);
		return;
	}

	let body = decode(upstream.body, upstream.headers['content-encoding']);
	if (/text\/html/i.test(upstream.headers['content-type'] || '')) {
		body = Buffer.from(rewriteDocument(body.toString('utf8')), 'utf8');
	}
	delete headers['content-encoding'];

	// Absolute redirects would send the browser straight back to the blocked origin.
	if (headers.location) headers.location = headers.location.replace(`https://${SITE}`, `https://${PUBLIC_HOST}`);

	send(res, upstream.status, headers, body);
}

const server = http.createServer(async (req, res) => {
	try {
		if (!req.url.startsWith('/')) {
			send(res, 400, { 'content-type': 'text/plain; charset=utf-8' }, Buffer.from('bad request target\n'));
			return;
		}
		const plausible = plausibleTarget(req.url);
		if (req.method !== 'GET' && req.method !== 'HEAD' && !(plausible && req.method === 'POST')) {
			send(res, 405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD' }, Buffer.from('method not allowed\n'));
			return;
		}
		if (fs.existsSync(DISABLE_FLAG)) {
			send(res, 503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }, Buffer.from(DISABLED_PAGE));
			return;
		}
		if (plausible) {
			await handlePlausible(req, res, plausible);
			return;
		}
		if (req.url.startsWith('/_cdn/') || req.url.startsWith('/themes/') || req.url === '/_avatar' || req.url.startsWith('/_avatar?')) {
			await handleAsset(req, res);
			return;
		}
		await handleDocument(req, res);
	} catch (error) {
		console.error(`${new Date().toISOString()} ${req.method} ${req.url}: ${error.message}`);
		send(res, 502, { 'content-type': 'text/plain; charset=utf-8' }, Buffer.from(`codenames-proxy: ${error.message}\n`));
	}
});

server.on('clientError', (_error, socket) => socket.destroy());
server.listen(LISTEN.port, LISTEN.host, () => {
	console.log(`codenames-proxy listening on http://${LISTEN.host}:${LISTEN.port}, ${SOCKET_HOST} -> ${PUBLIC_HOST}`);
});
