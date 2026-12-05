/**
 * Dedicated Background Fetch Worker for Google Drive `.CR3` / RAW downloads.
 * Keeps network reads + multi-MB ArrayBuffer allocation off the main UI thread so
 * swiping stays 60fps even over slow travel Wi-Fi, with strict per-request timeouts.
 */

interface DriveFetchRequest {
  reqId: number;
  url: string;
  token: string;
  rangeEnd?: number | null;
  timeoutMs?: number;
}

interface DriveFetchResponse {
  reqId: number;
  ok: boolean;
  status: number;
  buffer?: ArrayBuffer;
  error?: string;
}

const workerSelf = self as unknown as {
  onmessage: ((e: MessageEvent<DriveFetchRequest>) => void) | null;
  postMessage: (msg: DriveFetchResponse, transfer?: Transferable[]) => void;
};

workerSelf.onmessage = async (event: MessageEvent<DriveFetchRequest>) => {
  const { reqId, url, token, rangeEnd, timeoutMs } = event.data;
  const effectiveTimeout =
    typeof timeoutMs === "number" && timeoutMs > 0
      ? timeoutMs
      : typeof rangeEnd === "number" && rangeEnd > 0
        ? 30_000
        : 120_000;
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), effectiveTimeout) : null;
  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
    };
    if (typeof rangeEnd === "number" && rangeEnd > 0) {
      headers.Range = `bytes=0-${Math.floor(rangeEnd)}`;
    }
    const resp = await fetch(url, { headers, signal: ctrl?.signal });
    if (!resp.ok && resp.status !== 206) {
      workerSelf.postMessage({
        reqId,
        ok: false,
        status: resp.status,
        error: `HTTP ${resp.status}`,
      });
      return;
    }
    const buffer = await resp.arrayBuffer();
    workerSelf.postMessage({ reqId, ok: true, status: resp.status, buffer }, [buffer]);
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    workerSelf.postMessage({
      reqId,
      ok: false,
      status: 0,
      error: isAbort ? "Download timed out on slow Wi-Fi" : err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
};
