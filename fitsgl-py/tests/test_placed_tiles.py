"""Tests for pre-tiled input assembly (placed_tiles.py).

Tiles are made by cropping one base mosaic and shifting only CRPIX, so they share a
grid (CTYPE/CRVAL/CD) and integer phase — exactly the COSMOS-Web case. Assembling
them back must reconstruct the base mosaic.
"""

from pathlib import Path

import numpy as np
import pytest
from astropy.io import fits
from astropy.wcs import WCS

import fitsgl.placed_tiles as pt
from fitsgl.build import _band_cache_valid
from fitsgl.build_pyramid import NATIVE_NPY_NAME, StopAndAsk, _downsample, build_pyramid, estimate_noise
from fitsgl.dataset import grid_hash
from fitsgl.placed_tiles import GridFrame, plan_grid_frames
from fitsgl.synthetic import generate_synthetic_mosaic


def _z0(manifest):
    return next(lvl for lvl in manifest.levels if lvl.z == 0)


def _grid_hash(manifest):
    return grid_hash(_z0(manifest).wcs, manifest.native_shape)


def _crop_tile(base_img, base_hdr, y0, y1, x0, x1):
    """A tile = a crop of the base, with CRPIX shifted by the crop origin (only)."""
    sub = np.ascontiguousarray(base_img[y0:y1, x0:x1])
    hdr = base_hdr.copy()
    hdr["CRPIX1"] = float(base_hdr["CRPIX1"]) - x0
    hdr["CRPIX2"] = float(base_hdr["CRPIX2"]) - y0
    return sub, hdr


def _write(path, img, hdr):
    fits.PrimaryHDU(data=img.astype(np.float32), header=hdr).writeto(path, overwrite=True)


def _read_z0(outdir, manifest):
    """Decode the (single-supertile) z=0 level of a small built pyramid."""
    z0 = manifest.levels[0]
    assert len(z0.supertiles) == 1  # small mosaic + large K -> one supertile
    with fits.open(Path(outdir) / z0.filename) as hdul:
        return np.asarray(hdul[1].data, dtype=np.float32)


def test_windowed_reduction_matches_dense_assembly(monkeypatch):
    """Exercise seams, diagonal neighbours, missing cells and narrow tails."""
    monkeypatch.setattr(pt, "_WINDOW_EDGE", 24)
    rng = np.random.default_rng(77)
    native = np.full((89, 103), np.nan, dtype=np.float32)
    best = np.full_like(native, np.inf)
    tiles, arrays = [], []
    offset = 0
    for x, y, w, h in [
        (0, 0, 25, 25), (24, 24, 25, 25), (13, 19, 23, 21),
        (68, 54, 35, 35), (68, 54, 35, 35), (48, 0, 25, 25),
    ]:
        data = rng.standard_normal((h, w)).astype(np.float32)
        data[len(tiles) % 5::5, ::3] = np.nan  # a winning NaN masks later valid pixels
        data[1, 1] = -0.0
        tiles.append(pt.PlacedTile(x, y, x + w, y + h, offset))
        arrays.append(data.ravel())
        offset += data.size
        # Independent reference using the former full-grid distance buffer.
        dx = np.arange(w, dtype=np.float32) - (w - 1) / 2
        dy = np.arange(h, dtype=np.float32) - (h - 1) / 2
        dist = dy[:, None] ** 2 + dx[None, :] ** 2
        region = np.s_[y:y + h, x:x + w]
        win = dist < best[region]
        native[region][win] = data[win]
        best[region][win] = dist[win]

    pixels = np.concatenate(arrays)
    pixels.flags.writeable = False
    assert pt.placed_supertile(pixels, tuple(tiles), 1, 103, 0, 60, 30, 80) is None
    for factor in (1, 2, 4, 8, 16, 32, 64):
        expected = _downsample(native, factor)
        h, w = expected.shape
        for x in range(0, w, 12):
            right = min(x + 12, w)
            sub = pt.placed_supertile(pixels, tuple(tiles), factor, w, x, 0, right, h)
            reference = expected[:, x:right]
            if sub is None:
                assert np.isnan(reference).all()
            else:
                # The dither checksum sees even the bit patterns of NaNs.
                np.testing.assert_array_equal(sub.view("u4"), reference.view("u4"))


