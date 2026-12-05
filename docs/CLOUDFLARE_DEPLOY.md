# Deploying DarkKnight Free (\$0/mo) on Cloudflare Pages & Workers

Host DarkKnight as a permanent HTTPS PWA for iPhone & Desktop (no VPN required) plus a stateless Google Photos CORS proxy — all inside Cloudflare's permanent free tier (**\$0/month**, zero database, zero image storage).

---

## Step 1 — Host the DarkKnight PWA on Cloudflare Pages (2 minutes)

1. Log into [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages** → **Create** → **Pages** → **Connect to Git**.
2. Select `winsteinyoav/darkknight` (`main` branch).
3. Configure build settings:
   - **Framework preset:** `Vite` (or `None`)
   - **Build command:** `npm run build`
   - **Build output directory:** `dist`
   - **Environment variables:**
     - `NODE_VERSION = 20`
     - *(Optional, after Step 2)* `VITE_DARKKNIGHT_CLOUD_PROXY_URL = https://darkknight-cloud-proxy.<your-subdomain>.workers.dev`
4. Click **Save and Deploy**. Cloudflare automatically serves `public/_headers` (fresh `sw.js`, immutable `/assets/*`, strict security headers) and `public/_redirects` (SPA routing).
5. On iPhone Safari, open your new `https://<project>.pages.dev` URL → **Share** → **Add to Home Screen**.

---

## Step 2 — Deploy the Stateless Google Photos Proxy Worker (2 minutes)

```bash
cd cloudflare/worker
npm install
npx wrangler login
npx wrangler deploy
```

Update `ALLOWED_ORIGINS` in `cloudflare/worker/wrangler.toml` (or in Cloudflare Dashboard → Workers → `darkknight-cloud-proxy` → **Settings → Variables**) to include your exact Pages URL:

```toml
[vars]
ALLOWED_ORIGINS = "https://<your-project>.pages.dev"
```

Then re-run `npx wrangler deploy`.

---

## Step 3 — Link the Proxy in DarkKnight PWA (30 seconds)

- Either set `VITE_DARKKNIGHT_CLOUD_PROXY_URL` in Cloudflare Pages (automatic for every device), **or**
- On Desktop: open DarkKnight → **Publish** → **Drive Vault & Setup** → **Cloudflare Worker Proxy**.
- On iPhone PWA: tap **Import** → **Setup Cloudflare Proxy** (or **⋯ Tools** → **Publish to Google Photos & Drive Vault** → **Drive Vault & Setup**), paste your `https://darkknight-cloud-proxy.<subdomain>.workers.dev` URL → **Test & Save**.

## Privacy & Security Architecture
- **Stateless:** The Worker stores zero tokens, zero cookies, zero photos, and uses zero KV/D1/R2.
- **Strict CORS:** Only exact origins listed in `ALLOWED_ORIGINS` may call the Worker (`*` is rejected). In production, remove the local `http://localhost:*` origins from `wrangler.toml`.
- **SSRF Shield:** Media downloads validate `https://*.googleusercontent.com` (default HTTPS port only) on both initial URL and every manual redirect hop, with a bounded 50 MB stream cap.
- **14-bit `.CR3` First:** On Desktop, Google Photos Picker auto-upgrades matched shots to your Google Drive `image.canon` `.CR3` RAWs; on Web/iPhone, Google Drive CORS import pulls `.CR3` directly from Google Drive without touching the Worker.
- **Publish Bridge:** Desktop publishes 1-click directly via Rust (`photoslibrary.appendonly` + Ultra HDR); the Worker also exposes `/api/google-photos/publish` (`publishBlobViaCloudflareProxy`) for web/PWA publish integration.
