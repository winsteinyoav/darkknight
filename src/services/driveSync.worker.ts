/**
 * Dedicated Background Fetch Worker for Google Drive `.CR3` / RAW downloads.
 * Keeps network reads + multi-MB ArrayBuffer allocation off the main UI thread so
 * swiping stays 60fps even over slow travel Wi-Fi.
 */

interface DriveFetchRequest {
  reqId: number;
  url: string;
  token: string;
  rangeEnd?: number | null;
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
  const { reqId, url, token, rangeEnd } = event.data;
  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
    };
    if (typeof rangeEnd === "number" && rangeEnd > 0) {
      headers.Range = `bytes=0-${Math.floor(rangeEnd)}`;
    }
    const resp = await fetch(url, { headers });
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
    workerSelf.postMessage({
      reqId,
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
