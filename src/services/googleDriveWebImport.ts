/**
 * Sprint v0.68.0 — Direct Zero-Server Browser/iPhone PWA Google Drive REST API v3 Importer.
 *
 * Google Drive API (`drive.readonly`) natively supports browser CORS, enabling iPhone PWA &
 * desktop browser users to browse their `image.canon` folder and pull lossless 14-bit `.CR3`
 * RAWs directly into DarkKnight's WASM RAW decoder + Pre-Filtration Auto-Enhance + Discard Memory.
 */

const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";

const RAW_EXTS = new Set([
  "cr3",
  "cr2",
  "dng",
  "nef",
  "arw",
  "raf",
  "orf",
  "rw2",
  "pef",
  "srw",
]);

const SUPPORTED_EXTS = new Set([
  ...RAW_EXTS,
  "jpg",
  "jpeg",
  "png",
  "webp",
  "heic",
  "heif",
  "hif",
]);

export interface DriveMediaFile {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  modifiedTime: string | null;
  createdTime: string | null;
  isRaw: boolean;
  isCr3: boolean;
}

function getExtLower(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot + 1).trim().toLowerCase() : "";
}

export function getNormalizedMediaStem(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  const base = (dot >= 0 ? fileName.slice(0, dot) : fileName)
    .trim()
    .toLowerCase();
  return base.replace(/(_edited|_uhdr|_hdr|-effects|~2)$/i, "");
}

export function isSupportedDriveImageName(name: string): boolean {
  return SUPPORTED_EXTS.has(getExtLower(name));
}

export function isCr3FileName(name: string): boolean {
  return getExtLower(name) === "cr3";
}

export function isRawFileName(name: string): boolean {
  return RAW_EXTS.has(getExtLower(name));
}

/**
 * Deduplicates RAW+JPEG sibling pairs in the same folder by normalized filename stem,
 * strictly preferring `.CR3` > other RAW > JPEG so DarkKnight always edits the 14-bit master.
 */
export function dedupePreferRawDriveFiles(
  files: readonly DriveMediaFile[]
): { selected: DriveMediaFile[]; upgradedCount: number } {
  const byStem = new Map<string, DriveMediaFile>();
  let upgradedCount = 0;

  const rank = (f: DriveMediaFile): number => {
    if (f.isCr3) return 3;
    if (f.isRaw) return 2;
    return 1;
  };

  for (const file of files) {
    const stem = getNormalizedMediaStem(file.name);
    if (!stem) continue;
    const prev = byStem.get(stem);
    if (!prev) {
      byStem.set(stem, file);
      continue;
    }
    const prevRank = rank(prev);
    const nextRank = rank(file);
    if (nextRank > prevRank) {
      if (prevRank === 1 && nextRank >= 2) upgradedCount += 1;
      byStem.set(stem, file);
    } else if (prevRank >= 2 && nextRank === 1) {
      upgradedCount += 1;
    }
  }

  // Chronological order (oldest -> newest) for consistent Inbox timeline ordering
  const selected = Array.from(byStem.values()).sort((a, b) => {
    const ta = a.createdTime ?? a.modifiedTime ?? "";
    const tb = b.createdTime ?? b.modifiedTime ?? "";
    if (ta && tb && ta !== tb) return ta.localeCompare(tb);
    return a.name.localeCompare(b.name);
  });

  return { selected, upgradedCount };
}

function escapeDriveQueryLiteral(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

async function resolveFolderIdByName(
  accessToken: string,
  folderName: string,
  fetchImpl: typeof fetch
): Promise<string | null> {
  const clean = folderName.trim();
  if (!clean) return null;
  const q = `mimeType = 'application/vnd.google-apps.folder' and trashed = false and name = '${escapeDriveQueryLiteral(clean)}'`;
  const url = `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=5`;
  const resp = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!resp.ok) {
    throw new Error(`Google Drive folder lookup failed (HTTP ${resp.status})`);
  }
  const data = (await resp.json()) as { files?: Array<{ id?: string }> };
  return data.files?.[0]?.id ?? null;
}

