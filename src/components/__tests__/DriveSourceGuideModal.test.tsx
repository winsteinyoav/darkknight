import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DriveSourceGuideModal } from "../DriveSourceGuideModal";
import { PipelineSourcesStage } from "../PipelineSetupSections";
import { resetAndroidNativeBridgeCachesForTests } from "../../services/androidNativeBridge";
import type { PipelineSourceConfig, PipelineSourceKind } from "../../types/pipeline";

function installAndroidMocks(opts?: {
  connected?: boolean;
  isUnmeteredWifi?: boolean;
  isOnline?: boolean;
}) {
  const connected = opts?.connected ?? true;
  const isOnline = opts?.isOnline ?? true;
  const isUnmeteredWifi = opts?.isUnmeteredWifi ?? true;

  window.DarkKnightAndroid = {
    getDeviceInfo: () =>
      JSON.stringify({
        platform: "android",
        sdkInt: 35,
        model: "Pixel 9",
        manufacturer: "Google",
        importsDir: "/data/user/0/com.darkknight.app/files/android-imports",
        exportsDir: "/data/user/0/com.darkknight.app/cache/android-exports",
        hasMediaReadPermission: true,
        hasFullMediaReadPermission: true,
        albumSubdir: "Pictures/DarkKnight",
      }),
    ensureMediaPermission: vi.fn(),
    scanDeviceGallery: vi.fn(),
    pickDevicePhotos: vi.fn(),
    pickDeviceFolder: vi.fn(),
    saveFileToGallery: vi.fn(),
    shareFileToSheet: vi.fn(),
    requestTrashPhotos: vi.fn(),
  };

  window.DarkKnightAuth = {
    getAuthStatus: () =>
      JSON.stringify({
        hasClientConfig: true,
        clientId: "12345.apps.googleusercontent.com",
        connected,
        scopes: ["https://www.googleapis.com/auth/drive"],
        tokenStorage: "Android Keystore",
        expiresAtMs: Date.now() + 3600_000,
      }),
    saveClientConfig: vi.fn(() => JSON.stringify({ ok: true, clientId: "123", hasClientSecret: true })),
    importClientSecretJson: vi.fn(() =>
      JSON.stringify({ ok: true, clientId: "123.apps.googleusercontent.com", hasClientSecret: true, clientType: "installed" })
    ),
    startOAuthFlow: vi.fn(),
    getFreshAccessToken: vi.fn(),
    signOut: vi.fn(() => JSON.stringify({ ok: true })),
    clearAll: vi.fn(() => JSON.stringify({ ok: true })),
  };

  window.DarkKnightWifiSync = {
    getNetworkState: () =>
      JSON.stringify({
        isOnline,
        isUnmeteredWifi,
        isMetered: isOnline && !isUnmeteredWifi,
        transport: !isOnline ? "none" : isUnmeteredWifi ? "wifi" : "cellular",
        isCharging: false,
      }),
    startForegroundSync: vi.fn(() => JSON.stringify({ ok: true, active: true })),
    updateForegroundSync: vi.fn(),
    stopForegroundSync: vi.fn(),
    scheduleUnmeteredWifiSync: vi.fn(() => JSON.stringify({ ok: true, scheduled: true })),
  };
}

