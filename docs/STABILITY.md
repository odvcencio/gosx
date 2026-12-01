# Stability tiers and ABI contracts

> Treat tier labels as the operational compatibility commitment between releases. Every package's current tier is recorded in [`scripts/pkgmap/layers.txt`](../scripts/pkgmap/layers.txt) and summarized in the [package map](packages.md).

Every importable package carries one of three tiers:

| Tier | What it means |
|---|---|
| `stable` | A breaking API change requires a `CHANGELOG` entry with a migration path and a clean run of the consumer corpus (`scripts/corpus/run.sh`) first. |
| `experimental` | Active development surface. APIs may change across minor releases; pin an exact GoSX tag or follow the promotion gate criteria below. |
| `internal-use` | Supporting package for the compiler, runtime, or CLI. Do not import directly from application code; it may move under `internal/`. |

## Changing a tier

Each package matches a row in [`scripts/pkgmap/layers.txt`](../scripts/pkgmap/layers.txt); a row can cover a subtree and the longest match wins. Edit the row, then run `go run ./scripts/pkgmap` to regenerate [`docs/packages.md`](packages.md). Any package without a matching row fails `go test ./scripts/pkgmap`.

## Pre-v1 readiness promotion criteria

The table below tracks how the `experimental` subsystems in [`scripts/pkgmap/layers.txt`](../scripts/pkgmap/layers.txt) progress from `experimental` toward `stable` across pre-v1 `0.x` minor releases. A package remains `experimental` until all listed gates pass on the consumer corpus and its row in `layers.txt` is promoted.

| Area | Key packages | Current tier (`layers.txt`) | Release track | Promotion readiness gates |
|---|---|---|---|---|
| `game` | `game`, `game/actions`, `game/audio`, `game/audio/worklet`, `game/boot`, `game/camera`, `game/flow`, `game/focus`, `game/kitui`, `game/navmesh`, `game/netsync`, `game/replay`, `game/settings`, `game/teamai` | `experimental` | pre-v1 (0.x) | Zero-alloc audio worklet HRTF & acoustic occlusion (`game/audio/worklet`, `game/audio/occlusion.go`); 3D navmesh bake/query parity (`game/navmesh`); deterministic replay scrubbing (`game/replay`); clean consumer corpus pass (`scripts/corpus/run.sh`). |
| `physics` | `physics`, `physics/ccd.go`, `physics/ragdoll.go`, `physics/state_binary.go`, `physics/hubrunner` | `experimental` | pre-v1 (0.x) | Cross-architecture `det` bit-exact simulation (`js/wasm`, `amd64`, `arm64`); deterministic CCD & active ragdolls; zero-alloc `GSXP` v1 binary state round-trips; `detlint` clean. |
| `motion/animgraph` | `motion`, `motion/animgraph`, `motion/animgraph/fullbody_ik.go`, `motion/animgraph/motionmatch.go`, `motion/animgraph/frame.go` | `experimental` | pre-v1 (0.x) | Full-body IK & motion-matching parity; steady-state zero-alloc `GSA2` frame encoding (`FrameEncoder`); glTF clip conformance across `scene/harness`. |
| `room` | `room`, `room/advance`, `room/group`, `room/identity`, `room/mode`, `room/store`, `room/wire` | `experimental` | pre-v1 (0.x) | Authoritative room reconciliation with `game/netsync`, durable `room/store` recovery, bounded `room/wire` message sizes, and soak testing under packet loss/rejoin. |
| `netplay` | `netplay`, `netplay/client`, `netplay/dgram`, `netplay/hubnet`, `netplay/signal`, `netplay/webrtc` | `experimental` | pre-v1 (0.x) | N-player deterministic rollback, bounded fixed-slot `netplay/dgram` queues, WebTransport & WebRTC data-channel fallback over `netplay/hubnet`, and replay determinism verification. |
| `render/gpu` | `render/gpu`, `render/gpu/jsgpu`, `render/gpu/headless`, `render/gpu/stub`, `render/bundle`, `render/compute/bus` | `experimental` | pre-v1 (0.x) | Browser WebGPU vs `headless` parity (`render/gpu/headless`), Scene3D v1 contract closure in [`docs/scene3d-v1-support.md`](scene3d-v1-support.md), VisBuffer/VSM/RenderGraph/GI/PathTracer capability gating, and indexed pipeline key caching (`pipeline-idb-cache.ts`). |
| `assetpipe` | `assetpipe`, `assetpipe/hlod`, `assetpipe/impostor`, `assetpipe/meshlet`, `assetpipe/motionbake`, `assetpipe/navbake`, `assetpipe/synth`, `assetpipe/worldstream`, `assetpipe/texture` | `experimental` | pre-v1 (0.x) | Reproducible pure-Go asset builds (`meshlet`, `hlod`, `impostor`, `motionbake`, `navbake`, `synth`, `worldstream`), content-addressed variant manifests, and zero silent format fallbacks. |
| `desktop` | `desktop`, `desktop/applog`, `desktop/bridge`, `desktop/enginehost`, `desktop/sidecar` | `experimental` | pre-v1 (0.x) | Linux (`vulkan`), Windows (`d3d12`), and macOS (`metal`) WebGPU parity matrix (`desktop/enginehost/webgpu_parity.go`), signed Windows MSIX/AppInstaller (`cmd/gosx`), and `desktop/bridge` native engine host stability. |
| `lsp` | `lsp`, `lsp/selena_elio.go` | `experimental` | pre-v1 (0.x) | Deterministic diagnostics/completions/hover for `.gsx`, `.sel` (Selena), and Elio compute/graph contracts; Lantern Studio two-way writeback (`dev/studio.go`); zero crash on malformed inputs. |

