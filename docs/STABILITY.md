# Stability tiers and ABI contracts

> Treat tier labels as the operational compatibility commitment between releases. Every package's current tier is recorded in [`scripts/pkgmap/layers.txt`](../scripts/pkgmap/layers.txt) and summarized in the [package map](packages.md).

Every importable package carries one of three tiers:

| Tier | What it means |
|---|---|
| `stable` | A breaking API change requires a `CHANGELOG` entry with a migration path and a line in [`.github/api-breaks.txt`](../.github/api-breaks.txt). |
| `experimental` | Active development surface. APIs may change across minor releases; pin an exact GoSX tag and run the consumer corpus before changing versions. |
| `internal-use` | Supporting package for the compiler, runtime, or CLI. Do not import directly from application code; it may move under `internal/`. |

## Changing a tier

Each package matches a row in [`scripts/pkgmap/layers.txt`](../scripts/pkgmap/layers.txt); a row can cover a subtree and the longest match wins. Edit the row, then run `go run ./scripts/pkgmap` to regenerate [`docs/packages.md`](packages.md). Any package without a matching row fails `go test ./scripts/pkgmap`.

> **Scope of `scene`:** `scene` is marked `stable` in [`scripts/pkgmap/layers.txt`](../scripts/pkgmap/layers.txt) for the enforced rows in the [Scene3D v1 contract](scene3d-v1-support.md) (`scene/harness/testdata/v1-corpus.json`). Experimental rendering features outside those rows still require explicit opt-in capabilities.

## The exported API gate

