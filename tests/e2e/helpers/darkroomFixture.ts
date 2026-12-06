import { expect, Page } from "@playwright/test";

export interface PageHealthGuard {
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: string[];
  assertClean: () => void;
}

export function toPlaywrightBuffer(bytes: Uint8Array): never {
  return (
    globalThis as unknown as {
      Buffer: { from(input: Uint8Array): never };
    }
  ).Buffer.from(bytes);
}

export function utf8Bytes(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}

export async function clearBrowserPersistence(page: Page): Promise<void> {
  await page.evaluate(async () => {
    window.localStorage.clear();
    if (typeof indexedDB !== "undefined") {
      await new Promise<void>((resolve) => {
        try {
          const req = indexedDB.deleteDatabase("darkknight_browser_media_v1");
          req.onsuccess = () => resolve();
          req.onerror = () => resolve();
          req.onblocked = () => resolve();
        } catch {
          resolve();
        }
      });
    }
  });
}

export async function waitFrames(page: Page, count = 4): Promise<void> {
  await page.evaluate(async (n) => {
    for (let i = 0; i < n; i++) {
      await new Promise((r) => requestAnimationFrame(r));
    }
  }, count);
}

export async function assertZeroBrokenImagesInDom(
  page: Page,
  timeout = 12_000
): Promise<void> {
  await expect
    .poll(
      async () => {
        return page.evaluate(() => {
          const imgs = Array.from(document.querySelectorAll("img"));
          const broken: string[] = [];
          for (const img of imgs) {
            if (!img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
              broken.push(
                `${img.getAttribute("data-testid") ?? img.alt ?? "img"} (complete=${img.complete}, ${img.naturalWidth}x${img.naturalHeight})`
              );
            }
          }
          return broken.length === 0 ? "OK" : broken.join("; ");
        });
      },
      {
        timeout,
        message: "Expected ZERO broken <img> elements (complete && naturalWidth > 0) in DOM",
      }
    )
    .toBe("OK");
}

export function attachPageHealthGuards(page: Page): PageHealthGuard {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const failedRequests: string[] = [];

  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const loc = msg.location()?.url;
      consoleErrors.push(loc ? `${msg.text()} (${loc})` : msg.text());
    }
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err.message || String(err));
  });
  page.on("response", (res) => {
    if (res.status() >= 400) {
      failedRequests.push(`${res.status()} ${res.url()}`);
    }
  });

  return {
    consoleErrors,
    pageErrors,
    failedRequests,
    assertClean() {
      expect(
        consoleErrors,
        `Unexpected console errors: ${consoleErrors.join(" | ")}`
      ).toEqual([]);
      expect(
        pageErrors,
        `Unexpected page errors: ${pageErrors.join(" | ")}`
      ).toEqual([]);
      expect(
        failedRequests,
        `Unexpected 4xx/5xx responses: ${failedRequests.join(" | ")}`
      ).toEqual([]);
    },
  };
}

/**
 * Emulates an installed standalone PWA (`display-mode: standalone`) so Playwright tests
 * can exercise the post-install app workflow without bypassing the production install gate.
 */
export async function emulateInstalledPwa(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const orig = window.matchMedia?.bind(window);
    window.matchMedia = (query: string) => {
      if (query === "(display-mode: standalone)") {
        return {
          matches: true,
          media: query,
          onchange: null,
          addListener: () => {},
          removeListener: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
          dispatchEvent: () => false,
        } as MediaQueryList;
      }
      return orig
        ? orig(query)
        : ({
            matches: false,
            media: query,
            onchange: null,
            addListener: () => {},
            removeListener: () => {},
            addEventListener: () => {},
            removeEventListener: () => {},
            dispatchEvent: () => false,
          } as MediaQueryList);
    };
  });
}

/**
 * Boot DarkKnight in a fresh Playwright context with a single navigation
 * (avoids redundant double-boot reloads since each Playwright test gets an
 * isolated browser context with empty localStorage and IndexedDB).
 */
export async function bootFreshDarkroom(page: Page): Promise<void> {
  await emulateInstalledPwa(page);
  await page.goto("/");
  await expect(page.getByTestId("nav-library")).toBeVisible();
  await page.getByTestId("nav-library").click();
  await expect(page.getByTestId("library-grid")).toBeVisible();
  await expect(page.locator('[data-testid^="photo-card-"]').first()).toBeVisible();
}
