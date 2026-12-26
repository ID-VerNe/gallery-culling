[中文版本](README_zh-CN.md)

# Gallery Culling — Native High-Speed Photo Selector (Tauri 2.0)

A high-performance Windows desktop photo culling and selection application built with **Tauri 2.0 + Rust + React 19 + TypeScript**. Tailored for photographers and digital asset managers to load thousands of high-resolution photos in milliseconds, pair JPGs with camera RAW files, rate 1–5 stars, flag Pick/Reject, apply 5 color labels, inspect RGB histograms and clipping warnings, compare shots side-by-side with synchronized pan & zoom, adjust tone non-destructively, and seamlessly interoperate with Adobe Lightroom / Capture One XMP sidecars and `.lrcat` catalogs.

---

## Key Features

### Folder Discovery & Photo Pairing
*   **One-Click Auto-Detect & Dual-Source Folders:** Open a single folder to automatically detect JPG-only, RAW-only, or mixed folders, or manually specify separate JPG and RAW source directories.
*   **Window Drag-and-Drop & Recent Folders:** Drag and drop a folder directly onto the window to open and scan it immediately, or switch quickly between up to 10 persisted **Recent Folders** from the top bar or empty state.
*   **Recursive Subfolder Scanning:** Optional **Include Subfolders** toggle (persisted across sessions) recursively scans nested directories up to 8 levels deep while skipping hidden directories.
*   **Smart RAW + JPG Pairing:** Case-insensitive pairing across `JPG` / `JPEG` / `PNG` / `WEBP` and camera RAW formats (`ARW`, `CR2`, `CR3`, `NEF`, `DNG`, `ORF`, `RW2`, `RAF`, `PEF`, `SR2`, `SRF`, `X3F`).
*   **Upright Orientation Engine:** Automatically reads EXIF Orientation metadata and applies lossless rotation so vertical portraits always display upright.

### High-Density Grid, Filtering, Sorting & Search
*   **3 / 4 Column Virtualized Sidebar Grid:** Powered by `@tanstack/react-virtual` for smooth 60 FPS scrolling across 10,000+ photos, with multi-selection (`Ctrl/⌘ + Click`, `Shift + Click`, `Ctrl/⌘ + A`, `Shift + ↑/↓`, `Shift + A/D`).
*   **Instant In-Memory Sorting:** Sort by **Capture Time**, **Filename**, **Rating**, **Flag Status**, **Color Label**, or **Camera Model** with a persisted **Ascending / Descending** direction toggle—no rescan required.
*   **Live-Count Filters:** Filter by All, Pick, Reject, Unmarked, 3+ Stars, 5 Stars, or any of the 5 Color Labels (Red, Yellow, Green, Blue, Purple), with real-time per-bucket counts.
*   **Structured Grid Query Syntax:** Combine dropdown filters with search queries in the grid search bar (`Ctrl/⌘ + F`):
    *   `rating>=3`, `flag:pick`, `label:red`, `picked` / `rejected` / `unflagged`, `edited`
    *   `name:DSC0*`, `ext:arw`, `folder:2024`
    *   EXIF filters: `iso>=3200`, `aperture>=2.8`, `shutter<=1/500`, `focal>=85`, `camera:sony`, `lens:85mm`
    *   Prefix any condition with `-` to negate (e.g., `-flag:reject`).

