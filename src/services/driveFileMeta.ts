export interface DriveImportFileMeta {
  sourceUid: string;
  realFileSize: number;
  isSmartPreview: boolean;
}

const fileMetaMap = new WeakMap<File, DriveImportFileMeta>();

export function attachDriveFileMeta(file: File, meta: DriveImportFileMeta): File {
  fileMetaMap.set(file, meta);
  return file;
}

export function getDriveFileMeta(file: File): DriveImportFileMeta | null {
  return fileMetaMap.get(file) ?? null;
}

/**
 * Best-effort check for metered / slow cellular connections via Network Information API
 * (supported on Chromium/Android; gracefully returns false on Safari/desktop).
 */
export function isSlowOrMeteredConnection(): boolean {
  if (typeof navigator === "undefined") return false;
  const conn = (
    navigator as unknown as {
      connection?: {
        saveData?: boolean;
        type?: string;
        effectiveType?: string;
      };
    }
  ).connection;
  if (!conn) return false;
  if (conn.saveData) return true;
  if (conn.type === "cellular") return true;
  if (conn.effectiveType === "slow-2g" || conn.effectiveType === "2g") return true;
  return false;
}