def test_sparse_scratch_only_stores_input_pixels(tmp_path, monkeypatch):
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    monkeypatch.setenv("FITSGL_SCRATCH", str(scratch))
    base, hdr, _ = generate_synthetic_mosaic(shape=(256, 256), seed=5)
    paths, arrays = [], []
    for i, start in enumerate([0, 20, 224]):
        data, header = _crop_tile(base, hdr, start, start + 32, start, start + 32)
        paths.append(tmp_path / f"{i}.fits")
        fits.PrimaryHDU(data.astype(np.float64), header=header).writeto(paths[-1])
        arrays.append(data.ravel().astype(np.float32))

    seen = []

    def inspect(message):
        if message.startswith("building "):
            (path,) = [p for p in scratch.rglob("*") if p.is_file()]
            assert path.name == NATIVE_NPY_NAME
            staged = np.load(path, mmap_mode="r")
            assert staged.dtype == np.float32
            np.testing.assert_array_equal(staged, np.concatenate(arrays))
            assert path.stat().st_size == staged.offset + staged.nbytes
            seen.append(path)

    build_pyramid(paths, output_dir=tmp_path / "out", on_progress=inspect)
    assert len(seen) == 1
    assert list(scratch.iterdir()) == []


def test_failed_placement_cleans_private_stage(tmp_path, monkeypatch):
    out = tmp_path / "out"
    out.mkdir()
    monkeypatch.setenv("FITSGL_SCRATCH", str(out))
    existing = out / NATIVE_NPY_NAME
    existing.write_bytes(b"unrelated file")
    data, hdr, _ = generate_synthetic_mosaic(shape=(128, 128), seed=5)
    good, bad = tmp_path / "good.fits", tmp_path / "bad.fits"
    _write(good, data, hdr)
    fits.HDUList([fits.PrimaryHDU(data, hdr), fits.ImageHDU(data, hdr)]).writeto(bad)
    with pytest.raises(StopAndAsk, match="multiple 2D"):
        build_pyramid([good, bad], output_dir=out)
    assert list(out.iterdir()) == [existing]
    assert existing.read_bytes() == b"unrelated file"


def test_parallel_supertile_jobs_match_serial(tmp_path):
    """A later input covers the top left. File order must still be row-major."""
    base, hdr, _ = generate_synthetic_mosaic(shape=(327, 451), seed=17)
    base[:128, :128] = np.nan  # occupied block with no data
    paths = [tmp_path / "a.fits", tmp_path / "b.fits"]
    a, ha = _crop_tile(base, hdr, 129, 327, 193, 451)
    b, hb = _crop_tile(base, hdr, 0, 201, 0, 258)
    _write(paths[0], a + 1, ha)
    _write(paths[1], b, hb)
    serial, parallel = tmp_path / "serial", tmp_path / "parallel"
    options = dict(tile_size=64, supertile_blocks=2, stem="band")
    build_pyramid(paths, serial, processes=1, **options)
    logs = []
    m = build_pyramid(paths, parallel, processes=5, on_progress=logs.append, **options)
    # Four levels, but ten occupied blocks at z0 and four at z1 alone.
    assert len(m.levels) == 4
    assert any("16 jobs on 5 worker" in line for line in logs)
    assert len(m.levels[0].supertiles) == 9
    assert m.levels[0].filename == "band_z0_2_0.fits.fz"
    assert sorted(p.name for p in parallel.iterdir()) == sorted(p.name for p in serial.iterdir())
    for sidecar in ("manifest.json", "header.json"):
        assert (serial / sidecar).read_bytes() == (parallel / sidecar).read_bytes()
    for level in m.levels:
        origins = [(st.tile_origin[1], st.tile_origin[0]) for st in level.supertiles]
        assert origins == sorted(set(origins))
        for st in level.supertiles:
            with fits.open(serial / st.filename) as ref, fits.open(parallel / st.filename) as test:
                assert ref[1].header == test[1].header
                np.testing.assert_array_equal(ref[1].data.view("u4"), test[1].data.view("u4"))