### Inspection & Comparison Views
*   **Single, Split Compare (A/B) & Before/After Views:**
    *   **Split Compare (`C`):** Compare two shots side-by-side for sharpness and expressions; left-click drag pans with pixel-matched synchronization; double-click toggles between fit-to-window and 250% zoom; pin any shot as a benchmark (`Q` / `Shift+Q` / `B` / `Space`) and swap panes (`S`).
    *   **Before / After (`T`) & Hold Original (`V`):** Compare tonal adjustments or edited variants against the original frame, or hold `V` (`\` in Lightroom preset) for an instant original preview.
    *   **RAW 1:1 Detail (`Z`):** Toggle 1:1 pixel-level inspection (on-demand LUMEN RAW decode for RAW-only shots).
*   **Multi-Step Undo / Redo:** Up to 50 steps of undo (`Ctrl/⌘ + Z`) and redo (`Ctrl/⌘ + Shift + Z`) for ratings, flags, and color labels, with batch operations grouped into a single step.

### Tonal Editing, Histogram & LUMEN RAW Engine
*   **Real-Time RGB & Luminance Histogram + Clipping Overlay:** Live R/G/B and Rec. 709 luminance histogram in the tonal sidebar with independent **Shadow (blue)** and **Highlight (red)** clipping percentage badges and a toggleable viewport clipping warning overlay (`J`).
*   **Non-Destructive Tonal Panel (`E`):** Adjust Exposure, Shadows, Highlights, Temperature, Tint, and Contrast, run one-click **Auto-Tone**, optionally enable **Auto-Save** (debounced 400 ms write to `.xmp` and `.lumen`), and batch-apply tonal settings to selected photos.
*   **LUMEN RAW Engine & Luminar AI Roundtrip:** Optional integration with the `lumen-cli` engine (on-demand download with SHA-256 lock verification or custom local path) for real RAW decoding, built-in LUMEN presets, GPU/AI region masks (sky, subject, person, background, foreground, top, bottom, edges), and rating sync. Also supports **Luminar AI** roundtrip retouching and external opening in **Photoshop** (`W`).

### XMP Sync, Lightroom Import, Albums & Export
*   **Two-Way & Incremental XMP Synchronization:** Ratings, Pick/Reject flags, color labels, and tonal edits sync to standard `.xmp` sidecars. Returning focus to the window (or clicking **Read XMP**) performs an incremental mtime-screened refresh with an explicit conflict resolution dialog when external and local edits diverge.
*   **Lightroom Classic `.lrcat` Import (Read-Only):** Import ratings, flags, and color labels directly from a Lightroom Classic catalog without modifying the `.lrcat` file (skips virtual copies, safely copies `-wal`/`-shm` sidecars if Lightroom is running, overwrite disabled by default).
*   **Cross-Folder Albums (`.galleryalbum`):** Save selected or filtered photos across multiple directories into portable `.galleryalbum` JSON manifests (relative-path-first, up to 2,000 items, atomic writes, missing-file report on open).
*   **Manual Lens & Metadata Editor (`G`):** Record Lens Model, Focal Length, and Aperture for vintage/manual lenses using built-in or customizable lens presets, and batch-sync to `.xmp` sidecars (`current` / `filtered` / `all`).
*   **Batch Export (`Ctrl/⌘ + E`):**
    *   **Original Copy Mode:** Copy Picked, rated, or currently filtered RAW, JPG, and XMP sidecar files with atomic overwrite control and `.gallery-export.json` export manifest.
    *   **Rendered Export Mode:** Render toned photos via LUMEN RAW to **JPEG**, **TIFF**, or **DNG** with configurable long-edge presets (`Original`, `4096 px`, `2560 px`, `1600 px`) and JPEG quality (50–100).
    *   **JPEG Border Watermark:** Optional host-rendered EXIF border watermark for JPEG output with 4 presets (**Gallery White**, **Noir Black**, **Warm Travel**, **Sage Green**) and adjustable border height (8%–35%).

### Performance & Architecture Highlights
*   **LIFO Thumbnail Pipeline & Concurrency Control:** Frontend LIFO queue (`AbortSignal` cancels off-screen requests during fast scrolling, max 8 concurrent) paired with a backend `tokio::sync::Semaphore` (max 8 permits), embedded EXIF/RAW preview extraction, SIMD downsampling (`fast_image_resize`), and a persistent disk cache.
*   **Single-Pass Edited-Variant Indexing:** Edited variants (e.g., Luminar AI / Photoshop outputs) are indexed in a single pass during directory scan with deterministic priority ranking.
*   **SQLite-Pushed `.lrcat` Filtering:** Target folder IDs are resolved and pushed down into SQLite `IN (...)` clauses during Lightroom catalog import, avoiding full-catalog scans on large libraries.
*   **Batched XMP Refresh:** Pre-fetches XMP cursors in batch and commits refresh updates in a single SQLite transaction.
*   **Local Session Persistence & Auto-Update:** Embedded SQLite (`rusqlite`) stores folder sessions, recent folders, custom lens presets, and app settings; built-in `tauri-plugin-updater` supports signed in-app updates.

---

## Keyboard Shortcuts

Gallery Culling defaults to an ergonomic **Left-Hand Single-Handed** layout so your right hand stays on the mouse. You can switch to the **Lightroom Classic Compatible** preset in **Settings** (takes effect immediately and updates both the bottom quick-bar and the `F1` / `?` help modal).

### Default Left-Hand Layout (`left_hand`)

| Category | Key | Action |
|---|---|---|
| **Browse** | `A` / `D` | Previous / Next photo |
| | `↑` / `↓` | Jump rows in thumbnail grid |
| | `Shift + ↑/↓` or `Shift + A/D` | Extend multi-selection in grid |
| | `Ctrl/⌘ + F` | Focus grid search bar |
| | `Ctrl/⌘ + A` | Select all photos in grid |
| | `W` | Open current RAW/photo in Photoshop or default app |
| **Mark** | `1` ~ `5` | Set 1–5 star rating (press same key again to clear) |
| | `R` | Clear rating and flag |
| | `F` | Flag as Pick (Green) |
| | `X` | Flag as Reject (Red) |
| | `Shift + 1` ~ `5` | Color labels: Red / Yellow / Green / Blue / Purple (press again to clear) |
| | `Ctrl/⌘ + Z` | Undo (up to 50 steps; batch counts as 1 step) |
| | `Ctrl/⌘ + Shift + Z` | Redo |
| | `Ctrl/⌘ + E` | Open Batch Export dialog |
| **View** | `C` | Toggle Single / Split Compare view |
| | `T` | Toggle Before / After view |
| | `E` | Toggle Tonal Adjuster panel |
| | `Z` | Toggle 1:1 detail zoom |
| | `V` (hold) | Temporarily preview original image |
| | `J` | Toggle highlight / shadow clipping warning overlay |
| | `F1` | Open / close Keyboard Shortcut Help |
| | `Esc` | Close modal / tonal panel, or clear grid search |
| **Compare & Meta** | `Q` | Pin Left photo as benchmark (press again to unpin) |
| | `Shift + Q` | Pin Right photo as new benchmark |
| | `B` | Toggle benchmark (unpin if pinned, else pin Left) |
| | `Space` | Pin current photo as benchmark (press again to unpin) |
| | `S` | Swap Left and Right photos |
| | `G` | Open Manual Lens & Metadata Editor |

### Lightroom Classic Preset (`lightroom_classic`)

Enabling **Lightroom Classic Compatible** in Settings adds the following Lightroom bindings while keeping the left-hand keys active:

*   `←` / `→`: Previous / Next photo
*   `P`: Flag as Pick
*   `U` / `0`: Clear rating and flag
*   `6` ~ `9`: Color labels — Red / Yellow / Green / Blue (`Shift + 1` ~ `5` still available for all 5 including Purple)
*   `\` (hold): Temporarily preview original image
*   `/`: Focus grid search bar
*   `?`: Open / close Keyboard Shortcut Help

### Mouse Gestures
*   **Scroll Wheel:** Zoom centered on cursor
*   **Left-Click Drag:** Pan viewport (synchronized across both panes in Split Compare)
*   **Double-Click:** Toggle between fit-to-window and 250% zoom
*   **`Ctrl/⌘ + Click` / `Shift + Click`:** Multi-select or range-select in the thumbnail grid

---

## Settings Overview

Open **Settings** from the top-right gear button to configure:
*   **Shortcut Preset:** Left-Hand Single-Handed (default) or Lightroom Classic Compatible.
*   **Photoshop Executable Path:** Custom path for `W` / external open (falls back to OS default when empty).
*   **Default Thumbnail Width:** 100–600 px (default `200` px).
*   **Tone Auto-Save:** Automatically persist slider edits to `.xmp` (and `.lumen` when enabled) 400 ms after release.
*   **LUMEN RAW Engine:** Toggle engine, set/browse `lumen-cli.exe` path, run live connection probe, enable GPU/AI mask flag, and sync ratings from LUMEN RAW.
*   **About & Updates:** Check current version, manually check for updates, or restore a skipped version prompt.

---

## Tech Stack

*   **Platform:** Windows (WebView2, NSIS installer)
*   **Desktop Shell:** Tauri 2.0 (`tauri` with `protocol-asset`, `plugin-dialog`, `plugin-opener`, `plugin-process`, `plugin-updater`)
*   **Backend Core:** Rust (`image`, `tiff`, `fast_image_resize`, `ab_glyph`, `kamadak-exif`, `rusqlite`, `trash`, `rayon`, `tokio`, `sha2`, `uuid`, `reqwest`, `zip`)
*   **Frontend:** React 19, TypeScript 5.7, Vite 6, Tailwind CSS 3, `@tanstack/react-virtual`, `lucide-react`
*   **Testing:** Vitest 4 (`jsdom` + Testing Library), Cargo unit/integration tests, in-app WebView2 E2E runner
*   **Package Manager:** `npm`

---

## Development, Testing & Build

### Prerequisites
*   **Node.js** >= 18 (v20+ / v22 recommended)
*   **npm** >= 10 (bundled with Node.js v20+)
*   **Rust** >= 1.77.2 (`rustc` & `cargo`)

### Quick Start

1.  Clone the repository:
    ```bash
    git clone https://github.com/ID-VerNe/gallery-culling.git
    cd gallery-culling
    ```
2.  Install frontend dependencies:
    ```bash
    npm install
    ```
3.  Launch the Tauri development app:
    ```bash
    npm run tauri dev
    ```

### Testing & Quality Gates

All local and CI checks share a single manifest (`scripts/gates.json`):

```bash
npm run gates                 # Full gate suite: static checks + Vitest + cargo test
npm run gates:static          # Fast static checks (tsc, CSS/version/parity/fmt-baseline checks)
npm run parity                # Clean-checkout CI parity check in a temporary worktree
npm test                      # Frontend unit & component tests (Vitest)
cd src-tauri && cargo test    # Rust backend unit & integration tests
```

In-app Windows E2E scenarios (requires a desktop WebView2 session):
```bash
npm run e2e:ui                # UI contract check
npm run e2e:render            # Rendered export scenario
npm run e2e:preset            # LUMEN preset scenario
```

### Release Build

```bash
npm run tauri build
```
Compiled standalone binaries and installers are generated in `src-tauri/target/release/`.

For a signed release that also produces auto-update metadata (`updater.json`):
```bash
npm run release               # Build signed release (equivalent to: node scripts/release.mjs)
node scripts/release.mjs --publish   # Build, create GitHub Release, upload NSIS setup.exe, and update updater.json
```

---

## License

This project is licensed under the MIT License — see the [LICENSE](LICENSE) file for details.
