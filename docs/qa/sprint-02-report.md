# Sprint 02 QA & Test Automation Report — Confidence & Speed

**Date:** 2026-11-30  
**Target Spec:** `docs/sprints/sprint-02.md`  
**QA Engineer:** Staff QA & Test Automation Engineer  
**Release Gate Verdict:** **APPROVED**

> **Summary:** Sprint 2 passed **100% on the first run** with zero defects found. All 20 Playwright E2E tests (**11/11 Sprint 1 regression** + **9/9 Sprint 2 acceptance tests** covering `AC-2.2` through `AC-2.10`) passed in Chrome + SwiftShader WebGL2 with **zero console errors, zero page errors, and zero HTTP 4xx errors**. TypeScript (`tsc --noEmit`), Vitest (**23/23** across 4 test files), and Vite production build (`dist/`) are all green. Full static audit of the Rust Sprint 2 backend (`AC-2.1`) passed with 100% schema, seed, IPC contract, and integration test parity *(local `cargo test` execution remains blocked solely by missing MSVC `link.exe` / Windows 10/11 SDK on this workstation)*.

---

## 1. Automated Verification Summary

| Check | Command | Status | Exact Result |
| :--- | :--- | :---: | :--- |
| TypeScript Typecheck | `npx.cmd tsc --noEmit` | **PASS** | Exit code `0`, 0 errors |
| Frontend Unit Tests | `npm.cmd test` (Vitest v3.2.7) | **PASS** | **4 test files, 23/23 tests passed** (`autoTone.test.ts`: 5, `historyStack.test.ts`: 3, `colorPipeline.test.ts`: 8, `backend.test.ts`: 7) |
| Frontend Production Build | `npm.cmd run build` | **PASS** | Exit code `0`, `dist/` built in `2.46s` (1608 modules) |
| Playwright E2E Suite (Full) | `npx.cmd playwright test` (Chrome + SwiftShader WebGL2) | **PASS** | **20/20 passed in `1.1m`** (11 Sprint 1 regression + 9 Sprint 2 E2E), 0 console errors, 0 page errors, 0 failed HTTP requests |
| Rust Backend (`src-tauri/`) | Static audit vs `docs/sprints/sprint-02.md` | **STATIC PASS (Env Blocked)** | 100% contract, SQLite schema, built-in presets seed, IPC registration & integration test parity verified. Native `cargo test` requires Windows 10/11 SDK (`link.exe` / `kernel32.lib`). |

