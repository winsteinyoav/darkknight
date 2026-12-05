/**
 * DarkKnight Cloud Proxy — Stateless $0 Cloudflare Worker (v0.69.0)
 *
 * Bridges browser/iPhone PWA requests to Google Photos Picker API & Google Photos Library
 * publish endpoints that do not emit browser CORS headers.
 *
 * Security invariants:
 * - Zero database, zero KV, zero logging of OAuth tokens or image bytes.
 * - Strict Origin allowlist (never `*` with Authorization).
 * - Strict SSRF allowlist on `/api/google-photos/picker/download` (`https://*.googleusercontent.com`
 *   default port only, `redirect: "manual"` with max 3 validated hops, bounded 50 MB stream cap).
 */

export interface WorkerEnv {
  ALLOWED_ORIGINS?: string;
}

const PICKER_API = "https://photospicker.googleapis.com/v1";
const PHOTOS_API = "https://photoslibrary.googleapis.com/v1";
const MAX_MEDIA_BYTES = 50 * 1024 * 1024;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,160}$/;

export function parseAllowedOrigins(raw?: string): Set<string> {
  const out = new Set<string>();
  for (const part of (raw ?? "").split(",")) {
    const trimmed = part.trim().replace(/\/+$/, "");
    if (!trimmed || trimmed === "*") continue;
    try {
      const u = new URL(trimmed);
      if (u.protocol === "https:" || u.protocol === "http:") {
        out.add(u.origin);
      }
    } catch {
      // ignore malformed origin entries
    }
  }
  return out;
}

export function isAllowedGoogleMediaUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== "https:") return false;
    if (u.username || u.password || u.port) return false;
    const host = u.hostname.toLowerCase();
    return host === "googleusercontent.com" || host.endsWith(".googleusercontent.com");
  } catch {
    return false;
  }
}

export function buildGoogleDownloadUrl(baseUrl: string): string | null {
  if (!isAllowedGoogleMediaUrl(baseUrl)) return null;
  const u = new URL(baseUrl.trim());
  if (!u.pathname.endsWith("=d")) {
    u.pathname = `${u.pathname}=d`;
  }
  const finalUrl = u.toString();
  return isAllowedGoogleMediaUrl(finalUrl) ? finalUrl : null;
}

function buildCorsHeaders(origin: string | null): Headers {
  const h = new Headers();
  if (origin) {
    h.set("Access-Control-Allow-Origin", origin);
  }
  h.set("Vary", "Origin");
  h.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  h.set(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type, X-DarkKnight-Filename, X-DarkKnight-Description, X-DarkKnight-Album-Title"
  );
  h.set("Access-Control-Max-Age", "600");
  h.set("Cache-Control", "no-store");
  h.set("X-Content-Type-Options", "nosniff");
  return h;
}

function jsonResponse(
  body: unknown,
  status: number,
  origin: string | null
): Response {
  const headers = buildCorsHeaders(origin);
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(body), { status, headers });
}

function extractBearerToken(request: Request): string | null {
  const raw = request.headers.get("Authorization")?.trim() ?? "";
  if (!raw.toLowerCase().startsWith("bearer ")) return null;
  const token = raw.slice(7).trim();
  if (token.length < 10 || token.length > 4096 || /\s/.test(token)) return null;
  return token;
}

