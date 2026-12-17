"""Nested-grid families: bands that composite across pixel scales.

The narrow exception to "composite only identical grids" (SP7/D7): a band whose
grid NESTS into a finer one — same projection and tangent point, pixel scale
``2^k`` times coarser, pixel corners aligned — is drawn on the finer grid by
NEAREST upsampling at draw time (e.g. MIRI at 60 mas over NIRCam at 30 mas). No
pixel is resampled at build time and tile storage does not change.

This module is the Python mirror of ``nestedGridOffset`` in
``fitsgl-core/src/wcs/grid-match.ts`` (the authoritative gate stays the client's,
at composite time). The producer uses it only to assign the advisory
``grid.family`` id in ``fitsgl.json``, which the viewer's band picker uses to
offer composites; a family the client then refuses fails safe (the viewer falls
back). Everything not exactly nested — a lattice offset by half a coarse pixel,
rotation, a non-power-of-two scale, another tangent point or projection — stays
in a family of its own.
"""

from __future__ import annotations

import math
import warnings
from typing import Sequence

import numpy as np
from astropy.io import fits
from astropy.wcs import WCS, FITSFixedWarning

from .dataset import derive_cd
from .manifest import Manifest

#: Largest supported scale ratio exponent (``2^6`` = 64x), as in TS.
NEST_MAX_LEVEL_OFFSET = 6
#: Sky agreement threshold, a fraction of a REFERENCE pixel (TS GRID_MATCH_SUBPIXEL_FRACTION).
NEST_SUBPIXEL_FRACTION = 0.05
#: Relative CD tolerance for "CD_band = 2^k CD_ref" (TS NEST_CD_RTOL).
NEST_CD_RTOL = 1e-6


def _celestial_wcs(wcs: dict) -> WCS | None:
    """An astropy WCS for a TAN grid, or None when there is no usable one."""
    c1 = str(wcs.get("CTYPE1", "")).strip().upper()
    c2 = str(wcs.get("CTYPE2", "")).strip().upper()
    if not (c1.endswith("-TAN") and c2.endswith("-TAN")):
        return None
    header = fits.Header()
    for key, value in wcs.items():
        if isinstance(value, (str, int, float, bool)):
            header[key] = value
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", FITSFixedWarning)
        w = WCS(header, naxis=2)
    return w if w.has_celestial else None


def _scale_arcsec(cd: Sequence[float]) -> float:
    a, b, c, d = cd
    return math.sqrt(abs(a * d - b * c)) * 3600.0


def _sky(w: WCS, x: float, y: float) -> tuple[float, float]:
    # World coordinates are corner-based (pixel i spans [i, i+1)); astropy's
    # 0-based pixel centres sit at i, so corner x is pixel x - 0.5.
    ra, dec = w.all_pix2world([[x - 0.5, y - 0.5]], 0)[0]
    return float(ra), float(dec)


def _sep_arcsec(a: tuple[float, float], b: tuple[float, float]) -> float:
    ra1, dec1, ra2, dec2 = map(math.radians, (*a, *b))
    s = math.sin((dec2 - dec1) / 2) ** 2 + math.cos(dec1) * math.cos(dec2) * math.sin((ra2 - ra1) / 2) ** 2
    return math.degrees(2 * math.asin(min(1.0, math.sqrt(s)))) * 3600.0


