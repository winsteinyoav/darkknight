# DarkKnight — Product Vision & Architecture

> **A fast, hands-free on-the-fly photo pipeline for photographers and travelers who want great photos published in minutes — not hours stuck in a desktop darkroom.**

---

## 1. Vision & Positioning

Most photo apps force a false choice: heavy desktop darkroom suites built for hours of manual slider work at a desk, or throwaway mobile filter apps that crush RAW quality and lock you into subscriptions.

**DarkKnight** is built as an **automated, non-destructive photo pipeline** across **Desktop (Tauri v2 / Rust)** and **Installable Mobile PWA (React / TypeScript / WebGL2 / WASM)**. You configure your photo sources, auto-polish style, and output destination **once** (e.g., before a trip). On the road, DarkKnight pulls new RAWs automatically in the background, enhances them on the fly, lets you swipe through bursts in a few minutes — even offline — and publishes keepers silently as soon as Wi-Fi connects. A full pro-grade non-destructive editor remains one tap away when a hero shot needs precision tweaks.

### Target User
- **Traveling photographers, guides, and creators** shooting Canon `.CR3` RAWs (via `image.canon` / Google Drive) or phone photos who want daily culling, polishing, and delivery to take **minutes, not hours**.
- **Desktop & CLI power users** who want local-first ownership, zero subscriptions, 14-bit RAW/HDR fidelity, and a headless Rust automation SDK (`darkknight_lib::sdk`).

---

## 2. Core On-the-Fly Pipeline Workflow

DarkKnight centers on a clean 3-stage pipeline (**Review · Outbox · Pipeline**):

1. **Configure Once (`Pipeline`: `1. Sources → 2. Auto-Polish → 3. Destination`)**
   - Pick inputs (`image.canon` / Google Drive `.CR3`, local folders, iPhone/device photos, Google Photos Picker), default Auto-Polish look, and delivery target (Google Photos album, Local Export Folder, or native Mobile Save/Share).
   - Background sync pulls new `.CR3` files via 3 MB HTTP Range smart previews in a dedicated Web Worker (`driveSync.worker.ts`) with single-flight locking, zero-duplicate ingest, and a persistent **Processed Ledger**.
2. **Swipe & Cull Fast (`Review`)**
   - Distraction-free, 85%-viewport swipe deck with lookahead preview prefetching, `64-bit dHash` burst grouping, Left/Right stepping through every burst sibling, active-first background Auto-Polish, press-and-hold Before/After, and 1-tap Undo.
   - Tapping **Edit** opens the non-destructive WebGL2 editor on demand and returns straight to your place in the deck on **Done**.
3. **Deliver Hands-Free (`Outbox`)**
   - Swiping Right enqueues approved keepers into a durable, offline-safe Outbox.
   - Offline or metered cellular approvals hold calmly (`Waiting for Wi-Fi`) without burning battery or failing, then auto-publish with preserved EXIF date/camera metadata the moment Wi-Fi returns — automatically reclaiming heavy IndexedDB cache space after delivery.

---

## 3. Product & Engineering Principles

| Principle | Commitment |
| :--- | :--- |
| **Hands-Free First** | Ingest, deduplication, preview caching, Auto-Polish, offline queueing, Wi-Fi publishing, and cache cleanup run automatically in the background without manual babysitting. |
| **100% Non-Destructive** | Original RAW and raster files are never modified. All edits live parametrically in SQLite (Desktop) or IndexedDB/localStorage (PWA). |
| **Matte Obsidian UI (`#0a0b0e`)** | Neutral obsidian surfaces (`#0a0b0e` / `#101420`) keep visual chrome out of the way so photographs remain the sole focus on both desktop and mobile OLED screens. |
| **Cross-Platform Pixel Parity** | Dual-pass `RGBA16F` WebGL2 GPU shaders, TypeScript CPU, and `rayon`-parallel Rust pipelines share verified golden parity vectors so mobile previews match desktop HDR exports. |
| **Zero Subscription & Stateless Cloud** | Runs offline with zero vendor lock-in; optional Google Photos web publishing uses a user-owned, stateless `$0` Cloudflare Worker that stores zero tokens or images. |

---

## 4. High-Level Technical Architecture

```mermaid
flowchart LR
    subgraph Frontend["Frontend (React 18 + TypeScript + WebGL2)"]
        UI["Review Swipe Deck / Outbox / 3-Stage Pipeline / Edit"]
        Ctx["Granular Contexts (Catalog, Develop, Viewport, Ui, MediaCache)"]
        Workers["Web Workers (driveSync.worker + WASM RAW + SuperRes)"]
        WebGL["Dual-Pass RGBA16F WebGL2 Renderer"]
        Adapter["Dual-Mode Backend Adapter"]
    end

    subgraph Desktop["Tauri v2 Native Backend (Rust — src-tauri/)"]
        IPC["Tauri v2 IPC Commands"]
        Catalog["SQLite Catalog (rusqlite)"]
        ImgEngine["Rust HDR Pipeline (rawler, Ultra HDR, PQ AVIF, 16/32-bit TIFF)"]
        SDK["Headless Rust SDK (darkknight_lib::sdk)"]
    end

    subgraph MobilePWA["Installable Mobile / Web PWA"]
        SW["Offline Service Worker (public/sw.js)"]
        IDB["IndexedDB Cache + Auto-Hygiene + Processed Ledger"]
        WasmRaw["Low-RAM WASM RAW Decoder (crates/darkknight-raw-wasm)"]
        CF["Optional Stateless Cloudflare Worker Proxy (cloudflare/worker)"]
    end

    UI --> Ctx
    Ctx --> WebGL
    Ctx --> Workers
    Ctx --> Adapter
    Adapter -- "Desktop Runtime" --> IPC
    IPC --> Catalog
    IPC --> ImgEngine
    SDK --> Catalog
    Adapter -- "Mobile / Web PWA" --> IDB
    Workers --> WasmRaw
    Workers --> CF
    SW --> UI
```
