# fitsgl

Turn FITS mosaics into a self-contained, browser-native viewer you can host
anywhere.

`fitsgl` builds a multi-resolution tile pyramid of fpacked `.fits.fz` files from
your mosaics, writes a WebGL2 viewer (`index.html` + assets) alongside it, and can
optionally push the whole site to Cloudflare R2 behind a CDN. The browser fetches
only the tiles it needs over HTTP range requests and decodes them client-side.
No tile server, no backend.

**Live demo:** [fitsgl.vercel.app](https://fitsgl.vercel.app), a 21-filter JWST/NIRCam
mosaic of the Extended Groth Strip served as static files.

## Install

```bash
pip install fitsgl             # build, serve, verify
pip install "fitsgl[deploy]"   # also `fitsgl deploy` to Cloudflare R2 (pulls in boto3)
```

Requires Python 3.10+. The viewer bundle ships inside the package, so you don't
need Node to build a site.

## Quickstart

The fastest way to see something is a synthetic dataset, built and served:

```bash
fitsgl demo --serve
# open the printed http://localhost:8000/ URL
```

To go from real FITS mosaics to a published viewer:

```bash
fitsgl init                 # scan the cwd, scaffold a fitsgl.toml
$EDITOR fitsgl.toml         # review bands, set the default view, add a catalog
fitsgl build                # -> dist/<name>/  (data + viewer)
fitsgl serve dist/<name>    # preview locally with HTTP Range support
fitsgl deploy               # push to Cloudflare R2 + purge the CDN edge
```

## What you get

- Per-band tile pyramids: by default `RICE_1`, `quantize_level=8`,
  `SUBTRACTIVE_DITHER_2`, a lossy display product (photometry-faithful to ~0.03%).
  Set `[build].lossless = true` for bit-exact `GZIP_2` tiles instead, at several
  times the size.
- Large mosaics are split into supertiles to stay under object-size caps, and
  pre-tiled mosaics that share a WCS grid are ingested directly.
- Optional catalog overlays (`catalog.csv`).
- Multi-field workspaces (`fitsgl.workspace.toml`) with a generated landing page.
- A read-side API for server-side cutouts from published pyramids.

Input WCS must be ICRS + TAN. SIP/TPV distortions are rejected, and no
reprojection is done.

## Documentation

- [Producer CLI guide](https://github.com/hollisakins/fitsgl/blob/main/docs/cli.md)
- [Server-side reads and cutouts](https://github.com/hollisakins/fitsgl/blob/main/docs/server-reads.md)
- [Cloudflare R2 hosting setup](https://github.com/hollisakins/fitsgl/blob/main/docs/r2-setup.md)
- [Embedding the viewer with `@fitsgl/core`](https://github.com/hollisakins/fitsgl/blob/main/docs/core-integration.md)

## License

MIT
