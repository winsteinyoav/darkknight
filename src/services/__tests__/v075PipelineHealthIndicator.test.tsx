import { describe, expect, it } from "vitest";
import { evaluatePipelineHealth } from "../pipelineConfig";
import type { PipelineDestinationConfig, PipelineSourceConfig } from "../../types/pipeline";

const webDeviceSource: PipelineSourceConfig = {
  id: "src-device-picker",
  kind: "device_picker",
  enabled: true,
  label: "iPhone Photos",
  preferCr3: true,
};

const webDriveSource: PipelineSourceConfig = {
  id: "src-google-drive",
  kind: "google_drive",
  enabled: true,
  label: "image.canon / Drive",
  preferCr3: true,
  driveFolderName: "image.canon",
};

const googlePhotosSource: PipelineSourceConfig = {
  id: "src-google-photos",
  kind: "google_photos",
  enabled: true,
  label: "Google Photos",
  preferCr3: true,
};

const desktopLocalSource = (localPath: string | null): PipelineSourceConfig => ({
  id: "src-local-folder",
  kind: "local_folder",
  enabled: true,
  label: "Local Folder",
  preferCr3: true,
  localPath,
});

const mobileShareDest: PipelineDestinationConfig = {
  kind: "mobile_share",
  albumTitle: "DarkKnight",
  outputDir: null,
  format: "jpeg",
  quality: 92,
  writeXmpSidecar: false,
  autoDeliverOnApprove: true,
};

const googlePhotosDest: PipelineDestinationConfig = {
  kind: "google_photos",
  albumTitle: "DarkKnight",
  outputDir: null,
  format: "jpeg",
  quality: 92,
  writeXmpSidecar: false,
  autoDeliverOnApprove: true,
};

const desktopLocalDest = (outputDir: string | null): PipelineDestinationConfig => ({
  kind: "local_folder",
  albumTitle: "DarkKnight",
  outputDir,
  format: "ultraHdrJpeg",
  quality: 92,
  writeXmpSidecar: true,
  autoDeliverOnApprove: true,
});

