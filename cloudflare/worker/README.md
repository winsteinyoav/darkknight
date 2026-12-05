# DarkKnight Cloud Proxy (Stateless $0 Cloudflare Worker)

Stateless CORS and media bridge powering DarkKnight PWA's **Google Photos Picker** source pulls and **automatic background Outbox publishing** — without storing any tokens, user data, or images.

## Endpoints

- `GET /api/health` — Readiness & version check
- `POST /api/google-photos/picker/*` — Proxies official Google Photos Picker API session, media listing, and SSRF-guarded media downloads
- `POST /api/google-photos/publish` — Streams edited JPEG blobs from DarkKnight's Outbox into the user's chosen Google Photos album

## Deploy in 60 Seconds (Free Tier)

```bash
cd cloudflare/worker
npm install
npx wrangler login
npx wrangler deploy
```

Set `ALLOWED_ORIGINS` in `wrangler.toml` (or via Cloudflare Dashboard → Workers → Settings → Variables) to your exact Cloudflare Pages domain (e.g., `https://darkknight.pages.dev`).

For full PWA + Worker setup instructions, see **[docs/CLOUDFLARE_DEPLOY.md](../../docs/CLOUDFLARE_DEPLOY.md)**.