> **Note on `scene`:** `scene` is already marked `stable` in [`scripts/pkgmap/layers.txt`](../scripts/pkgmap/layers.txt), scoped to the enforced rows in [`docs/scene3d-v1-support.md`](scene3d-v1-support.md) (`scene/harness/testdata/v1-corpus.json`). Experimental rendering features newer than the enforced rows remain gated by explicit opt-in capabilities.

## Versioned binary ABI contracts

GoSX uses little-endian, magic-prefixed binary wire formats at hot engine, physics, animation, and signal boundaries so steady-state frame loops avoid JSON marshaling and heap allocations. Unknown versions, trailing bytes, or truncated headers fail closed.

| ABI | Magic & version | Defining files | Wire layout & contract | Compatibility & allocation guarantees |
|---|---|---|---|---|
| `GSXI` | Magic `"GSXI"`, version `1` | [`scene/instance_stream.go`](../scene/instance_stream.go), [`client/runtime/scene3d/instance-stream.ts`](../client/runtime/scene3d/instance-stream.ts) | 24-byte LE header (`magic[4]`, `version[1]`, `kind[1]`, `reserved[2]`, `revision[8]`, `count[4]`, `idLen[2]`, `reserved[2]`), UTF-8 `BatchID` padded to 4-byte alignment, then `Count * Kind.Stride()` `float32`s (`16` = Transform, `20` = TransformColor, `18` = SkinnedPose). | 4-byte aligned payload enables zero-copy `Float32Array` views in browser WASM/JS; `Revision` must strictly increase per `BatchID`; `EncodeInto` allocates zero bytes once capacity holds peak frame size. |
| `GSXP` | Magic `"GSXP"`, version `1` (`uint32`) | [`physics/state_binary.go`](../physics/state_binary.go) | 44-byte LE header (`binaryHeaderSize = 44`), followed by fixed-layout deterministic body (`169 B + len(ID)`), character, trigger-pair (`8 B`), contact-manifold (`9 * 8 B`/pt), and constraint (`1 + 21*8 + 1 B`) records. | Deterministic fixed-order snapshot for rollback/netplay state save & restore; `AppendBinary` allocates zero bytes when pre-sized to `BinarySize()`; `UnmarshalBinary` rejects version mismatch, truncation, or trailing bytes. |
| `GSA2` | Magic `"GSA2"` (v2 animation frame) | [`motion/animgraph/frame.go`](../motion/animgraph/frame.go) | LE clip-name string table (`u16` count + length-prefixed UTF-8), then `u16` model count and per-model `u16` ID, `u32` `RigHash`, `f32` `dt`, `u8` flags (bits 0–1 LOD joint detail, bit 2 root placement, bit 3 placement-only, bit 5 morph weights), layers/samples (`11 B`/sample), IK chains (bits 0–4), look-at chains, and optional morph weights. | `FrameEncoder.Encode` reuses internal scratch buffers for zero steady-state allocations; placement-only flag (bit 3) and optional morph-weight section (bit 5) maintain compact backward-clean frame decoding. |
| `GSXR` | Magic `"GSXR"` (`0x52585347` LE); Ring v`1`, Frame v`2` | [`engine/ring.go`](../engine/ring.go), [`client/bridge/gsxr.go`](../client/bridge/gsxr.go) | **v1 shared-memory ring (`GSXRRingVersion = 1`):** 80-byte (`20 x uint32`) slot stride (4 header words + 16 payload words = up to 16 `float32`s or 64 UTF-8 bytes) with ops `GSXROpSetBool` (`10`)..`GSXROpSetNull` (`16`) and target flags `GSXRTargetDOM`/`GSXRTargetGPU`. **v2 batch frame (`GSXRFrameVersion = 2`):** 24-byte LE header (`GSXRFrameHeaderBytes`), `GSXRFrameFlagChangedOnly`, `SignalTable` `uint32` IDs, and binary tags `GSXRKindNull` (`0`)..`GSXRKindMap` (`9`) bounded to depth `128`. | Zero-JSON binary SharedSignal transport across WASM workers, Hub WebSockets, and DOM/GPU targets; `GSXRRingVersion` and `GSXRFrameVersion` are checked strictly on decode. |