describe("evaluatePipelineHealth — Orange attention dot vs. green checkmark accuracy", () => {
  it("flags Web Google Drive source as needing attention when Google is not signed in or folder name is empty", () => {
    const unsigned = evaluatePipelineHealth({
      sources: [webDriveSource],
      destination: mobileShareDest,
      workflowMode: "pipeline",
      isDesktop: false,
      googleConnected: false,
      setupCompleted: true,
    });
    expect(unsigned.sourcesReady).toBe(false);
    expect(unsigned.destinationReady).toBe(true);
    expect(unsigned.overallReady).toBe(false);

    const emptyFolder = evaluatePipelineHealth({
      sources: [{ ...webDriveSource, driveFolderName: "   " }],
      destination: mobileShareDest,
      workflowMode: "pipeline",
      isDesktop: false,
      googleConnected: true,
      setupCompleted: true,
    });
    expect(emptyFolder.sourcesReady).toBe(false);
    expect(emptyFolder.overallReady).toBe(false);

    const ready = evaluatePipelineHealth({
      sources: [webDriveSource],
      destination: mobileShareDest,
      workflowMode: "pipeline",
      isDesktop: false,
      googleConnected: true,
      setupCompleted: true,
    });
    expect(ready).toEqual({ sourcesReady: true, destinationReady: true, overallReady: true });
  });

  it("flags Google Photos source as needing attention when unsigned or missing Web Cloudflare proxy", () => {
    const unsigned = evaluatePipelineHealth({
      sources: [googlePhotosSource],
      destination: mobileShareDest,
      workflowMode: "pipeline",
      isDesktop: false,
      googleConnected: false,
      cloudflareProxyUrl: "https://proxy.example.workers.dev",
      setupCompleted: true,
    });
    expect(unsigned.sourcesReady).toBe(false);
    expect(unsigned.overallReady).toBe(false);

    const missingProxy = evaluatePipelineHealth({
      sources: [googlePhotosSource],
      destination: mobileShareDest,
      workflowMode: "pipeline",
      isDesktop: false,
      googleConnected: true,
      cloudflareProxyUrl: "",
      setupCompleted: true,
    });
    expect(missingProxy.sourcesReady).toBe(false);
    expect(missingProxy.overallReady).toBe(false);

    const fullyReadyWeb = evaluatePipelineHealth({
      sources: [googlePhotosSource],
      destination: mobileShareDest,
      workflowMode: "pipeline",
      isDesktop: false,
      googleConnected: true,
      cloudflareProxyUrl: "https://proxy.example.workers.dev",
      setupCompleted: true,
    });
    expect(fullyReadyWeb).toEqual({ sourcesReady: true, destinationReady: true, overallReady: true });

    // Desktop Google Photos needs Google sign-in (no Cloudflare proxy required)
    const desktopSignedIn = evaluatePipelineHealth({
      sources: [googlePhotosSource],
      destination: googlePhotosDest,
      workflowMode: "pipeline",
      isDesktop: true,
      googleConnected: true,
      setupCompleted: true,
    });
    expect(desktopSignedIn).toEqual({ sourcesReady: true, destinationReady: true, overallReady: true });
  });

  it("flags Desktop Local Folder & Drive Vault sources when no folder path is chosen yet", () => {
    const noLocalPath = evaluatePipelineHealth({
      sources: [desktopLocalSource(null)],
      destination: desktopLocalDest("/exports"),
      workflowMode: "pipeline",
      isDesktop: true,
      googleConnected: false,
      setupCompleted: true,
    });
    expect(noLocalPath.sourcesReady).toBe(false);
    expect(noLocalPath.destinationReady).toBe(true);
    expect(noLocalPath.overallReady).toBe(false);

    const noVaultPath = evaluatePipelineHealth({
      sources: [{ ...webDriveSource, localPath: null }],
      destination: desktopLocalDest("/exports"),
      workflowMode: "pipeline",
      isDesktop: true,
      googleConnected: false,
      vaultFolderFallback: null,
      setupCompleted: true,
    });
    expect(noVaultPath.sourcesReady).toBe(false);
    expect(noVaultPath.overallReady).toBe(false);

    const withVaultFallback = evaluatePipelineHealth({
      sources: [{ ...webDriveSource, localPath: null }],
      destination: desktopLocalDest("/exports"),
      workflowMode: "pipeline",
      isDesktop: true,
      googleConnected: false,
      vaultFolderFallback: "C:/Users/Test/Google Drive/image.canon",
      setupCompleted: true,
    });
    expect(withVaultFallback).toEqual({ sourcesReady: true, destinationReady: true, overallReady: true });
  });

  it("requires ALL enabled sources to be configured (mixing Device Picker + unconfigured Drive still needs attention)", () => {
    const mixed = evaluatePipelineHealth({
      sources: [webDeviceSource, webDriveSource],
      destination: mobileShareDest,
      workflowMode: "pipeline",
      isDesktop: false,
      googleConnected: false,
      setupCompleted: true,
    });
    expect(mixed.sourcesReady).toBe(false);
    expect(mixed.overallReady).toBe(false);
  });

  it("never reports overallReady in Sample Sandbox or when destination is missing required config", () => {
    const sandbox = evaluatePipelineHealth({
      sources: [webDeviceSource],
      destination: mobileShareDest,
      workflowMode: "pipeline",
      isDesktop: false,
      googleConnected: false,
      setupCompleted: true,
      isSandbox: true,
    });
    expect(sandbox.sourcesReady).toBe(true);
    expect(sandbox.overallReady).toBe(false);

    const badDest = evaluatePipelineHealth({
      sources: [webDeviceSource],
      destination: googlePhotosDest,
      workflowMode: "pipeline",
      isDesktop: false,
      googleConnected: true,
      cloudflareProxyUrl: "not-a-url",
      setupCompleted: true,
    });
    expect(badDest.sourcesReady).toBe(true);
    expect(badDest.destinationReady).toBe(false);
    expect(badDest.overallReady).toBe(false);
  });

  it("evaluates Cleanup Mode accurately without requiring a delivery destination", () => {
    const cleanupDriveUnsigned = evaluatePipelineHealth({
      sources: [webDriveSource],
      destination: null,
      workflowMode: "cleanup",
      isDesktop: false,
      googleConnected: false,
      setupCompleted: true,
    });
    expect(cleanupDriveUnsigned.sourcesReady).toBe(false);
    expect(cleanupDriveUnsigned.destinationReady).toBe(true);
    expect(cleanupDriveUnsigned.overallReady).toBe(false);

    const cleanupDevice = evaluatePipelineHealth({
      sources: [webDeviceSource],
      destination: null,
      workflowMode: "cleanup",
      isDesktop: false,
      googleConnected: false,
      setupCompleted: true,
    });
    expect(cleanupDevice).toEqual({ sourcesReady: true, destinationReady: true, overallReady: true });
  });
});