describe("DriveSourceGuideModal & Android image.canon (Google Drive) UI", () => {
  beforeEach(() => {
    delete window.DarkKnightAndroid;
    delete window.DarkKnightAuth;
    delete window.DarkKnightWifiSync;
    delete window.__DK_ANDROID_ON_BACK__;
    delete window.__DK_ANDROID_NETWORK__;
    document.documentElement.removeAttribute("data-android-native");
    resetAndroidNativeBridgeCachesForTests();
  });

  afterEach(() => {
    cleanup();
    delete window.DarkKnightAndroid;
    delete window.DarkKnightAuth;
    delete window.DarkKnightWifiSync;
    delete window.__DK_ANDROID_ON_BACK__;
    delete window.__DK_ANDROID_NETWORK__;
    document.documentElement.removeAttribute("data-android-native");
    resetAndroidNativeBridgeCachesForTests();
  });

  it("renders Android variant explaining full-detail local RAWs + Wi-Fi background with zero Smart Preview copy", () => {
    const onClose = vi.fn();
    render(<DriveSourceGuideModal open onClose={onClose} isAndroid isDesktop />);

    const modal = screen.getByTestId("drive-source-guide-modal");
    expect(modal.textContent).toContain("image.canon (Google Drive)");
    expect(modal.textContent).toContain("full-detail original RAWs");
    expect(modal.textContent).toContain("Pictures/DarkKnight");
    expect(modal.textContent).toContain("Import client_secret.json");
    expect(modal.textContent).toContain("30-day recoverable Google Drive Trash");

    // Must never mention Smart Previews, Fast Travel, or desktop Drive Vault Folder on Android
    expect(modal.textContent).not.toMatch(/smart preview/i);
    expect(modal.textContent).not.toMatch(/fast travel/i);
    expect(modal.textContent).not.toMatch(/Drive Vault Folder/i);
  });

  it("renders Desktop variant explaining Google Drive for Desktop local mount", () => {
    const onClose = vi.fn();
    render(<DriveSourceGuideModal open onClose={onClose} isAndroid={false} isDesktop />);

    const modal = screen.getByTestId("drive-source-guide-modal");
    expect(modal.textContent).toContain("How it works on Desktop");
    expect(modal.textContent).toContain("Drive Vault Folder");
    expect(modal.textContent).toContain("Google Drive for Desktop");
    expect(modal.textContent).not.toMatch(/smart preview/i);
  });

  it("closes via Escape key, backdrop click, close button, and Android hardware Back", () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <DriveSourceGuideModal open onClose={onClose} isAndroid isDesktop />
    );

    // 1. Escape key
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    // 2. Backdrop click
    fireEvent.click(screen.getByTestId("drive-source-guide-modal"));
    expect(onClose).toHaveBeenCalledTimes(2);

    // 3. Close button
    fireEvent.click(screen.getByTestId("btn-close-drive-guide"));
    expect(onClose).toHaveBeenCalledTimes(3);

    // 4. Android hardware Back
    expect(window.__DK_ANDROID_ON_BACK__?.()).toBe("consumed");
    expect(onClose).toHaveBeenCalledTimes(4);

    // Restores clean when closed
    rerender(<DriveSourceGuideModal open={false} onClose={onClose} isAndroid isDesktop />);
    expect(screen.queryByTestId("drive-source-guide-modal")).toBeNull();
  });

  it("opens DriveSourceGuideModal from ? button without toggling card, hides Drive Vault Folder on Android, and renders Wi-Fi + Cache + Keystore controls", () => {
    installAndroidMocks({ connected: true, isUnmeteredWifi: true });
    const onToggleSource = vi.fn();
    const onFreeDriveCache = vi.fn();
    const onChangeMaxDriveCacheGb = vi.fn();
    const onToggleWifiOnly = vi.fn();

    const draftSources: PipelineSourceConfig[] = [
      {
        id: "src-google-drive",
        kind: "google_drive",
        enabled: true,
        label: "image.canon (Google Drive)",
        preferCr3: true,
        driveFolderName: "image.canon",
      },
    ];

    render(
      <PipelineSourcesStage
        isDesktop
        draftSources={draftSources}
        enabledKinds={new Set<PipelineSourceKind>(["google_drive"])}
        driveFolderName="image.canon"
        vaultFolderFallback={null}
        googleConnected
        googleClientId="12345.apps.googleusercontent.com"
        hasAndroidClientConfig
        hasValidWebProxy={false}
        authBusy={false}
        wifiOnlyBackgroundSync
        maxDriveCacheGb={4}
        driveCacheStats={{
          totalBytes: 512 * 1024 * 1024,
          fileCount: 18,
          evictableBytes: 120 * 1024 * 1024,
          evictableCount: 4,
          maxCacheBytes: 4 * 1024 * 1024 * 1024,
        }}
        onToggleSource={onToggleSource}
        onChangeDriveFolderName={vi.fn()}
        onBlurDriveFolderName={vi.fn()}
        onToggleWifiOnlyBackgroundSync={onToggleWifiOnly}
        onChangeMaxDriveCacheGb={onChangeMaxDriveCacheGb}
        onFreeDriveCache={onFreeDriveCache}
        onPickDesktopFolder={vi.fn()}
        onChangeClientId={vi.fn()}
        onBlurClientId={vi.fn()}
        onSignIn={vi.fn()}
        onSignOut={vi.fn()}
      />
    );

    const panel = screen.getByTestId("pipeline-panel-sources");

    // NEVER show desktop "Drive Vault Folder" or "Choose…" on Android
    expect(panel.textContent).not.toContain("Drive Vault Folder");
    expect(panel.textContent).not.toMatch(/smart preview/i);
    expect(panel.textContent).not.toMatch(/fast travel/i);
    expect(panel.textContent).not.toContain("60m session");

    // Shows Android-native Drive controls
    expect(panel.textContent).toContain("image.canon (Google Drive)");
    expect(panel.textContent).toContain("Wi-Fi RAW Sync");
    expect(screen.getByTestId("input-pipeline-drive-folder")).toBeTruthy();
    expect(screen.getByTestId("android-wifi-status-pill").textContent).toContain(
      "On Wi-Fi · Background Download & Upload Ready"
    );
    expect(screen.getByTestId("pipeline-google-account-status").textContent).toContain(
      "Connected · Encrypted Keystore"
    );
    expect(screen.getByTestId("btn-import-client-secret-json")).toBeTruthy();
    expect(screen.getByTestId("android-drive-cache-row").textContent).toContain(
      "Offline RAW Cache: 512 MB / 4 GB"
    );

    // Clicking ? button opens guide modal and does NOT toggle source card
    fireEvent.click(screen.getByTestId("btn-drive-source-help"));
    expect(onToggleSource).not.toHaveBeenCalled();
    expect(screen.getByTestId("drive-source-guide-modal")).toBeTruthy();

    // Free Space and Cache Cap buttons invoke callbacks
    fireEvent.click(screen.getByTestId("btn-drive-cache-free-space"));
    expect(onFreeDriveCache).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("btn-drive-cache-cap-8"));
    expect(onChangeMaxDriveCacheGb).toHaveBeenCalledWith(8);

    fireEvent.click(screen.getByTestId("switch-wifi-only-bg-sync"));
    expect(onToggleWifiOnly).toHaveBeenCalledWith(false);
  });

  it("shows amber Cellular waiting pill on Android when on metered network", () => {
    installAndroidMocks({ connected: false, isUnmeteredWifi: false, isOnline: true });

    render(
      <PipelineSourcesStage
        isDesktop
        draftSources={[
          {
            id: "src-google-drive",
            kind: "google_drive",
            enabled: true,
            label: "image.canon (Google Drive)",
            preferCr3: true,
            driveFolderName: "image.canon",
          },
        ]}
        enabledKinds={new Set<PipelineSourceKind>(["google_drive"])}
        driveFolderName="image.canon"
        vaultFolderFallback={null}
        googleConnected={false}
        googleClientId=""
        hasAndroidClientConfig={false}
        hasValidWebProxy={false}
        authBusy={false}
        wifiOnlyBackgroundSync
        maxDriveCacheGb={4}
        onToggleSource={vi.fn()}
        onChangeDriveFolderName={vi.fn()}
        onBlurDriveFolderName={vi.fn()}
        onPickDesktopFolder={vi.fn()}
        onChangeClientId={vi.fn()}
        onBlurClientId={vi.fn()}
        onSignIn={vi.fn()}
        onSignOut={vi.fn()}
      />
    );

    expect(screen.getByTestId("android-wifi-status-pill").textContent).toContain(
      "On Cellular · Waiting for Wi-Fi (Offline Editing Ready)"
    );
    expect(screen.getByTestId("pipeline-google-account-status").textContent).toContain(
      "Sign-in required for Drive & Photos"
    );
  });
});
