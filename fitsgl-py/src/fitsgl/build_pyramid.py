"""Main pyramid-building pipeline.

Converts a single FITS mosaic into an N+1 level pyramid of independently
fpacked FITS files (astropy ``CompImageHDU``), one file per resolution level.

By default every level is a **display-only** product: RICE_1,
``quantize_level=8``, ``SUBTRACTIVE_DITHER_2``. This is lossy but scientifically
negligible -- q=8 preserves source photometry to ~0.03% on real (noise-dominated)
data, and the dither seed is stored per level (ZDITHER0) so the browser can
reverse it.

With ``lossless=True`` every level is instead GZIP_2 with no quantization: the
tiles decode bit-exactly to the float32 pixels (the input is cast to float32 on
read, so a float64 or wide-integer input is exact only to float32). The files are
larger, so the default supertile shrinks to keep each one under the CDN
object-size cap (see :data:`DEFAULT_SUPERTILE_BLOCKS_LOSSLESS`).

Every level shares a 256x256 fpack-internal tile size. Each file is written and
then read back to verify it: a lossy file must round-trip within each fpack
tile's own quantization step (``ZSCALE``, as recorded in the file) with the NaN
mask exact, and a lossless file must round-trip bit for bit. A failed round-trip
raises rather than emitting broken output.
"""

from __future__ import annotations

import math
import os
import shutil
import tempfile
import warnings
from collections.abc import Callable, Sequence
from contextlib import nullcontext
from dataclasses import dataclass, replace
from multiprocessing import Pool
from pathlib import Path
from typing import TYPE_CHECKING, BinaryIO

import numpy as np
from astropy.io import fits
from astropy.wcs import WCS
from astropy.wcs.utils import proj_plane_pixel_scales

from .manifest import LevelInfo, Manifest, SupertileInfo, write_header, write_manifest

if TYPE_CHECKING:
    from .placed_tiles import GridFrame, PlacedTile

#: fpack-internal tile size; the unit of HTTP byte ranges the browser requests.
FPACK_TILE_SIZE = 256

#: A level is partitioned into supertiles of at most this many render-tiles per side
#: (a standalone ``.fits.fz`` each). Chosen so even worst-case (lossless-fallback,
#: ~160 KB/tile) supertiles stay under the 512 MB CDN edge-cache limit; on real
#: noise-dominated data (~47 KB/tile) files are ~100 MB. Tunable; to be locked
#: empirically against real COSMOS-Web tiles.
DEFAULT_SUPERTILE_BLOCKS = 48

#: Default supertile size for a lossless (GZIP_2) pyramid. Unquantized float32
#: noise barely compresses, so the default 48 could reach ~604 MB per file (48x48
#: tiles of 256x256 float32) and trip :data:`EDGE_CACHE_LIMIT_BYTES`. At 32 even an
#: incompressible supertile is ~268 MB, comfortably under it.
DEFAULT_SUPERTILE_BLOCKS_LOSSLESS = 32

#: Hard ceiling per emitted ``.fits.fz``: Cloudflare's max cacheable object size on
#: Free/Pro/Business plans. A supertile over this is a build error (reduce the block
#: size) rather than a silently-uncacheable file.
EDGE_CACHE_LIMIT_BYTES = 512 * 1024 * 1024

#: Lossy quantization level applied to every RICE_1 level (ignored when lossless).
#: q=8 preserves source photometry to ~0.03% on real (noise-dominated) data while
#: compressing ~5-6x; for a display product this is scientifically negligible.
DEFAULT_QUANTIZE_LEVEL = 8

#: astropy/CFITSIO quantize_method for SUBTRACTIVE_DITHER_2. Dithering removes the
#: quantization contour-banding on smooth regions; method 2 (vs 1) additionally
#: stores exact-zero pixels losslessly. The browser decoder reverses the dither
#: from the per-level ZDITHER0 seed.
SUBTRACTIVE_DITHER_2 = 2

#: dither_seed sentinel: derive a per-image seed from the data checksum. This is
#: deterministic (reproducible builds) and distinct per level/filter, as the FITS
#: tiled-compression convention recommends.
DITHER_SEED_CHECKSUM = -1

#: Basename of the transient native array every level worker memory-maps.
NATIVE_NPY_NAME = "_native.npy"

#: Require this much more free space than the array needs before staging it in
#: scratch to leave room for the ``.npy`` header and filesystem slack.
_SCRATCH_HEADROOM = 1.1


def _scratch_dir() -> Path | None:
    """Opt-in node-local scratch for the transient native pixels.

    Honours ``$FITSGL_SCRATCH`` first, then ``$TMPDIR``. Returns ``None`` when
    neither names an existing directory, which keeps the original behaviour of
    colocating the transient with the (possibly networked) output volume.
    """
    for var in ("FITSGL_SCRATCH", "TMPDIR"):
        val = os.environ.get(var)
        if val and os.path.isdir(val):
            return Path(val)
    return None


