"""Assemble a pre-tiled input mosaic into one virtual native grid (no resampling).

Reads N overlapping input tiles that share a projection (``CTYPE``), reference
world point (``CRVAL``), and scale matrix (``CD`` or ``CDELT``+``PC``), differing
only by an **integer** pixel offset (``CRPIX``). It places them onto one virtual
global pixel grid and resolves overlaps by *nearest tile center* (the interior tile
wins, so the seam falls on the midline and a tile's noisy edge loses to its
neighbour's interior). Only input pixels are staged, back to back in a
read-only float32 array. Workers reconstruct bounded native windows on demand.
Empty space between tiles costs no disk or source reads.

WCS reprojection is explicitly out of scope (roadmap D1): tiles whose grids differ
(``CTYPE``/``CRVAL``/scale) or whose phase is sub-pixel are rejected (``StopAndAsk``).
Ensuring the producer's tiles share a grid is the producer's responsibility; this
module only refuses to silently mis-assemble mismatched input.
"""

from __future__ import annotations

import warnings
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from functools import cache
from pathlib import Path

import numpy as np
from astropy.io import fits
from astropy.wcs import WCS

from .build_pyramid import (
    StopAndAsk,
    _downsample,
    _has_distortion,
)

#: Max |fractional pixel| an inter-tile offset may have and still count as integer
#: phase. Above this, tiles are sub-pixel-shifted and would need resampling.
_PHASE_TOL = 1e-3


def _scale_matrix(wcs: WCS) -> np.ndarray:
    """The effective pixel→world linear matrix (CD, or diag(CDELT)·PC), so a tile
    using CD and one using CDELT+PC compare equal when they describe the same grid."""
    w = wcs.wcs
    if w.has_cd():
        return np.asarray(w.cd, dtype=float)
    return np.diag(np.asarray(w.cdelt, dtype=float)) @ np.asarray(w.get_pc(), dtype=float)


def _grid_signature(wcs: WCS) -> tuple:
    """Hashable signature of the WCS parts that must match across tiles: projection
    (``CTYPE``), reference world point (``CRVAL``), and scale matrix. ``CRPIX`` is
    excluded — it is the only thing allowed to differ (the per-tile offset)."""
    w = wcs.wcs
    ctype = tuple(str(c) for c in w.ctype)
    crval = tuple(round(float(v), 9) for v in w.crval)
    scale = tuple(round(float(v), 15) for v in _scale_matrix(wcs).ravel())
    return (ctype, crval, scale)


def _tile_geometry(path: Path) -> tuple[WCS, tuple[int, int], fits.Header]:
    """(wcs, (ny, nx), header) for a tile, validated (2D, distortion-free); no data load."""
    with fits.open(path) as hdul:
        idx = next((i for i, h in enumerate(hdul) if int(h.header.get("NAXIS", 0)) >= 2), None)
        if idx is None:
            raise StopAndAsk(f"{path}: no 2D image HDU found")
        header = hdul[idx].header.copy()
    if int(header.get("NAXIS", 0)) != 2:
        raise StopAndAsk(f"{path}: image HDU is {header.get('NAXIS')}-D; only 2D tiles supported")
    ny, nx = int(header["NAXIS2"]), int(header["NAXIS1"])
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        wcs = WCS(header)
    if _has_distortion(header, wcs):
        raise StopAndAsk(
            f"{path}: WCS has SIP/TPV distortion; pre-tiled assembly needs distortion-free tiles"
        )
    return wcs, (ny, nx), header


@dataclass
class GridFrame:
    """A shared global grid that several co-gridded bands assemble onto.

    Bands that share a grid ``signature`` (CTYPE/CRVAL/scale) but cover *different
    subsets* of tiles — e.g. F444W over 20 tiles, F410M over 18 of them — are
    placed onto ONE virtual grid of ``shape`` (H, W) whose reference pixel is
    ``ref_crpix``. A band that does not cover the whole frame is NaN-padded up to
    it, so every band ends with the identical native shape + WCS and the bands
    co-grid (compositable in RGB). ``signature`` is the grid each member tile must
    match; ``template_header`` is a member tile's FITS header, used to synthesize
    the frame's global WCS (only CRPIX is moved to the shared reference).
    """

    signature: tuple
    ref_crpix: tuple[float, float]
    shape: tuple[int, int]  # (H, W)
    template_header: fits.Header

    def global_header(self) -> fits.Header:
        """The frame's global WCS header: a member tile's WCS with CRPIX at the
        shared reference (CTYPE/CRVAL/scale are identical across members)."""
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            wcs = WCS(self.template_header).deepcopy()
        wcs.wcs.crpix = [self.ref_crpix[0], self.ref_crpix[1]]
        return wcs.to_header(relax=True)