/**
 * Lists recent RAW (`.CR3` preferred) and JPEG photos from Google Drive (optionally scoped
 * to a named folder like `image.canon`), deduplicating RAW+JPEG pairs to prefer `.CR3`.
 */
export async function listDriveImageFiles(options: {
  accessToken: string;
  folderName?: string;
  preferRaw?: boolean;
  pageSize?: number;
  modifiedAfterIso?: string | null;
  fetchImpl?: typeof fetch;
}): Promise<{ files: DriveMediaFile[]; upgradedCount: number; folderMatched: boolean }> {
  const token = options.accessToken.trim();
  if (!token) throw new Error("Google Drive access token is required");
  const fetchImpl = options.fetchImpl ?? fetch;
  const pageSize = Math.max(1, Math.min(200, options.pageSize ?? 80));

  let folderId: string | null = null;
  if (options.folderName?.trim()) {
    folderId = await resolveFolderIdByName(token, options.folderName, fetchImpl);
    if (!folderId) {
      return { files: [], upgradedCount: 0, folderMatched: false };
    }
  }

  const clauses = ["trashed = false", "mimeType != 'application/vnd.google-apps.folder'"];
  if (folderId) {
    clauses.push(`'${escapeDriveQueryLiteral(folderId)}' in parents`);
  }
  if (options.modifiedAfterIso && options.modifiedAfterIso.trim()) {
    clauses.push(`modifiedTime > '${escapeDriveQueryLiteral(options.modifiedAfterIso.trim())}'`);
  }
  const q = clauses.join(" and ");
  const url =
    `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}` +
    `&orderBy=modifiedTime%20desc&pageSize=${pageSize}` +
    `&fields=files(id,name,mimeType,size,modifiedTime,createdTime)`;

  const resp = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!resp.ok) {
    throw new Error(`Google Drive list failed (HTTP ${resp.status})`);
  }
  const json = (await resp.json()) as {
    files?: Array<{
      id?: string;
      name?: string;
      mimeType?: string;
      size?: string | number;
      modifiedTime?: string;
      createdTime?: string;
    }>;
  };

  const parsed: DriveMediaFile[] = [];
  for (const raw of json.files ?? []) {
    if (!raw.id || !raw.name || !isSupportedDriveImageName(raw.name)) continue;
    const sizeNum = typeof raw.size === "number" ? raw.size : Number(raw.size ?? 0);
    parsed.push({
      id: raw.id,
      name: raw.name,
      mimeType: raw.mimeType || "application/octet-stream",
      size: Number.isFinite(sizeNum) ? Math.max(0, sizeNum) : 0,
      modifiedTime: raw.modifiedTime ?? null,
      createdTime: raw.createdTime ?? null,
      isRaw: isRawFileName(raw.name),
      isCr3: isCr3FileName(raw.name),
    });
  }

  if (options.preferRaw ?? true) {
    const { selected, upgradedCount } = dedupePreferRawDriveFiles(parsed);
    return { files: selected, upgradedCount, folderMatched: Boolean(folderId) };
  }
  return { files: parsed, upgradedCount: 0, folderMatched: Boolean(folderId) };
}

/**
 * Downloads a single Google Drive file directly into a browser `File` object via CORS.
 */
export async function downloadDriveFileAsFile(
  file: DriveMediaFile,
  accessToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<File> {
  const token = accessToken.trim();
  if (!token) throw new Error("Google Drive access token is required");
  const safeId = encodeURIComponent(file.id);
  const url = `${DRIVE_API_BASE}/files/${safeId}?alt=media`;
  const resp = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!resp.ok) {
    throw new Error(`Failed downloading ${file.name} (HTTP ${resp.status})`);
  }
  const buf = await resp.arrayBuffer();
  const tsRaw = file.createdTime ?? file.modifiedTime;
  const lastModified = tsRaw ? Date.parse(tsRaw) : Date.now();
  return new File([buf], file.name, {
    type: file.mimeType || "application/octet-stream",
    lastModified: Number.isFinite(lastModified) ? lastModified : Date.now(),
  });
}
