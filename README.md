# FitsGL

**Interactive FITS mosaics in the browser, rendered from the data itself and hosted as plain static files.**

[![CI](https://github.com/hollisakins/fitsgl/actions/workflows/ci.yml/badge.svg)](https://github.com/hollisakins/fitsgl/actions/workflows/ci.yml)
[![PyPI](https://img.shields.io/pypi/v/fitsgl)](https://pypi.org/project/fitsgl/)
[![npm](https://img.shields.io/npm/v/@fitsgl/core)](https://www.npmjs.com/package/@fitsgl/core)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

### ▶ Live demo: **[fitsgl.vercel.app](https://fitsgl.vercel.app)**

[![FitsGL showing a JWST/NIRCam RGB composite of the Extended Groth Strip](docs/img/viewer-egs.jpg)](https://fitsgl.vercel.app)

<sub>The live demo: a 21-filter JWST/NIRCam mosaic of the Extended Groth Strip, 30,000 × 51,899 pixels per filter at 30 mas, shown as a trilogy RGB composite of six broadband filters.
All 10.6 GB sit in a Cloudflare R2 bucket as static files, with no server behind the viewer.</sub>

## Why FitsGL?

Modern imaging surveys produce mosaics with billions of pixels, in a dozen or more filters.
Sharing them is harder than it should be.
The usual way to put one on the web is a pre-computed PNG, or a pyramid of them, with the stretch and colors baked in.
Want to bring out faint structure with a different stretch, check a pixel value, or swap the filter in the red channel?
Make the images again.
<!-- caveat: a reader may know of HiPS/Aladin-style FITS tiling; we don't compare against it here -->

**FitsGL puts the FITS data itself in the browser.**
The `fitsgl` Python package turns your mosaics into multi-resolution pyramids of compressed FITS tiles, and the viewer streams just the tiles in view and renders them on the GPU.
With FitsGL, you can:

1. **Render the actual data.**
   What's on screen is your mosaic's pixel values, and the readout under the cursor gives the value, the pixel position, and RA/Dec.
   <!-- caveat: tiles are quantized (RICE_1, q=8, dithered), ~0.03% photometric fidelity, not lossless -->
   <!-- hedged: What's on screen is your mosaic's pixel values, quantized to ~0.03%, and the readout ... -->
2. **Stretch it on the fly.**
   Scales, limits, colormaps, and multi-filter RGB composites all update on the GPU, so changing the display costs no new downloads.
3. **Make cutouts automatically.**
   The tiles are standard fpacked FITS, so a server can cut a stamp at any position straight from the published pyramid: `plan_cutout` picks the resolution level and the tiles that cover the region, and astropy reads them directly.
   <!-- caveat: fitsgl plans the cutout and addresses the bytes; the decode and stamp/thumbnail step is a few lines of astropy the consumer writes -->
4. **Host it anywhere, with no server.**
   A build is a folder of static files.
   Any host that honors HTTP range requests will do: an S3 or R2 bucket, nginx, or your laptop running `fitsgl serve`.

**The demo above opens a 10.6 GB mosaic after downloading under 2 MB.**
That 10.6 GB is every resolution level for all 21 filters, ~12× smaller than the full-resolution mosaics themselves (131 GB as uncompressed float32).
Zooming in fetches only the tiles in view, at the resolution on screen, and the browser keeps them in a local cache for the next visit.
<!-- caveat: measured for the default (fully zoomed-out) view in headless Chromium at 1400x850; zooming in fetches more -->
<!-- caveat: 131 GB = 21 x 30000 x 51899 x 4 bytes, science arrays only; originals with ERR/WHT extensions are larger, and losslessly compressed originals are smaller. -->
<!-- hedged: That 10.6 GB is every resolution level for all 21 filters; the full-resolution science images alone are 131 GB as uncompressed float32. -->

**Isn't the pyramid lossy?**
Yes, deliberately.
Each level is quantized (`RICE_1`, `quantize_level=8`, `SUBTRACTIVE_DITHER_2`), which keeps the files small while staying faithful to ~0.03% in photometry.
That's the right trade for a display product; for measurements, ship the raw, lossless mosaic alongside it.

**Do I need to know web development?**
No.
`pip install fitsgl` ships the viewer prebuilt, so going from FITS files to a published site takes a handful of commands and no Node.
If you do have a web app, the same engine is on npm as `@fitsgl/core`, with a drop-in React component.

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
Large levels are split into supertiles to stay under the ~512 MB object cap on Cloudflare R2, and mosaics that arrive pre-tiled on a shared WCS grid are ingested as they are.
The build writes the pyramids, a `fitsgl.json` describing the bands and default view, and a copy of the viewer into one folder.

`@fitsgl/core` ([`fitsgl-core/`](fitsgl-core)) is the browser engine.
For the current view, it works out which tiles are visible and fetches just those byte ranges from the `.fits.fz` files with HTTP `Range` requests.
A pool of web workers decodes them, and the GPU applies the stretch, colormap, and RGB compositing.
Decoded tiles stay in memory, and the compressed bytes go into the browser's IndexedDB.
We test the decoders against astropy-generated fixtures: RICE and GZIP round-trips are bit-exact.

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