def _band_footprint(
    geoms: Sequence[tuple[WCS, tuple[int, int], fits.Header]],
) -> tuple[tuple[float, float], tuple[int, int]]:
    """(ref_crpix, (H, W)) for one band's tiles, placed with ref = max CRPIX.

    Mirrors :func:`plan_placed_tiles`'s own-extent math so a band's standalone
    footprint can be compared against a shared frame's without building anything.
    """
    crpix = [(float(w.wcs.crpix[0]), float(w.wcs.crpix[1])) for (w, _, _) in geoms]
    ref_cx = max(c[0] for c in crpix)
    ref_cy = max(c[1] for c in crpix)
    h = max(round(ref_cy - cy) + ny for (cx, cy), (_, (ny, _nx), _) in zip(crpix, geoms))
    w = max(round(ref_cx - cx) + nx for (cx, cy), (_, (_ny, nx), _) in zip(crpix, geoms))
    return (ref_cx, ref_cy), (h, w)


def plan_grid_frames(
    band_inputs: Sequence[Sequence[str | Path]],
) -> list[GridFrame | None]:
    """The shared :class:`GridFrame` each band should assemble onto, or ``None``.

    Bands are grouped by grid ``signature`` (CTYPE/CRVAL/scale). Within a group of
    ≥2 bands the frame is the UNION of every member tile's footprint (reference =
    component-wise max CRPIX, extent = max placed corner). A band that already
    covers the whole union — the common single-superset case — gets ``None`` so it
    builds byte-identically to the no-frame path; a band covering a strict subset
    gets the frame and is NaN-padded up to it. A solo-signature band gets ``None``.

    Header-only and cheap: tile *data* is never read. Genuinely different grids
    (distinct signatures) stay in separate groups, so a non-cogriddable band is
    never force-padded into the wrong frame — it just builds standalone.
    """
    paths_per_band = [[Path(p) for p in inputs] for inputs in band_inputs]
    geoms_per_band = [[_tile_geometry(p) for p in paths] for paths in paths_per_band]
    # A band's signature for grouping is its first tile's; a band with mixed
    # signatures is left to plan_placed_tiles to reject (it validates each tile).
    sigs = [_grid_signature(geoms[0][0]) for geoms in geoms_per_band]

    # All tiles' geoms per signature group, to compute the union footprint.
    by_sig: dict[tuple, list[tuple[WCS, tuple[int, int], fits.Header]]] = {}
    members: dict[tuple, int] = {}
    for sig, geoms in zip(sigs, geoms_per_band):
        by_sig.setdefault(sig, []).extend(geoms)
        members[sig] = members.get(sig, 0) + 1

    frames: dict[tuple, GridFrame] = {}
    for sig, all_geoms in by_sig.items():
        ref, shape = _band_footprint(all_geoms)
        frames[sig] = GridFrame(
            signature=sig,
            ref_crpix=ref,
            shape=shape,
            template_header=all_geoms[0][2],
        )

    out: list[GridFrame | None] = []
    for sig, geoms in zip(sigs, geoms_per_band):
        if members[sig] < 2:
            out.append(None)  # nothing to co-grid with → build as-is
            continue
        frame = frames[sig]
        own_ref, own_shape = _band_footprint(geoms)
        matches = (
            abs(own_ref[0] - frame.ref_crpix[0]) <= _PHASE_TOL
            and abs(own_ref[1] - frame.ref_crpix[1]) <= _PHASE_TOL
            and own_shape == frame.shape
        )
        out.append(None if matches else frame)
    return out


@dataclass(frozen=True)
class PlacedTile:
    """Half-open native bounds and float offset in the packed pixel file."""

    x0: int
    y0: int
    x1: int
    y1: int
    start: int

    @property
    def shape(self) -> tuple[int, int]:
        return self.y1 - self.y0, self.x1 - self.x0

    def intersects(self, x0: int, y0: int, x1: int, y1: int) -> bool:
        return self.x0 < x1 and self.x1 > x0 and self.y0 < y1 and self.y1 > y0

    def view(self, pixels: np.ndarray, x0: int, y0: int, x1: int, y1: int) -> np.ndarray:
        """Read a rectangle inside this tile, addressed in native coordinates."""
        ny, nx = self.shape
        data = pixels[self.start:self.start + ny * nx].reshape(ny, nx)
        return data[y0 - self.y0:y1 - self.y0, x0 - self.x0:x1 - self.x0]

    def distance2(self, x0: int, y0: int, x1: int, y1: int) -> np.ndarray:
        """Match the original float32 distance calculation in tile-local pixels."""
        ny, nx = self.shape
        dx = np.arange(x0 - self.x0, x1 - self.x0, dtype=np.float32) - (nx - 1) / 2
        dy = np.arange(y0 - self.y0, y1 - self.y0, dtype=np.float32) - (ny - 1) / 2
        return (dy * dy)[:, None] + (dx * dx)[None, :]


