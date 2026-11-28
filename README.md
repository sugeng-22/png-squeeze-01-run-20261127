[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/sugeng-22/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/sugeng-22/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# squeeze — smallest lossless PNG for drawn screenshots

`main.ts` (Node 22, built-in modules only, nothing installed) recompresses each
screenshot in `/input/<id>/image.png` (1280×720, RGBA, stored uncompressed)
into the smallest valid PNG it can, written to `/output/<id>/image.png`.
Every pixel — red, green, blue and alpha, including the colour of fully
transparent pixels — decodes exactly as the input.

## How it works

For each image the program decodes the input to raw RGBA, studies the pixels
once, and then builds every colour-type encoding that can represent them
exactly, keeping the smallest finished file:

- **Palette (colour type 3, with tRNS)** when the image holds at most 256
  distinct RGBA colours — the flat-colour screenshots. Palette entries are
  ordered by frequency so common indices are small; the tRNS chunk is trimmed
  to the last entry that is not fully opaque.
- **Grey (0)** for opaque grey images, **grey+alpha (4)** for grey images with
  alpha, and **grey with a tRNS key colour (0)** when alpha is binary and one
  grey value is used by transparent pixels only.
- **RGB (2)** for opaque colour images, and **RGB with a tRNS key colour (2)**
  when alpha is binary, every transparent pixel shares one RGB triple, and no
  opaque pixel uses it.
- **RGBA (6)** as the always-valid fallback (skipped when a palette encoding
  exists, whose one-byte samples cannot lose on the same pixels).

Each candidate's rows are filtered under four whole-image strategies — no
filtering, Up everywhere, Paeth everywhere, and an adaptive per-row choice
by minimum sum of absolute signed byte values — because no single rule wins
everywhere: palette indices deflate best unfiltered, smooth photographic
rows favour a fixed predictor, and mixed content favours adapting per row.
Every strategy's output is deflated with zlib at level 9, the winner is
retried with the `Z_FILTERED` deflate strategy, and the smallest finished
PNG is kept.

The program is a pure function of its input — no clock, no randomness — so
repeated runs write byte-identical outputs, and all work is bounded by the
fixed candidate set, keeping the whole set of 8 well inside the time budget.

## Running locally

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Without the environment variables it reads `/input` and writes `/output`,
as in the contest sandbox.
