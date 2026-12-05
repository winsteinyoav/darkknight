# Deploying DarkKnight Free ($0/mo) on Cloudflare Pages & Workers

Host DarkKnight as a permanent HTTPS Mobile/Desktop PWA (no VPN required) plus a stateless Google Photos CORS & auto-publish proxy — all inside Cloudflare's permanent free tier (**$0/month**, zero database, zero image storage).

---

## Step 1 — Host the DarkKnight PWA on Cloudflare Pages (2 minutes)

1. Log into [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages** → **Create** → **Pages** → **Connect to Git**.
2. Select `winsteinyoav/darkknight` (`main` branch).
3. Configure build settings:
   - **Framework preset:** `Vite` (or `None`)
   - **Build command:** `npm run build`
   - **Build output directory:** `dist`
   - **Environment variables:**
     - `NODE_VERSION = 22`
     - *(Optional, after Step 2)* `VITE_DARKKNIGHT_CLOUD_PROXY_URL = https://darkknight-cloud-proxy.<your-subdomain>.workers.dev`
4. Click **Save and Deploy**. Cloudflare automatically serves `public/_headers` (fresh `sw.js`, immutable `/assets/*`, strict security headers) and `public/_redirects` (SPA routing).
5. On iPhone Safari, open your `https://<project>.pages.dev` URL → **Share** → **Add to Home Screen**.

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

## Step 3 — Link the Proxy in DarkKnight's Pipeline (30 seconds)

- Either set `VITE_DARKKNIGHT_CLOUD_PROXY_URL` in Cloudflare Pages (automatic for every device), **or**
- Open DarkKnight → **Pipeline** → **3. Destination** → **Google Photos** → paste your `https://darkknight-cloud-proxy.<subdomain>.workers.dev` URL into **Cloudflare Proxy URL** (auto-saves immediately).
- Once linked, keepers approved in **Review** publish automatically to your chosen Google Photos album in the background whenever Wi-Fi is available (and hold offline safely when traveling).

## Privacy & Security Architecture
- **Stateless:** The Worker stores zero tokens, zero cookies, zero photos, and uses zero KV/D1/R2.
- **Strict CORS:** Only exact origins listed in `ALLOWED_ORIGINS` may call the Worker (`*` is rejected). In production, remove local `http://localhost:*` origins from `wrangler.toml`.
- **SSRF Shield:** Media downloads validate `https://*.googleusercontent.com` (default HTTPS port only) on both initial URL and every manual redirect hop, with a bounded 50 MB stream cap.
- **Fast `.CR3` Streaming:** On Web/iPhone PWA, Google Drive `.CR3` sync streams 3 MB Range smart previews directly from Google Drive in a background Web Worker without touching the Worker proxy.
- **Background Auto-Publish Bridge:** Desktop publishes directly via Rust (`photoslibrary.appendonly` + Ultra HDR); the Worker exposes `/api/google-photos/publish` (`publishBlobViaCloudflareProxy`) for automatic PWA Outbox uploads with preserved EXIF date/camera metadata.
