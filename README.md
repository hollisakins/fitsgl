# FitsGL

**Turn FITS mosaics into a fast, browser-native viewer you can host on any static
file server.** There is no tile server and no backend. The browser fetches only
the compressed tiles it needs over HTTP range requests, decodes them itself, and
renders them in WebGL2.

[![CI](https://github.com/hollisakins/fitsgl/actions/workflows/ci.yml/badge.svg)](https://github.com/hollisakins/fitsgl/actions/workflows/ci.yml)
[![PyPI](https://img.shields.io/pypi/v/fitsgl)](https://pypi.org/project/fitsgl/)
[![npm](https://img.shields.io/npm/v/@fitsgl/core)](https://www.npmjs.com/package/@fitsgl/core)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

### ▶ Live demo: **[fitsgl.vercel.app](https://fitsgl.vercel.app)**

[![FitsGL showing a JWST/NIRCam RGB composite of the Extended Groth Strip](docs/img/viewer-egs.jpg)](https://fitsgl.vercel.app)

<sub>The demo is a JWST/NIRCam mosaic of the Extended Groth Strip: 21 filters
(F070W–F480M) at 30 mas/pixel. By default it shows a trilogy RGB composite that
weights six broadband filters; pick any single band from the dropdown at the top.
It is served straight from Cloudflare R2 as static files.</sub>

---

## How it works

```
 FITS mosaics ──► fitsgl build ──► static site ──► any host with HTTP Range ──► browser
 (one per band)   (Python)         • per-band tile pyramids   (R2, S3, nginx,      • range-fetch tiles
                                     (.fits.fz + manifest)     `fitsgl serve`)     • RICE/GZIP decode in workers
                                   • fitsgl.json (config)                           • WebGL2 stretch/colormap/RGB
                                   • viewer (index.html)
```

1. **`fitsgl` (Python, [`fitsgl-py/`](fitsgl-py))** turns each band's mosaic into
   a multi-resolution pyramid. Each level halves the resolution, and each level
   is a standard *fpacked* FITS file (`.fits.fz`, `RICE_1`-compressed in small
   tiles). The build writes a self-contained site: the pyramids, a `fitsgl.json`
   describing the bands and default view, and a copy of the prebuilt viewer.
2. **`@fitsgl/core` (TypeScript, [`fitsgl-core/`](fitsgl-core))** is the
   browser engine. For the current view it works out which compressed tiles are
   visible, then fetches just those byte ranges. Plain HTTP `Range` requests
   reach into a large file without downloading all of it. A pool of web workers
   decodes the tiles, and the GPU applies the stretch, colormap, and RGB
   compositing, so changing the display never touches the network. Decoded and
   compressed tiles are cached in memory and in IndexedDB.

Because the output is plain static files, "deploying" means copying a folder.
`fitsgl deploy` automates that for Cloudflare R2 + CDN, but any host that honours
`Range` requests works. `fitsgl verify` checks a host for you.

## Features

- **Huge mosaics, small downloads.** Pyramids are cut into supertiles so a level
  never exceeds the ~512 MB object cap of Cloudflare R2. Pre-tiled mosaics that
  share a WCS grid are ingested as they are.
- **Multi-band display.** Single bands use scales, limit presets, an interactive
  histogram, and colormaps. Composites can be simple RGB or a *trilogy* RGB with
  per-band R/G/B weights.
- **Nested pixel scales.** Bands whose grids nest exactly (e.g. MIRI at 60 mas
  under NIRCam at 30 mas) composite together without resampling.
- **Astronomer tooling.** Live RA/Dec and pixel readout, go-to-coordinate with a
  pinned crosshair, a ruler (separation and PA), an RA/Dec graticule, north-up,
  a FITS header viewer, PNG export, and shareable view links.
- **Catalog overlays** from a CSV, with tooltips and click handlers when you
  embed the viewer.
- **Multi-field sites.** A workspace builds and deploys several fields and adds a
  landing page that lets visitors switch between them.
- **Server-side cutouts.** A small Python read API plans cutouts against a
  published pyramid and range-reads only the bytes it needs
  ([docs/server-reads.md](docs/server-reads.md)).
- **Decode correctness is tested** against astropy-generated fixtures: RICE and
  GZIP round-trips are bit-exact.

## Quickstart: publish your own mosaics

Install the producer CLI (Python 3.10+). The viewer is bundled in the package,
so you don't need Node.

```bash
pip install fitsgl
```

See it working on a synthetic dataset first:

```bash
fitsgl demo --serve        # builds dist/demo/, then open the printed http://localhost:8000/
```

Then go from real FITS files to a published site:

```bash
fitsgl init                 # scan the current directory, scaffold a fitsgl.toml
$EDITOR fitsgl.toml         # review bands, set the default view, add a catalog
fitsgl build                # -> dist/<name>/  (data + viewer)
fitsgl serve dist/<name>    # preview locally, with HTTP Range support
```

To publish, copy `dist/<name>/` to any static host that supports range requests.
Or use the built-in Cloudflare R2 deploy, which uploads only the files that
changed and then purges the CDN:

```bash
pip install "fitsgl[deploy]"
fitsgl deploy
fitsgl verify https://<your-domain>/<prefix>/   # check Range, MIME types, CORS, caching
```

Full reference: **[docs/cli.md](docs/cli.md)**. One-time hosting setup:
**[docs/r2-setup.md](docs/r2-setup.md)**.

> **What the pyramid is (and isn't).** Every level is a *display* product:
> `RICE_1` with `quantize_level=8` and `SUBTRACTIVE_DITHER_2`. That is lossy,
> though faithful to about 0.03% in photometry. Keep shipping your raw, lossless
> mosaic for science. Inputs must be ICRS + TAN WCS. SIP/TPV distortions are
> rejected, and FitsGL never reprojects or drizzles.

## Embed the viewer in your own web app

If you already have a site, use the engine directly instead of the bundled
viewer:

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

There are three ways in, from most to least batteries-included:
`<FitsExplorer>` (the full UI), `<FitsViewer>` (a bare React canvas with your own
controls), and a framework-agnostic vanilla `FitsViewer` class. See
**[docs/core-integration.md](docs/core-integration.md)**.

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

After **any** change to `fitsgl-core/` or `viewer/`, re-vendor the viewer bundle
that ships inside the Python package and commit the result. A test
(`test_vendored_viewer_is_fresh`) fails until you do:

```bash
npm --prefix viewer run build-vendor
```

Every push to a branch gets a Vercel preview of the viewer, running against the
same live tiles as the demo. [docs/dev-preview.md](docs/dev-preview.md) explains
the setup. Release steps for both packages are in [CLAUDE.md](CLAUDE.md).

## License

[MIT](LICENSE) © 2026 Hollis Akins
