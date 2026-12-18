# FitsGL

FitsGL is a browser-native renderer for large FITS mosaics.
A Python pipeline (`fitsgl`) converts your mosaics into multi-resolution pyramids of fpacked FITS tiles, and a WebGL2 engine (`@fitsgl/core`) streams those tiles over HTTP range requests, decodes them in the browser, and renders them on the GPU.
The output is a self-contained static site, which can be hosted on any object store or web server, with no tile server or backend.

[![CI](https://github.com/hollisakins/fitsgl/actions/workflows/ci.yml/badge.svg)](https://github.com/hollisakins/fitsgl/actions/workflows/ci.yml)
[![PyPI](https://img.shields.io/pypi/v/fitsgl)](https://pypi.org/project/fitsgl/)
[![npm](https://img.shields.io/npm/v/@fitsgl/core)](https://www.npmjs.com/package/@fitsgl/core)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

### ▶ Live demo: **[fitsgl.vercel.app](https://fitsgl.vercel.app)**

[![FitsGL showing a JWST/NIRCam RGB composite of the Extended Groth Strip](docs/img/viewer-egs.jpg)](https://fitsgl.vercel.app)

## Why FitsGL?

Large mosaics are usually shared on the web as pre-computed PNG or JPEG images, or pyramids of them, with the stretch and color scheme fixed at build time.
FitsGL serves the FITS data itself, so you can:
<!-- caveat: a reader may know of HiPS/Aladin-style FITS tiling; we don't compare against it here -->

1. **Render the actual data,** with pixel values, positions, and RA/Dec under the cursor.
   <!-- caveat: by default the tiles are quantized (RICE_1, q=8, dithered), ~0.03% photometric fidelity; lossless is opt-in -->
2. **Stretch it on the fly.**
   Scales, limits, colormaps, and multi-filter RGB composites are computed on the GPU, with no new downloads.
3. **Make cutouts automatically.**
   The tiles are standard fpacked FITS: `plan_cutout` selects the pyramid level and covering tiles for any position and size, and astropy reads them directly.
   <!-- caveat: fitsgl plans the cutout and addresses the bytes; the decode and stamp/thumbnail step is a few lines of astropy the consumer writes -->
4. **Host it anywhere.**
   Any static host that supports HTTP range requests works: S3, R2, nginx, or `fitsgl serve` locally.

**The demo above opens a 10.6 GB, 21-filter JWST/NIRCam mosaic after downloading under 2 MB.**
That 10.6 GB includes every resolution level and is ~12× smaller than the full-resolution mosaics themselves (131 GB as uncompressed float32).
Zooming in fetches only the tiles in view, at the resolution on screen, and the browser caches them for the next visit.
<!-- caveat: measured for the default (fully zoomed-out) view in headless Chromium at 1400x850; zooming in fetches more -->
<!-- caveat: 131 GB = 21 x 30000 x 51899 x 4 bytes, science arrays only; originals with ERR/WHT extensions are larger, and losslessly compressed originals are smaller. -->
<!-- hedged: That 10.6 GB is every resolution level for all 21 filters; the full-resolution science images alone are 131 GB as uncompressed float32. -->

**Isn't the pyramid lossy?**
By default, yes.
Each level is quantized (`RICE_1`, `quantize_level=8`, `SUBTRACTIVE_DITHER_2`), which keeps the files small and is faithful to ~0.03% in photometry.
That's a trade-off, and it's configurable: `[build].lossless = true` writes bit-exact `GZIP_2` tiles instead, at roughly 4× the size.
<!-- caveat: 3.7x measured on a synthetic 4096x4096 noise-dominated mosaic, not on real data -->
<!-- hedged: ..., at several times the size. -->

**Do I need a web stack?**
No.
The viewer ships prebuilt inside the Python package, so building and publishing a site needs no Node.
To embed the viewer in an existing web app, the same engine is on npm as `@fitsgl/core`, with a drop-in React component.

**What else is in the viewer?**
Go-to-coordinate with a pinned crosshair, a ruler for separations and position angles, an RA/Dec graticule, north-up, the FITS header, PNG export, and links that share the exact view.
It overlays catalogs from a CSV, composites bands on nested pixel scales (e.g., MIRI at 60 mas under NIRCam at 30 mas) without resampling, and can publish several fields behind one landing page.

## How it works

```
 FITS mosaics ──► fitsgl build ──► static site ──► any host with HTTP Range ──► browser
 (one per band)   (Python)         • per-band tile pyramids   (R2, S3, nginx,      • range-fetch tiles
                                     (.fits.fz + manifest)     `fitsgl serve`)     • RICE/GZIP decode in workers
                                   • fitsgl.json (config)                           • WebGL2 stretch/colormap/RGB
                                   • viewer (index.html)
```

`fitsgl` ([`fitsgl-py/`](fitsgl-py)) builds one pyramid per band.
Each level halves the resolution and is a standard fpacked FITS file (`.fits.fz`), `RICE_1`-compressed in small tiles, with its own WCS.
Large levels are split into supertiles to stay under the ~512 MB object cap on Cloudflare R2.
If a band's mosaic is already split into several files on a common WCS grid, you can pass them all in, and FitsGL combines them as they are.
The build writes the pyramids, a `fitsgl.json` describing the bands and default view, and a copy of the viewer into one folder.

`@fitsgl/core` ([`fitsgl-core/`](fitsgl-core)) is the browser engine.
For the current view, it works out which tiles are visible and fetches just those byte ranges from the `.fits.fz` files with HTTP `Range` requests.
A pool of web workers decodes them, and the GPU applies the stretch, colormap, and RGB compositing.
Decoded tiles stay in memory, and the compressed bytes go into the browser's IndexedDB.

## Quickstart: publish your own mosaics

Install the producer CLI (Python 3.10+).
The viewer comes prebuilt inside the package, so you don't need Node.
Your mosaics need an ICRS + TAN WCS (SIP/TPV distortions are rejected), and bands are composited only on identical or nested grids, since FitsGL never reprojects or drizzles.

```bash
pip install fitsgl
```

To check everything works, build and serve a synthetic dataset first:

```bash
fitsgl demo --serve        # builds dist/demo/, then open the printed http://localhost:8000/
```

Then, for your own mosaics:

```bash
fitsgl init                 # scan the current directory, scaffold a fitsgl.toml
$EDITOR fitsgl.toml         # review bands, set the default view, add a catalog
fitsgl build                # -> dist/<name>/  (data + viewer)
fitsgl serve dist/<name>    # preview locally, with HTTP Range support
```

To publish, copy `dist/<name>/` to any static host that supports range requests.
For Cloudflare R2, `fitsgl deploy` does this for you: it uploads only the files that changed, then purges the CDN cache.

```bash
pip install "fitsgl[deploy]"
fitsgl deploy
fitsgl verify https://<your-domain>/<prefix>/   # check Range, MIME types, CORS, caching
```

The full CLI reference is in **[docs/cli.md](docs/cli.md)**, and the one-time R2 setup is in **[docs/r2-setup.md](docs/r2-setup.md)**.

## Embed the viewer in your own web app

If you already have a web app, you can use the engine directly instead of the bundled viewer:

```bash
npm install @fitsgl/core          # plus react + react-dom for the React components
```

```tsx
import { useEffect, useState } from 'react';
import { FitsExplorer } from '@fitsgl/core/react';
import { loadFitsglConfig, type FitsglConfig } from '@fitsgl/core';

const CONFIG_URL = 'https://<your-domain>/<prefix>/fitsgl.json';

// The same full viewer as the demo, with controls, sized by its container.
export function SkyViewer() {
  const [config, setConfig] = useState<FitsglConfig | null>(null);
  useEffect(() => { loadFitsglConfig(CONFIG_URL).then(setConfig); }, []);
  if (config === null) return <div>Loading…</div>;
  return (
    <div style={{ width: '100vw', height: '100vh' }}>
      <FitsExplorer config={config} />
    </div>
  );
}
```

`<FitsExplorer>` is the full viewer from the demo.
For your own controls, use `<FitsViewer>` (a bare React canvas) or the framework-agnostic `FitsViewer` class.
All three are covered in **[docs/core-integration.md](docs/core-integration.md)**.

## Repository layout

| Path | What it is |
| --- | --- |
| [`fitsgl-py/`](fitsgl-py) | Python pipeline and the `fitsgl` CLI (`init`, `build`, `demo`, `serve`, `verify`, `deploy`, `index`). Published to PyPI as `fitsgl`. |
| [`fitsgl-core/`](fitsgl-core) | TypeScript engine: RICE/fpack decoding, the tile pyramid and caches, the WebGL2 renderer, WCS, overlays, and React components. Published to npm as `@fitsgl/core`. |
| [`viewer/`](viewer) | The site app built on `<FitsExplorer>`. It is compiled into `fitsgl-py/src/fitsgl/_viewer/`, which `fitsgl build` copies next to every dataset. It also powers the live demo. |
| [`demo/`](demo) | A minimal Vite page that uses the vanilla (non-React) API, for end-to-end checks. |
| [`docs/`](docs) | User guides (see below). |

## Documentation

| Guide | For |
| --- | --- |
| [docs/cli.md](docs/cli.md) | Building, previewing, and deploying datasets; `fitsgl.toml` and multi-field workspaces. |
| [docs/r2-setup.md](docs/r2-setup.md) | One-time Cloudflare R2 + CDN setup for `fitsgl deploy`. |
| [docs/core-integration.md](docs/core-integration.md) | Using `@fitsgl/core` in your own web app. |
| [docs/server-reads.md](docs/server-reads.md) | Server-side cutouts from a published pyramid (Python). |
| [docs/dev-preview.md](docs/dev-preview.md) | How the live demo / Vercel preview works, and diagnosing a stalled viewer. |
| [docs/performance.md](docs/performance.md) | Builder and renderer performance notes. |

## Development

```bash
# Python pipeline
cd fitsgl-py && pip install -e ".[test]" && pytest

# TypeScript engine
cd fitsgl-core && npm install && npm run typecheck && npm test

# Viewer against live data (rebuilds as you edit fitsgl-core)
npm --prefix fitsgl-core install && npm --prefix viewer install
npm --prefix fitsgl-core run build -- --watch &
VITE_FITSGL_DATASET=https://<your-domain>/<prefix>/ npm --prefix viewer run dev
```

After **any** change to `fitsgl-core/` or `viewer/`, rebuild the viewer bundle that ships inside the Python package and commit it.
A test (`test_vendored_viewer_is_fresh`) fails until you do:

```bash
npm --prefix viewer run build-vendor
```

Every push to a branch gets a Vercel preview of the viewer, running against the same live tiles as the demo ([docs/dev-preview.md](docs/dev-preview.md)).
Release steps for both packages are in [CLAUDE.md](CLAUDE.md).

## License

[MIT](LICENSE) © 2026 Hollis Akins