@pytest.mark.parametrize("empty", [True, False])
def test_parallel_job_failure_leaves_no_manifest_or_scratch(tmp_path, monkeypatch, empty):
    scratch, out = tmp_path / "scratch", tmp_path / "out"
    scratch.mkdir()
    monkeypatch.setenv("FITSGL_SCRATCH", str(scratch))
    data, hdr, _ = generate_synthetic_mosaic(shape=(128, 256), seed=19)
    if empty:
        data[:] = np.nan
    paths = [tmp_path / "left.fits", tmp_path / "right.fits"]
    for i, path in enumerate(paths):
        _write(path, *_crop_tile(data, hdr, 0, 128, i * 128, (i + 1) * 128))
    with pytest.raises(RuntimeError, match="entirely NaN" if empty else "byte budget"):
        build_pyramid(paths, out, tile_size=128, supertile_blocks=1, processes=2, size_budget_bytes=1)
    assert not (out / "manifest.json").exists()
    assert list(scratch.iterdir()) == []


def test_pretiled_assembles_and_reconstructs(tmp_path):
    base, hdr, _ = generate_synthetic_mosaic(shape=(384, 512), seed=5, nan_fraction=0.05)
    base = base.astype(np.float32)
    assert np.isnan(base).any()  # sanity: the input really has NaN padding
    # Two tiles overlapping by 80 columns: A = cols [0:300), B = cols [220:512).
    a_img, a_hdr = _crop_tile(base, hdr, 0, 384, 0, 300)
    b_img, b_hdr = _crop_tile(base, hdr, 0, 384, 220, 512)
    pa, pb = tmp_path / "tile_A.fits", tmp_path / "tile_B.fits"
    _write(pa, a_img, a_hdr)
    _write(pb, b_img, b_hdr)

    m = build_pyramid([pa, pb], output_dir=tmp_path / "out", supertile_blocks=64)

    # The virtual grid is the full base mosaic again.
    assert m.native_shape == [384, 512]
    # Global WCS restores the base grid (tiles were crops placed back).
    gw = WCS(m.levels[0].wcs)
    assert np.allclose(gw.wcs.crpix, [float(hdr["CRPIX1"]), float(hdr["CRPIX2"])])

    recon = _read_z0(tmp_path / "out", m)
    # NaN mask reconstructed exactly, finite pixels within the q=8 tolerance.
    assert np.array_equal(np.isnan(base), np.isnan(recon))
    finite = np.isfinite(base) & np.isfinite(recon)
    sigma = estimate_noise(base)
    assert np.allclose(base[finite], recon[finite], rtol=0.0, atol=sigma / 4.0)


def test_overlap_prefers_interior_tile(tmp_path):
    base, hdr, _ = generate_synthetic_mosaic(shape=(256, 512), seed=6, nan_fraction=0.0)
    base = base.astype(np.float32)
    a_img, a_hdr = _crop_tile(base, hdr, 0, 256, 0, 300)  # center at global col 149.5
    b_img, b_hdr = _crop_tile(base, hdr, 0, 256, 220, 512)  # center at global col 365.5
    # Corrupt B's LEFT EDGE (its first 10 cols = global cols 220:230) — an "edge effect".
    b_img[:, 0:10] = 1.0e6
    pa, pb = tmp_path / "tile_A.fits", tmp_path / "tile_B.fits"
    _write(pa, a_img, a_hdr)
    _write(pb, b_img, b_hdr)

    m = build_pyramid([pa, pb], output_dir=tmp_path / "out", supertile_blocks=64)
    recon = _read_z0(tmp_path / "out", m)

    # Global cols 220:230 sit on A's side of the A/B center-midline (~257.5), so the
    # interior tile A wins — B's corrupted edge is discarded.
    region = recon[:, 220:230]
    assert np.all(region < 1.0e5)  # NOT B's 1e6 corruption
    sigma = estimate_noise(base)
    assert np.allclose(base[:, 220:230], region, rtol=0.0, atol=sigma / 4.0)


