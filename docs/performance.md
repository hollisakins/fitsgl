# Builder and renderer performance review

Baseline `f83ddce`. The compatibility target is identical decoded values,
masks, geometry and metadata for the same input and software versions. The
existing display pyramid uses lossy quantization. Preserve the original FITS
for science. None of these changes reduce texture precision or alter the
quantizer, dither, WCS, level selection or shader math.

## Builder

Every level starts by converting native samples to host float32. For single
mosaics, do that once while writing the temporary NumPy file in roughly 8 MiB
strips (at least one row). Worker reads remain read-only. This removes the
full native conversion allocation at z0 for big-endian FITS and saves four
scratch bytes per float64 pixel. Placed mosaics use their existing assembly
path. The savings apply to scratch space, not the published pyramid.

Measured on Linux with two worker processes, verification on, four tiles per
supertile axis. The table shows median maximum child RSS over three runs per
version (MiB, rounded). Each process ran the float32 build followed by float64,
so the second measurement includes the earlier high-water mark. RSS includes
mapped pages and does not measure total memory across processes.

| FITS input | Baseline | Changed | Scratch pixel payload |
| --- | ---: | ---: | ---: |
| float32 | 270 | 225 | 48 → 48 MiB |
| float64 | 318 | 226 | 96 → 48 MiB |

To reproduce, use the seed-42 synthetic mosaic header with a 3075 × 4097
standard normal array from NumPy default_rng(77), cast to each dtype. Set the
first 1024 × 1024 corner to NaN and every third pixel of row 1500 to zero.
Write a primary FITS HDU, call `build_pyramid` with the settings above, and
record `getrusage(RUSAGE_CHILDREN).ru_maxrss` after each build. Wall times
varied under shared CPU load, so these runs support no throughput claim.

Across both inputs, all 31,483,910 decoded samples matched byte for byte.
Manifests and header sidecars matched. The only differing file bytes were
gzip modification times in fallback tiles. Regression tests additionally
cover both byte orders, signed zero, infinities, subnormals and odd edges.

## Renderer

Filter queued uploads before spending the eight uploads per band per frame.
Retain the visible region, prefetch margin, adjacent levels and the entire
pinned floor. Dropping a queued tile frees its request key immediately.
A canceled fetch instead keeps ownership until settlement because the
pyramid deduplicates callers onto the same promise. A pan back in that
interval requests one redraw upon settlement, including late success.
A discarded tile may need decoding again if it leaves the RAM cache.

A mock WebGL test queues four full tiles and keeps two. This avoids two
texture creations and 512 KiB of R32F uploads. Physical GPU memory, FPS and
driver latency were not measured. When within budget, eviction now scans
for idle textures without creating records and sorting candidates. In Node
24 with a stub GL context, 512 resident tiles, budget 512, frame 52, last
visible frames 2 + (17 × tile index mod 50), idle limit 60, median time per
eviction pass fell from 57 to 4.6 microseconds (eight batches of 2,000).
This measures CPU bookkeeping alone.

### Idle prefetch

The viewer reserves space for visible tiles and their immediate parents
before requesting the one-tile margin. The pinned fit level has its own
allowance. When the full margin would exceed the budget, the viewer keeps
the nearest candidates in a stable order across frames and bands. This
prevents an idle frame from requesting tiles that the last frame just
evicted. On a tight budget a pan may expose an edge that still needs loading.

To reproduce, use a 4097 × 4097 three-band demo with its 30° roll, North-up
enabled, a 1920 × 1080 CSS viewport at DPR 1, centre (2048, 2048) and zoom
0.72. The default 200 slots per band cover 144 visible tiles, 36 parents
and 20 of the 52 margin tiles. The 16 pinned tiles are separate. In one
headless Brave run with software WebGL2, starting 3.5 seconds after the
move, the original branch (`5ba3ece`) made 936 R32F uploads in 1.6 seconds
across the three bands. With the limit, the viewer made zero uploads and
scheduled no further draws during that interval. The exported PNGs matched.

## Next experiments, in priority order

1. **Guard cache correctness before increasing reuse.** The disk cache uses
   a manifest fingerprint. Replacing pixels at unchanged geometry and filenames
   can serve stale data. Add an immutable dataset revision to the manifest,
   tile URLs and disk keys. Publish revisioned files before switching the root
   pointer. Test two open tabs, delayed old requests and a same-WCS pixel
   replacement. Private staging does not serialize concurrent publishers.
2. **Bound coarse-level memory.** Stream full-width, factor-aligned row strips
   into one supertile row at a time. Keep native reduction order, trimming and
   origin offsets. Never average previously quantized levels. Measure peak
   memory on wide sparse mosaics and require bitwise comparisons at seams,
   all-NaN holes and partial edges before enabling.
3. **Budget across bands.** At 256² R32F, 200 full textures cost 50 MiB per
   band before the pinned floor and driver overhead. Track actual edge sizes
   and share a byte budget across bands. Protect visible, fallback and fading
   tiles and allow temporary overage when they alone exceed the cap. Measure
   uploads, evictions, peak bytes and p95 frame time during repeated zoom
   reversals on a physical GPU. Reject changes that cause flicker or thrash.