def nested_grid_offset(
    ref_wcs: dict, ref_shape: Sequence[int], band_wcs: dict, band_shape: Sequence[int]
) -> int | None:
    """``k`` when one band pixel is exactly a ``2^k x 2^k`` block of reference
    pixels with corners aligned (``0`` = the same grid), else None.

    Mirrors the TS ``nestedGridOffset``: same CTYPE and tangent point,
    ``CD_band = 2^k CD_ref`` element-wise (pins orientation), native shape within
    one pixel of the reference's level-``k`` shape ``floor(N / 2^k)``, and sky
    agreement at the band's corners + centre, with band world ``(x, y)`` mapped to
    reference world ``(2^k x, 2^k y)``, within 0.05 of a reference pixel. Bands
    without a usable TAN WCS nest only on an identical grid (same ``grid_hash``).
    """
    hr, wr = int(ref_shape[0]), int(ref_shape[1])
    hb, wb = int(band_shape[0]), int(band_shape[1])
    w_ref = _celestial_wcs(ref_wcs)
    w_band = _celestial_wcs(band_wcs)
    if w_ref is None or w_band is None:
        if w_ref is None and w_band is None and (hr, wr) == (hb, wb):
            return 0
        return None
    for key in ("CTYPE1", "CTYPE2"):
        if str(ref_wcs.get(key, "")).strip().upper() != str(band_wcs.get(key, "")).strip().upper():
            return None

    cd_ref = derive_cd(ref_wcs)
    cd_band = derive_cd(band_wcs)
    ref_scale = _scale_arcsec(cd_ref)
    if not ref_scale > 0:
        return None
    tol = ref_scale * NEST_SUBPIXEL_FRACTION
    crval_ref = (float(ref_wcs.get("CRVAL1", 0.0)), float(ref_wcs.get("CRVAL2", 0.0)))
    crval_band = (float(band_wcs.get("CRVAL1", 0.0)), float(band_wcs.get("CRVAL2", 0.0)))
    if _sep_arcsec(crval_ref, crval_band) > tol:
        return None

    ratio = _scale_arcsec(cd_band) / ref_scale
    if not (ratio > 0 and math.isfinite(ratio)):
        return None
    k = round(math.log2(ratio))
    if k < 0 or k > NEST_MAX_LEVEL_OFFSET:
        return None
    f = 2**k
    cd_max = max(abs(v) for v in cd_ref)
    if any(abs(b - f * r) > NEST_CD_RTOL * f * cd_max for r, b in zip(cd_ref, cd_band)):
        return None
    if abs(hb - hr // f) > 1 or abs(wb - wr // f) > 1:
        return None

    for x, y in ((0, 0), (wb, 0), (0, hb), (wb, hb), (wb / 2, hb / 2)):
        if _sep_arcsec(_sky(w_band, x, y), _sky(w_ref, f * x, f * y)) > tol:
            return None
    return k


def _z0(manifest: Manifest):
    z0 = next((lvl for lvl in manifest.levels if lvl.z == 0), None)
    if z0 is None:
        raise ValueError(f"grid-nest: manifest for {manifest.source_file!r} has no z=0 level")
    return z0


def manifest_nesting_offset(ref: Manifest, band: Manifest) -> int | None:
    """:func:`nested_grid_offset` on two pyramids, plus the pyramid check the
    client's ``nestingOffset`` makes: both tiled at 256 px, and every band level
    ``j`` within one pixel of reference level ``j + k`` wherever both exist."""
    k = nested_grid_offset(_z0(ref).wcs, ref.native_shape, _z0(band).wcs, band.native_shape)
    if k is None:
        return None
    if ref.fpack_tile_size != 256 or band.fpack_tile_size != 256:
        return None
    ref_levels = {lvl.z: lvl.shape for lvl in ref.levels}
    for lvl in band.levels:
        rs = ref_levels.get(lvl.z + k)
        if rs is not None and (abs(lvl.shape[0] - rs[0]) > 1 or abs(lvl.shape[1] - rs[1]) > 1):
            return None
    return k


def assign_grid_families(manifests: list[Manifest], groups: list[int]) -> list[int]:
    """Family ids (0-based, by first appearance) grouping bands that composite
    across nested pixel scales.

    Every family has a ROOT, its finest grid, which every member nests into — so
    any subset of a family composites on the root grid. Same-grid bands (one
    ``groups`` id) always share a family. Grids are visited finest first, and each
    joins the first family whose root it nests into, else founds one; a grid that
    nests into two unrelated finer grids therefore joins the finer (or, at equal
    scale, the first-declared) — the same reference the viewer picks
    (``finestNestingReference``).
    """
    reps: dict[int, int] = {}
    for i, g in enumerate(groups):
        reps.setdefault(g, i)
    scale = {g: _scale_arcsec(derive_cd(_z0(manifests[i]).wcs)) for g, i in reps.items()}
    order = sorted(reps, key=lambda g: (scale[g] if math.isfinite(scale[g]) else np.inf, reps[g]))
    roots: list[int] = []  # group ids founding a family, in visit order
    family_root: dict[int, int] = {}
    for g in order:
        band = manifests[reps[g]]
        root = next(
            (r for r in roots if manifest_nesting_offset(manifests[reps[r]], band) is not None),
            None,
        )
        if root is None:
            roots.append(g)
            root = g
        family_root[g] = root
    ids: dict[int, int] = {}
    out: list[int] = []
    for g in groups:
        r = family_root[g]
        out.append(ids.setdefault(r, len(ids)))
    return out


__all__ = [
    "NEST_MAX_LEVEL_OFFSET",
    "assign_grid_families",
    "manifest_nesting_offset",
    "nested_grid_offset",
]
