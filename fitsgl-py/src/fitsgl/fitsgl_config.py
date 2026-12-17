"""Emit ``fitsgl.json`` — the FitsglConfig producer contract.

This is the Python writer for the exact wire format the TypeScript
``fitsgl-core/src/fitsgl-config.ts`` validates + loads (camelCase keys:
``schemaVersion``, ``defaultView``, ``grid.pixelScaleArcsec``, ``northUp``). It
sits above the per-band ``manifest.json`` files: the dataset inventory (bands +
relative tile URLs + a grid group) plus the producer's default view.

Grid groups are assigned via the advisory ``grid_hash`` (the Python-side grouping
hint; the authoritative same-grid gate stays the client's structural
``gridsMatch`` at composite time). Grid FAMILIES widen a group to the bands that
nest into one finest grid across pixel scales (``grid_nest``: same tangent plane,
``2^k`` scale, aligned pixel corners — the narrow D7 exception), which the client
composites by upsampling at draw time. ``grid.family`` is emitted only when some
family spans more than one group, so a single-scale dataset's ``fitsgl.json`` is
unchanged; a reader without it treats family = group. Bands need NOT share a grid
— only compositing does — so a mixed-grid dataset is fine; the build only *warns*
when the chosen RGB default would span families (the viewer falls back), never
fails.
"""

from __future__ import annotations

import json
import os
import warnings
from pathlib import Path, PurePath

from .dataset import grid_hash
from .grid_nest import assign_grid_families
from .manifest import Manifest, read_manifest

#: The FitsglConfig schema major version (matches ``FITSGL_SCHEMA_VERSION`` in TS).
FITSGL_SCHEMA_VERSION = 1


def _relative_posix(target: Path, start: Path) -> str:
    """``target`` relative to ``start`` as a '/'-separated, in-dir URL path.

    Refuses an absolute or ``../``-escaping result so the dataset directory stays
    web-root-relocatable (the SSG/embed serve it as the root).
    """
    rel = os.path.relpath(os.fspath(target), os.fspath(start))
    posix = PurePath(rel).as_posix()
    if PurePath(posix).is_absolute() or posix == ".." or posix.startswith("../"):
        raise ValueError(f"fitsgl-config: band manifest {target} is not under the dataset dir {start}")
    return posix


def _z0(manifest: Manifest, band_name: str):
    z0 = next((lvl for lvl in manifest.levels if lvl.z == 0), None)
    if z0 is None:
        raise ValueError(f"fitsgl-config: band {band_name!r} manifest has no z=0 level")
    return z0


def assign_grid_groups(manifests: list[Manifest], band_names: list[str]) -> list[int]:
    """Group indices (0-based, by first appearance) bucketing bands by their z=0
    grid via the advisory ``grid_hash``. Co-gridded bands share a group."""
    groups: list[int] = []
    seen: dict[str, int] = {}
    for manifest, name in zip(manifests, band_names):
        z0 = _z0(manifest, name)
        h = grid_hash(z0.wcs, manifest.native_shape)
        if h not in seen:
            seen[h] = len(seen)
        groups.append(seen[h])
    return groups


def default_view_dict(
    *,
    mode: str,
    band: str | None = None,
    r: str | None = None,
    g: str | None = None,
    b: str | None = None,
    stretch: str | None = None,
    colormap: str | None = None,
    north_up: bool | None = None,
    weights: dict[str, tuple[float, float, float]] | None = None,
    trilogy: dict[str, float] | None = None,
) -> dict:
    """Build the camelCase ``defaultView`` dict the contract expects.

    ``weights`` (band -> (wR, wG, wB), rgb mode only) becomes the contract's
    ``weights: [{band, weight}]`` list, seeding the weighted-trilogy composite;
    ``trilogy`` carries the producer-tuned knobs (noiselum / satpercent /
    noisesig / noisesig0) verbatim.
    """
    dv: dict = {"mode": mode}
    if mode == "rgb":
        dv["r"], dv["g"], dv["b"] = r, g, b
        if weights:
            dv["weights"] = [
                {"band": name, "weight": [w[0], w[1], w[2]]} for name, w in weights.items()
            ]
    else:
        if band is not None:
            dv["band"] = band
        if colormap is not None:
            dv["colormap"] = colormap
    if stretch is not None:
        dv["stretch"] = {"mode": stretch}
    if trilogy:
        dv["trilogy"] = dict(trilogy)
    if north_up is not None:
        dv["northUp"] = north_up
    return dv