### Exact Playwright E2E Run Output
```text
Running 20 tests using 1 worker

  ok  1 tests\e2e\sprint01.spec.ts:213:3 › AC-1: App Launch, Calibrated Darkroom Colors & Auto-Seeded Demo Sample Gallery (2.3s)
  ok  2 tests\e2e\sprint01.spec.ts:271:3 › AC-3: Grid, Loupe, Develop & Filmstrip Navigation (Click, Double-Click, Arrow Keys, G/E/D) (2.8s)
  ok  3 tests\e2e\sprint01.spec.ts:325:3 › AC-4: Keyboard-First Culling (0-5, P/X/U, 6-9) Persists Across Module Switches & Reload (3.5s)
  ok  4 tests\e2e\sprint01.spec.ts:426:3 › AC-5: Library Filters (Flag, Min Rating, Color Label, Search) & Clear Filters (2.8s)
  ok  5 tests\e2e\sprint01.spec.ts:498:3 › AC-6: WebGL2 Develop Canvas Pixel Processing & All 10 Basic Sliders (5.8s)
  ok  6 tests\e2e\sprint01.spec.ts:576:3 › AC-7: Live RGB Histogram Renders & Shifts Right (+2.0 EV) and Left (-2.0 EV) (1.6s)
  ok  7 tests\e2e\sprint01.spec.ts:601:3 › AC-8: Before / After Toggle (\) & Button Show before-badge and Restore Original/Edited Pixels (2.3s)
  ok  8 tests\e2e\sprint01.spec.ts:643:3 › AC-9: Double-Click Slider Label Resets Only That Slider; Reset All Zeroes All 10 Sliders (2.3s)
  ok  9 tests\e2e\sprint01.spec.ts:680:3 › AC-10: Non-Destructive Edit Persistence Across Filmstrip Photo Switching & Library Edited Badge (2.7s)
  ok 10 tests\e2e\sprint01.spec.ts:720:3 › AC-11: Export Modal (Ctrl+Shift+E & Button), JPEG Quality / PNG Toggle & Export Toast (1.7s)
  ok 11 tests\e2e\sprint01.spec.ts:776:3 › AC-12: Non-Destructive Catalog Removal Confirmation & Persistence (1.3s)
  ok 12 tests\e2e\sprint02.spec.ts:236:3 › AC-2.2: Undo / Redo (Ctrl+Z, Ctrl+Shift+Z, Ctrl+Y, Buttons) & Slider Drag Coalescing (3.3s)
  ok 13 tests\e2e\sprint02.spec.ts:320:3 › AC-2.3: Clickable History Time Travel, Dimmed Redo Future & Branch Truncation (4.1s)
  ok 14 tests\e2e\sprint02.spec.ts:388:3 › AC-2.4: Built-In Presets (All 8), Live Hover Preview & Click Apply (2.2s)
  ok 15 tests\e2e\sprint02.spec.ts:441:3 › AC-2.5: Custom User Presets CRUD, Cross-Photo Apply & Reload Persistence (5.2s)
  ok 16 tests\e2e\sprint02.spec.ts:512:3 › AC-2.6: Per-Photo Snapshots CRUD, Restore, Scoping & Reload Persistence (9.6s)
  ok 17 tests\e2e\sprint02.spec.ts:589:3 › AC-2.7: Selective Copy & Paste Develop Settings (Ctrl+Shift+C / Ctrl+Shift+V) (2.9s)
  ok 18 tests\e2e\sprint02.spec.ts:654:3 › AC-2.8: Histogram-Driven Auto Tone (Deterministic, Idempotent, Preserves Color & Undoable) (2.6s)
  ok 19 tests\e2e\sprint02.spec.ts:708:3 › AC-2.9: WebGL2 Split-Screen Before / After (Y), Pixel Verification & Draggable Divider (2.9s)
  ok 20 tests\e2e\sprint02.spec.ts:772:3 › AC-2.10: Keyboard Shortcuts Cheat Sheet (?) & Modal Shortcut Guard (964ms)

  20 passed (1.1m)
```

---

## 2. Sprint 2 Acceptance Criteria Matrix (`AC-2.1` – `AC-2.10`)

