# DarkKnight — Product Vision & Architecture

> **A fast, native, 100% non-destructive desktop photo catalog and RAW/image darkroom built for photographers who refuse to rent their own photo library.**

---

## 1. Vision & Positioning

Traditional desktop photo-catalog editors established the gold standard for professional photographic workflow—fast keyboard-driven culling, non-destructive parametric editing, and structured local catalog management—but locked photographers into perpetual cloud subscriptions, bloated background daemons, and sluggish UI performance.

**DarkKnight** is a native desktop RAW photo editor and catalog manager engineered with **Tauri v2 (Rust)** and **React / TypeScript / WebGL2**. It delivers instant startup, GPU-accelerated 60fps editing, a local SQLite catalog, and intuitive darkroom keyboard muscle memory—with zero subscription, zero telemetry, and zero cloud lock-in.

### Target User
- **Enthusiast & Working Photographers** (portrait, landscape, street, documentary, event) migrating off subscription-based photo editors or looking for a serious local-first darkroom.
- Photographers managing hundreds to tens of thousands of local photos who value **speed during culling**, **color-accurate visual judgment**, and **total ownership of their files and edits**.

---

## 2. Core Photographer Workflows

DarkKnight is organized around the timeless four-stage photographic pipeline:

1. **Ingest & Organize (Library)** — Point DarkKnight at local folders on disk without forced file copying. Browse smoothly in Grid (`G`), inspect critically in Loupe (`E`), compare frames side-by-side, and organize via star ratings, flags, color labels, folders, and collections.
2. **Cull at Speed (Keyboard-First)** — Fly through a shoot with hands never leaving the keyboard: `P` (Pick), `X` (Reject), `U` (Unflag), `0–5` (Stars), Arrow keys to advance, and instant Filter Bar narrowing so only keepers reach the darkroom.
3. **Develop Non-Destructively (Develop)** — Adjust White Balance, Tone, Presence, Tone Curves, HSL/Color Grading, Crop, Detail, and Local Masks in real time on a WebGL2 canvas while reading a live RGB Histogram and toggling Before/After (`\`). Every slider move updates parametric metadata—original bytes on disk are never modified.
4. **Deliver (Export)** — Render full-resolution edited outputs (JPEG, PNG, TIFF) via the Rust native imaging pipeline with consistent color math, quality controls, resizing, and batch presets.

---

## 3. Non-Negotiable Product & Aesthetic Principles

| Principle | Commitment |
| :--- | :--- |
| **100% Non-Destructive** | Source image files are strictly read-only. All edits, ratings, flags, labels, crops, and masks live in the local SQLite catalog (and optional XMP sidecars in future sprints). Deleting from catalog never deletes source files from disk unless explicitly requested in a dedicated destructive workflow. |
| **Calibrated Neutral Darkroom Gray UI** | Human color perception shifts when surrounded by saturated chrome or pure white/black borders. DarkKnight strictly adheres to neutral darkroom grays: `#1a1a1a` (canvas/stage backdrop), `#242424` (side panels & toolbars), `#2e2e2e` (elevated surfaces, inputs, active tabs), `#3a3a3a` (hairline dividers), `#e0e0e0` (primary text), `#9a9a9a` (secondary labels). Accent color (`#4c8bf5` muted focus/active indicator) is used sparingly so the photograph is always the only colorful object on screen. |
| **Keyboard-First Muscle Memory** | Every primary action in Library and Develop has a single-key industry-standard darkroom shortcut (`G`, `D`, `E`, `P`, `X`, `U`, `0–5`, `\`, Arrow keys). Shortcuts automatically yield when typing into text inputs. |
| **Real-Time Responsiveness** | Develop slider scrubbing targets 60fps via WebGL2 fragment shaders with zero jank; thumbnail grids virtualize smoothly; metadata mutations apply optimistically and persist asynchronously. |
| **Visual Fidelity Between Preview & Export** | The WebGL2 real-time shader pipeline and the Rust CPU full-resolution export pipeline implement the exact same documented image processing math so what you grade on screen is what you export. |
| **Local-First & Zero Subscription** | Runs 100% offline. No account creation, no cloud sync required, no license checks, and an open, inspectable SQLite catalog format. |

---

## 4. High-Level Technical Architecture

```mermaid
flowchart LR
    subgraph Frontend["Frontend (React + TypeScript + Vite)"]
        UI["Library / Develop / Filmstrip / Export UI"]
        State["Zustand / Store + Optimistic State"]
        WebGL["WebGL2 Real-Time Develop Renderer & Live RGB Histogram"]
        Adapter["Backend Adapter (Dual-Mode)"]
    end

    subgraph Desktop["Tauri v2 Native Backend (Rust — src-tauri/)"]
        IPC["Tauri IPC Commands (camelCase JSON)"]
        Catalog["SQLite Catalog (rusqlite)"]
        ImgEngine["Rust Image Pipeline (decode, thumbs, previews, full-res export)"]
        FS["Local Filesystem & Disk Cache"]
    end

    subgraph BrowserFallback["Browser Fallback Mode (QA & Web Preview)"]
        MemDB["In-Memory / LocalStorage Catalog"]
        DemoGen["Procedural / Bundled Demo Sample Gallery"]
        CanvasExport["Offscreen Canvas / WebGL Export"]
    end

    UI --> State
    State --> WebGL
    State --> Adapter
    Adapter -- "Tauri Desktop Runtime" --> IPC
    IPC --> Catalog
    IPC --> ImgEngine
    ImgEngine --> FS
    Adapter -- "Browser / Playwright Runtime" --> MemDB
    MemDB --> DemoGen
    MemDB --> CanvasExport
```

### Architectural Pillars

1. **Tauri v2 Native Shell (`src-tauri/`)**
   - Manages the SQLite catalog (`photos`, `edit_settings`, and future `history`, `presets`, `collections`, `masks` tables).
   - Performs folder scanning, EXIF extraction, thumbnail generation (max 400px edge cached on disk), develop preview generation (max 2048px edge for crisp fast WebGL uploads), and full-resolution non-destructive export applying identical edit math to the original source image.
   - Exposes a clean, versioned, `#[serde(rename_all = "camelCase")]` IPC command surface.

2. **React + TypeScript + WebGL2 Frontend (`src/`)**
   - Clean separation between pure UI components, application state, WebGL2 shader engine, and backend IPC adapter.
   - WebGL2 renderer compiles a modular fragment shader pipeline (White Balance -> Exposure -> Contrast -> Highlights/Shadows/Whites/Blacks -> Vibrance/Saturation -> future Tone Curve/HSL/Vignette/Masks) and computes a real-time 256-bin RGB + Luminance histogram from the rendered frame.

3. **Dual-Mode Backend Adapter (`src/services/backend.ts`)**
   - Automatically detects whether the app is running inside Tauri (`window.__TAURI_INTERNALS__`) or a standard browser (Vite dev server / headless Playwright QA).
   - In Tauri mode, calls `invoke(...)` directly against Rust IPC commands.
   - In Browser mode, implements the exact same TypeScript interface backed by an in-memory/persistent browser store and a rich **Demo Sample Gallery** (high-contrast synthetic photographic test scenes—golden hour landscape, studio portrait tones, architectural monochrome, neon night street, macro botanical—with realistic EXIF metadata) so automated E2E QA and rapid UI iteration work without requiring OS file pickers or local disk images.
   - Even in Desktop mode, first-time users with an empty catalog can load the Demo Sample Gallery with one click to explore Develop immediately before importing their own folders.

---

## 5. Quality & Delivery Discipline

DarkKnight evolves through structured autonomous **PM -> Parallel Dev (Rust + Frontend) -> QA Automation** sprints:
- Every sprint begins with an explicit contract spec in `docs/sprints/sprint-XX.md` defining exact Rust/TS data structures, IPC command signatures, image-processing math, UX details, `data-testid` hooks, and numbered Acceptance Criteria.
- Rust Dev (`src-tauri/`) and Frontend Dev (`src/`) operate in parallel against the frozen sprint contract with strict directory ownership to prevent merge conflicts.
- QA Automation validates Rust unit/integration tests, TypeScript builds, and end-to-end Playwright user flows against every Acceptance Criterion before sprint sign-off.
