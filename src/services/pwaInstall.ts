import { useSyncExternalStore } from "react";
import { isDesktopRuntime } from "./backend/types";
import { isJsdomEnv } from "../engine/previewImageCache";
import { isIosDevice } from "../engine/deviceProfile";

export type PwaInstallMode = "hidden" | "native" | "ios";

export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

export interface PwaInstallSnapshot {
  installMode: PwaInstallMode;
  isStandalone: boolean;
  /** True when launched as an installed PWA/Home Screen app OR right after native install completes. */
  isInstalled: boolean;
  isIos: boolean;
  swRegistered: boolean;
}

let deferredPrompt: BeforeInstallPromptEvent | null = null;
let installed = false;
let swRegistered = false;
let listenersInitialized = false;
const subscribers = new Set<() => void>();

function notify(): void {
  cachedSnapshot = computeSnapshot();
  for (const fn of subscribers) fn();
}

export function isStandalonePwa(): boolean {
  if (typeof window === "undefined") return false;
  const standaloneMq =
    typeof window.matchMedia === "function" &&
    (window.matchMedia("(display-mode: standalone)").matches ||
      window.matchMedia("(display-mode: fullscreen)").matches ||
      window.matchMedia("(display-mode: window-controls-overlay)").matches ||
      window.matchMedia("(display-mode: minimal-ui)").matches);
  const iosStandalone =
    typeof navigator !== "undefined" &&
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return Boolean(standaloneMq || iosStandalone);
}

function computeSnapshot(): PwaInstallSnapshot {
  const standalone = isStandalonePwa();
  const isInstalled = standalone || installed;
  const ios = isIosDevice();
  let installMode: PwaInstallMode = "hidden";
  if (!isDesktopRuntime() && !isInstalled) {
    if (deferredPrompt !== null) {
      installMode = "native";
    } else if (ios) {
      installMode = "ios";
    }
  }
  return {
    installMode,
    isStandalone: standalone,
    isInstalled,
    isIos: ios,
    swRegistered,
  };
}

let cachedSnapshot: PwaInstallSnapshot = computeSnapshot();

export function getPwaInstallSnapshot(): PwaInstallSnapshot {
  return cachedSnapshot;
}

export function subscribePwaInstall(listener: () => void): () => void {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

export function usePwaInstall(): PwaInstallSnapshot {
  return useSyncExternalStore(
    subscribePwaInstall,
    getPwaInstallSnapshot,
    getPwaInstallSnapshot
  );
}

export function initPwaInstallListeners(): void {
  if (typeof window === "undefined") return;
  if (isDesktopRuntime()) {
    notify();
    return;
  }
  if (listenersInitialized) {
    notify();
    return;
  }
  listenersInitialized = true;

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredPrompt = e as BeforeInstallPromptEvent;
    notify();
  });
  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    installed = true;
    notify();
  });
  if (typeof window.matchMedia === "function") {
    const mq = window.matchMedia("(display-mode: standalone)");
    mq.addEventListener?.("change", () => notify());
  }
  notify();
}

export async function triggerPwaInstall(): Promise<
  "accepted" | "dismissed" | "show-ios-guide" | "unavailable"
> {
  const snap = computeSnapshot();
  if (snap.installMode === "native" && deferredPrompt) {
    const promptEvt = deferredPrompt;
    deferredPrompt = null;
    notify();
    try {
      await promptEvt.prompt();
      const choice = await promptEvt.userChoice;
      if (choice.outcome === "accepted") {
        installed = true;
        notify();
        return "accepted";
      }
      return "dismissed";
    } catch {
      return "dismissed";
    }
  }
  if (snap.installMode === "ios") {
    return "show-ios-guide";
  }
  return "unavailable";
}

export function canRegisterServiceWorker(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  if (isDesktopRuntime()) return false;
  if (
    window.location.protocol === "tauri:" ||
    window.location.hostname === "tauri.localhost"
  ) {
    return false;
  }
  if (isJsdomEnv()) return false;
  const metaEnv = (import.meta as unknown as { env?: { MODE?: string; DEV?: boolean } }).env;
  if (metaEnv?.MODE === "test") return false;
  const allowDevSw =
    typeof window.location.search === "string" &&
    new URLSearchParams(window.location.search).has("dkSw");
  if (metaEnv?.DEV && !allowDevSw) return false;
  if (!("serviceWorker" in navigator)) return false;

  const { protocol, hostname } = window.location;
  const isLocal =
    hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
  return protocol === "https:" || isLocal;
}

export function registerPwaServiceWorker(): void {
  if (!canRegisterServiceWorker()) return;
  const doRegister = () => {
    navigator.serviceWorker
      .register("/sw.js", { scope: "/" })
      .then(() => {
        swRegistered = true;
        notify();
      })
      .catch(() => {
        // Non-fatal: app remains fully functional online without SW
      });
  };
  if (document.readyState === "complete") {
    doRegister();
  } else {
    window.addEventListener("load", doRegister, { once: true });
  }
}

export function resetPwaInstallStateForTests(): void {
  deferredPrompt = null;
  installed = false;
  swRegistered = false;
  listenersInitialized = false;
  cachedSnapshot = computeSnapshot();
}