def _choose_npy_dir(
    output_dir: Path, est_bytes: int, report: Callable[[str], None]
) -> Path:
    """Pick where the transient native pixels live.

    Prefer node-local scratch (``$FITSGL_SCRATCH``/``$TMPDIR``) when it has
    comfortably more free space than the array needs. On a networked output volume
    the level workers' strided, read-only ``mmap`` of this file is the build's
    dominant I/O cost, and it is far cheaper from local disk; the file is unlinked
    at the end, so nothing extra is ever copied to the slow output volume.

    Returns a freshly-created, unique scratch subdirectory (so concurrent builds
    sharing one ``$TMPDIR`` never collide on the fixed ``_native.npy`` name); the
    caller is responsible for removing it. Returns ``output_dir`` unchanged on
    fallback.
    """
    scratch = _scratch_dir()
    if scratch is None:
        return output_dir
    try:
        if scratch.resolve() == output_dir.resolve():
            return output_dir
        free = shutil.disk_usage(scratch).free
    except OSError:
        return output_dir
    needed = int(est_bytes * _SCRATCH_HEADROOM)
    if free < needed:
        report(
            f"scratch {scratch} has only {free // (1 << 20)} MiB free for a "
            f"~{needed // (1 << 20)} MiB native array — keeping it on the output volume"
        )
        return output_dir
    try:
        staged = Path(tempfile.mkdtemp(prefix="fitsgl-native-", dir=scratch))
    except OSError:
        return output_dir
    report(f"staging native array in scratch {staged} ({free // (1 << 20)} MiB free)")
    return staged


class StopAndAsk(Exception):
    """Raised for inputs the spec says to stop and ask a human about.

    Covers multiple ambiguous image HDUs, non-2D data, and SIP/TPV distortion
    polynomials -- cases where silently guessing would risk a wrong science
    product.
    """


# --------------------------------------------------------------------------- #
# Geometry helpers
# --------------------------------------------------------------------------- #
def n_levels(shape: tuple[int, int], tile_size: int = FPACK_TILE_SIZE) -> int:
    """Number of downsampled levels N (so the pyramid has N+1 levels, z=0..N).

    N = ceil(log2(max(image_dims) / tile_size)), clamped at 0 so an image that
    already fits within a single tile produces just z=0.
    """
    maxdim = max(shape)
    if maxdim <= tile_size:
        return 0
    return int(math.ceil(math.log2(maxdim / tile_size)))


#: Target pixels per native row-strip when block-averaging a level. ``np.nanmean``
#: copies its input (``_replace_nan``), so reducing a whole multi-GB level at once
#: allocates ~2× the array — the dominant peak that OOMs a large mosaic (a single
#: COSMOS-scale level's nanmean copy is ~30 GiB, ×N parallel level workers). Reducing
#: in factor-aligned strips bounds that transient to ~this many float32 px (~256 MB)
#: per worker, regardless of mosaic size, with a bit-identical result.
_DOWNSAMPLE_STRIP_PIXELS = 64_000_000