function safeDecodeHeader(raw: string | null): string {
  if (!raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function sanitizeUploadFilename(raw: string | null): string {
  const decoded = safeDecodeHeader(raw);
  const base = (decoded || "darkknight_photo.jpg")
    .split(/[\\/]/)
    .pop()
    ?.replace(/[\r\n"<>|:*?]/g, "")
    .trim();
  return base && base.length > 0 ? base.slice(0, 140) : "darkknight_photo.jpg";
}

function sanitizeImageContentType(raw: string | null): string {
  const mime = (raw ?? "").split(";")[0].trim().toLowerCase();
  return /^image\/(jpeg|png|webp|heic|heif|avif|gif|tiff)$/.test(mime)
    ? mime
    : "application/octet-stream";
}

async function readBoundedBytes(
  source: Request | Response,
  maxBytes: number
): Promise<Uint8Array<ArrayBuffer>> {
  const cl = Number(source.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(cl) && cl > maxBytes) {
    throw new Error("PAYLOAD_TOO_LARGE");
  }
  const stream = source.body;
  if (!stream) {
    const ab = await source.arrayBuffer();
    if (ab.byteLength > maxBytes) throw new Error("PAYLOAD_TOO_LARGE");
    return new Uint8Array(ab);
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("PAYLOAD_TOO_LARGE");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function fetchGoogleMediaValidated(
  baseUrl: string,
  token: string,
  fetchImpl: typeof fetch
): Promise<Response> {
  let currentUrl = buildGoogleDownloadUrl(baseUrl);
  if (!currentUrl) throw new Error("URL_FORBIDDEN");
  for (let hop = 0; hop <= 3; hop += 1) {
    if (!isAllowedGoogleMediaUrl(currentUrl)) throw new Error("REDIRECT_FORBIDDEN");
    const resp: Response = await fetchImpl(currentUrl, {
      method: "GET",
      redirect: "manual",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (resp.status >= 300 && resp.status < 400) {
      const loc: string | undefined = resp.headers.get("Location")?.trim();
      await resp.body?.cancel().catch(() => {});
      if (!loc) throw new Error("REDIRECT_MISSING_LOCATION");
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }
    return resp;
  }
  throw new Error("TOO_MANY_REDIRECTS");
}

export async function handleWorkerRequest(
  request: Request,
  env: WorkerEnv,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  const allowed = parseAllowedOrigins(env.ALLOWED_ORIGINS);
  const originHeader = request.headers.get("Origin")?.trim() || null;

  if (originHeader && !allowed.has(originHeader)) {
    return jsonResponse(
      { error: "Origin not permitted by ALLOWED_ORIGINS" },
      403,
      null
    );
  }
  const corsOrigin = originHeader && allowed.has(originHeader) ? originHeader : null;

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: buildCorsHeaders(corsOrigin) });
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (request.method === "GET" && path === "/api/health") {
    return jsonResponse(
      { ok: true, service: "darkknight-cloud-proxy", stateless: true, version: "0.69.0" },
      200,
      corsOrigin
    );
  }

  const token = extractBearerToken(request);
  if (!token) {
    return jsonResponse(
      { error: "Missing or malformed Bearer Authorization header" },
      401,
      corsOrigin
    );
  }

  try {
    // 1. POST /api/google-photos/picker/session
    if (request.method === "POST" && path === "/api/google-photos/picker/session") {
      const up = await fetchImpl(`${PICKER_API}/sessions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      const payload = await up.text();
      const headers = buildCorsHeaders(corsOrigin);
      headers.set("Content-Type", "application/json; charset=utf-8");
      return new Response(payload, { status: up.status, headers });
    }

    // 2. GET /api/google-photos/picker/session/:id
    const sessionMatch = path.match(/^\/api\/google-photos\/picker\/session\/([^/]+)$/);
    if (request.method === "GET" && sessionMatch) {
      let sid = "";
      try {
        sid = decodeURIComponent(sessionMatch[1]);
      } catch {
        return jsonResponse({ error: "Malformed session ID encoding" }, 400, corsOrigin);
      }
      if (!SESSION_ID_RE.test(sid)) {
        return jsonResponse({ error: "Invalid picker session ID" }, 400, corsOrigin);
      }
      const up = await fetchImpl(`${PICKER_API}/sessions/${encodeURIComponent(sid)}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
      const payload = await up.text();
      const headers = buildCorsHeaders(corsOrigin);
      headers.set("Content-Type", "application/json; charset=utf-8");
      return new Response(payload, { status: up.status, headers });
    }

    // 3. GET /api/google-photos/picker/items?sessionId=...&pageToken=...
    if (request.method === "GET" && path === "/api/google-photos/picker/items") {
      const sid = url.searchParams.get("sessionId")?.trim() ?? "";
      if (!SESSION_ID_RE.test(sid)) {
        return jsonResponse({ error: "Invalid sessionId query param" }, 400, corsOrigin);
      }
      const upUrl = new URL(`${PICKER_API}/mediaItems`);
      upUrl.searchParams.set("sessionId", sid);
      upUrl.searchParams.set("pageSize", "100");
      const pt = url.searchParams.get("pageToken")?.trim();
      if (pt) upUrl.searchParams.set("pageToken", pt);

      const up = await fetchImpl(upUrl.toString(), {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
      const payload = await up.text();
      const headers = buildCorsHeaders(corsOrigin);
      headers.set("Content-Type", "application/json; charset=utf-8");
      return new Response(payload, { status: up.status, headers });
    }

    // 4. POST /api/google-photos/picker/download { baseUrl }
    if (request.method === "POST" && path === "/api/google-photos/picker/download") {
      let baseUrl = "";
      try {
        const body = (await request.json()) as { baseUrl?: unknown };
        baseUrl = typeof body?.baseUrl === "string" ? body.baseUrl : "";
      } catch {
        return jsonResponse({ error: "Invalid JSON body" }, 400, corsOrigin);
      }
      if (!isAllowedGoogleMediaUrl(baseUrl)) {
        return jsonResponse(
          { error: "Blocked non-Google media URL (SSRF guard)" },
          403,
          corsOrigin
        );
      }
      const up = await fetchGoogleMediaValidated(baseUrl, token, fetchImpl);
      if (!up.ok) {
        return jsonResponse(
          { error: `Upstream media fetch failed (HTTP ${up.status})` },
          up.status,
          corsOrigin
        );
      }
      const bytes = await readBoundedBytes(up, MAX_MEDIA_BYTES);
      const headers = buildCorsHeaders(corsOrigin);
      headers.set("Content-Type", sanitizeImageContentType(up.headers.get("Content-Type")));
      return new Response(bytes, { status: 200, headers });
    }

    // 5. POST /api/google-photos/publish (binary image body -> Google Photos upload + batchCreate)
    if (request.method === "POST" && path === "/api/google-photos/publish") {
      const fileName = sanitizeUploadFilename(request.headers.get("X-DarkKnight-Filename"));
      const description = safeDecodeHeader(
        request.headers.get("X-DarkKnight-Description")
      )
        .replace(/[\r\n]/g, " ")
        .slice(0, 500);
      const albumTitle = safeDecodeHeader(
        request.headers.get("X-DarkKnight-Album-Title")
      )
        .replace(/[\r\n]/g, " ")
        .trim()
        .slice(0, 120);
      const mimeType = sanitizeImageContentType(request.headers.get("Content-Type"));
      const bodyBytes = await readBoundedBytes(request, MAX_MEDIA_BYTES);
      if (bodyBytes.byteLength === 0) {
        return jsonResponse({ error: "Empty image upload body" }, 400, corsOrigin);
      }

      let albumId: string | undefined;
      if (albumTitle) {
        try {
          let pageToken: string | undefined;
          let listOk = false;
          for (let page = 0; page < 5 && !albumId; page += 1) {
            const qs = new URLSearchParams({
              pageSize: "50",
              excludeNonAppCreatedData: "true",
            });
            if (pageToken) qs.set("pageToken", pageToken);
            const listResp = await fetchImpl(`${PHOTOS_API}/albums?${qs.toString()}`, {
              method: "GET",
              headers: { Authorization: `Bearer ${token}` },
            });
            if (!listResp.ok) {
              listOk = false;
              break;
            }
            listOk = true;
            const listJson = (await listResp.json()) as {
              albums?: Array<{ id?: string; title?: string; isWriteable?: boolean }>;
              nextPageToken?: string;
            };
            const match = (listJson.albums ?? []).find(
              (a) => a.title?.trim().toLowerCase() === albumTitle.toLowerCase() && a.isWriteable !== false
            );
            if (match?.id) {
              albumId = match.id;
              break;
            }
            if (!listJson.nextPageToken) break;
            pageToken = listJson.nextPageToken;
          }
          if (listOk && !albumId) {
            const mkResp = await fetchImpl(`${PHOTOS_API}/albums`, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ album: { title: albumTitle } }),
            });
            if (mkResp.ok) {
              const mkJson = (await mkResp.json()) as { id?: string };
              if (mkJson?.id) albumId = mkJson.id;
            }
          }
        } catch {
          // Non-fatal: upload directly to library if album lookup fails
        }
      }

      const uploadResp = await fetchImpl(`${PHOTOS_API}/uploads`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/octet-stream",
          "X-Goog-Upload-Content-Type": mimeType,
          "X-Goog-Upload-Protocol": "raw",
        },
        body: bodyBytes,
      });
      if (!uploadResp.ok) {
        return jsonResponse(
          { error: `Google Photos upload failed (HTTP ${uploadResp.status})` },
          uploadResp.status,
          corsOrigin
        );
      }
      const uploadToken = (await uploadResp.text()).trim();
      if (!uploadToken) {
        return jsonResponse({ error: "Empty upload token from Google Photos" }, 502, corsOrigin);
      }

      const createPayload: Record<string, unknown> = {
        newMediaItems: [{ description, simpleMediaItem: { fileName, uploadToken } }],
      };
      if (albumId) createPayload.albumId = albumId;

      const createResp = await fetchImpl(`${PHOTOS_API}/mediaItems:batchCreate`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(createPayload),
      });
      const createdText = await createResp.text();
      const headers = buildCorsHeaders(corsOrigin);
      headers.set("Content-Type", "application/json; charset=utf-8");
      return new Response(createdText, { status: createResp.status, headers });
    }

    return jsonResponse({ error: "Not found" }, 404, corsOrigin);
  } catch (err) {
    const code = err instanceof Error ? err.message : "PROXY_ERROR";
    if (code === "PAYLOAD_TOO_LARGE") {
      return jsonResponse({ error: "Media file exceeds 50 MB proxy cap" }, 413, corsOrigin);
    }
    if (code.includes("FORBIDDEN")) {
      return jsonResponse({ error: `Media proxy blocked: ${code}` }, 403, corsOrigin);
    }
    return jsonResponse({ error: `Upstream proxy error: ${code}` }, 502, corsOrigin);
  }
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    return handleWorkerRequest(request, env);
  },
};
