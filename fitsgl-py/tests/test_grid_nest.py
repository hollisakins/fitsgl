"""Nested-grid families (grid_nest.py) — the Python mirror of the TS
``nestedGridOffset`` gate, and the ``grid.family`` it feeds into fitsgl.json."""

import json
import warnings

import numpy as np
import pytest
from astropy.io import fits
from astropy.wcs import WCS

from fitsgl.build_pyramid import build_pyramid
from fitsgl.fitsgl_config import assign_grid_groups, build_fitsgl_config, default_view_dict
from fitsgl.grid_nest import assign_grid_families, manifest_nesting_offset, nested_grid_offset

FINE = 0.03 / 3600  # deg / px


def tan(scale_deg, crpix, crval=(150.1, 2.2), rot_deg=0.0, proj="TAN") -> dict:
    w = WCS(naxis=2)
    w.wcs.ctype = [f"RA---{proj}", f"DEC--{proj}"]
    w.wcs.crval = list(crval)
    w.wcs.crpix = list(crpix)
    c, s = np.cos(np.radians(rot_deg)), np.sin(np.radians(rot_deg))
    w.wcs.cd = scale_deg * np.array([[-c, s], [s, c]])
    return dict(w.to_header())


def scaled_crpix(crpix, k):
    """A pixel-corner-aligned coarse grid's CRPIX: c/f + (f-1)/(2f) (as _scale_wcs)."""
    f = 2**k
    return tuple(c / f + (f - 1) / (2 * f) for c in crpix)


REF_CRPIX = (650.5, 550.5)
REF_SHAPE = (1101, 1302)  # [H, W]