def test_rejects_mismatched_grid(tmp_path):
    base, hdr, _ = generate_synthetic_mosaic(shape=(128, 128), seed=7)
    a_img, a_hdr = _crop_tile(base, hdr, 0, 128, 0, 80)
    b_img, b_hdr = _crop_tile(base, hdr, 0, 128, 48, 128)
    b_hdr["CRVAL1"] = float(b_hdr["CRVAL1"]) + 0.5  # a different reference point => different grid
    pa, pb = tmp_path / "a.fits", tmp_path / "b.fits"
    _write(pa, a_img, a_hdr)
    _write(pb, b_img, b_hdr)
    with pytest.raises(StopAndAsk, match="grid"):
        build_pyramid([pa, pb], output_dir=tmp_path / "out")


def test_rejects_subpixel_phase(tmp_path):
    base, hdr, _ = generate_synthetic_mosaic(shape=(128, 128), seed=8)
    a_img, a_hdr = _crop_tile(base, hdr, 0, 128, 0, 80)
    b_img, b_hdr = _crop_tile(base, hdr, 0, 128, 48, 128)
    # Shift B's CRPIX by a non-integer => the inter-tile offset is sub-pixel.
    b_hdr["CRPIX1"] = float(b_hdr["CRPIX1"]) - 0.5
    pa, pb = tmp_path / "a.fits", tmp_path / "b.fits"
    _write(pa, a_img, a_hdr)
    _write(pb, b_img, b_hdr)
    with pytest.raises(StopAndAsk, match="integer|phase"):
        build_pyramid([pa, pb], output_dir=tmp_path / "out")


def test_plan_grid_frames_groups_by_footprint(tmp_path):
    """The superset band gets None; a strict-subset co-gridded band gets the union frame."""
    base, hdr, _ = generate_synthetic_mosaic(shape=(256, 256), seed=10, nan_fraction=0.0)
    base = base.astype(np.float32)
    a_img, a_hdr = _crop_tile(base, hdr, 0, 256, 0, 256)  # full footprint
    b_img, b_hdr = _crop_tile(base, hdr, 0, 128, 0, 128)  # top-left subset
    pa, pb = tmp_path / "A.fits", tmp_path / "B.fits"
    _write(pa, a_img, a_hdr)
    _write(pb, b_img, b_hdr)

    frames = plan_grid_frames([[pa], [pb]])
    assert frames[0] is None  # A already covers the union → built as-is
    assert isinstance(frames[1], GridFrame)
    assert frames[1].shape == (256, 256)  # B padded up to A's footprint


def test_plan_grid_frames_solo_and_distinct_grids_get_none(tmp_path):
    """A lone band, and bands on genuinely different grids, are never force-framed."""
    base, hdr, _ = generate_synthetic_mosaic(shape=(128, 128), seed=11, nan_fraction=0.0)
    base = base.astype(np.float32)
    a_img, a_hdr = _crop_tile(base, hdr, 0, 128, 0, 128)
    b_img, b_hdr = _crop_tile(base, hdr, 0, 128, 0, 128)
    b_hdr["CRVAL1"] = float(b_hdr["CRVAL1"]) + 0.5  # a different reference point → different grid
    pa, pb = tmp_path / "A.fits", tmp_path / "B.fits"
    _write(pa, a_img, a_hdr)
    _write(pb, b_img, b_hdr)

    assert plan_grid_frames([[pa]]) == [None]  # solo band
    assert plan_grid_frames([[pa], [pb]]) == [None, None]  # distinct grids → separate groups