def _write_native_rows(stream: BinaryIO, data: np.ndarray) -> None:
    """Cast to host float32 in ~8 MiB strips, including for big-endian FITS."""
    rows = max(1, (8 << 20) // (max(1, data.shape[1]) * np.dtype(np.float32).itemsize))
    for start in range(0, data.shape[0], rows):
        np.ascontiguousarray(data[start:start + rows], dtype=np.float32).tofile(stream)


def _stage_native(path: Path, data: np.ndarray) -> None:
    """Cast once for all workers. Regular writes raise on disk exhaustion."""
    with path.open("wb") as stream:
        np.lib.format.write_array_header_2_0(stream, {
            "descr": np.dtype(np.float32).str, "fortran_order": False, "shape": data.shape,
        })
        _write_native_rows(stream, data)


def _stage_tiles(
    path: Path,
    inputs: list[Path],
    placements: tuple[PlacedTile, ...],
    count: int,
    report: Callable[[str], None],
) -> None:
    """Write the input cells sequentially, without padding to the shared grid."""
    with path.open("wb") as stream:
        np.lib.format.write_array_header_2_0(stream, {
            "descr": np.dtype(np.float32).str, "fortran_order": False, "shape": (count,),
        })
        for i, (p, tile) in enumerate(zip(inputs, placements, strict=True), 1):
            # Each cell is consumed in order exactly once. Buffered reads avoid
            # mmap faults on network storage. Keep Astropy's default mapping
            # for large inputs so a single file can't exhaust memory.
            memmap = False if math.prod(tile.shape) <= 32_000_000 else None
            data, _ = _read_input(p, memmap=memmap)
            if data.shape != tile.shape:
                raise StopAndAsk(f"{p}: data shape {data.shape} != header {tile.shape}")
            _write_native_rows(stream, data)
            del data
            if i % 25 == 0 or i == len(inputs):
                report(f"staged {i}/{len(inputs)} input tiles")


def _downsample(data: np.ndarray, factor: int) -> np.ndarray:
    """Block-average by an integer factor, ignoring NaNs.

    Trims any non-divisible remainder from the end of each axis (keeping the
    corner-origin WCS valid) and reduces fully-NaN blocks to NaN — identical to
    ``block_reduce(data, factor, func=np.nanmean)``, but computed in factor-aligned
    row-strips so a multi-GB level never materializes a full-image ``np.nanmean``
    copy (the allocation that OOMs a large mosaic). Each output pixel's block lies
    wholly within one strip, so the strided result is bit-identical to reducing the
    whole array at once. The expected all-NaN-block RuntimeWarning is suppressed.
    """
    if factor == 1:
        # No copy: pass the (read-only memmap) native array straight through.
        # Nothing downstream mutates it, and avoiding a full copy matters at z=0,
        # where the array can be many GB.
        return np.asarray(data, dtype=np.float32)
    h, w = data.shape
    out_h, out_w = h // factor, w // factor  # trim the non-divisible remainder
    out = np.empty((out_h, out_w), dtype=np.float32)
    if out_h == 0 or out_w == 0:
        return out
    cols = out_w * factor  # trimmed native width
    # Output rows per strip, sized so the materialized native strip (rows*factor ×
    # cols) stays near the target pixel budget; at least one output row.
    rows_per_strip = max(1, _DOWNSAMPLE_STRIP_PIXELS // (factor * cols))
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", category=RuntimeWarning)  # all-NaN block -> NaN
        for r0 in range(0, out_h, rows_per_strip):
            r1 = min(r0 + rows_per_strip, out_h)
            strip = np.asarray(data[r0 * factor : r1 * factor, :cols], dtype=np.float32)
            blocks = strip.reshape(r1 - r0, factor, out_w, factor)
            out[r0:r1] = np.nanmean(blocks, axis=(1, 3))
    return out


def _scale_wcs(wcs: WCS, factor: int) -> WCS:
    """Scale a WCS for an image downsampled by ``factor``.

    The pixel-scale matrix (CD if present, else CDELT) is multiplied by
    ``factor``. CRPIX uses the exact block-average mapping

        CRPIX_new = CRPIX_old / factor + (factor - 1) / (2 * factor)

    rather than the naive ``CRPIX_old / factor``. The naive form leaves a
    half-pixel astrometric offset (~0.06" for a 4x downsample at 0.03"/px); the
    correction makes the center of downsampled pixel (0,0) land exactly on the
    center of the native block it averages.
    """
    w = wcs.deepcopy()
    if wcs.wcs.has_cd():
        w.wcs.cd = wcs.wcs.cd * factor
    else:
        w.wcs.cdelt = wcs.wcs.cdelt * factor
    w.wcs.crpix = wcs.wcs.crpix / factor + (factor - 1) / (2.0 * factor)
    return w


def _pixel_scale_arcsec(wcs: WCS) -> float:
    """Mean pixel scale in arcsec/pixel from the WCS."""
    scales = proj_plane_pixel_scales(wcs)  # degrees/pixel per axis
    return float(np.mean(scales) * 3600.0)


def _tile_count(shape: tuple[int, int], tile_size: int) -> list[int]:
    """[n_tiles_y, n_tiles_x] for a given image shape and tile size."""
    h, w = shape
    return [math.ceil(h / tile_size), math.ceil(w / tile_size)]


def _common_stem(paths: list[Path]) -> str:
    """A filename stem for the output: the single input's stem, or the common
    prefix of multiple tiles' stems (trailing separators trimmed)."""
    if len(paths) == 1:
        return paths[0].stem
    prefix = os.path.commonprefix([p.stem for p in paths]).rstrip("_-. ")
    return prefix or "mosaic"


def _supertile_blocks(n_tiles_x: int, n_tiles_y: int, k: int) -> list[tuple[int, int, int, int]]:
    """Partition an ``n_tiles_x × n_tiles_y`` render-tile grid into ``k×k``-tile blocks.

    Returns ``(tx0, ty0, snx, sny)`` rectangles in row-major block order — a disjoint
    cover of the whole grid; edge blocks are smaller. A grid that already fits in one
    block (both dims ≤ k) yields a single ``(0, 0, n_tiles_x, n_tiles_y)`` — the
    degenerate, un-chunked level.
    """
    blocks: list[tuple[int, int, int, int]] = []
    for ty0 in range(0, n_tiles_y, k):
        sny = min(k, n_tiles_y - ty0)
        for tx0 in range(0, n_tiles_x, k):
            snx = min(k, n_tiles_x - tx0)
            blocks.append((tx0, ty0, snx, sny))
    return blocks


# --------------------------------------------------------------------------- #
# Round-trip verification
# --------------------------------------------------------------------------- #
def estimate_noise(data: np.ndarray) -> float:
    """Robust noise estimate (MAD-scaled) over finite pixels.

    Used by the display-stats code and by tests. MAD is robust to the bright
    sources that would inflate a plain standard deviation. (It is deliberately
    *not* the round-trip tolerance: one global sigma is the wrong kind of number
    for a per-tile quantizer -- see :func:`_verify_roundtrip`.)
    """
    finite = data[np.isfinite(data)]
    if finite.size == 0:
        return 0.0
    med = np.median(finite)
    mad = np.median(np.abs(finite - med))
    return float(1.4826 * mad)


#: Per-tile round-trip tolerance, in units of that tile's quantization step
#: (``ZSCALE``). The step is the largest error quantization can legitimately
#: introduce: the encoder rounds ``(v - ZZERO)/ZSCALE`` (plus the subtractive
#: dither offset, which the decoder removes again) to the nearest integer, so a
#: correctly decoded pixel is within **half** a step of the original, plus the
#: float32 rounding of the dequantized value. One full step is 2x headroom over
#: that bound and still catches anything actually wrong -- a bad dither index,
#: a mis-scaled tile, corrupt bytes -- since those are off by many steps.
ROUNDTRIP_STEP_TOLERANCE = 1.0


def _tile_max(block: np.ndarray, tile_size: int) -> np.ndarray:
    """Reduce a 2-D block to its per-tile maximum on a ``tile_size`` grid.

    The block must start on a tile boundary; ragged bottom/right edges (partial
    tiles) are handled by zero-padding, which is a no-op for a max of
    non-negative values. Returns an ``(n_ty, n_tx)`` array.
    """
    h, w = block.shape
    n_ty, n_tx = -(-h // tile_size), -(-w // tile_size)
    if (h, w) != (n_ty * tile_size, n_tx * tile_size):
        padded = np.zeros((n_ty * tile_size, n_tx * tile_size), dtype=block.dtype)
        padded[:h, :w] = block
        block = padded
    return block.reshape(n_ty, tile_size, n_tx, tile_size).max(axis=(1, 3))


def _verify_roundtrip(
    original: np.ndarray,
    readback: np.ndarray,
    z: int,
    tile_size: int,
    zscale: np.ndarray | None,
) -> None:
    """Verify a written file reads back correctly; raise if not.

    Every level is lossy RICE_1 q=8 (display-only). The NaN mask (and any +/-inf)
    must round-trip exactly (no finite<->non-finite leakage), and every finite
    pixel must match within
    :data:`ROUNDTRIP_STEP_TOLERANCE` steps of **its own tile's** quantization step
    (``zscale``: one entry per fpack tile in the file's row-major tile order, i.e.
    the compressed bintable's ``ZSCALE`` column; ``None`` when the file carries
    no quantization column, i.e. it is lossless).

    The tolerance is per tile, not per file, because that is how the encoder
    works: astropy/CFITSIO pick the step from each ``tile_size``-square tile's own
    noise estimate. A mosaic assembled from tiles of different depth, or a tile
    holding a bright source that inflates that estimate, legitimately carries
    errors many times the *global* noise while sitting well inside its local step.
    Comparing against the step the file actually recorded needs no noise model
    and cannot false-fail on correct data (issue #29). A ``ZSCALE`` of 0 marks a
    tile astropy fell back to lossless GZIP on (all-NaN, constant, or out of
    range); its tolerance is then only float32 rounding.

    Done in tile-row-aligned blocks so a multi-GB level never materializes
    full-image temporaries.
    """
    if original.shape != readback.shape:
        raise RuntimeError(f"z={z}: round-trip shape {readback.shape} != {original.shape}")

    h, w = int(original.shape[0]), int(original.shape[1])
    n_ty, n_tx = _tile_count((h, w), tile_size)
    if zscale is None:
        zscale = np.zeros(n_ty * n_tx)
    zscale = np.asarray(zscale, dtype=np.float64).reshape(-1)
    if zscale.size != n_ty * n_tx:
        raise RuntimeError(
            f"z={z}: file has {zscale.size} ZSCALE entries for a {n_ty}x{n_tx} tile grid"
        )
    zscale = zscale.reshape(n_ty, n_tx)

    # ~8M pixels per block, rounded to whole tile rows so tiles never straddle blocks.
    tile_rows = max(1, (8_000_000 // max(1, w)) // tile_size)
    block = tile_rows * tile_size
    worst_ratio = 0.0  # max over tiles of err / tolerance
    worst = (0.0, 0.0, 0, 0)  # (err, tol, ty, tx) of that tile, for the message
    for r0 in range(0, h, block):
        o = np.asarray(original[r0 : r0 + block], dtype=np.float32)
        b = np.asarray(readback[r0 : r0 + block], dtype=np.float32)
        o_nan = np.isnan(o)
        if not np.array_equal(o_nan, np.isnan(b)):
            raise RuntimeError(f"z={z}: NaN mask changed on round-trip (NaN handling broken)")
        # Infinities must round-trip exactly too, and a finite pixel must never
        # decode as +/-inf: that is corruption, and it must be rejected HERE, before
        # the tolerance math -- an inf in ``mag`` makes ``np.spacing`` NaN, and a NaN
        # ratio compares False against everything, so it would pass silently.
        o_inf = np.isinf(o)
        if not np.array_equal(o_inf, np.isinf(b)) or not np.array_equal(o[o_inf], b[o_inf]):
            raise RuntimeError(
                f"z={z}: infinite pixels changed on round-trip "
                f"(finite<->inf leakage or sign flip; decode corrupt)"
            )
        nonfinite = o_nan | o_inf
        with np.errstate(invalid="ignore"):  # inf - inf = NaN at pixels zeroed just below
            err = np.abs(o - b)
        err[nonfinite] = 0.0
        mag = np.abs(b)
        mag[nonfinite] = 0.0
        ty0 = r0 // tile_size
        tile_err = _tile_max(err, tile_size)
        # One float32 ULP at the tile's brightest pixel covers the rounding of the
        # dequantized double into float32 (only matters when the step is tiny next
        # to the pixel value: a very bright source, or a lossless ZSCALE=0 tile).
        tile_ulp = np.spacing(_tile_max(mag, tile_size))
        tile_tol = ROUNDTRIP_STEP_TOLERANCE * zscale[ty0 : ty0 + tile_err.shape[0]] + tile_ulp
        ratio = tile_err / tile_tol
        i = int(np.argmax(ratio))
        if ratio.flat[i] > worst_ratio:
            worst_ratio = float(ratio.flat[i])
            ty, tx = divmod(i, tile_err.shape[1])
            worst = (float(tile_err[ty, tx]), float(tile_tol[ty, tx]), ty0 + ty, tx)
    if worst_ratio > 1.0:
        err, tol, ty, tx = worst
        raise RuntimeError(
            f"z={z}: lossy round-trip exceeded tolerance at fpack tile (ty={ty}, tx={tx}): "
            f"max_err={err:.6g} > {tol:.6g} "
            f"({ROUNDTRIP_STEP_TOLERANCE:g} x ZSCALE={zscale[ty, tx]:.6g} + float32 ulp)"
        )


def _verify_exact(original: np.ndarray, readback: np.ndarray, z: int) -> None:
    """Verify a lossless file reads back bit for bit; raise if not.

    The NaN mask must match, and every other pixel (finite or +/-inf) must have the
    identical float32 bit pattern. NaN payloads are not compared: a NaN is no-data
    whatever its bits. Done in row blocks so a multi-GB level never materializes
    full-image temporaries.
    """
    if original.shape != readback.shape:
        raise RuntimeError(f"z={z}: round-trip shape {readback.shape} != {original.shape}")
    h, w = int(original.shape[0]), int(original.shape[1])
    rows = max(1, 8_000_000 // max(1, w))
    for r0 in range(0, h, rows):
        o = np.ascontiguousarray(original[r0 : r0 + rows], dtype=np.float32)
        b = np.ascontiguousarray(readback[r0 : r0 + rows], dtype=np.float32)
        o_nan = np.isnan(o)
        if not np.array_equal(o_nan, np.isnan(b)):
            raise RuntimeError(f"z={z}: NaN mask changed on lossless round-trip")
        diff = (o.view(np.uint32) != b.view(np.uint32)) & ~o_nan
        if diff.any():
            y, x = np.argwhere(diff)[0]
            raise RuntimeError(
                f"z={z}: lossless round-trip is not bit-exact at pixel (y={r0 + int(y)}, "
                f"x={int(x)}): {o[y, x]!r} -> {b[y, x]!r}"
            )


# --------------------------------------------------------------------------- #
# Input reading / validation
# --------------------------------------------------------------------------- #
def _has_distortion(header: fits.Header, wcs: WCS) -> bool:
    """Detect SIP or TPV distortion polynomials in the WCS."""
    if wcs.sip is not None:
        return True
    for key in ("CTYPE1", "CTYPE2"):
        val = str(header.get(key, ""))
        if "-SIP" in val or "-TPV" in val:
            return True
    # TPV / distortion-paper coefficients.
    if wcs.cpdis1 is not None or wcs.cpdis2 is not None:
        return True
    return False


def _read_input(input_path: Path, *, memmap: bool | None = None) -> tuple[np.ndarray, fits.Header]:
    """Read and validate the input mosaic, returning (data, header).

    Raises StopAndAsk for the ambiguous cases the spec defers to a human:
    multiple image HDUs, non-2D data, or SIP/TPV distortion.
    """
    with fits.open(input_path, memmap=memmap) as hdul:
        image_hdus = [
            i
            for i, hdu in enumerate(hdul)
            if getattr(hdu, "data", None) is not None and hdu.data.ndim >= 2
        ]
        if not image_hdus:
            raise StopAndAsk(f"{input_path}: no image data found in any HDU")
        # Count genuinely-2D image HDUs to detect ambiguity.
        two_d = [i for i in image_hdus if hdul[i].data.ndim == 2]
        if len(two_d) > 1:
            raise StopAndAsk(
                f"{input_path}: multiple 2D image HDUs {two_d}; unclear which to "
                "tile -- stop and ask which HDU is the science mosaic"
            )
        idx = two_d[0] if two_d else image_hdus[0]
        data = np.asarray(hdul[idx].data)
        header = hdul[idx].header.copy()

    if data.ndim != 2:
        raise StopAndAsk(
            f"{input_path}: image HDU is {data.ndim}-D; only 2D mosaics are "
            "supported -- stop and ask how to reduce it to 2D"
        )

    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        wcs = WCS(header)
    if _has_distortion(header, wcs):
        raise StopAndAsk(
            f"{input_path}: WCS contains SIP/TPV distortion polynomials, which "
            "this pipeline does not yet rescale -- stop and ask how to handle "
            "distortion under downsampling"
        )

    # CompImageHDU works in native float; ensure a float dtype for downsampling
    # and NaN handling.
    if not np.issubdtype(data.dtype, np.floating):
        data = data.astype(np.float32)
    return data, header


# --------------------------------------------------------------------------- #
# Build jobs (module-level so they are picklable for multiprocessing)
# --------------------------------------------------------------------------- #
@dataclass
class _LevelTask:
    z: int
    factor: int
    out_dir: str  # the band's output directory; the worker names its supertile files
    stem: str  # input stem, for the supertile filenames
    tile_size: int
    quantize_level: int  # RICE_1 quantization; unused when ``lossless``
    supertile_blocks: int  # max render-tiles per side per supertile (K)
    size_budget: int  # hard per-file ceiling in bytes (EDGE_CACHE_LIMIT_BYTES)
    native_npy: str  # path to a .npy of the native array; workers mmap it (shared)
    header: fits.Header
    native_shape: tuple[int, int]
    placements: tuple[PlacedTile, ...]
    verify: bool = True
    block: tuple[int, int, int, int] | None = None  # (tx0, ty0, snx, sny) or whole level
    lossless: bool = False  # GZIP_2, unquantized, bit-exact (vs RICE_1 + dither)

    @property
    def shape(self) -> tuple[int, int]:
        h, w = self.native_shape
        return h // self.factor, w // self.factor

    def wcs(self) -> WCS:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            return _scale_wcs(WCS(self.header), self.factor)


def _placed_jobs(level: _LevelTask) -> list[_LevelTask]:
    """Index cells onto occupied supertiles, preserving input order for ties."""
    h, w = level.shape
    n_ty, n_tx = _tile_count(level.shape, level.tile_size)
    k = level.supertile_blocks
    span = k * level.tile_size * level.factor  # native pixels per supertile side
    groups: dict[tuple[int, int], list[PlacedTile]] = {}
    for tile in level.placements:
        # Only complete downsampling blocks survive the level's right/bottom trim.
        x1 = min(tile.x1, w * level.factor)
        y1 = min(tile.y1, h * level.factor)
        if tile.x0 >= x1 or tile.y0 >= y1:
            continue
        for by in range(tile.y0 // span, (y1 - 1) // span + 1):
            for bx in range(tile.x0 // span, (x1 - 1) // span + 1):
                groups.setdefault((bx * k, by * k), []).append(tile)

    jobs = []
    for (tx, ty), tiles in groups.items():
        block = tx, ty, min(k, n_tx - tx), min(k, n_ty - ty)
        jobs.append(replace(level, placements=tuple(tiles), block=block))
    return jobs


def _check_descriptor_overflow(bintable_header: fits.Header, z: int) -> None:
    """Guard against the silent 32-bit heap-offset overflow.

    astropy picks the COMPRESSED_DATA descriptor format from the *uncompressed*
    size (>4 GiB -> 64-bit 'Q', else 32-bit 'P'), but the real limit is the
    *compressed* heap fitting a 32-bit offset (<2 GiB). They diverge only when the
    compression ratio is below 2x, which RICE q=8 on real data never is -- but
    rather than trust that, refuse to emit a file whose 'P'-format heap (PCOUNT)
    has overflowed 2 GiB (numpy's offset cumsum would wrap silently, corrupting
    every tile past the 2 GiB mark).
    """
    tfields = int(bintable_header.get("TFIELDS", 0))
    tforms = [str(bintable_header.get(f"TFORM{i}", "")) for i in range(1, tfields + 1)]
    uses_p_descriptor = any("P" in tf and "Q" not in tf for tf in tforms)
    pcount = int(bintable_header.get("PCOUNT", 0))
    if uses_p_descriptor and pcount >= 2**31:
        raise RuntimeError(
            f"z={z}: compressed heap is {pcount} bytes (>2 GiB) but the file uses "
            f"32-bit 'P' heap descriptors, whose offsets would overflow silently. "
            f"astropy auto-selects 64-bit 'Q' only when the uncompressed image "
            f"exceeds 4 GiB."
        )


def _write_supertile(
    sub: np.ndarray, header: fits.Header, out_path: str, task: _LevelTask
) -> str:
    """Write one supertile ``.fits.fz``, verify it, and return its actual ZCMPTYPE.

    Same encoding as a whole level (lossy RICE_1 + SUBTRACTIVE_DITHER_2, or lossless
    GZIP_2); a supertile is just a sub-rectangle written as its own self-contained file.
    """
    if task.lossless:
        # quantize_level=0 disables quantization: GZIP_2 then stores the byte-shuffled
        # float32 pixels themselves. (RICE_1 cannot do this for floats: it would cast
        # them to integers.)
        hdu = fits.CompImageHDU(
            data=sub,
            header=header,
            compression_type="GZIP_2",
            tile_shape=(task.tile_size, task.tile_size),
            quantize_level=0,
        )
    else:
        hdu = fits.CompImageHDU(
            data=sub,
            header=header,
            compression_type="RICE_1",
            tile_shape=(task.tile_size, task.tile_size),
            quantize_level=task.quantize_level,
            quantize_method=SUBTRACTIVE_DITHER_2,
            dither_seed=DITHER_SEED_CHECKSUM,
        )
    fits.HDUList([fits.PrimaryHDU(), hdu]).writeto(out_path, overwrite=True)

    # Read the ACTUAL compression keyword so the manifest hint can never drift from
    # the file, assert the heap descriptors did not silently overflow, and pull the
    # per-tile quantization steps (ZSCALE) the round-trip check is measured against
    # (a fixed-width table column -- this does not touch the compressed heap).
    with fits.open(out_path, disable_image_compression=True) as hdul:
        bintable_header = hdul[1].header
        zcmptype = str(bintable_header["ZCMPTYPE"])
        _check_descriptor_overflow(bintable_header, task.z)
        if task.lossless and "ZSCALE" in hdul[1].columns.names:
            raise RuntimeError(f"z={task.z}: lossless file was written with quantization (ZSCALE)")
        zscale = None
        if task.verify and "ZSCALE" in hdul[1].columns.names:
            zscale = np.array(hdul[1].data["ZSCALE"], dtype=np.float64)

    # Read back and verify the round-trip before declaring it good (a second decode
    # of this supertile); skippable (verify=False) when memory is tight.
    if task.verify:
        with fits.open(out_path) as hdul:
            readback = np.asarray(hdul[1].data)
        if task.lossless:
            _verify_exact(sub, readback, task.z)
        else:
            _verify_roundtrip(sub, readback, task.z, task.tile_size, zscale)
    return zcmptype


def _build_job(task: _LevelTask) -> tuple[int, list[SupertileInfo], str]:
    """Write one placed supertile or one whole unpadded single-image level."""
    # Read-only mappings share the OS page cache. A copy-on-write mapping would
    # reserve the entire file per process under strict Linux overcommit.
    native = np.load(task.native_npy, mmap_mode="r")
    level_wcs = task.wcs()
    ts = task.tile_size
    h, w = task.shape
    n_ty, n_tx = _tile_count(task.shape, ts)
    # Filename convention depends on the full grid, even with one occupied block.
    single = max(n_tx, n_ty) <= task.supertile_blocks
    if task.block is not None:
        from .placed_tiles import placed_supertile

        blocks = [task.block]
    else:
        # This path still reduces the whole level. Do it just once.
        level = _downsample(native, task.factor)
        blocks = _supertile_blocks(n_tx, n_ty, task.supertile_blocks)

    supertiles: list[SupertileInfo] = []
    zcmptype = ""
    for (tx0, ty0, snx, sny) in blocks:
        x0, y0 = tx0 * ts, ty0 * ts
        x1, y1 = min((tx0 + snx) * ts, w), min((ty0 + sny) * ts, h)
        if task.block is not None:
            sub = placed_supertile(native, task.placements, task.factor, w, x0, y0, x1, y1)
            if sub is None:
                continue
        else:
            sub = np.ascontiguousarray(level[y0:y1, x0:x1])

        # An all-NaN supertile carries no data (a band covering only a subset of its
        # co-gridded group's footprint, or a survey's irregular corner). Drop it: it
        # is omitted from the manifest and never shipped; `resolveSupertile` returns
        # undefined for its tiles and the client falls back to a coarser level whose
        # supertile does cover the region (with NaN), which the shader renders as
        # background. `fpack_tile_count` stays the FULL grid, so tile math is unchanged.
        if bool(np.all(np.isnan(sub))):
            del sub
            continue

        if single:
            filename = f"{task.stem}_z{task.z}.fits.fz"
            sub_header = level_wcs.to_header(relax=True)
        else:
            filename = f"{task.stem}_z{task.z}_{tx0}_{ty0}.fits.fz"
            # Self-describing cutout: shift CRPIX to the crop origin so the file's own
            # WCS is correct (CRPIX is 1-based; subtract the 0-based crop origin).
            w_sub = level_wcs.deepcopy()
            w_sub.wcs.crpix = level_wcs.wcs.crpix - np.array([x0, y0], dtype=float)
            sub_header = w_sub.to_header(relax=True)

        out_path = os.path.join(task.out_dir, filename)
        zcmptype = _write_supertile(sub, sub_header, out_path, task)
        del sub

        size = os.path.getsize(out_path)
        if size > task.size_budget:
            raise RuntimeError(
                f"z={task.z}: supertile {filename} is {size} bytes, over the "
                f"{task.size_budget}-byte budget — reduce supertile_blocks "
                f"(currently {task.supertile_blocks}) so each file stays under the "
                f"CDN object-size limit."
            )
        supertiles.append(
            SupertileInfo(filename=filename, tile_origin=[tx0, ty0], tile_count=[snx, sny])
        )

    return task.z, supertiles, zcmptype


def _level_info(task: _LevelTask, supertiles: list[SupertileInfo], compression: str) -> LevelInfo:
    """Restore row-major manifest order regardless of worker completion order."""
    if not supertiles:
        raise RuntimeError(
            f"z={task.z}: level is entirely NaN (no finite data) — check the band's inputs."
        )
    supertiles.sort(key=lambda st: (st.tile_origin[1], st.tile_origin[0]))
    level_wcs = task.wcs()
    level_header = level_wcs.to_header(relax=True)
    return LevelInfo(
        z=task.z,
        filename=supertiles[0].filename,
        compression=compression,
        lossless=task.lossless,
        shape=list(task.shape),
        fpack_tile_count=_tile_count(task.shape, task.tile_size),
        pixel_scale_arcsec=_pixel_scale_arcsec(level_wcs),
        wcs={k: level_header[k] for k in level_header},
        supertiles=supertiles,
    )


def _build_levels(
    tasks: list[_LevelTask], processes: int | None, report: Callable[[str], None],
) -> list[LevelInfo]:
    """Share one process pool across levels, including independent files at the same z."""
    jobs: list[_LevelTask] = []
    remaining: list[int] = []
    for task in tasks:
        batch = _placed_jobs(task) if task.placements else [task]
        if not batch:
            raise RuntimeError(
                f"z={task.z}: level is entirely NaN (no finite data) — check the band's inputs."
            )
        remaining.append(len(batch))
        jobs.extend(batch)
    # Start broad coarse reductions and crowded blocks early. Keep the automatic
    # process cap for memory safety. An explicit -p can use the entire queue.
    jobs.sort(key=lambda job: len(job.placements), reverse=True)
    n_proc = min(len(jobs), processes or min(len(tasks), os.cpu_count() or 1))
    vnote = "" if tasks[0].verify else " · verify off"
    report(f"building {len(tasks)} levels in {len(jobs)} jobs on {n_proc} worker(s) …" + vnote)
    tiles: list[list[SupertileInfo]] = [[] for _ in tasks]
    compression = [""] * len(tasks)
    levels: list[LevelInfo] = []
    with (Pool(processes=n_proc) if n_proc > 1 else nullcontext()) as pool:
        results = (
            pool.imap_unordered(_build_job, jobs, chunksize=1)
            if pool is not None else map(_build_job, jobs)
        )
        for done, (z, written, codec) in enumerate(results, 1):
            if written:
                tiles[z].extend(written)
                compression[z] = codec
            remaining[z] -= 1
            if not remaining[z]:
                level = _level_info(tasks[z], tiles[z], compression[z])
                levels.append(level)
                report(
                    f"  z{z} done — {level.shape[0]}×{level.shape[1]} "
                    f"({len(levels)}/{len(tasks)} levels, {done}/{len(jobs)} jobs)"
                )
            elif done % 25 == 0:
                report(f"  {done}/{len(jobs)} jobs done")
    return sorted(levels, key=lambda lvl: lvl.z)


# --------------------------------------------------------------------------- #
# Orchestration
# --------------------------------------------------------------------------- #
def build_pyramid(
    input_path: str | Path | Sequence[str | Path],
    output_dir: str | Path | None = None,
    *,
    stem: str | None = None,
    tile_size: int = FPACK_TILE_SIZE,
    quantize_level: int = DEFAULT_QUANTIZE_LEVEL,
    lossless: bool = False,
    supertile_blocks: int | None = None,
    size_budget_bytes: int = EDGE_CACHE_LIMIT_BYTES,
    processes: int | None = None,
    verify: bool = True,
    grid_frame: "GridFrame | None" = None,
    on_progress: Callable[[str], None] | None = None,
) -> Manifest:
    """Build a multi-resolution fpacked pyramid from one FITS mosaic.

    Parameters
    ----------
    input_path
        Path to the source FITS mosaic, OR a list of pre-tiled FITS that share one
        pixel grid (same CTYPE/CRVAL/scale, integer-offset CRPIX). Multiple tiles are
        placed onto one virtual native grid (no resampling) before tiling; see
        ``placed_tiles.plan_placed_tiles``.
    output_dir
        Output directory. Defaults to ``<stem>_pyramid/`` beside the (first) input.
    stem
        Filename stem for the level/supertile files (``{stem}_z{z}…``). Defaults to
        the single input's stem, or the common prefix of multiple tiles' stems.
    tile_size
        fpack-internal tile size (default 256).
    quantize_level
        RICE_1 quantization level applied to every level (default 8). Ignored when
        ``lossless``.
    lossless
        Write every level as unquantized GZIP_2, which decodes bit-exactly to the
        float32 pixels, instead of lossy RICE_1. Default False.
    supertile_blocks
        Max render-tiles per side per supertile file (``K``). ``None`` (the default)
        picks 48, or 32 when ``lossless`` (:data:`DEFAULT_SUPERTILE_BLOCKS_LOSSLESS`). A level
        whose tile grid exceeds ``K`` in either dim is split into ``K×K``-tile
        supertiles so each ``.fits.fz`` stays edge-cacheable; smaller levels emit a
        single file (byte-identical to the old layout).
    size_budget_bytes
        Hard per-file ceiling (default 512 MB). A supertile over this raises rather
        than shipping a silently-uncacheable file; lower ``supertile_blocks`` if hit.
    processes
        Maximum workers. Placed inputs can run multiple supertiles per level in
        parallel. Auto caps workers at the smaller of CPU and level counts.
    verify
        Read each written level back and check the round-trip (lossy: NaN mask +
        quantization tolerance; lossless: bit for bit). Default True; set False to
        skip the second full decode per level on very large mosaics where memory is
        the constraint (the cheap heap-overflow header check still runs).
    grid_frame
        Optional shared :class:`placed_tiles.GridFrame`. When set, the input is
        placed onto that frame's reference + extent (NaN-padded if it covers only a
        subset) so this band co-grids with the others in its group; a single input
        is routed through the placement path too. ``None`` keeps each band on its own
        grid (the default).
    on_progress
        Optional callback invoked with human-readable progress lines (input read,
        levels building, each level as it completes). Defaults to silent.

    Returns
    -------
    Manifest
        The written manifest, also serialized to ``output_dir/manifest.json``.
    """
    if supertile_blocks is None:
        supertile_blocks = (
            DEFAULT_SUPERTILE_BLOCKS_LOSSLESS if lossless else DEFAULT_SUPERTILE_BLOCKS
        )
    if supertile_blocks < 1:
        raise ValueError(f"supertile_blocks must be >= 1 (got {supertile_blocks})")
    if processes is not None and processes < 1:
        raise ValueError(f"processes must be >= 1 (got {processes})")
    raw_inputs = input_path if isinstance(input_path, (list, tuple)) else [input_path]
    input_paths = [Path(p) for p in raw_inputs]
    if not input_paths:
        raise ValueError("build_pyramid: no input given")
    report = on_progress if on_progress is not None else (lambda _msg: None)

    stem = stem or _common_stem(input_paths)
    if output_dir is None:
        output_dir = input_paths[0].parent / f"{stem}_pyramid"
    output_dir = Path(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)

    # Stage the native array as a .npy that every level worker memory-maps
    # (read-only) instead of receiving a pickled copy. Under the 'spawn' start
    # method, pickling the full mosaic per level is O(levels × mosaic) of IPC +
    # peak memory and is what makes a large build thrash; the page-cache-backed
    # mmap shares ONE copy. Freed from the parent here, then unlinked when done.
    placements: tuple[PlacedTile, ...] = ()
    if len(input_paths) == 1 and grid_frame is None:
        report(f"reading {input_paths[0].name} …")
        data, header = _read_input(input_paths[0])
        native_h, native_w = int(data.shape[0]), int(data.shape[1])
        count = data.size
        source_file = input_paths[0].name
    else:
        from .placed_tiles import plan_placed_tiles

        header, (native_h, native_w), placements = plan_placed_tiles(
            input_paths, frame=grid_frame, on_progress=report
        )
        count = sum(math.prod(t.shape) for t in placements)
        n = len(input_paths)
        source_file = f"{stem} ({n} tile{'s' if n != 1 else ''})"
        report(f"staging {n} tiles ({count * 4 / 1e9:.2f} GB) for {native_h}×{native_w} grid")

    stage_dir = _choose_npy_dir(output_dir, count * np.dtype(np.float32).itemsize, report)
    if stage_dir == output_dir:
        # Keep partial writes private even when scratch is unavailable.
        stage_dir = Path(tempfile.mkdtemp(prefix="fitsgl-native-", dir=output_dir))
    native_npy = stage_dir / NATIVE_NPY_NAME
    try:
        if placements:
            _stage_tiles(native_npy, input_paths, placements, count, report)
        else:
            _stage_native(native_npy, data)
            del data
        report(f"read {native_h}×{native_w} mosaic")
        N = n_levels((native_h, native_w), tile_size)
        tasks = [
            _LevelTask(
                z=z,
                factor=2**z,
                out_dir=str(output_dir),
                stem=stem,
                tile_size=tile_size,
                quantize_level=quantize_level,
                lossless=lossless,
                supertile_blocks=supertile_blocks,
                size_budget=size_budget_bytes,
                native_npy=str(native_npy),
                native_shape=(native_h, native_w),
                placements=placements,
                header=header,
                verify=verify,
            )
            for z in range(N + 1)
        ]

        levels = _build_levels(tasks, processes, report)

        manifest = Manifest(
            source_file=source_file,
            native_shape=[native_h, native_w],
            fpack_tile_size=tile_size,
            n_levels=N,
            levels=levels,
        )
        write_manifest(output_dir / "manifest.json", manifest)
        # Sidecar: the full native-header card list, for the viewer's header panel.
        # Sits next to manifest.json so the client derives its URL by filename swap.
        write_header(output_dir / "header.json", header, source_file)
    finally:
        shutil.rmtree(stage_dir, ignore_errors=True)
    return manifest
