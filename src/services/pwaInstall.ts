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

export const SW_UPDATE_CHECK_COOLDOWN_MS = 30_000;

export interface RegisterPwaServiceWorkerOptions {
  reloadPage?: () => void;
  forceRegisterForTests?: boolean;
}

let deferredPrompt: BeforeInstallPromptEvent | null = null;
let installed = false;
let swRegistered = false;
let swListenersAttached = false;
let reloadingForSwUpdate = false;
let lastSwUpdateCheckAt = 0;
let swRegistration: ServiceWorkerRegistration | null = null;
let swLoadHandler: (() => void) | null = null;
let swControllerChangeTarget: ServiceWorkerContainer | null = null;
let swControllerChangeHandler: (() => void) | null = null;
let swVisibilityChangeHandler: (() => void) | null = null;
let swOnlineHandler: (() => void) | null = null;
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

export function registerPwaServiceWorker(opts?: RegisterPwaServiceWorkerOptions): void {
  if (!opts?.forceRegisterForTests && !canRegisterServiceWorker()) return;
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || !navigator.serviceWorker) {
    return;
  }
  if (swListenersAttached) return;
  swListenersAttached = true;

  const onReload = opts?.reloadPage ?? (() => window.location.reload());

  const doRegister = () => {
    swLoadHandler = null;
    const swContainer = navigator.serviceWorker;
    const hadController = Boolean(swContainer.controller);

    const handleControllerChange = () => {
      if (!hadController || reloadingForSwUpdate) return;
      reloadingForSwUpdate = true;
      onReload();
    };
    swContainer.addEventListener("controllerchange", handleControllerChange);
    swControllerChangeTarget = swContainer;
    swControllerChangeHandler = handleControllerChange;

    const triggerSwUpdateCheck = () => {
      if (!swRegistration) return;
      const now = Date.now();
      if (now - lastSwUpdateCheckAt < SW_UPDATE_CHECK_COOLDOWN_MS) return;
      lastSwUpdateCheckAt = now;
      try {
        void Promise.resolve(swRegistration.update()).catch(() => {});
      } catch {
        // Non-fatal: SW update check will retry later
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        triggerSwUpdateCheck();
      }
    };
    const handleOnline = () => {
      triggerSwUpdateCheck();
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("online", handleOnline);
    swVisibilityChangeHandler = handleVisibilityChange;
    swOnlineHandler = handleOnline;

    swContainer
      .register("/sw.js", { scope: "/", updateViaCache: "none" })
      .then((reg) => {
        if (!swListenersAttached) return;
        swRegistration = reg;
        swRegistered = true;
        notify();
        if (reg.waiting) {
          reg.waiting.postMessage({ type: "SKIP_WAITING" });
        }
      })
      .catch(() => {
        // Non-fatal: app remains fully functional online without SW
      });
  };

  if (document.readyState === "complete") {
    doRegister();
  } else {
    swLoadHandler = doRegister;
    window.addEventListener("load", doRegister, { once: true });
  }
}

export function resetPwaInstallStateForTests(): void {
  if (swLoadHandler && typeof window !== "undefined") {
    window.removeEventListener("load", swLoadHandler);
  }
  swLoadHandler = null;

  if (swControllerChangeTarget && swControllerChangeHandler) {
    swControllerChangeTarget.removeEventListener(
      "controllerchange",
      swControllerChangeHandler
    );
  }
  swControllerChangeTarget = null;
  swControllerChangeHandler = null;

  if (swVisibilityChangeHandler && typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", swVisibilityChangeHandler);
  }
  swVisibilityChangeHandler = null;

  if (swOnlineHandler && typeof window !== "undefined") {
    window.removeEventListener("online", swOnlineHandler);
  }
  swOnlineHandler = null;

  deferredPrompt = null;
  installed = false;
  swRegistered = false;
  swListenersAttached = false;
  reloadingForSwUpdate = false;
  lastSwUpdateCheckAt = 0;
  swRegistration = null;
  listenersInitialized = false;
  cachedSnapshot = computeSnapshot();
}
