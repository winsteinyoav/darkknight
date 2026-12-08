/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SW_UPDATE_CHECK_COOLDOWN_MS,
  getPwaInstallSnapshot,
  registerPwaServiceWorker,
  resetPwaInstallStateForTests,
} from "../pwaInstall";

interface MockServiceWorkerRegistration {
  waiting: { postMessage: ReturnType<typeof vi.fn> } | null;
  update: ReturnType<typeof vi.fn>;
}

interface MockServiceWorkerSetup {
  container: EventTarget & {
    controller: ServiceWorker | null;
    register: ReturnType<typeof vi.fn>;
  };
  registration: MockServiceWorkerRegistration;
  dispatchControllerChange: () => void;
}

const originalServiceWorkerDescriptor = Object.getOwnPropertyDescriptor(
  navigator,
  "serviceWorker"
);
const originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(
  document,
  "visibilityState"
);

function installMockServiceWorker(options?: {
  controller?: ServiceWorker | null;
  waiting?: { postMessage: ReturnType<typeof vi.fn> } | null;
}): MockServiceWorkerSetup {
  const registration: MockServiceWorkerRegistration = {
    waiting: options?.waiting ?? null,
    update: vi.fn().mockResolvedValue(undefined),
  };
  const target = new EventTarget();
  const container = Object.assign(target, {
    controller: options?.controller ?? null,
    register: vi.fn().mockResolvedValue(registration),
  });
  Object.defineProperty(navigator, "serviceWorker", {
    value: container,
    configurable: true,
  });
  return {
    container,
    registration,
    dispatchControllerChange: () => {
      container.dispatchEvent(new Event("controllerchange"));
    },
  };
}

function setDocumentVisibility(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", {
    value: state,
    configurable: true,
  });
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => {
  resetPwaInstallStateForTests();
  if (originalServiceWorkerDescriptor) {
    Object.defineProperty(navigator, "serviceWorker", originalServiceWorkerDescriptor);
  } else {
    delete (navigator as unknown as Record<string, unknown>).serviceWorker;
  }
  if (originalVisibilityDescriptor) {
    Object.defineProperty(document, "visibilityState", originalVisibilityDescriptor);
  } else {
    delete (document as unknown as Record<string, unknown>).visibilityState;
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("v0.79.4 Instant PWA Update Propagation", () => {
  it("registers /sw.js with updateViaCache: 'none' and guards against duplicate calls", async () => {
    const { container } = installMockServiceWorker({ controller: null });

    registerPwaServiceWorker({ forceRegisterForTests: true, reloadPage: vi.fn() });
    registerPwaServiceWorker({ forceRegisterForTests: true, reloadPage: vi.fn() });
    await flushMicrotasks();

    expect(container.register).toHaveBeenCalledTimes(1);
    expect(container.register).toHaveBeenCalledWith("/sw.js", {
      scope: "/",
      updateViaCache: "none",
    });
    expect(getPwaInstallSnapshot().swRegistered).toBe(true);
  });

  it("does NOT reload on controllerchange during first-time SW install (controller === null)", async () => {
    const { dispatchControllerChange } = installMockServiceWorker({ controller: null });
    const reloadPage = vi.fn();

    registerPwaServiceWorker({ forceRegisterForTests: true, reloadPage });
    await flushMicrotasks();

    dispatchControllerChange();
    expect(reloadPage).not.toHaveBeenCalled();
  });

  it("reloads ONCE on controllerchange when upgrading an existing SW (no reload loops)", async () => {
    const fakeController = {} as ServiceWorker;
    const { dispatchControllerChange } = installMockServiceWorker({
      controller: fakeController,
    });
    const reloadPage = vi.fn();

    registerPwaServiceWorker({ forceRegisterForTests: true, reloadPage });
    await flushMicrotasks();

    dispatchControllerChange();
    dispatchControllerChange();
    expect(reloadPage).toHaveBeenCalledTimes(1);
  });

  it("triggers reg.update() on visibilitychange to 'visible', throttled within 30s and firing again after 30s", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T12:00:00.000Z"));

    const { registration } = installMockServiceWorker({ controller: null });
    registerPwaServiceWorker({ forceRegisterForTests: true, reloadPage: vi.fn() });
    await flushMicrotasks();

    // Hidden visibility change should NOT trigger an update check
    setDocumentVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(registration.update).not.toHaveBeenCalled();

    // Becoming visible triggers an immediate check
    setDocumentVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(registration.update).toHaveBeenCalledTimes(1);

    // Within 30s cooldown: throttled (both visibilitychange and online)
    vi.advanceTimersByTime(SW_UPDATE_CHECK_COOLDOWN_MS - 1_000);
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));
    expect(registration.update).toHaveBeenCalledTimes(1);

    // At 30s boundary: fires again
    vi.advanceTimersByTime(1_000);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(registration.update).toHaveBeenCalledTimes(2);

    // After another 30s: online event also triggers reg.update()
    vi.advanceTimersByTime(SW_UPDATE_CHECK_COOLDOWN_MS);
    window.dispatchEvent(new Event("online"));
    expect(registration.update).toHaveBeenCalledTimes(3);
  });

  it("posts { type: 'SKIP_WAITING' } immediately if reg.waiting exists upon registration", async () => {
    const waitingWorker = { postMessage: vi.fn() };
    installMockServiceWorker({
      controller: {} as ServiceWorker,
      waiting: waitingWorker,
    });

    registerPwaServiceWorker({ forceRegisterForTests: true, reloadPage: vi.fn() });
    await flushMicrotasks();

    expect(waitingWorker.postMessage).toHaveBeenCalledTimes(1);
    expect(waitingWorker.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
  });
});