def nest(k, shape=None, crpix=None, **kw):
    f = 2**k
    shape = shape if shape is not None else (REF_SHAPE[0] // f, REF_SHAPE[1] // f)
    crpix = crpix if crpix is not None else scaled_crpix(REF_CRPIX, k)
    return nested_grid_offset(tan(FINE, REF_CRPIX), REF_SHAPE, tan(f * FINE, crpix, **kw), shape)


@pytest.mark.parametrize("k", [0, 1, 2])
def test_nested_offset_returns_k(k):
    assert nest(k) == k


def test_campfire_crpix_relation_is_the_same_lattice():
    c = REF_CRPIX
    assert scaled_crpix(c, 1) == ((c[0] - 0.5) / 2 + 0.5, (c[1] - 0.5) / 2 + 0.5)


@pytest.mark.parametrize("dx", [0.5, 0.25])  # half / quarter of a coarse pixel
def test_offset_lattice_is_refused(dx):
    cx, cy = scaled_crpix(REF_CRPIX, 1)
    assert nest(1, crpix=(cx + dx, cy)) is None
    assert nest(1, crpix=(cx, cy + dx)) is None


def test_one_pixel_shape_difference_is_accepted_two_is_not():
    h, w = REF_SHAPE[0] // 2, REF_SHAPE[1] // 2
    assert nest(1, shape=(h + 1, w - 1)) == 1
    assert nest(1, shape=(h + 2, w)) is None


@pytest.mark.parametrize(
    "kw",
    [
        {"rot_deg": 5.0},
        {"crval": (150.1001, 2.2)},
        {"proj": "SIN"},
    ],
)
def test_rotation_tangent_point_and_projection_are_refused(kw):
    assert nest(1, **kw) is None


def test_non_power_of_two_and_finer_band_are_refused():
    ref = tan(FINE, REF_CRPIX)
    assert nested_grid_offset(ref, REF_SHAPE, tan(3 * FINE, scaled_crpix(REF_CRPIX, 1)), (367, 434)) is None
    # Direction matters: the finer grid does not nest into the coarser one.
    coarse = tan(2 * FINE, scaled_crpix(REF_CRPIX, 1))
    assert nested_grid_offset(coarse, (550, 651), ref, REF_SHAPE) is None


def test_wcs_less_bands_nest_only_on_identical_shape():
    assert nested_grid_offset({}, (10, 10), {}, (10, 10)) == 0
    assert nested_grid_offset({}, (10, 10), {}, (10, 11)) is None
    assert nested_grid_offset({}, (10, 10), tan(FINE, (5, 5)), (10, 10)) is None


# ---- real pyramids built by the tiler -------------------------------------------


def _write(path, data, scale, crpix):
    w = WCS(naxis=2)
    w.wcs.ctype = ["RA---TAN", "DEC--TAN"]
    w.wcs.crval = [150.1, 2.2]
    w.wcs.crpix = list(crpix)
    w.wcs.cd = np.array([[-scale, 0], [0, scale]])
    fits.writeto(path, data.astype(np.float32), w.to_header(), overwrite=True)


@pytest.fixture(scope="module")
def pyramids(tmp_path_factory):
    d = tmp_path_factory.mktemp("nest")
    rng = np.random.default_rng(1)
    fine = rng.normal(0, 1, (601, 530)).astype(np.float32)  # odd H
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        coarse = fine[:600, :530].reshape(300, 2, 265, 2).mean(axis=(1, 3))
    c = (265.5, 300.5)
    _write(d / "fine.fits", fine, FINE, c)
    _write(d / "fine2.fits", fine + 1, FINE, c)  # same grid as fine
    _write(d / "coarse.fits", coarse, 2 * FINE, scaled_crpix(c, 1))
    _write(d / "offset.fits", coarse, 2 * FINE, (scaled_crpix(c, 1)[0] + 0.5, scaled_crpix(c, 1)[1]))
    w = WCS(naxis=2)
    w.wcs.ctype = ["RA---TAN", "DEC--TAN"]
    w.wcs.crval = [10.0, -30.0]
    w.wcs.crpix = [100.5, 100.5]
    w.wcs.cd = np.array([[-FINE, 0], [0, FINE]])
    fits.writeto(d / "other.fits", fine[:200, :200], w.to_header(), overwrite=True)
    out = {}
    for name in ("fine", "fine2", "coarse", "offset", "other"):
        out[name] = (build_pyramid(d / f"{name}.fits", d / "site" / name, stem=name, verify=False), d / "site" / name)
    return d, out


def test_tiler_pyramids_nest(pyramids):
    _, p = pyramids
    m = {k: v[0] for k, v in p.items()}
    assert manifest_nesting_offset(m["fine"], m["coarse"]) == 1
    assert manifest_nesting_offset(m["fine"], m["fine2"]) == 0
    assert manifest_nesting_offset(m["coarse"], m["fine"]) is None
    assert manifest_nesting_offset(m["fine"], m["offset"]) is None
    assert manifest_nesting_offset(m["fine"], m["other"]) is None


def test_families_group_nested_bands_and_keep_groups(pyramids):
    _, p = pyramids
    names = ["coarse", "offset", "fine", "other", "fine2"]
    manifests = [p[n][0] for n in names]
    groups = assign_grid_groups(manifests, names)
    families = assign_grid_families(manifests, groups)
    # coarse joins fine's family; offset (half a coarse pixel off) and the
    # unrelated field stay on their own; fine2 shares fine's group and family.
    assert groups[2] == groups[4] and groups[0] != groups[2]
    assert families[0] == families[2] == families[4]
    assert len({families[0], families[1], families[3]}) == 3
    assert families[0] == 0  # numbered by first appearance


def test_fitsgl_json_emits_family_only_when_it_spans_groups(pyramids):
    d, p = pyramids
    band = lambda n: (n, n, p[n][1] / "manifest.json")  # noqa: E731
    dv = default_view_dict(mode="rgb", r="coarse", g="fine", b="fine")
    with warnings.catch_warnings():
        warnings.simplefilter("error")  # nested RGB default: no "spans families" warning
        cfg = build_fitsgl_config([band("fine"), band("coarse"), band("offset")], d / "a.json", name="x", default_view=dv)
    grids = [b["grid"] for b in cfg["dataset"]["bands"]]
    assert [g["group"] for g in grids] == [0, 1, 2]
    assert [g["family"] for g in grids] == [0, 0, 1]
    assert json.loads((d / "a.json").read_text()) == cfg

    # Single-scale dataset: no family key at all (byte-identical to before).
    cfg2 = build_fitsgl_config(
        [band("fine"), band("fine2")], d / "b.json", name="x", default_view=default_view_dict(mode="single", band="fine")
    )
    assert all("family" not in b["grid"] for b in cfg2["dataset"]["bands"])

    with pytest.warns(UserWarning, match="spans grid families"):
        build_fitsgl_config(
            [band("fine"), band("offset")],
            d / "c.json",
            name="x",
            default_view=default_view_dict(mode="rgb", r="offset", g="fine", b="fine"),
        )
