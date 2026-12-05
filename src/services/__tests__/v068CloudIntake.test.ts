import { describe, expect, it, vi } from "vitest";
import {
  DriveMediaFile,
  dedupePreferRawDriveFiles,
  downloadDriveFileAsFile,
  getNormalizedMediaStem,
  isCr3FileName,
  listDriveImageFiles,
} from "../googleDriveWebImport";

describe("v0.68.0 Sprint 3: Google Drive Web CORS Importer & .CR3 RAW Preference", () => {
  it("deduplicates RAW+JPEG pairs to strictly prefer .CR3 > other RAW > JPEG in chronological order", () => {
    const rawList: DriveMediaFile[] = [
      {
        id: "1",
        name: "IMG_5002.JPG",
        mimeType: "image/jpeg",
        size: 4_500_000,
        modifiedTime: "2026-11-02T14:00:05Z",
        createdTime: "2026-11-02T14:00:05Z",
        isRaw: false,
        isCr3: false,
      },
      {
        id: "2",
        name: "IMG_5002.CR3",
        mimeType: "image/x-canon-cr3",
        size: 29_100_000,
        modifiedTime: "2026-11-02T14:00:05Z",
        createdTime: "2026-11-02T14:00:05Z",
        isRaw: true,
        isCr3: true,
      },
      {
        id: "3",
        name: "IMG_5001.DNG",
        mimeType: "image/x-adobe-dng",
        size: 22_000_000,
        modifiedTime: "2026-11-02T13:59:50Z",
        createdTime: "2026-11-02T13:59:50Z",
        isRaw: true,
        isCr3: false,
      },
      {
        id: "4",
        name: "IMG_5001.CR3",
        mimeType: "image/x-canon-cr3",
        size: 28_000_000,
        modifiedTime: "2026-11-02T13:59:50Z",
        createdTime: "2026-11-02T13:59:50Z",
        isRaw: true,
        isCr3: true,
      },
      {
        id: "5",
        name: "IMG_5003.JPG",
        mimeType: "image/jpeg",
        size: 3_800_000,
        modifiedTime: "2026-11-02T14:01:00Z",
        createdTime: "2026-11-02T14:01:00Z",
        isRaw: false,
        isCr3: false,
      },
    ];

    const { selected, upgradedCount } = dedupePreferRawDriveFiles(rawList);
    expect(selected.map((f) => f.name)).toEqual([
      "IMG_5001.CR3",
      "IMG_5002.CR3",
      "IMG_5003.JPG",
    ]);
    expect(upgradedCount).toBe(1);
    expect(getNormalizedMediaStem("IMG_5002_edited.JPG")).toBe("img_5002");
    expect(isCr3FileName("IMG_5002.CR3")).toBe(true);
    expect(isCr3FileName("IMG_5002.JPG")).toBe(false);
  });

  it("lists image.canon folder via Drive REST v3 CORS and downloads raw bytes into File", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("application/vnd.google-apps.folder")) {
        return new Response(
          JSON.stringify({ files: [{ id: "fld_canon", name: "image.canon" }] }),
          { status: 200 }
        );
      }
      if (url.includes("alt=media")) {
        return new Response(new Uint8Array([0x00, 0x00, 0x00, 0x18]), {
          status: 200,
        });
      }
      return new Response(
        JSON.stringify({
          files: [
            {
              id: "f_jpg",
              name: "IMG_7777.JPG",
              mimeType: "image/jpeg",
              size: "3100000",
              createdTime: "2026-11-03T10:00:00Z",
            },
            {
              id: "f_cr3",
              name: "IMG_7777.CR3",
              mimeType: "application/octet-stream",
              size: "27400000",
              createdTime: "2026-11-03T10:00:00Z",
            },
            {
              id: "f_txt",
              name: "README.txt",
              mimeType: "text/plain",
              size: "120",
            },
          ],
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const listed = await listDriveImageFiles({
      accessToken: "ya29.test-token",
      folderName: "image.canon",
      preferRaw: true,
      fetchImpl: fetchMock,
    });
    expect(listed.folderMatched).toBe(true);
    expect(listed.files).toHaveLength(1);
    expect(listed.files[0].name).toBe("IMG_7777.CR3");
    expect(listed.upgradedCount).toBe(1);

    const downloaded = await downloadDriveFileAsFile(
      listed.files[0],
      "ya29.test-token",
      fetchMock
    );
    expect(downloaded.name).toBe("IMG_7777.CR3");
    expect(downloaded.size).toBe(4);
  });
});
