# pixel-hq-telemetry

Anonymous MusicBox usage telemetry collector for [Pixel HQ](https://github.com/bnhan2710/pixel-hq), built on Cloudflare Workers + Cloudflare D1 (`cf` CLI).

## Endpoints

- `POST /ping` — record a daily deduplicated anonymous event (`open` | `play` | `active`)
- `GET /stats` — aggregated JSON summary (DAU, WAU, MAU, OS, version, 30-day series)
- `GET /` — lightweight HTML dashboard
- `GET /health` — liveness check

## Privacy

- Accepts only `{ id, event, os, version }` where `id` is a random client-generated UUID.
- Does not log or store IP addresses, user-agents, queries, or media URLs.
- Deduplicates events per `(day, install_id, event)` in UTC.

## Setup & Deploy

```bash
cf auth login
cf d1 create --name pixel-hq-telemetry
# Add the returned database UUID to cloudflare.config.ts if needed, then:
cf deploy
```
