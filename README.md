[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/keep0626/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/keep0626/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/c/png-squeeze-01-run-20261127)

# png-squeeze — lossless PNG re-encoder for screenshots

One program (`main.ts`, Node 22, no dependencies) answers a whole set of
eight 1280x720 screenshots: it reads `/input/<id>/image.png` and writes a
lossless, pixel-exact PNG to `/output/<id>/image.png` in as few bytes as it
can. Everything is implemented here from the PNG spec — decoder, encoder,
filter search and zlib strategy selection — using only Node's built-ins.

## How it works

1. **Decode** the input PNG (zlib inflate + unfilter) to raw RGBA pixels.
2. **Analyse** the pixels: count distinct colours, test for grey and opacity.
3. **Pick the cheapest colour representation** and try every applicable one,
   keeping the smallest encoded result:
   - at most 256 distinct colours → palette (colour type 3) + `tRNS` if any
     alpha is not opaque;
   - grey pixels → grey (type 0) or grey+alpha (type 4);
   - otherwise → RGB (type 2) if opaque, RGBA (type 6).
4. **Filter search**: for each candidate, try four filter strategies per
   image — per-row adaptive by minimum sum of absolute signed bytes,
   per-row adaptive by row entropy, fixed filter 0 (none), fixed filter 4
   (Paeth) — and keep the smallest. Filter 0 matters: on flat screenshots
   the raw bytes hold long exact repeats that LZ77 matches well, and
   filtering can break those runs apart.
5. **zlib**: each filtered stream is compressed at level 9 with memLevel 8
   and 9; the best is retried with the `Z_FILTERED` strategy. The smallest
   stream wins.
6. **Emit** a minimal PNG: `IHDR`, `PLTE`/`tRNS` when needed, one `IDAT`,
   `IEND`; bit depth 8, no interlacing.

The run is deterministic — fixed work per image, no clock, no randomness,
no I/O outside `/input`, `/output` and `/bot` — so two executions write
identical bytes. A full set takes about 18 seconds on this machine, inside
the 60-second wall budget.

## Practice set results

`grade-local` on the kit's practice set (house baseline fixed-paeth 1.0.0
scores about 420,399):

| instance | theme | bytes | scale bytes | points (x1,000) |
|----------|-------|------:|------------:|----------------:|
| i001 | flat  | 12,496 | 13,547 | 718,370 |
| i002 | rich  | 51,852 | 55,063 | 705,539 |
| i003 | alpha | 107,016 | 107,892 | 672,079 |
| i004 | grey  | 112,133 | 110,521 | 656,941 |
| i005 | flat  | 16,553 | 18,669 | 742,215 |
| i006 | rich  | 178,823 | 185,295 | 689,951 |
| i007 | alpha | 60,890 | 64,285 | 701,871 |
| i008 | grey  | 24,897 | 26,807 | 714,158 |
| **total** | | **564,660** | **618,379** | **score 700,141** |

8 of 8 answered, passed, two executions reproduced byte for byte.

## Run it

```sh
node main.ts
```

It reads `/input` and writes `/output` by default; `MAKEFUN_INPUT_DIR` and
`MAKEFUN_OUTPUT_DIR` override both paths (as the kit's starter does).

## License

MIT — see `LICENSE`.
