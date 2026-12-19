# codenames-proxy

Serves **codenames.game** through your own domain so it stays playable on a network where the game
is blocked.

The page itself is ordinary reverse-proxying: Caddy terminates TLS and fetches the blocked origin
through a local HTTP proxy. The catch is the game's realtime connection. The client opens a websocket
to `wss://server-discord.gke.codenames.game/...`, a host baked into the JS bundle that the server
also hands out as a `?serverURL=` query parameter. That connection bypasses your proxy, so *Enter
Game* spins forever and no amount of response rewriting fixes it.

This service fixes that: it serves the HTML document with a small inline script at the top of
`<head>` that wraps `window.WebSocket` and swaps that host for your domain.

```
wss://server-discord.gke.codenames.game/0/socket.io/...  ->  wss://your.domain/0/socket.io/...
```

Caddy answers those `/<namespace>/socket.io/` paths, plus the home screen's `/socket.io/`, with the
real game server through the same proxy. Because the constructor is patched, every caller is
covered — including chunks that are lazily imported from the CDN after the page loads, which no
response rewrite can reach.

The wrapper does more than rewrite the URL. Long-lived TCP connections through the upstream path
intermittently stop delivering frames (roughly after 30–45 seconds or a few kilobytes in the
client-to-server direction), which silently loses moves and stops server heartbeats. The shim
periodically rotates the physical WebSocket while keeping the page's Socket.IO connection alive:
it queues outgoing frames during the swap, replays the Socket.IO namespace handshake plus `sync`
and `updatePlayer`, retries state-changing game moves on the replacement connection until a matching
patch arrives, and keeps the client heartbeat alive if real server pings stop. It also strips two
unused fields (`packType`, `mix`) from the large `startMatch` frame so it fits in a fresh flow's
byte budget, and Caddy minimizes upstream bytes (see `caddy/site.caddyfile`: X25519 TLS, no
post-quantum hybrid key share, minimal upgrade headers, no keep-alive for RSC/API requests).

A second problem shows up on the same network: one long download from the game or its CDN is
routinely cut after roughly 80 KB, so large banners, the Halloween theme background and Discord
avatars stay broken. The service therefore also fetches images and fonts in 32 KB ranges, stitches
them together, and caches the result in memory:

| Request | Handled by |
| --- | --- |
| HTML documents | `codenames-proxy`, then the origin |
| `/_cdn/…` (rewritten `cdn2.codenames.game`) | `codenames-proxy` in ranges, then the CDN |
| `/themes/…` (card art and theme backgrounds) | `codenames-proxy` in ranges, then the origin |
| `/_avatar?url=…` (Discord CDN avatars) | `codenames-proxy`, through the site's image proxy |
| `/_plausible/…` (rewritten `plausible.cge.as`, plus `/_plausible/content-api/…` for JSON) | `codenames-proxy`, through the proxy |
| `/<n>/socket.io/` and `/socket.io/` websocket | Caddy, straight to the game server |
| everything else (JS, CSS, RSC, POSTs) | Caddy, straight to the origin |

The site's analytics script (`plausible.cge.as`) is blocked on the same network, so the document
points both the script and its `/api/event` endpoint at this service. They are proxied through the
same tunnel, which also removes the cross-origin request.

The shim also points the small `content-api.codenames.game` XHR endpoints (`homesheet`,
`twitchstreams`) at `/_plausible/content-api/…`, so they load same-origin instead of failing CORS.
`/newscenter` is about 800 KB and the upstream path cuts it off, so the service returns an empty
JSON feed (`{"status":true,"news":[],"patches":[],"faq":[]}`) instead of a permanent loading error.

