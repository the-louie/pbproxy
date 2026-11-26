# pbproxy
Simple url proxy with timespread features. Queues image URLs and trickle-feeds
them to an upstream target on a bell-curve daily rhythm.

Requires Node >= 22 (uses the built-in `fetch`). Only runtime dependency is `sqlite3`.

## Environment variables
Both the bare names and `PB_`-prefixed names are accepted; `PB_` wins when both
are set (avoids the `HOSTNAME` collision with the shell/system variable).

| var | default | meaning |
|---|---|---|
| `PB_HOSTNAME` (required) | — | Hostname of the target, e.g. `imgur.com` (without `https://`) |
| `PB_HOSTPORT` | 443 | Port of target |
| `PB_HOSTPATH` | `/` | Path of target, e.g. `/upload` |
| `PB_HOSTUSER` | — | Basic auth username |
| `PB_HOSTPASS` | — | Basic auth password |
| `PB_LOCALPORT` | 9922 | Local port to listen on |
| `PB_LOCALADDR` | 127.0.0.1 | Local bind address (NGINX fronts it; keep on loopback) |
| `PB_REQ_TIMEOUT_MS` | 20000 | Upstream request timeout |
| `PB_MAX_RETRIES` | 5 | Transient failures before a URL is parked as `FAILED` |
| `PB_DEBUG` | — | Verbose logging when set |

For local development, a `.env` file next to `index.js` is loaded automatically.

## Pacing
Expected posts/day scales with queue depth `n` along a logarithmic curve
(`3·ln(n) − 10.7`, capped at 12/day) multiplied by a per-day ±50% factor seeded
by the date (`YYYYMMDD`), so a whole day runs hotter or cooler but stays stable
minute to minute. Rough shape: ~1/day under 50 queued, ~3 at 100, ~5 at 200,
~8 at 500, ~10–12 at 1000+.

## Endpoints
- `GET /REG/?url=<url>` — queue a URL. Returns `OK: 0` or `FAIL: <reason>`.
- `GET /FWD` — force one forward attempt now.
- `GET /STA` — per-day posting stats.
- `GET /LST` — dump the queue.

Example: `http://localhost:9922/REG/?url=google.com`