def plan_placed_tiles(
    paths: Sequence[str | Path],
    *,
    frame: GridFrame | None = None,
    on_progress: Callable[[str], None] | None = None,
) -> tuple[fits.Header, tuple[int, int], tuple[PlacedTile, ...]]:
    """Validate the grid and plan placements in input order, using headers only."""
    report = on_progress if on_progress is not None else (lambda _m: None)
    paths = [Path(p) for p in paths]
    if not paths:
        raise ValueError("plan_placed_tiles: no input tiles")
    report(f"reading {len(paths)} input tiles …")

    geoms = [_tile_geometry(p) for p in paths]  # header-only; one tile loaded at a time later

    if frame is None:
        # SP8 fail-fast: every tile must share projection + reference + scale.
        sig0 = _grid_signature(geoms[0][0])
        for p, (wcs, _shape, _hdr) in zip(paths, geoms):
            if _grid_signature(wcs) != sig0:
                raise StopAndAsk(
                    f"{p}: WCS grid (CTYPE/CRVAL/scale) differs from {paths[0].name}; pre-tiled "
                    "input must share one grid (this pipeline places tiles, it does not reproject)."
                )
        (ref_cx, ref_cy), (H, W) = _band_footprint(geoms)
        # Global WCS = a tile's WCS with CRPIX moved to the shared reference; CTYPE/
        # CRVAL/scale are identical across tiles (verified above).
        global_wcs = geoms[0][0].deepcopy()
        global_wcs.wcs.crpix = [ref_cx, ref_cy]
        global_header = global_wcs.to_header(relax=True)
    else:
        # Shared-frame: every tile must match the frame's grid; the band is padded
        # to the frame's reference + extent (it may cover only a subset of it).
        for p, (wcs, _shape, _hdr) in zip(paths, geoms):
            if _grid_signature(wcs) != frame.signature:
                raise StopAndAsk(
                    f"{p}: WCS grid (CTYPE/CRVAL/scale) differs from the shared grid of its "
                    "co-gridded band group; pre-tiled input must share one grid."
                )
        ref_cx, ref_cy = frame.ref_crpix
        H, W = frame.shape
        global_header = frame.global_header()

    # Integer-phase offsets from CRPIX, relative to the (own or frame) reference.
    placements: list[PlacedTile] = []
    start = 0
    for p, (wcs, (ny, nx), _hdr) in zip(paths, geoms):
        cx, cy = float(wcs.wcs.crpix[0]), float(wcs.wcs.crpix[1])
        ox_f, oy_f = ref_cx - cx, ref_cy - cy
        ox, oy = round(ox_f), round(oy_f)
        if abs(ox_f - ox) > _PHASE_TOL or abs(oy_f - oy) > _PHASE_TOL:
            raise StopAndAsk(
                f"{p}: inter-tile offset ({ox_f:.4f}, {oy_f:.4f}) px is not integer — sub-pixel "
                "phase would need resampling, which this pipeline does not do."
            )
        if ox < 0 or oy < 0 or oy + ny > H or ox + nx > W:
            raise StopAndAsk(
                f"{p}: tile at offset ({ox}, {oy}) size ({nx}, {ny}) falls outside the "
                f"{W}×{H} shared grid — the band group's frame is inconsistent."
            )
        placements.append(PlacedTile(ox, oy, ox + nx, oy + ny, start))
        start += nx * ny
    return global_header, (H, W), tuple(placements)


