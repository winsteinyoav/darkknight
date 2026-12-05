import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildGoogleDownloadUrl,
  handleWorkerRequest,
  isAllowedGoogleMediaUrl,
  parseAllowedOrigins,
} from "../../../cloudflare/worker/src/index";
import {
  checkCloudflareProxyHealth,
  createWebPickerSession,
  downloadWebPickerItemAsFile,
  getCloudflareProxyUrl,
  isAllowedGooglePickerUri,
  listWebPickerItems,
  normalizeCloudflareProxyUrl,
  publishBlobViaCloudflareProxy,
  setCloudflareProxyUrl,
} from "../cloudflareBridge";

const ENV = {
  ALLOWED_ORIGINS:
    "https://darkknight.pages.dev,http://localhost:1420,*",
};

describe("v0.69.0 Sprint 4: Stateless Cloudflare Worker Security & Bridge", () => {
  beforeEach(() => {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem("dk_cloudflare_proxy_url_v1");
    }
  });

  it("enforces strict CORS allowlist (ignores wildcard *, rejects unlisted origins)", async () => {
    const allowed = parseAllowedOrigins(ENV.ALLOWED_ORIGINS);
    expect(allowed.has("https://darkknight.pages.dev")).toBe(true);
    expect(allowed.has("*")).toBe(false);

    const blocked = await handleWorkerRequest(
      new Request("https://proxy.workers.dev/api/health", {
        headers: { Origin: "https://evil.example.com" },
      }),
      ENV
    );
    expect(blocked.status).toBe(403);
    expect(blocked.headers.get("Access-Control-Allow-Origin")).toBeNull();

    const ok = await handleWorkerRequest(
      new Request("https://proxy.workers.dev/api/health", {
        headers: { Origin: "https://darkknight.pages.dev" },
      }),
      ENV
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Access-Control-Allow-Origin")).toBe(
      "https://darkknight.pages.dev"
    );
    expect(ok.headers.get("Vary")).toBe("Origin");
    const json = await ok.json();
    expect(json.stateless).toBe(true);
  });

  it("rejects missing Bearer auth and blocks SSRF URLs & non-Google 302 redirects", async () => {
    const noAuth = await handleWorkerRequest(
      new Request("https://proxy.workers.dev/api/google-photos/picker/session", {
        method: "POST",
        headers: { Origin: "https://darkknight.pages.dev" },
      }),
      ENV
    );
    expect(noAuth.status).toBe(401);

    expect(
      isAllowedGoogleMediaUrl("https://lh3.googleusercontent.com/lr/abc123")
    ).toBe(true);
    expect(
      isAllowedGoogleMediaUrl("http://lh3.googleusercontent.com/lr/abc123")
    ).toBe(false);
    expect(isAllowedGoogleMediaUrl("https://169.254.169.254/latest")).toBe(
      false
    );
    expect(
      isAllowedGoogleMediaUrl("https://user:pass@lh3.googleusercontent.com/x")
    ).toBe(false);
    expect(
      buildGoogleDownloadUrl("https://lh3.googleusercontent.com/lr/abc?x=1")
    ).toBe("https://lh3.googleusercontent.com/lr/abc=d?x=1");

    expect(
      isAllowedGoogleMediaUrl("https://lh3.googleusercontent.com:8443/lr/x")
    ).toBe(false);
    expect(isAllowedGooglePickerUri("https://photospicker.google.com/v1/pick/1")).toBe(
      true
    );
    expect(isAllowedGooglePickerUri("javascript:alert(1)")).toBe(false);
    expect(isAllowedGooglePickerUri("https://evil.example/autoclose")).toBe(false);

    // Malformed percent-encoding in session ID -> clean 400 with CORS headers (never 500!)
    const badPct = await handleWorkerRequest(
      new Request(
        "https://proxy.workers.dev/api/google-photos/picker/session/%E0%A4%A",
        {
          method: "GET",
          headers: {
            Origin: "https://darkknight.pages.dev",
            Authorization: "Bearer ya29.valid-test-token-12345",
          },
        }
      ),
      ENV
    );
    expect(badPct.status).toBe(400);
    expect(badPct.headers.get("Access-Control-Allow-Origin")).toBe(
      "https://darkknight.pages.dev"
    );

    // Direct SSRF attempt -> 403
    const ssrfResp = await handleWorkerRequest(
      new Request("https://proxy.workers.dev/api/google-photos/picker/download", {
        method: "POST",
        headers: {
          Origin: "https://darkknight.pages.dev",
          Authorization: "Bearer ya29.valid-test-token-12345",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ baseUrl: "https://127.0.0.1/admin" }),
      }),
      ENV
    );
    expect(ssrfResp.status).toBe(403);

    // Malicious 302 redirect from googleusercontent.com -> evil.com -> 403
    const evilRedirectFetch = vi.fn(async () => {
      return new Response(null, {
        status: 302,
        headers: { Location: "https://evil.example.com/steal" },
      });
    }) as unknown as typeof fetch;
    const redirBlocked = await handleWorkerRequest(
      new Request("https://proxy.workers.dev/api/google-photos/picker/download", {
        method: "POST",
        headers: {
          Origin: "https://darkknight.pages.dev",
          Authorization: "Bearer ya29.valid-test-token-12345",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          baseUrl: "https://lh3.googleusercontent.com/lr/good",
        }),
      }),
      ENV,
      evilRedirectFetch
    );
    expect(redirBlocked.status).toBe(403);
  });

  it("end-to-end bridges Picker session, items, media download, and Publish via Worker", async () => {
    const upstreamMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://photospicker.googleapis.com/v1/sessions") {
        return new Response(
          JSON.stringify({
            id: "sess_99",
            pickerUri: "https://photospicker.google.com/v1/pick/sess_99",
            mediaItemsSet: false,
            pollingConfig: { pollInterval: "2s" },
          }),
          { status: 200 }
        );
      }
      if (url.startsWith("https://photospicker.googleapis.com/v1/mediaItems")) {
        return new Response(
          JSON.stringify({
            mediaItems: [
              {
                id: "m1",
                type: "PHOTO",
                createTime: "2026-11-05T12:00:00Z",
                mediaFile: {
                  baseUrl: "https://lh3.googleusercontent.com/lr/photo1",
                  mimeType: "image/jpeg",
                  filename: "IMG_9900.JPG",
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url === "https://lh3.googleusercontent.com/lr/photo1=d") {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
          status: 200,
          headers: { "Content-Type": "image/jpeg" },
        });
      }
      if (url === "https://photoslibrary.googleapis.com/v1/uploads") {
        return new Response("upload_tok_abc", { status: 200 });
      }
      if (url === "https://photoslibrary.googleapis.com/v1/mediaItems:batchCreate") {
        return new Response(
          JSON.stringify({
            newMediaItemResults: [
              {
                mediaItem: {
                  id: "gp_new_1",
                  productUrl: "https://photos.google.com/lr/photo/gp_new_1",
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const workerFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(String(input), {
        ...init,
        headers: {
          ...(init?.headers as Record<string, string> | undefined),
          Origin: "https://darkknight.pages.dev",
        },
      });
      return handleWorkerRequest(req, ENV, upstreamMock);
    }) as unknown as typeof fetch;

    expect(normalizeCloudflareProxyUrl("http://evil.com")).toBeNull();
    const saved = setCloudflareProxyUrl(
      "https://darkknight-cloud-proxy.example.workers.dev/"
    );
    expect(saved).toBe("https://darkknight-cloud-proxy.example.workers.dev");
    expect(getCloudflareProxyUrl()).toBe(saved);

    const health = await checkCloudflareProxyHealth(saved, workerFetch);
    expect(health.ok).toBe(true);

    const sess = await createWebPickerSession(
      saved,
      "ya29.valid-test-token-12345",
      workerFetch
    );
    expect(sess.sessionId).toBe("sess_99");
    expect(sess.pickerUri).toContain("/autoclose");

    const items = await listWebPickerItems(
      saved,
      "ya29.valid-test-token-12345",
      sess.sessionId,
      workerFetch
    );
    expect(items).toHaveLength(1);
    expect(items[0].filename).toBe("IMG_9900.JPG");

    const file = await downloadWebPickerItemAsFile(
      saved,
      "ya29.valid-test-token-12345",
      items[0],
      workerFetch
    );
    expect(file.name).toBe("IMG_9900.JPG");
    expect(file.size).toBe(4);

    const pub = await publishBlobViaCloudflareProxy(
      saved,
      "ya29.valid-test-token-12345",
      new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], {
        type: "image/jpeg",
      }),
      "IMG_9900_edited.jpg",
      "DarkKnight keeper",
      workerFetch
    );
    expect(pub.ok).toBe(true);
    expect(pub.mediaItemId).toBe("gp_new_1");
    expect(pub.productUrl).toBe("https://photos.google.com/lr/photo/gp_new_1");
  });

  it("finds or creates target album when X-DarkKnight-Album-Title header is supplied", async () => {
    let createdAlbumBody = "";
    let batchCreateBody = "";
    const upstreamMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://photoslibrary.googleapis.com/v1/uploads") {
        return new Response("upload_tok_alb", { status: 200 });
      }
      if (url.startsWith("https://photoslibrary.googleapis.com/v1/albums") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({ albums: [] }), { status: 200 });
      }
      if (url === "https://photoslibrary.googleapis.com/v1/albums" && init?.method === "POST") {
        createdAlbumBody = String(init.body ?? "");
        return new Response(JSON.stringify({ id: "alb_trip_1", title: "Iceland 2026" }), { status: 200 });
      }
      if (url === "https://photoslibrary.googleapis.com/v1/mediaItems:batchCreate") {
        batchCreateBody = String(init?.body ?? "");
        return new Response(
          JSON.stringify({
            newMediaItemResults: [
              { mediaItem: { id: "gp_alb_1", productUrl: "https://photos.google.com/lr/photo/gp_alb_1" } },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const workerFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(String(input), {
        ...init,
        headers: {
          ...(init?.headers as Record<string, string> | undefined),
          Origin: "https://darkknight.pages.dev",
        },
      });
      return handleWorkerRequest(req, ENV, upstreamMock);
    }) as unknown as typeof fetch;

    const pub = await publishBlobViaCloudflareProxy(
      "https://darkknight-cloud-proxy.example.workers.dev",
      "ya29.valid-test-token-12345",
      new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" }),
      "IMG_9901_edited.jpg",
      "DarkKnight album shot",
      workerFetch,
      "Iceland 2026"
    );
    expect(pub.ok).toBe(true);
    expect(createdAlbumBody).toContain("Iceland 2026");
    expect(batchCreateBody).toContain("alb_trip_1");
  });
});