`make test-api` compares the exported Go API with the newest release tag in the history of your branch. It needs full history and tags, and the first run downloads a pinned version of [`apidiff`](https://pkg.go.dev/golang.org/x/exp/cmd/apidiff).

| Tier | What the gate does |
|---|---|
| `stable` | Fails on an incompatible change unless [`.github/api-breaks.txt`](../.github/api-breaks.txt) lists it and `CHANGELOG.md` names the symbol in backticks under a `### Breaking` heading above the last release. Fails on a new exported function, method, type, constant or variable with no doc comment; `Error`, `Unwrap`, `Is`, `As` and `String` methods need none. |
| `experimental` | Prints the incompatible changes as a list to paste into the pull request. It does not fail. |
| `internal-use` | Ignores the package, except for a type that a `stable` package shows to its callers. |

An incompatible change is one that `apidiff` reports, or:

- a narrower type parameter list or a different constraint interface;
- a struct tag on an exported field that changed or went away, or a new `json` tag that renames a field (on an embedded field, any `json` name). This counts for an unexported struct too, if a `stable` package shows it;
- a changed package name;
- a change to a type under `internal/`, or in an `internal-use` package, that a `stable` package shows to its callers, for example through an alias;
- a change to an `experimental` type that a `stable` type embeds or aliases;
- a `stable` package moved to another tier. A maintainer decides that.

A package takes the stricter of its row in `scripts/pkgmap/layers.txt` at the release and today. A nested module with a `stable` package, such as `hub/webtransport`, is compared too, and removing its `go.mod` is a break.

To accept a break, copy the line the gate prints into `.github/api-breaks.txt` and add the pull request (`#123` or `pending`) and an upgrade note, separated by tabs. The gate fails on an entry that matches no change, and on an empty or placeholder note. Name the symbol in the changelog as apidiff does, or, for a type that callers know by another name, by the exported name that shows it. After a release, set `# Baseline:` to the new tag and delete the entries that the gate then calls stale. Until then the gate also compares with the baseline, so only real entries pass.

Limits:

- The gate checks Linux/amd64 and js/wasm builds, so it does not see declarations built only for other platforms.
- It does not report a change to the release number in the root `Version` constant.
- A type that moved and left an alias to an identical type is still reported. Record it with the note `no action needed: alias to an identical type`, and name each symbol that the gate lists under `### Breaking` all the same.
- A generic type whose constraint widens from `comparable` to `any` is still reported.
- For an exported variable with no declared type, the gate follows the type of its literal or conversion, or the function it calls, not the arguments. It does not follow an unexported function.
- It does not report a changed method or field of an unexported type under `internal/` or in an `internal-use` package, apart from struct tags.
- For a type declared once for each build, it cannot tell which old tags belong to which build, so tags that two builds swap pass.
- A changed field can be reported as `changed from T to T` on its type, without the name of the field.

## Versioned binary ABI contracts

GoSX uses little-endian, magic-prefixed binary wire formats at hot engine, physics, animation, and signal boundaries so steady-state frame loops avoid JSON marshaling and heap allocations. Unknown versions, trailing bytes, or truncated headers fail closed.

| ABI | Magic & version | Defining files | Wire layout & contract | Compatibility & allocation guarantees |
|---|---|---|---|---|
| `GSXI` | Magic `"GSXI"`, version `1` | [`scene/instance_stream.go`](../scene/instance_stream.go) and the browser instance-stream decoder | 24-byte LE header (`magic[4]`, `version[1]`, `kind[1]`, `reserved[2]`, `revision[8]`, `count[4]`, `idLen[2]`, `reserved[2]`), UTF-8 `BatchID` padded to 4-byte alignment, then `Count * Kind.Stride()` `float32`s (`16` = Transform, `20` = TransformColor, `18` = SkinnedPose). Kind `3` (QuantizedTRS) puts a 24-byte cell (origin xyz, step xyz, `float32` LE) before `Count * 5` `uint32` words (20 bytes per instance). | 4-byte aligned payload enables zero-copy `Float32Array` views in browser WASM/JS; `Revision` must strictly increase per `BatchID`; `EncodeInto` allocates zero bytes once capacity holds peak frame size. |
| `GSXP` | Magic `"GSXP"`, version `1` (`uint32`) | [`physics/state_binary.go`](../physics/state_binary.go) | 44-byte LE header (`binaryHeaderSize = 44`), followed by fixed-layout deterministic body (`169 B + len(ID)`), character, trigger-pair (`8 B`), contact-manifold (`9 * 8 B`/pt), and constraint (`1 + 21*8 + 1 B`) records. | Deterministic fixed-order snapshot for rollback/netplay state save & restore; `AppendBinary` allocates zero bytes when pre-sized to `BinarySize()`; `UnmarshalBinary` rejects version mismatch, truncation, or trailing bytes. |
| `GSA2` | Magic `"GSA2"` (v2 animation frame) | [`motion/animgraph/frame.go`](../motion/animgraph/frame.go) | LE clip-name string table (`u16` count + length-prefixed UTF-8), then `u16` model count and per-model `u16` ID, `u32` `RigHash`, `f32` `dt`, `u8` flags (bits 0–1 LOD joint detail, bit 2 root placement, bit 3 placement-only, bit 5 morph weights), layers/samples (`11 B`/sample), IK chains (bits 0–4), look-at chains, and optional morph weights. | `FrameEncoder.Encode` reuses internal scratch buffers for zero steady-state allocations; placement-only flag (bit 3) and optional morph-weight section (bit 5) maintain compact backward-clean frame decoding. |
| `GSXR` | Magic `"GSXR"` (`0x52585347` LE); Ring v`1`, Frame v`2` | [`engine/ring.go`](../engine/ring.go), [`client/bridge/gsxr.go`](../client/bridge/gsxr.go) | **v1 shared-memory ring (`GSXRRingVersion = 1`):** 80-byte (`20 x uint32`) slot stride (4 header words + 16 payload words = up to 16 `float32`s or 64 UTF-8 bytes) with ops `GSXROpSetBool` (`10`)..`GSXROpSetNull` (`16`) and target flags `GSXRTargetDOM`/`GSXRTargetGPU`. **v2 batch frame (`GSXRFrameVersion = 2`):** 24-byte LE header (`GSXRFrameHeaderBytes`), `GSXRFrameFlagChangedOnly`, `SignalTable` `uint32` IDs, and binary tags `GSXRKindNull` (`0`)..`GSXRKindMap` (`9`) bounded to depth `128`. | Zero-JSON binary SharedSignal transport across WASM workers, Hub WebSockets, and DOM/GPU targets; `GSXRRingVersion` and `GSXRFrameVersion` are checked strictly on decode. |