def build_fitsgl_config(
    bands: list[tuple[str, str, str | Path]],
    output_path: str | Path,
    *,
    name: str,
    default_view: dict,
    title: str | None = None,
    catalog_url: str | None = None,
    band_stats: dict[str, dict] | None = None,
    band_pivots: dict[str, float] | None = None,
) -> dict:
    """Assemble + write ``fitsgl.json`` from already-built band pyramids.

    ``bands`` are ``(name, label, manifest_path)`` triples — ``name`` is the
    URL/dir-safe slug, ``label`` the human display string (the pyramids must
    exist; this only reads their manifests). ``band_stats`` (optional) maps a band
    name to a display ``stats`` block (e.g. ``{"histogram": {...}}``) the viewer's
    stretch panel shows without a live scan. ``band_pivots`` (optional) maps a band
    name to its pivot wavelength (microns), so the viewer's trilogy rainbow can
    order filters blue→red. Band tile URLs are written RELATIVE to the output
    file's directory. Returns the config dict (also serialized to ``output_path``).
    """
    output_path = Path(output_path)
    out_dir = output_path.parent
    band_names = [n for n, _, _ in bands]
    manifests = [read_manifest(Path(p)) for _, _, p in bands]
    groups = assign_grid_groups(manifests, band_names)
    families = assign_grid_families(manifests, groups)
    # Emit families only when one spans groups: otherwise family == group and the
    # file stays byte-identical to a pre-nesting build.
    emit_families = len(set(families)) < len(set(groups))

    band_entries: list[dict] = []
    for (bname, blabel, mpath), manifest, group, family in zip(bands, manifests, groups, families):
        z0 = _z0(manifest, bname)
        ps = z0.pixel_scale_arcsec
        grid: dict = {"group": group}
        if emit_families:
            grid["family"] = family
        if isinstance(ps, (int, float)) and ps == ps and ps not in (float("inf"), float("-inf")):
            grid["pixelScaleArcsec"] = float(ps)
        entry: dict = {
            "name": bname,
            "tiles": [_relative_posix(Path(mpath), out_dir)],
            "grid": grid,
            "label": blabel,
        }
        if band_pivots is not None and bname in band_pivots:
            entry["pivotUm"] = float(band_pivots[bname])
        if band_stats is not None and bname in band_stats:
            entry["stats"] = band_stats[bname]
        band_entries.append(entry)

    dataset: dict = {"name": name, "bands": band_entries}
    if title is not None:
        dataset["title"] = title
    if catalog_url is not None:
        dataset["catalog"] = {"url": catalog_url}

    _warn_if_rgb_spans_groups(default_view, band_entries)

    config = {"schemaVersion": FITSGL_SCHEMA_VERSION, "dataset": dataset, "defaultView": default_view}
    with output_path.open("w") as f:
        # allow_nan=False: a bare NaN/Infinity token is invalid JSON the browser rejects.
        json.dump(config, f, indent=2, sort_keys=False, allow_nan=False)
        f.write("\n")
    return config


def _warn_if_rgb_spans_groups(default_view: dict, band_entries: list[dict]) -> None:
    """Warn (not fail) when the RGB default's three bands share no grid family
    (neither co-gridded nor nested) — the composite can't form and the viewer
    falls back; the producer should know."""
    if default_view.get("mode") != "rgb":
        return
    group_of = {b["name"]: b["grid"].get("family", b["grid"]["group"]) for b in band_entries}
    roles = {role: default_view.get(role) for role in ("r", "g", "b")}
    groups = {role: group_of.get(name) for role, name in roles.items() if name is not None}
    distinct = set(groups.values())
    if len(distinct) > 1:
        warnings.warn(
            "fitsgl: the default RGB view spans grid families "
            f"({', '.join(f'{role}={roles[role]}(grid {g})' for role, g in groups.items())}) — "
            "these bands are neither co-gridded nor nested, so the RGB composite cannot form and the viewer "
            "will fall back. Choose co-gridded bands for the default RGB, or set a single-band default.",
            stacklevel=2,
        )
