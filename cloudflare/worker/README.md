# DarkKnight Cloud Proxy (Stateless \$0 Cloudflare Worker)

Stateless CORS/media bridge allowing DarkKnight's iPhone/Web PWA to use the official Google Photos Picker API and 1-click Publish without storing any tokens, user data, or images.

## Deploy in 60 seconds (Free Tier)

```bash
cd cloudflare/worker
npm install
npx wrangler login
npx wrangler deploy
```

Set `ALLOWED_ORIGINS` in `wrangler.toml` (or via Cloudflare Dashboard -> Workers -> Settings -> Variables) to your exact Cloudflare Pages domain (e.g., `https://darkknight.pages.dev`).