def _fill_window(
    out: np.ndarray, x0: int, y0: int, pixels: np.ndarray, tiles: Sequence[PlacedTile]
) -> None:
    """Paint intersecting inputs into a NaN-filled native window, in source order."""
    y1, x1 = y0 + out.shape[0], x0 + out.shape[1]
    for i, tile in enumerate(tiles):
        left, top = max(x0, tile.x0), max(y0, tile.y0)
        right, bottom = min(x1, tile.x1), min(y1, tile.y1)
        src = tile.view(pixels, left, top, right, bottom)
        dest = out[top - y0:bottom - y0, left - x0:right - x0]

        # A later tile wins only if strictly closer than EVERY earlier contender
        # at that pixel. Compare just the overlaps. This handles missing cells,
        # diagonal seams and exact ties, even when the winning sample is NaN.
        win = None
        for earlier in tiles[:i]:
            if not earlier.intersects(left, top, right, bottom):
                continue
            if win is None:
                win = np.ones(src.shape, dtype=bool)
            a, b = max(left, earlier.x0), max(top, earlier.y0)
            c, d = min(right, earlier.x1), min(bottom, earlier.y1)
            win[b - top:d - top, a - left:c - left] &= (
                tile.distance2(a, b, c, d) < earlier.distance2(a, b, c, d)
            )
        if win is None:
            dest[:] = src
        else:
            np.copyto(dest, src, where=win)


@cache
def _empty_mean() -> np.float32:
    # The dither seed hashes raw bytes, including the sign bit of a NaN.
    # Match the platform's nanmean(0/0) for blocks skipped as empty sky.
    return _downsample(np.full((2, 4), np.nan, dtype=np.float32), 2)[0, 0]


def _reduce_window(
    dest: np.ndarray, x: int, y: int, pixels: np.ndarray, hits: Sequence[PlacedTile],
    factor: int, level_width: int,
) -> None:
    """Fill a coarse window at level coordinates (x, y) from native pixels."""
    # Trim empty margins to whole reduction blocks.
    left = max(x, min(t.x0 for t in hits) // factor)
    top = max(y, min(t.y0 for t in hits) // factor)
    right = min(x + dest.shape[1], (max(t.x1 for t in hits) + factor - 1) // factor)
    bottom = min(y + dest.shape[0], (max(t.y1 for t in hits) + factor - 1) // factor)
    dest = dest[top - y:bottom - y, left - x:right - x]

    # With one output column NumPy can collapse the reduction axes,
    # changing float32 rounding. Keep a dummy column for narrow tails
    # of wider levels so nanmean follows the full-level reduction order.
    width = max(dest.shape[1], min(2, level_width))
    x0, y0 = left * factor, top * factor
    x1, y1 = x0 + width * factor, bottom * factor
    tile = hits[0]
    if (len(hits) == 1 and tile.x0 <= x0 and tile.y0 <= y0
            and tile.x1 >= x1 and tile.y1 >= y1):
        # Interior of one cell. Reduce directly from the read-only map.
        window = tile.view(pixels, x0, y0, x1, y1)
    else:
        window = np.full((y1 - y0, x1 - x0), np.nan, dtype=np.float32)
        _fill_window(window[:, :dest.shape[1] * factor], x0, y0, pixels, hits)
    dest[:] = _downsample(window, factor)[:, :dest.shape[1]]


# Limit native assembly and nanmean temporaries independently of the grid size.
_WINDOW_EDGE = 2048


def placed_supertile(
    pixels: np.ndarray,
    placements: tuple[PlacedTile, ...],
    factor: int,
    level_width: int,
    x0: int, y0: int, x1: int, y1: int,
) -> np.ndarray | None:
    """Reduce directly from native samples into one output rectangle.

    Bounds are level pixels. Window edges align with complete reduction blocks,
    so a block spanning multiple inputs is resolved before it is averaged.
    """
    tiles = [
        t for t in placements
        if t.intersects(x0 * factor, y0 * factor, x1 * factor, y1 * factor)
    ]
    if not tiles:
        return None
    fill = np.nan if factor == 1 else _empty_mean()
    out = np.full((y1 - y0, x1 - x0), fill, dtype=np.float32)
    step = max(2, _WINDOW_EDGE // factor)
    for y in range(y0, y1, step):
        bottom = min(y + step, y1)
        row = [t for t in tiles if t.y0 < bottom * factor and t.y1 > y * factor]
        if not row:
            continue
        for x in range(x0, x1, step):
            right = min(x + step, x1)
            hits = [t for t in row if t.x0 < right * factor and t.x1 > x * factor]
            if not hits:
                continue
            dest = out[y - y0:bottom - y0, x - x0:right - x0]
            if factor == 1:
                _fill_window(dest, x, y, pixels, hits)
            else:
                _reduce_window(dest, x, y, pixels, hits, factor, level_width)
    return out