def test_partial_coverage_cogrids_and_skips_empty_supertiles(tmp_path):
    """A band covering a subset of the shared grid is NaN-padded so it co-grids with
    the full band, and the supertiles over its uncovered region are not shipped."""
    base, hdr, _ = generate_synthetic_mosaic(shape=(256, 256), seed=12, nan_fraction=0.0)
    base = base.astype(np.float32)
    a_img, a_hdr = _crop_tile(base, hdr, 0, 256, 0, 256)  # full
    b_img, b_hdr = _crop_tile(base, hdr, 0, 128, 0, 128)  # top-left 2x2 render-tiles only
    pa, pb = tmp_path / "A.fits", tmp_path / "B.fits"
    _write(pa, a_img, a_hdr)
    _write(pb, b_img, b_hdr)

    frames = plan_grid_frames([[pa], [pb]])
    # tile_size=64, supertile_blocks=1 → one supertile per render-tile, so an
    # uncovered render-tile is a droppable all-NaN supertile.
    ma = build_pyramid([pa], output_dir=tmp_path / "a", stem="A", tile_size=64, supertile_blocks=1)
    mb = build_pyramid(
        [pb], output_dir=tmp_path / "b", stem="B", tile_size=64, supertile_blocks=1,
        grid_frame=frames[1],
    )

    # Co-gridded: identical native shape AND identical advisory grid hash (one group).
    assert ma.native_shape == mb.native_shape == [256, 256]
    assert _grid_hash(ma) == _grid_hash(mb)

    za, zb = _z0(ma), _z0(mb)
    # The level's TOTAL grid is unchanged (tile math is identical for both bands)…
    assert za.fpack_tile_count == zb.fpack_tile_count == [4, 4]
    # …but B ships only the 2x2 = 4 covered supertiles; A ships all 16.
    assert len(za.supertiles) == 16
    assert len(zb.supertiles) == 4
    covered = {(st.tile_origin[0], st.tile_origin[1]) for st in zb.supertiles}
    assert covered == {(0, 0), (1, 0), (0, 1), (1, 1)}


def test_shared_grid_cache_invalidates_on_footprint_change(tmp_path):
    """A cached band is reusable only while its grid still matches the planned frame;
    a frame whose footprint grew (a band added/resized the union) forces a rebuild."""
    base, hdr, _ = generate_synthetic_mosaic(shape=(256, 256), seed=13, nan_fraction=0.0)
    base = base.astype(np.float32)
    a_img, a_hdr = _crop_tile(base, hdr, 0, 256, 0, 256)
    b_img, b_hdr = _crop_tile(base, hdr, 0, 128, 0, 128)
    pa, pb = tmp_path / "A.fits", tmp_path / "B.fits"
    _write(pa, a_img, a_hdr)
    _write(pb, b_img, b_hdr)

    frame_b = plan_grid_frames([[pa], [pb]])[1]
    assert frame_b is not None
    outb = tmp_path / "b"
    build_pyramid([pb], output_dir=outb, stem="B", grid_frame=frame_b)

    # Same frame → cached band is reused.
    assert _band_cache_valid(outb, frame_b) is not None
    # A larger frame (the union grew) → the cached band's grid_hash no longer matches.
    bigger = GridFrame(frame_b.signature, frame_b.ref_crpix, (512, 512), frame_b.template_header)
    assert _band_cache_valid(outb, bigger) is None


def test_single_element_list_matches_scalar(tmp_path):
    """build_pyramid([p]) takes the single-FITS path (no assembly), same as build_pyramid(p)."""
    base, hdr, _ = generate_synthetic_mosaic(shape=(300, 300), seed=9)
    p = tmp_path / "m.fits"
    _write(p, base, hdr)
    m_scalar = build_pyramid(p, output_dir=tmp_path / "s")
    m_list = build_pyramid([p], output_dir=tmp_path / "l")
    assert m_scalar.native_shape == m_list.native_shape
    assert [lvl.shape for lvl in m_scalar.levels] == [lvl.shape for lvl in m_list.levels]