JS and CSS chunks deliberately stay on the CDN: serving those from this origin stops the app from
booting (see [What did not work](#what-did-not-work)).

## Requirements

- A domain (or subdomain) whose DNS points at the machine running Caddy.
- **Caddy 2.11+** — the site block uses `network_proxy`; the older `proxy` subdirective does not exist.
- **Node 18+** for the service.
- An HTTP proxy that can reach `codenames.game`, `cdn2.codenames.game`,
  `server-discord.gke.codenames.game`, `content-api.codenames.game` and `plausible.cge.as`.
  These hosts were unreachable directly from the test machine, so the proxy is not optional here.
  It defaults to `http://127.0.0.1:8317` and is configurable on both sides through the same
  variable, `UPSTREAM_PROXY_URL`: `--proxy` for the service installer, and Caddy's own environment
  for the site block (see the header of `caddy/site.caddyfile`). Keep the two in step.
  With RouteLatch in targeted mode, allow the same destinations (`codenames.game` as a domain
  suffix covers its subdomains) plus `plausible.cge.as`; a `cdn2.codenames.game` bypass lets local
  browsers load the CDN chunks directly. The site block also sets `tls_curves x25519`,
  `keepalive off` and strips unnecessary upstream headers; those options matter on this network.

## Install

```bash
./install.sh --public-base https://game.example.com
```

That writes `~/.config/systemd/user/codenames-proxy.service` for this checkout and enables it on
the loopback port 8090. Add `--proxy http://127.0.0.1:8317` if your proxy differs, `--port` to move
the local listener, `--after some.service` to order it behind whatever keeps your proxy up, and
`--uninstall` to remove it again. The user manager must survive logout
(`sudo loginctl enable-linger $USER`); the script warns when it does not.

Then add the site block from [`caddy/site.caddyfile`](caddy/site.caddyfile) to `/etc/caddy/Caddyfile`
(replace `YOUR_DOMAIN`), and reload:

```bash
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && sudo systemctl reload caddy
```

## Turning it off

```bash
./toggle off      # every page answers 503 until turned back on
./toggle on
./toggle status
```

It is a single flag file (`~/.config/codenames-proxy/disabled`, override with `DISABLE_FLAG`); no
systemd or Caddy involvement. `systemctl --user disable --now codenames-proxy` also works, but then
the subdomain answers 502 instead of a readable page.

## Access control

Anyone who learns the host name can use this deployment to reach the game on your bandwidth. The
site block supports Caddy `basic_auth` (commented in `caddy/site.caddyfile`):

```bash
caddy hash-password --plaintext '<password>'   # put the hash in the basic_auth block
```

Browsers cache the credentials for the origin, so the page's own requests and its websocket carry
them without prompting again.

## Verify a deployment

```bash
# no credentials, with basic_auth enabled
curl -s -o /dev/null -w '%{http_code}\n' https://game.example.com/                       # 401

curl -s -u user:pass -H 'Accept: text/html' https://game.example.com/ | grep -c 'window.WebSocket=W'  # 1
# the blocked host survives only inside the shim, as the two strings it matches and replaces
curl -s -u user:pass -H 'Accept: text/html' https://game.example.com/ | grep -c server-discord          # 2

# the socket route answers like the real game server
curl -s -u user:pass -o /dev/null -w '%{http_code}\n' \
  'https://game.example.com/socket.io/?EIO=4&transport=polling'                          # 200

# assets come back whole instead of being cut at ~80 KB
curl -s -u user:pass -o /dev/null -w '%{http_code} %{size_download}\n' \
  'https://game.example.com/themes/halloween/bg-raster.webp'                             # 200 377230
curl -s -u user:pass -o /dev/null -w '%{http_code} %{size_download}\n' \
  'https://game.example.com/_cdn/cno/main-0fa1483b59a9/home/boardgame-banners/home-banner-box_CN_expansions.webp'
                                                                                          # 200 170382
curl -s -u user:pass -o /dev/null -w '%{http_code} %{size_download}\n' \
  'https://game.example.com/_avatar?url=https%3A%2F%2Fcdn.discordapp.com%2Fembed%2Favatars%2F0.png'
                                                                                          # 200 1268
curl -s -u user:pass -o /dev/null -w '%{http_code}\n' \
  'https://game.example.com/_plausible/js/script.js'                                       # 200
curl -s -u user:pass -o /dev/null -w '%{http_code}\n' \
  'https://game.example.com/_plausible/content-api/homesheet'                               # 200
curl -s -u user:pass 'https://game.example.com/_plausible/content-api/newscenter' | head -c 200  # empty feed JSON
# the site block removes Alt-Svc so browsers do not take the untested HTTP/3 path to this host
curl -s -u user:pass -D - -o /dev/null -H 'Accept: text/html' https://game.example.com/ | grep -ci alt-svc  # 0
```

The `main-…` and `_next` paths under `/cno/` change when the site deploys; copy a current image path
from the page when the example above starts returning 404.

`journalctl --user -u codenames-proxy -f` shows upstream failures and the no-`<head>` warning.

## Security notes

- The service listens on loopback only, fetches a fixed set of hosts, serves `GET`/`HEAD` only, and
  takes no arbitrary target from the caller: `/_cdn` and `/themes` accept only image/font paths, and
  `/_avatar` accepts only `cdn.discordapp.com` URLs. It is not an open proxy.
- No secret lives in this repository; credentials belong in the Caddyfile as a bcrypt hash.

## What did not work

Recorded because the obvious approaches fail in confusing ways:

- **Rewriting the socket host inside the bundle only.** A second copy of that chunk is imported later
  from the CDN and overwrites the patched module, and the server can supply the host as
  `?serverURL=`, so the blocked host comes back.
- **Serving the JS chunks from this origin.** One or two chunks are fine, but serving more — in
  particular the Turbopack runtime chunk, or pointing `TURBOPACK_CHUNK_BASE_PATH` here — silently
  stops the app from booting: no console error, no hydration, just a dead *Enter Game* button.
- **Leaving Caddy's upstream keep-alive enabled for RSC/API requests.** Reused connections through
  RouteLatch intermittently hang the next request; fresh upstream connections with
  `keepalive off` are reliable.
- **Leaving Caddy's `Alt-Svc` header intact.** Chromium could take the HTTP/3 path to this host,
  where long-lived sockets were another source of stalls; removing `Alt-Svc` keeps clients on the
  tested HTTP/1.1/2 path.
- **Handling the websocket in this Node service instead of Caddy.** An earlier Node `upgrade`
  tunnel was removed; the deployed socket route is Caddy's `@socket` `reverse_proxy`, with the
  upstream options and shim rotation described above.
- **Assuming a long-lived upstream socket is reliable.** Even with `keepalive off` and X25519,
  RouteLatch flows can freeze; moving to short-lived/per-flow sockets without the shim rotation or
  move replay still dropped moves.

## Known gaps

- `content-api.codenames.game/newscenter` (about 800 KB, used by the in-lobby News dialog) cannot
  complete through the upstream network, which cuts long responses after roughly 80–120 KB. The
  service answers it with an empty feed; the smaller content-api endpoints are proxied and work,
  and gameplay is unaffected.
- RouteLatch's TCP path remains unreliable for long-lived flows. The shim rotates/replays and
  retries, so play continues, but a player can see a pause of roughly one rotation interval (about
  11 seconds) when a newly opened flow stalls immediately.
- Discord login does not round-trip: the Auth.js callback cookie still carries `codenames.game`.
- The shim matches one literal host name. If the site moves its game server, that line needs
  updating.

## License

MIT — see [LICENSE](LICENSE). This is a personal workaround for a blocked site, not an official
client; use it within the site's terms.