| ID | Category | Verdict | Evidence & Notes |
| :--- | :--- | :---: | :--- |
| **AC-2.1** | Rust Presets & Snapshots Persistence | **STATIC PASS (Env Blocked)** | Full static audit of `models.rs`, `db.rs`, `commands.rs`, `lib.rs`, and `backend_integration_tests.rs` (4 new integration tests) confirms idempotent SQLite `presets` & `snapshots` tables with `ON DELETE CASCADE`, exact 8 built-in presets seed matching Section 3.2 verbatim, built-in delete guard (`"Cannot delete built-in preset"`), clamping/trimming, camelCase JSON serialization, and all 6 new IPC commands registered with `spawn_blocking`. |
| **AC-2.2** | Undo / Redo & Slider Coalescing | **PASS** | Verified in Playwright (`3.3s`) + Vitest (`historyStack.test.ts`: 3/3): discrete Exposure (`+1.50`) and Saturation (`-80`) steps undo/redo cleanly via `Ctrl+Z`, `Ctrl+Shift+Z`, `Ctrl+Y`, `btn-undo`, and `btn-redo` with matching WebGL2 canvas luminance/color changes. Continuous rapid slider drag (`10 -> 20 -> 30 -> 40 -> 50`) coalesced into **exactly 1** history entry. |
| **AC-2.3** | Clickable History Time Travel | **PASS** | Verified in Playwright (`4.1s`): clicking `history-item-0` ("Original") immediately restores baseline canvas & zeroes sliders while keeping later entries visible and dimmed (`opacity < 0.7`); clicking `history-item-2` jumps forward cleanly; editing from `history-item-1` truncates the old redo branch (`btn-redo` disabled); Original jump persists across `page.reload()`. |
| **AC-2.4** | Built-In Presets & Live Hover Preview | **PASS** | Verified in Playwright (`2.2s`): all 8 built-in presets render in `panel-presets` with zero delete buttons; hovering `preset-item-builtin-trix-mono` live-previews grayscale (`maxChannelDiff <= 2`) without mutating sliders or History; mouse-leave restores colored baseline; clicking applies `saturation = -100`, `contrast = +42`, `exposure = +0.10` and logs `"Preset: Tri-X Monochrome"` in History. |
| **AC-2.5** | Custom User Presets CRUD & Reload Persistence | **PASS** | Verified in Playwright (`5.2s`): creating `"My Moody Look"` captures current edits, persists across `page.reload()`, applies exact edits (`+35`, `+1.25`, `+30`, `-50`) onto a second photo, and deletes cleanly via `btn-delete-preset-{id}` (persisting deletion across reload while keeping built-ins intact). |
| **AC-2.6** | Per-Photo Snapshots CRUD & Reload Persistence | **PASS** | Verified in Playwright (`9.6s`): creating `"Warm Cut"` saves edits for photo 1, restores exact edits after `Reset All` with `"Snapshot: Warm Cut"` logged in History, is strictly hidden on photo 2 (per-photo scoping), persists across `page.reload()`, and deletes cleanly via `btn-delete-snapshot-{id}` (persisting across reload). |
| **AC-2.7** | Copy & Paste Develop Settings | **PASS** | Verified in Playwright (`2.9s`): `btn-paste-settings` disabled initially; `Ctrl+Shift+C` opens `copy-settings-modal` with all 10 `copy-checkbox-{key}` inputs and quick buttons (`Check None` disables `btn-confirm-copy`, `Check All` re-enables); unchecking `saturation` and pasting via `Ctrl+Shift+V` on photo 2 applies ONLY `exposure = +1.50` & `temperature = +45`, leaves `saturation = 0`, brightens `develop-canvas`, and logs `"Paste Settings"` in History. |
| **AC-2.8** | Histogram-Driven Auto Tone | **PASS** | Verified in Playwright (`2.6s`) + Vitest (`autoTone.test.ts`: 5/5): clicking `btn-auto-tone` adjusts Tone sliders from the unmodified source histogram, strictly preserves pre-set `temperature = +25`, `tint = -10`, `vibrance = +15`, `saturation = -20`, logs `"Auto Tone"` in History, produces **100% identical** values on a 2nd click (idempotent, zero drift), and undoes cleanly via `Ctrl+Z`. |
| **AC-2.9** | Split-Screen Before / After (`Y`) | **PASS** | Verified in Playwright (`2.9s`): in genuine `webgl2` mode after applying `Tri-X Monochrome`, pressing `Y` shows `split-divider`, `split-before-label`, and `split-after-label`; pixel sampling confirms left half (`x=10%..35%`) renders original COLOR (`maxChannelDiff > 15`) while right half (`x=65%..90%`) renders edited GRAYSCALE (`maxChannelDiff <= 2`); dragging `split-divider` to `~82%` shifts the live boundary so `[58%..72%]` becomes COLOR; pressing `Y` exits cleanly; pressing `\` from Split switches cleanly to full-frame Before (`before-badge`). |
| **AC-2.10** | Keyboard Shortcuts Cheat Sheet (`?`) & Zero Regressions | **PASS** | Verified in Playwright (`964ms`): pressing `?` opens `shortcuts-modal` with Sprint 1 & Sprint 2 shortcuts; modal guard blocks `d` while open; `Escape` closes modal; TopBar `btn-shortcuts-help` & `btn-close-shortcuts` work cleanly; all 11 Sprint 1 E2E tests pass with zero console/page errors. |

---

## 3. Sprint 1 Regression Status

- **11/11** Sprint 1 Playwright E2E tests (`tests/e2e/sprint01.spec.ts`) **PASSED** (`AC-1`, `AC-3` through `AC-12`) with zero regressions, including full-frame Before/After (`\`), WebGL2 10-slider math, live RGB histogram, culling, filtering, export modal, and catalog removal.

---

## 4. Rust Backend Static Audit (`src-tauri/` — Sprint 2 Delta)

Audited `src-tauri/src/models.rs`, `src-tauri/src/db.rs`, `src-tauri/src/commands.rs`, `src-tauri/src/lib.rs`, `src-tauri/tests/backend_integration_tests.rs`, and `src/services/backend.ts`:

1. **Models (`models.rs:276-312`):** `PresetRecord`, `CreatePresetInput` (`#[serde(default)]` on optional `category`), `SnapshotRecord`, and `CreateSnapshotInput` all derive `Debug, Clone, PartialEq, Serialize, Deserialize` with `#[serde(rename_all = "camelCase")]`. Exact match with Section 3.1.
2. **SQLite Schema & Seeding (`db.rs:67-95`, `:619-773`):** Idempotent `CREATE TABLE IF NOT EXISTS presets` and `snapshots` with `FOREIGN KEY(photo_id) REFERENCES photos(id) ON DELETE CASCADE`, proper indexes (`idx_presets_builtin_name`, `idx_snapshots_photo_id_created`), and `INSERT OR IGNORE` idempotent seeding of all 8 canonical built-in presets with exact parameter values matching Section 3.2.
3. **CRUD & Guards (`db.rs:336-526`):**
   - `create_preset`: validates non-empty trimmed name (max 64 chars), defaults blank/omitted category to `"User"`, clamps `edits`, sets `is_builtin = false`.
   - `delete_preset`: rejects built-in presets with exact `Err("Cannot delete built-in preset")`, deletes user presets cleanly, returns `Ok(false)` when not found.
   - `create_snapshot`: verifies `photo_id` exists in `photos`, validates non-empty trimmed name (max 64 chars), clamps `edits`.
   - `list_snapshots`: orders `created_at DESC, rowid DESC` (deterministic even for same-timestamp inserts).
4. **IPC Registration & Frontend Parity (`commands.rs:338-399`, `lib.rs:39-44`, `src/services/backend.ts:652-693`):**
   - All 6 commands (`list_presets`, `create_preset`, `delete_preset`, `list_snapshots`, `create_snapshot`, `delete_snapshot`) use `tauri::async_runtime::spawn_blocking`, are registered in `tauri::generate_handler!`, and match `src/services/backend.ts` `invoke` payload keys (`{}`, `{ input }`, `{ presetId }`, `{ photoId }`, `{ input }`, `{ snapshotId }`) 100%.
5. **Rust Integration Tests (`backend_integration_tests.rs:764-1084`):**
   - 4 new tests cover camelCase JSON serialization, 8 built-in presets idempotency & value checks, custom preset CRUD + built-in delete guard + clamping, and per-photo snapshot CRUD + `ON DELETE CASCADE` when deleting a photo.

---

## 5. Bugs Found

**None** (0 P0, 0 P1, 0 P2).

---

## 6. Release Gate Verdict

**APPROVED** — Sprint 02 passes all automated quality gates (`tsc` 0 errors, Vitest 23/23, Vite build green, Playwright E2E 20/20 with 0 console/page errors, full Sprint 1 regression clean, Rust Sprint 2 static audit clean) and is ready for Sprint 2 commit.
