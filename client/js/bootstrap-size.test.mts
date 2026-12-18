import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test, { before } from "node:test";
import sizeBudgetPolicy from "./size-budget-policy.ts";

const { evaluateSizeBudget } = sizeBudgetPolicy as any;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..", "..");
const runFile = promisify(execFile);
let runtimeRoot = "";
let runtimeFiles: Record<string, string> = {};
before(async () => {
  runtimeRoot = (await runFile("nice", ["-n", "15", "go", "run", "-p", "4", "./runtimetest/cmd/root"], {
    cwd: repoRoot,
    env: { ...process.env, GOWORK: "off" },
    encoding: "utf8",
  })).stdout.trim();
  runtimeFiles = JSON.parse(fs.readFileSync(path.join(runtimeRoot, "runtime-test-files.json"), "utf8"));
});

// 18 December 2026. Frame caching and draw bundle reuse bring the labeled
// WebGPU route to 438700 gzip and 378415 Brotli bytes, and the labeled WebGL
// route to 403351 gzip and 349931 Brotli bytes. Only targets exceeded by
// the measured build move to the passing minimum. Allowances stay fixed.
// 12 December 2026 (crowd shadows and instanced geometry). Only exhausted targets move
// to measured minima under the existing error allowance.
// 11 December 2026 (WebGL retained shadow casters). The complete-stream
// check adds 54 raw bytes. WebGL measures 114085 gzip and 99037 Brotli,
// the monolith 711775 gzip and 579069 Brotli. Only exhausted targets
// move to the minimum under the existing allowance.
// 11 December 2026 (direct Scene3D collider tracks and world-space shells).
// The shared Scene3D chunk measures 191499 gzip and 162623 Brotli bytes.
// The monolith measures 711718 gzip and 579044 Brotli bytes. Only exhausted
// compressed targets for those bundles and the five routes that include
// Scene3D move to their measured passing minima. Size allowances are unchanged.
// 8 November 2026 (Environment.Terrain, Scatter, Wind and OceanShoreline): the
// terrain, scatter-band and wind code ships in the new lazy chunk
// bootstrap-feature-scene3d-terrain.js. The shared chunks carry only the hooks
// that call it (one per renderer pass), the environment and scatter fields in
// the scene normalizer, the shoreline slot in the ocean packing, the terrain
// term in the shadow fit and the instanced wind sway in both renderers. Merged
// with main at 718e37a2db, they add 1,103 raw / 337 gzip / 283 Brotli bytes to
// bootstrap-feature-scene3d.js, 1,925 raw / 581 gzip / 466 Brotli to the WebGL
// chunk, 1,833 raw / 586 gzip / 795 Brotli to the WebGPU chunk and 4,869 raw /
// 1,375 gzip / 1,665 Brotli to the monolith. Only exhausted targets (the
// monolith, the three Scene3D chunks and the four Scene3D route entries) move,
// to their exact passing minima; allowances and every other target stay fixed.
// The page's engine context gains trimCalls, which an engine that answers calls
// from a goroutine asks for, from the event loop, to drop the answered calls of
// a mailbox in one step. It adds 223 raw / 57 gzip bytes to the monolith, 17
// Brotli bytes to the engines chunk, 211 raw / 47 Brotli bytes to the video
// route and 223 raw / 71 gzip / 54 Brotli bytes to each Scene3D route that
// carries the engines chunk. Against main's targets (e023360230, with planar
// mirror participation), the merged bundles exceed the monolith's three by 223
// raw / 112 gzip / 243 Brotli and the three Scene3D route entries with labels by
// 212 to 223 raw / 71 gzip and 52 to 54 Brotli bytes. Only those breached targets
// move to their passing minima; allowances and every other target stay fixed.
// The same 54 Brotli bytes reach the wire on the docs routes that load the engines
// chunk (/, /demos/scene3d/ and /demos/water). Their jsWireBytes and
// frameworkJsWireBytes caps in perf/budgets/wire.json rise by 54 each, and the
// totalWireBytes caps of / and /demos/scene3d/ by 50 and 44, to the values that
// hosted wire run 40817266098 measured at ce7b0e3524, with the reason recorded in
// each route's raise map.
// Keeping tone mapping and FXAA while adaptive quality suppresses post effects,
// appending FXAA for a canvas that was antialiased, skipping a suppression that
// sheds nothing, and weighing the chain the renderer drew and the FXAA pass that
// suppression appends before it suppresses add, against main,
// 1317 raw, 470 gzip and 322 Brotli bytes to bootstrap-feature-scene3d.js,
// 294 raw, 128 gzip and 189 Brotli bytes to the WebGL chunk, and
// 1657 raw, 419 gzip and 134 Brotli bytes to the monolith. The targets
// those sizes exceed (the monolith's three, the Scene3D chunk's three, and the
// four Scene3D route entries) move to the smallest value that clears the new
// size. Allowances and other targets stay fixed.
// Scene defaults review moves exhausted targets to measured minima: vessel
// raw +1, monolith raw +619, labeled WebGL Brotli +148 and device-loss-route
// Brotli +155. Allowances and other targets stay fixed.
// Keeping skinned output alive until a TAA frame submits adds 57 Brotli
// bytes over the monolith cap and 45 over the WebGPU chunk and route caps.
// Its three WebGPU routes also exceed their gzip caps by two bytes. Move
// the exhausted targets by those measured deltas, retaining allowances.
// Contact shadows and TAA add bounded depth rays and temporal resolve.
// Targets increase only where measured output breaches the governed allowance.
// Zoom input and damping ship only in the prop-gated lazy chunk.
// Budgets cover its measured size; base growth is limited to adapter and load hooks.
// Merge retains the existing public-clock allocations from main and the
// branch allocations; shared allowances are unchanged.
// Merge retains main's existing asynchronous shader startup allocations.
// Public engine state/lifetime and Scene3D camera/readiness/geometry commands add
// measured bytes. Geometry resolution ships once with scene mounts, not again
// in commands; actual scene+commands+one renderer grows 2.45–2.52KB Brotli. Only
// eight breached targets increase to the exact minimum; allowance policy is fixed.
// Useful authored capability fallbacks keep a terminal marker without an alert
// overlay. Its generic detection adds 516 raw bytes to selective routes; only
// five affected aggregate targets move to their measured minimum, with the same
// allowances (280 Brotli bytes on the pin; 255 on current main).
// Current-main integration measures these same surfaces after its newer loader
// changes; targets below use that merged output rather than the minimal pin.
// Spatial thickness, geometric specular AA and selective MRT bloom add 9,867
// raw bytes to the monolith and 5,904 to the labeled/minimal WebGPU routes.
// Common shader-field registry construction removes generic video-route growth.
// Only six breached targets move to their measured minimum; allowance policy
// and every unaffected metric stay fixed. The real generated-bundle optics
// oracle validates both backends, including opaque and custom-signal coverage.
// Retaining ordinary skeletal bind streams adds 416 raw and 133 Brotli bytes
// to Scene3D. Five breached targets are updated to cover measured growth;
// shared allowances and every unaffected metric remain unchanged.
// Supported rich-material device negotiation adds 155 monolith / 153 route raw
// and 21 route Brotli bytes; only breached targets move to exact minima.
// Detail shader scope and the WebGL sampler boundary add 78 monolith raw
// and 141 WebGL Brotli bytes; only exhausted targets move to exact minima.
// Submitted-frame outcomes and requested color membership, together with scoped
// packed poses, measure 1,939,874 monolith raw bytes and 73,972 WebGL Brotli
// bytes. Only these two exhausted targets move to their exact minima; the
// 65,536-byte monolith allowance, 5% policy and all other targets stay fixed.
// Dispatch marker ownership and ABI-4 compatibility add measured bytes on main.
// Only five exhausted targets move to exact minima; allowance policy stays fixed.
// Declarative binding target and URL allowlists measure 1,942,631 monolith raw
// bytes and 151,413 raw / 37,946 Brotli lite bytes. Only these three exhausted
// targets move to exact minima; shared allowances stay fixed.
// Stable material owners and the review fixes use the exact measured minima.
// Only exhausted targets change; every size allowance and policy is retained.
// Authored shader-key reuse adds a bounded per-renderer index. Only exhausted
// measured targets move to their minimum; allowance policy stays unchanged.
// Post-effect canvas AA and its display-space fallback retain main's shadow
// buffer reuse. Only seven exhausted bundle/route/renderer-set targets move to
// measured minima; size allowances and every other target stay fixed.
// Enhanced read forms retain repeated controls and submitter values. Only the
// exhausted monolith gzip target moves by 16 bytes to the measured minimum;
// size allowances and every other target remain fixed.
// Hub lifecycle events add 131 raw bytes to the monolith and hubs chunk.
// Only the two exhausted raw targets move to their measured minima; all
// existing compressed targets, route limits and allowance policy stay fixed.
// Lossless signed-integer props add 6 gzip / 338 Brotli monolith bytes. Move
// only the exhausted reviewed targets by 3 gzip / 54 Brotli bytes to measured
// minima; the 16,384-byte allowances, all other targets, and policy stay fixed.
// Typed motion tracks add shared vector/quaternion transform expansion and a
// demand-loaded value formatter. Only the five exhausted targets move to their
// exact measured minima; all allowance policy, static zero-byte invariants,
// optional-track targets and other route targets remain unchanged.
// Direct Go-WASM signal JSON handoffs add 490 raw bytes to the monolith.
// Move only exhausted generated targets to the measured passing minima;
// preserve every warning/error allowance and route-fraction limit.
// Crowd batch records (one bundle record per WebGL crowd batch, a retained
// batch cache, and a camera-independent prepared-scene signature) add 7,591
// raw / 2,499 gzip / 2,268 Brotli bytes to the monolith. Only the exhausted
// targets move, each to its exact measured minimum: the monolith, the Scene3D
// core chunk (raw, gzip), the WebGL chunk (Brotli) and four Scene3D route
// totals. Allowances, route fractions and zero-byte invariants stay unchanged.
// Partial motion frames (GSP5 decode, queue merge, slot ranges) and the crowd
// batch parent node (shader matrix, parent lookup, world bounds, picks) add 2,922
// raw / 981 gzip / 626 Brotli bytes to the monolith and 1,514 / 592 / 564 to the
// command chunk. Only the exhausted targets move, each to its exact measured
// minimum under the unchanged allowances: the monolith (all three), the Scene3D
// core chunk (raw, gzip), the WebGL chunk (Brotli), the command chunk (all
// three) and the Scene3D route totals that include them.
// Visitor repairs preserve fitted Water poses, current shape optics, and
// packed GPU-driven shader/material readiness.
// Opt-in rigid preparation shares normalized CPU geometry with first hydration.
// Combined exhausted targets use measured passing minima; every allowance and
// route-fraction policy stays fixed.
// Merging main into the integration branch combines both sides' growth. Each
// exhausted target (monolith, WebGL Brotli, WebGPU chunk, and the four Scene3D
// route totals) moves to the smallest value that passes under the unchanged
// allowance policy; the larger of the two sides' targets was the starting point.
// Mount-owned model scopes bound decoded-model residency. The cache repair adds
// 1,775 raw / 464 gzip / 596 Brotli bytes to the monolith and
// 1,765 / 481 / 171 to Scene3D core. Only exhausted targets below move to their
// measured minimum; warning/error allowances and route fractions stay fixed.
// Authored vertex texture sampling and the WebGL device gate add 74 raw /
// 264 gzip / 316 Brotli bytes to the monolith. Paired stage selection reduces
// the combined lazy renderer Brotli by 50 bytes. Only exhausted targets move
// to exact measured minima; allowances and route fractions remain fixed.
// Retained WebGL instance streams add 756/305/203 monolith raw/gzip/Brotli
// bytes and 654/261/233 to its lazy chunk. Only exhausted targets move to
// their measured minima; allowances and unaffected targets stay fixed.
// Camera/orbit synchronization and attainable floors add 488 Brotli bytes
// to Scene3D core. Only exhausted targets move to measured passing minima;
// all size allowances and route-fraction limits remain unchanged.
// Hierarchical spin uses an optional chunk; parent links and loader dispatch
// add measured base bytes. Only exhausted targets move to the exact minimum;
// size allowances and the existing physical source/function caps are unchanged.
// Parented instance streams and crowd tints reuse retained buffers; parent links and loader dispatch
// shared CPU preparation adds measured base bytes. Only exhausted targets move to the exact minimum;
// size allowances and the existing physical source/function caps are unchanged.
// Retained local binary poses add 2491 raw bytes to the optional command runtime and
// 363 raw bytes to the Scene3D base. Only exhausted targets move; allowances stay fixed.
// 2026-11-01: the drawn water's frame for an external-pose host (Scene3D.OceanWater: the per-mount
// record and the loader entry) adds 497 raw / 212 gzip / 151 Brotli bytes to the Scene3D core chunk,
// 258 / 82 / 111 to the command chunk and 502 / 201 / 182 to the monolith; the engine-worker host's
// ocean.watch / ocean.water relay adds 676 / 223 / 212 to that chunk. The ocean-fft chunk grows
// 464 / 99 / 137 inside its own headroom. Only exhausted targets move to the measured minima
// (measured value minus the allowance); allowances and route fractions stay fixed.
// 1 November 2026 (night sky, Sky.Night; merged with the water frame from #778): the shared night terms and ocean moonlight add to the Scene3D base chunk, and one
// night shader array to each renderer chunk. The merged tree measures bootstrap.js raw 2,072,212, gzip 579,821, brotli 475,728; bootstrap-feature-scene3d.js raw 680,602,
// gzip 194,799, brotli 165,596; the WebGL chunk raw 297,752, gzip 88,688, brotli 77,172; the WebGPU chunk raw 494,597, gzip 131,310, brotli 111,373. Only the exhausted targets of these
// files and of the four routes that carry them move, to their exact minima under the unchanged allowance. The ocean FFT chunk is unchanged by this branch.
// 2026-11-01 (drawn water heights at host-given points, Scene3D.OceanWater's SetProbe and ReadProbe): the
// per-mount probe record rides the existing water record, so the Scene3D core chunk grows 215 raw / 48 gzip /
// 87 Brotli bytes (the Gerstner reading's tier, the submitted-frame gate), the command chunk 38 / 15 / 24 and the
// monolith 217 / 73 / 338. The engine-worker host's ocean.points relay and trimmed sink add 390 / 153 / 151 to that
// chunk. The lazy ocean query chunk (Gerstner readings for a host's probe) adds 384 / 184 / 158, inside its own
// headroom. The lazy ocean-fft chunk, which a page loads only when its ocean has a spectrum, adds 11,507 raw /
// 3,774 gzip / 3,326 Brotli bytes (the WebGPU compute pass and the WebGL2 float-target pass with its fenced pixel
// buffers; the approved raise was 3,059 Brotli). Only exhausted targets move to the measured minima (measured
// value minus the allowance); allowances and route fractions stay fixed.
// 2026-11-02 (one shared TextDecoder for patch mailboxes): the module-level decoder adds 18 raw / 19 gzip / 17 Brotli
// bytes to bootstrap.js and bootstrap-runtime.js, and up to 22 bytes to each route that carries them. Only exhausted
// targets move, to their exact minima under the unchanged allowance.
// 2026-11-01 (Elio v0.6.0 ocean kernels, fixing the ocean_probe half-texel offset): the lazy ocean-fft chunk changes by +22 raw / +19 gzip / -47 Brotli bytes.
// Only the exhausted gzip target moves to the measured minimum; allowances and route fractions stay fixed.
// The reviewed disclosure loader, navigation error handling, document snapshot cache,
// and Scene3D shadow bindings change the generated chunks and route totals. The
// affected targets use the smallest passing values under the existing allowances.
// Local environment probes ship their residency code as a content-gated chunk.
// Shared bundle and route targets move only where measured output exceeds the
// existing allowance. The separate probe chunk has its own delivery budget.
// Clustered lighting gates its binner by scene content. The shared WebGPU frame
// binding and shader hook raise only the exhausted bundle and route targets.
// Spotlight bounds live in the optional chunk. Cumulative upload counters
// raise exhausted bundle and route targets by their measured overage.
// Packed cluster indices add a shader decode and an ABI check. Only targets
// that exhaust their existing allowance move to the measured passing size.
// Retained WebGPU light and surface uploads and Elio mip-view reuse grew
// three bundles. Exhausted bundle and route targets use the measured minima.
// Elio's grid kernels load with clustered lighting. The renderer adds
// packed list addressing and compute timestamps. Targets use measured minima.
// 3 December 2026: shared Elio shaders after runtime naming merge 44b453aafc.
// Only the seven exhausted bundle/route targets move to measured passing minima;
// all size allowances and route-fraction limits remain fixed.
// 2026-12-03: the shared script loader removes duplicate DOM and loading code.
// Lower affected targets by the measured saving; keep governed allowances fixed.
// host-compat now owns the core and has its own measured budget.
// Scoped orbit controls share drag setup across fly and orbit. The raw
// monolith and Scene3D chunk both shrink. Update only exhausted compressed
// targets to their measured minima, including routes that load this chunk.
// The allowance policy stays unchanged.
const budgets = [
  { file: "../runtime/host/host-compat.js", raw: 6869, gzip: 1502, brotli: 1317 },
  // Per-cluster culling ships here. The targets use the minimum passing sizes
  // for 6860 raw, 2863 gzip, and 2634 Brotli bytes.
  { file: "bootstrap-feature-scene3d-clustered-lights.js", raw: 16198, gzip: 5319, brotli: 4867 },
  { file: "bootstrap-feature-scene3d-environment-probes.js", raw: 4456, gzip: 1852, brotli: 1705 },
  // Optional document views; no new payload on pages without the binding.
  { file: "bootstrap-feature-hub-document.js", raw: 7330, gzip: 3074, brotli: 2801 },
  // Netplay's browser binding loads only for a page that calls RequireFeature("netplay");
  // no existing bundle changed size (measured 4353 raw / 1772 gzip / 1639 Brotli).
  { file: "bootstrap-feature-netplay.js", raw: 4400, gzip: 1800, brotli: 1650 },
  // The engine-worker host loads only for a page with a Thread: worker engine, so no other
  // bundle or route changed. It had no entry before. Call watchdog, status signal, worker
  // policy, view acknowledgements and vessel forwarding grew it from 28462 / 9351 / 8682 to
  // 33566 raw / 10837 gzip / 10130 Brotli after review fixes (remount seeding, teardown
  // cleanup, vessel results). Native sessions, discovery and cancellation now
  // measure 36541 raw / 11776 gzip / 11000 Brotli. Only the exhausted
  // raw target moves to its passing minimum; compressed targets and allowances
  // stay at current main. Call mailboxes (a watchdog per listed call, and the
  // trim of answered calls) measure 36983 raw / 11927 gzip / 11143 Brotli. Only
  // the exhausted raw and gzip targets move to their passing minima. The Seen
  // high-water mark (written with each timeout, and raised on a late reply that
  // reports less) measures 37395 raw / 12043 gzip / 11261 Brotli. Only the three
  // exhausted targets move to their passing minima.
  // 9 November 2026 (game frame owner, PR #793: frame-owner.ts, typed-array reuse in the bundle build and binary worker input records): measured raw 39,845 / gzip 12,923 / brotli 12,084; only the exhausted targets move to their exact minima under the unchanged allowance.
  // 2026-11-09 Selena data textures: the page-side frame handler and the worker stand-in carry the binary data-texture kind; only exhausted targets move to their exact minima.
  // v0.64.0 runtime TS/optimization bundle: brotli 12080 -> 12088, exact passing minimum.
  // Wave 9 next-gen rendering & worker transfer fast paths (gpt-6-luna): exhausted raw/brotli targets move to exact passing minima under unchanged governed allowances.
  { file: "bootstrap-feature-engine-worker.js", raw: 41266, gzip: 13013, brotli: 12116 },
  // The arcade synth for a page with no hub chunk; loads only for RequireFeature("arcade-audio").
  // Measured 8330 / 2748 / 2519.
  { file: "bootstrap-feature-arcade-audio.js", raw: 8400, gzip: 2800, brotli: 2570 },
  // Native cubic tangents add 846 raw / 325 gzip / 310 Brotli bytes to this
  // optional chunk. Only its exhausted raw target moves to the measured
  // minimum (5722 - 2048 allowance); compressed targets and policy stay fixed.
  { file: "bootstrap-feature-motion-track.js", raw: 3674, gzip: 1500, brotli: 1350 },
  // Optional seekable motion; ordinary pages retain their existing ceilings.
  { file: "bootstrap-feature-motion-transport.js", raw: 7000, gzip: 2500, brotli: 2200 },
  { file: "bootstrap-feature-motion-scene.js", raw: 7500, gzip: 3100, brotli: 2800 },
  { file: "bootstrap-feature-motion-svg.js", raw: 4000, gzip: 1800, brotli: 1600 },
  { file: "bootstrap-feature-scene3d-experience.js", raw: 10701, gzip: 4578, brotli: 4115 },
  // Finite choreography remains demand-loaded; existing route limits are unchanged.
  // Retained parent transforms are fetched only by animated hierarchies.
  { file: "bootstrap-feature-scene3d-hierarchy.js", raw: 5_630, gzip: 2_360, brotli: 2_148 },
  // Selena scene lighting (lights, shadow cascades, fog) is fetched only by pages
  // whose Selena materials read it; targets are the measured 2026-11-09 sizes.
  { file: "bootstrap-feature-scene3d-selena-lighting.js", raw: 4_184, gzip: 1_798, brotli: 1_650 },
  // Host-written Selena data textures (store, WebGPU and WebGL2 upload) are fetched only by pages
  // whose Selena materials read a data texture; targets are the measured 2026-11-09 sizes.
  { file: "bootstrap-feature-scene3d-data-texture.js", raw: 7_165, gzip: 2_977, brotli: 2_705 },
  // Shader warm-up (Props.ShaderWarmup) and text atlases (Props.TextAtlases) are
  // fetched only by pages whose scenes declare them; targets are the measured
  // 2026-11-09 sizes.
  { file: "bootstrap-feature-scene3d-warmup.js", raw: 2_753, gzip: 1_264, brotli: 1_135 },
  { file: "bootstrap-feature-scene3d-text-atlas.js", raw: 1_676, gzip: 872, brotli: 784 },
  { file: "bootstrap-feature-scene3d-timeline.js", raw: 5_400, gzip: 2_400, brotli: 2_200 },
  // The opt-in chunk now includes fixed-camera pan, touch centroid tracking and
  // accessible captured handles. Its reviewed raw target grows by 400 bytes.
  // Announcing the + and - zoom keys as navigation, so they end a camera move, changes this chunk by +12
  // raw / +0 gzip / -6 Brotli bytes; only exhausted minimums move.
  { file: "bootstrap-feature-scene3d-zoom.js", raw: 6287, gzip: 2480, brotli: 2196 },
  // Environment.Crowds (seat layout, fan rig, both backend passes, crowd frames, fan and prop materials) loads only for a scene that declares a crowd; measured 56767 raw / 17719 gzip / 16356 Brotli, targets rounded up to 100 bytes.
  // The person figure (scene.Crowd.Figure) and shade variation (scene.Crowd.ShadeVariation), 28 November 2026: the person figure's three meshes
  // (loft, ellipsoid and trapezoid helpers), the shade variant of both vertex shaders and the figure key of both backends' static resources add
  // 4,849 raw / 1,372 gzip / 1,178 Brotli bytes (57,491 / 17,935 / 16,600 on main, 62,340 / 19,307 / 17,778 now). The three targets move to the
  // exact minima that clear the size; the allowance and every other target stay fixed.
  // The person figure's readability (S18b): a head a quarter larger than life, skin-coloured forearms (a second loft a side in the full and low tiers)
  // and 3-sided arms in the low tier add 194 raw / 37 gzip / 9 Brotli bytes (62,340 / 19,307 / 17,778 on main, 62,534 / 19,344 / 17,787 now). The three
  // targets move to the exact minima that clear the size; the allowance and every other target stay fixed.
  // 6 December 2026 (iff-2112 port branch merged with main 9b0ac93 (#995, #997, #998)): measured bootstrap-feature-scene3d-crowd.js raw 62454 against hard limit 62372; only this exhausted target rises by the measured 82 bytes (59401 -> 59483), allowance unchanged.
  // 6 December 2026 (iff-2112 port branch merged with main 9b0ac93 (#995, #997, #998)): measured bootstrap-feature-scene3d-crowd.js.gz gzip 19336 against hard limit 19290; only this exhausted target rises by the measured 46 bytes (18266 -> 18312), allowance unchanged.
  // 6 December 2026 (iff-2112 port branch merged with main 9b0ac93 (#995, #997, #998)): measured bootstrap-feature-scene3d-crowd.js.br brotli 17824 against hard limit 17764; only this exhausted target rises by the measured 60 bytes (16740 -> 16800), allowance unchanged.
  { file: "bootstrap-feature-scene3d-crowd.js", raw: 59483, gzip: 18312, brotli: 16800 },
  { file: "bootstrap-feature-scene3d-particle-burst.js", raw: 5_600, gzip: 2_400, brotli: 2_200 },
  // Camera-facing ribbon trails (scene/ribbon.go), loaded only by scenes that declare a ribbon. Measured 10,871 raw / 4,532 gzip / 4,048 Brotli bytes.
  { file: "bootstrap-feature-scene3d-ribbon.js", raw: 11_000, gzip: 4_700, brotli: 4_200 },
  // Projected decals and motion blur, loaded only by scenes that declare them. Measured 49,311 raw / 15,404 gzip / 14,156 Brotli bytes.
  // Wave 13 hardening: decal-gl clear-depth neighbor clamp moves exhausted raw target 49500 -> 49575 (measured 52054), allowance unchanged.
  { file: "bootstrap-feature-scene3d-depthfx.js", raw: 49_575, gzip: 15_500, brotli: 14_200 },
  // SMAA (scene.SMAA), loaded only by scenes that declare it. Measured 14,864 raw / 5,283 gzip / 4,876 Brotli bytes; the design allows 6 kB Brotli.
  { file: "bootstrap-feature-scene3d-smaa.js", raw: 15_000, gzip: 5_300, brotli: 4_900 },
  // TAA (with the WebGL2 motion vectors), depth of field and auto exposure, one chunk
  // per backend, fetched with the renderer only by scenes that declare them. Measured
  // 54,162 raw / 14,783 gzip / 13,741 Brotli bytes with WebGPU temporal upscaling and coverage locks.
  // WebGL2 remains at 20,795 raw / 7,169 gzip / 6,703 Brotli bytes.
  // v0.62+ capabilities exact minima (RenderGraph + Volumetrics postfx + hardening).
  // 2026-12-03 TrackInstances: raw measured 124167 bytes; target 109679 -> 118254 (overage 9004); gzip measured 34634 bytes; target 30949 -> 32984 (overage 2137); brotli measured 31381 bytes; target 28071 -> 29886 (overage 1906). Allowances unchanged.
  // NeDO deformables renderer-owned TAA velocity integration: raw measured 124347 bytes, gzip 34714 bytes, brotli 31420 bytes; targets 118254 -> 118434 (+180 raw), 32984 -> 33064 (+80 gz), 29886 -> 29925 (+39 br). Allowance unchanged.
  // PR #964 measured 31428 B brotli.
  // Wave 8 Scene3D overhaul (gpt-6-luna): exhausted gzip/brotli targets move to exact passing minima under unchanged governed allowances.
  // Wave 9 next-gen rendering (gpt-6-luna): Hi-Z SSR + Bokeh DoF move exhausted gzip/brotli targets to exact passing minima under unchanged governed allowances.
  // Wave 11 Scene3D beauty overhaul (gpt-6-luna): exhausted gzip/brotli targets move to exact passing minima under unchanged governed allowances.
  // Wave 12 Scene3D rendering upgrade (gpt-6-luna): GTAO multibounce, WBOIT energy/NaN guards, and aligned motion blur move exhausted gzip/brotli targets to exact passing minima under unchanged governed allowances.
  // Wave 13 hardening: volumetrics 3D limit clamping + GTAO scratch reuse move exhausted gzip/brotli targets 35528 -> 35666 and 32091 -> 32322 (measured 37450 / 33939), allowances unchanged.
  { file: "bootstrap-feature-scene3d-postfx-webgpu.js", raw: 118434, gzip: 35666, brotli: 32322 },
  // 2026-12-03 TrackInstances: measured 27625 raw / 9339 gzip / 8694 Brotli bytes; targets rise by 4777 / 1115 / 870 bytes to the minimum passing values. Allowances unchanged.
  // Wave 9 next-gen rendering (gpt-6-luna): Bokeh DoF aperture highlight preservation moves exhausted brotli target to exact passing minimum under unchanged governed allowance.
  // Wave 12 Scene3D rendering upgrade (gpt-6-luna): WebGL DoF cat's-eye/bleed guard + aligned motion blur move exhausted gzip/brotli targets to exact passing minima under unchanged governed allowances.
  { file: "bootstrap-feature-scene3d-postfx-webgl.js", raw: 25577, gzip: 8336, brotli: 7729 },
  // Ocean-driven heel, cloth normals, rig sway, impact spray and reduced-motion
  // deck bob remain lazy. Dormant-wake guards avoid unnecessary ocean queries.
  // Navigation adds bounded commands and five-Hz instruments in this lazy chunk.
  // Measured 23,678 raw / 9,315 gzip / 8,522 Brotli bytes. Only the exhausted
  // raw target rises by 30 bytes; allowances and compressed targets stay fixed.
  // Validated island landing and sparse hull sampling measure 24,361 raw bytes;
  // only the optional vessel target rises by the exhausted 683 bytes.
  // Free look, bounded foam patches and change-only helm updates measure 27,370 raw,
  // 10,642 gzip and 9,762 Brotli bytes. Only this optional chunk's exhausted
  // targets move to the minimum required under the unchanged allowances.
  // Feathered age cells and retained low-detail wake history measure 27,512 raw,
  // 10,713 gzip and 9,814 Brotli bytes; only the exhausted targets move.
  // Visible mobile rudder, cancellation and thumb feedback measure [30762, 11691, 10677] bytes (raw/gzip/Brotli).
  // Only this optional chunk's exhausted targets change; allowances stay fixed.
  // Shared render interpolation, stable foam and the touch dead zone measure 31,260 / 11,914 / 10,914 bytes.
  // Only exhausted targets rise to the measured minimum; allowances remain fixed.
  // 31 October 2026 (spectral ocean renderer, supersedes #737): measured raw 43,914 / gzip 16,628 / brotli 15,254 bytes; only the exhausted targets move, to their exact minima under the unchanged allowance. The spectral ocean renderer's plumbing in this shared chunk (see bootstrap-feature-scene3d-ocean-fft.js for the lazy renderer).
  // Wave 8 Scene3D overhaul (gpt-6-luna): exhausted raw target moves 41822 -> 42345 (measured 44458), allowance unchanged.
  { file: "bootstrap-feature-scene3d-vessel.js", raw: 42345, gzip: 15604, brotli: 14230 },
  // bootstrap.js raw bumped 806_000 -> 812_000 for 28-video-sync-fallback.ts
  // (parity-locked JS drift engine on the brain-absent video path). gzip/brotli
  // headroom unchanged.
  // Bumped raw 812_000 -> 814_000 and gzip 222_000 -> 223_000 for Scene3D's
  // Selena shader descriptor transport (`shaderBackend` + `shaderLayout`).
  //
  // Bumped raw 814_000 -> 827_000, gzip 223_000 -> 226_000, brotli 182_000 ->
  // 184_000 for Scene3D's Selena shader executor: WebGL full-GLSL program
  // routing plus WebGPU descriptor-packed WGSL pipelines. This turns the prior
  // descriptor transport into executable shader backend support.
  //
  // Bumped raw 827_000 -> 835_000, gzip 226_000 -> 229_000, brotli 184_000 ->
  // 186_000 for WebGPU skeletal skinning: Elio stdlib.Skin compute kernel,
  // storage-buffer packing, per-frame bone palette upload, and computed vertex
  // buffer routing through PBR/shadow draws.
  //
  // Bumped raw 835_000 -> 837_000 for static GLB live model records and
  // transform reprojection, used by baked computed meshes without skinning.
  //
  // Bumped raw 837_000 -> 861_000, gzip 229_000 -> 235_000, brotli 186_000 ->
  // 191_000 — catch-up while re-arming this gate. `make test-js` (and so CI)
  // globbed only *.test.js and never ran this .mjs file, so breaches landed
  // silently: c75e7ee (WebGPU pipeline refresh) shipped bundles already over
  // the very budgets it bumped (raw 856_454 vs 837_000), then 6d4e3dc (Selena
  // custom materials on skinned meshes) added ~1KB more with no bump. The M1
  // ortho-2D board work adds the last ~1.5KB (ortho-2D camera branch in 16a,
  // board-bundle adapter, Selena BoardFill attach). New budgets = current
  // measured size (858_908 / 233_921 / 189_980) plus the customary sub-1%
  // rounding headroom; the Makefile glob now includes *.test.mjs.
  //
  // Bumped raw 861_000 -> 862_000, brotli 191_000 -> 191_500: M4 galaxy
  // compute-particle payload kernel seam (16b-scene-compute.js payload path +
  // schema typedef updates). Measured: 861_059 / 234_524 / 190_508.
  //
  // Bumped raw 862_000 -> 864_000, gzip 235_000 -> 236_000, brotli 191_500 ->
  // 192_000: S1 galaxy triad shaderLib dedup — inflateManifestShaderLibs +
  // inflateSceneShaderLib + SHADER_LIB_FIELDS registry in 10-runtime-scene-core
  // + inflateManifestShaderLibs call in 30-tail.js. Measured: 863_126 /
  // 235_185 / 191_669 + rounding headroom.
  //
  // Bumped raw 864_000 -> 871_000, brotli 192_000 -> 193_000: S2+S3 galaxy
  // authored-shader rungs — Points.Material + ComputeParticles.RenderMaterial
  // plumbing (16a pointsAuthoredVertexPipelineLayout / pointsAuthoredStorage
  // PipelineLayout + buildAuthoredPoints/ParticleRender async pipelines;
  // 16-webgl ensurePointsAuthoredGLProgram; 10-scene-core SHADER_LIB_FIELDS
  // extensions; 30-tail.js inflate updates). Measured: 870_772 / 236_528 /
  // 192_052 + rounding headroom.
  //
  // Bumped raw 871_000 -> 876_000, gzip 237_000 -> 239_000, brotli 193_000 ->
  // 194_000: custom post-effect end-to-end — Selena kind:"post" payload kind
  // in 16a (buildCustomPostPipelineAsync, getSelenaPostBGL, getDepthSampler,
  // ensureCustomPostUniformBuffer, SCENE_POST_CUSTOM_POST case in apply loop)
  // and in 16-scene-webgl (createSceneCustomPostProgram, applyCustomPost, case
  // SCENE_POST_CUSTOM_POST in PBR post chain). Measured: 875_599 / 237_894 /
  // 193_228 + rounding headroom.
  //
  // Bumped raw 876_000 -> 877_000: S4 GLB-point authored-profile — extend
  // sceneApplyNamedMaterialToPoints to propagate customVertexWGSL /
  // customFragmentWGSL / customVertex / customFragment / customUniforms /
  // shaderBackend / shaderLayout from named material profile to GLB-derived
  // point layers; SHADER_LIB_FIELDS registry extended for "materials" collection.
  // Measured: 876_657 / 238_033 / 193_169 + rounding headroom.
  //
  // Bumped raw 877_000 -> 878_000: authored draw ownership diagnostics for
  // WebGPU points and compute-particle render paths. Measured: 877_796 /
  // 238_214 / 193_184; compressed budgets still have headroom.
  //
  // Bumped raw 878_000 -> 880_000: ComputeParticles normalization now preserves
  // computeWGSL plus authored render shader fields through createSceneState.
  // Measured: 879_213 / 238_474 / 193_640; compressed budgets still fit.
  //
  // Bumped raw 880_000 -> 881_000: WebGPU async validation lifecycle guards
  // capture the scoped GPUDevice and ignore stale callbacks after renderer
  // dispose/device loss. Measured: 880_492 / 238_803 / 193_620.
  //
  // Bumped raw 881_000 -> 884_000, gzip 239_000 -> 240_000, brotli 194_000 ->
  // 195_000: Scene3D foreground frame-cap props and animation-chain throttle.
  // Measured: 882_542 / 239_397 / 194_102.
  //
  // Bumped raw 884_000 -> 888_000, gzip 240_000 -> 242_000, brotli 195_000 ->
  // 196_500: Scene3D WebGPU device-loss fallback now swaps to a fresh canvas,
  // rebinds canvas interaction/context listeners, and probes WebGL before 2D.
  // Measured: 886_997 / 240_771 / 195_495.
  //
  // Bumped raw 888_000 -> 894_000, gzip 242_000 -> 243_500, brotli 196_500 ->
  // 197_500: M1 GPU-text slice 2 — the canvas-board LABEL glyph pass in 16a-
  // scene-webgpu.js (BoardText Selena material WGSL + layout, per-font coverage
  // atlas rasterized via OffscreenCanvas, drawBoardLabels per-glyph quad layout,
  // hasLabelData gate). 16a ships in BOTH this bundle and the webgpu feature
  // chunk. Measured: 892_436 / 242_881 / 196_941 + rounding headroom.
  //
  // Bumped raw 894_000 -> 895_000: Slice 1 browser-gpu-cull plumbing —
  // SHADER_LIB_FIELDS entry for instancedMeshes/cullKernelWGSL in
  // 10-runtime-scene-core.js; cull-field validators in 15-scene-ir-schema-strict.ts;
  // gpu-cull capability in 16a-scene-webgpu.capabilities.json and
  // 16-scene-webgl.capabilities.json. Measured: 894_095 / 243_280 / 197_165.
  //
  // Bumped raw 895_000 -> 903_000, gzip 244_000 -> 245_500, brotli 198_000 ->
  // 199_500: Slice 2 browser-gpu-cull framework — WGSL_PBR_INSTANCED_CULL_VERTEX
  // shader + WGPU_PBR_INSTANCED_CULL_VERTEX_LAYOUT + wgpuCreatePBRInstancedCull
  // Pipeline + getPBRInstancedCullPipeline + extractFrustumPlanesJS +
  // updateInstancedCullSystems dispatch hook + indirect-draw branch in
  // drawInstancedMeshes + createSceneInstancedCullSystem in 16b (16a+16b).
  // Measured: 902_343 / 244_995 / 198_759 + rounding headroom.
  //
  // Bumped raw 903_000 -> 905_000: Slice 3 WebGL2 CPU-cull fallback —
  // extractFrustumPlanesJS + instancePassesCullTest hoisted to 11-scene-math.ts
  // (shared); CPU cull path (hasCullConfig gate + survivor compaction +
  // dynamic VBO upload) added to drawInstancedMeshes in 16-scene-webgl.js.
  // Measured: 903_824 / 245_457 / 198_989 + rounding headroom.
  //
  // Bumped raw 905_000 -> 906_500, gzip 246_000 -> 246_500: P2.4b unified-motion
  // WASM apply seam — applyWasmMotionFrame in 20-scene-mount.js (lazy
  // __gosx_motion_load/refs once, per-frame __gosx_motion_tick + grow/re-tick,
  // packed-float decode loop mapping position/scale/quat-rotation to
  // SET_TRANSFORM commands via applySceneCommands) plus sceneQuatToEulerXYZ in
  // 11-scene-math.ts. Flag-gated on window.__gosx_motion_wasm (inert when unset).
  // Measured: 905_554 / 246_098 / 199_456 + rounding headroom.
  //
  // Bumped raw 906_500 -> 911_000, gzip 246_500 -> 247_500, brotli 199_500 ->
  // 201_000: P4-M3 unified-motion WASM mixer bridge for glTF MODEL animation —
  // sceneAnimWasmClipJSON + sceneAnimWasmDecodePose in 19a-scene-animation.js
  // (clip→JSON serialization + packed-pose [targetID,propID,arity,comps] decode
  // into animatedTransforms) and the 20-scene-mount.js routers
  // (sceneModelWasmMixerActive / sceneAdvanceWasmModelMixer grow-and-retick out
  // buffer / sceneModelRecordPlay|Stop|WasPlaying / wasmMixer create+add_clip in
  // scenePrepareModelSkinPlayback / sceneDestroyModelWasmMixers on teardown).
  // Skinning (buildNodeTransforms / computeJointMatrices) is unchanged. Flag-
  // gated on window.__gosx_motion_wasm (JS mixer default; inert when unset).
  // Measured: 908_723 / 246_935 / 200_138 + rounding headroom.
  //
  // Bumped raw 911_000 -> 915_000, gzip 247_500 -> 249_000, brotli 201_000 ->
  // 202_000: integration merge of perf/scene3d-slices + main's GPU-cull
  // telemetry seam (16b survivor readback, 16a throttled dispatch, 20-scene-mount
  // __gosx_scene3d_telemetry) on top of the unified-motion WASM seams above —
  // the merged bundle carries both. Measured: 913_071 / 248_325 / 201_362 +
  // rounding headroom.
  // Bumped raw 915_000 -> 1_130_000, gzip 249_000 -> 300_000, brotli 202_000 ->
  // 245_000: the scene3d/water system (16a WaterSystem WGSL passes + water shader
  // modules, landed in checkpoint f6c21364) is the bulk of this (~204K raw);
  // declarative interaction primitives 06-declarative-actions.js +
  // 07-declarative-regions.js add ~5K. Measured 1_119_654 / 295_924 / 239_403.
  // Trim when the water WIP finalizes its scene-module footprint.
  // Bumped raw 1_130_000 -> 1_180_000, gzip 300_000 -> 312_000, brotli 245_000
  // -> 252_000: water-demo Selena convergence. The hand-written jeantimex-water
  // WGSL/Elio shader trees were retired; every water pass (9 render + 5 compute,
  // incl. rounded pool) now emits from Selena and routes through the generic
  // descriptor-driven WGSL pipeline/bindgroup path (16a getSelenaComputePipeline,
  // state/grid handling + G1 array packing + post-kind path). This is net-added
  // over the retained SCENE_WATER_* builtin fallback tier; removing that fallback
  // once WebGPU water rendering is visually confirmed reclaims most of this.
  // Measured: 1_170_081 / 309_540 / 249_595 + sub-1% rounding headroom.
  //
  // Bumped raw 1_180_000 -> 1_181_000, gzip 312_000 -> 313_000, brotli
  // 252_000 -> 253_000: video-player-primitives (audio tracks, seekable/live
  // edge, quality levels, preference persistence, PiP + input lock) folded
  // into 30-tail.js. Measured: 1_180_338 / 312_544 / 252_009 + sub-1%
  // rounding headroom.
  //
  // Bumped raw 1_181_000 -> 1_184_000, gzip 313_000 -> 314_000: merge of
  // video-player-primitives with the scene3d gizmo/water/regions line —
  // both grew the bundle independently. Measured: 1_182_312 / 313_299 /
  // 252_641 + sub-1% rounding headroom.
  //
  // Bumped raw 1_184_000 -> 1_187_000, gzip 314_000 -> 315_000, brotli
  // 253_000 -> 254_000: E6 typed audio authoring surface (scene/audio.go's
  // Audio/AudioCue/SynthPatch) — arcadeAudio gains an ADSR envelope
  // (arcadeEnvelopeADSR) and a generic tone/sweep/noise patch player
  // (arcadePlayPatch), both exposed via window.__gosx.arcadeAudio, plus the
  // dedicated "audio" hub-event cue path in 20-scene-mount.js. Measured:
  // 1_185_499 / 314_215 / 253_293 + sub-1% rounding headroom.
  //
  // Bumped raw 1_187_000 -> 1_196_000, gzip 315_000 -> 317_000, brotli
  // 254_000 -> 256_000: WebGL GPU-skinned Selena materials
  // (scenePBRSelenaSkinAugmentVertex in 16-scene-webgl.js — renames compiled
  // position/normal attributes, injects the joint-blend skin matrix + model
  // matrix so custom materials draw skinned rigs) plus the gameplay post-FX
  // preset fast path and FXAA pass across 16-scene-webgl.js /
  // 16a-scene-webgpu.js / 30-tail.js, landed together with the E6 audio line
  // above. Measured: 1_192_618 / 315_900 / 254_712 + sub-1% rounding
  // headroom.
  // Bumped raw 1_196_000 -> 1_199_000, gzip 317_000 -> 318_000, brotli
  // 256_000 -> 256_500: water steady-state performance slice — cached WebGL
  // uniform locations, retained shadow/object-texture passes, and throttled
  // broad WebGPU DOM diagnostics. Measured: 1_197_095 / 317_299 / 255_972.
  // Fixed-rate water plus hysteretic adaptive profiles, nonblocking GPU timing,
  // and atomic quality resource swaps. Measured: 1_226_483 / 326_008 / 262_876.
  // Water fixed-clock event queues, timing failure state, and allocation
  // retry telemetry add ~3.7KB raw while compressed output remains in budget.
  // Bumped raw 1_234_000 -> 1_235_000, gzip 328_000 -> 329_000, brotli
  // 264_000 -> 265_000 for the generic runtime-surface
  // registry, which gives optional packages such as gosx/editor managed
  // mount/dispose, navigation remounting, and scoped browser bridges.
  // Bumped raw 1_242_000 -> 1_245_000, gzip 333_000 -> 334_000, brotli
  // 269_000 -> 270_000 for lifecycle telemetry and navigation coordination.
  // Bumped raw 1_245_000 -> 1_247_000 for the core request transport bridge
  // (CSRF defaults, response JSON helper, and surface abort propagation).
  // Bumped raw 1_247_000 -> 1_250_000 for surface latest-request
  // coordination and editor response helpers. Measured: 1_247_767 /
  // 331_948 / 267_500, plus rounding headroom.
  // Bumped raw 1_250_000 -> 1_253_000 for the shared runtime DOM replacement
  // lifecycle. Bumped raw 1_253_000 -> 1_257_000 for scoped motion/text-
  // layout lifecycle disposal. Measured: 1_253_630 / 333_374 / 268_521.
  // Bumped raw 1_257_000 -> 1_259_000 and gzip 334_000 -> 335_000 for the
  // scoped DOM/event bridge. Measured: 1_257_293 / 334_411 / 269_585.
  // Bumped raw to 1_262_000 and gzip to 336_000 for the lifecycle-aware DOM
  // transaction (`window.__gosx.dom.reconcile`). Measured: 1_259_473 /
  // 334_869 / 269_861. The service publication adds 9 bytes to gzip and
  // 330 bytes to Brotli in the regenerated monolith.
  // Bumped raw 1_262_000 -> 1_270_000 for the framework-owned scoped
  // scheduler (keyed debounce and animation-frame cancellation). Measured:
  // Bumped gzip 336_000 -> 338_000 and brotli 271_000 -> 272_000 for the
  // shared failure-reporting policy. Measured: 1_265_227 / 336_292 /
  // 271_136.
  // Bumped raw 1_270_000 -> 1_275_000, gzip 338_000 -> 339_000, and Brotli
  // 272_000 -> 273_000 after regenerating the aggregate runtime with the
  // sampled Selena water-state bridge and physical-normal/topology contract.
  // Measured: 1_272_545 / 338_205 / 272_527. Selective route budgets remain
  // the deployment gate and are unchanged below.
  // v0.31.6 combines the Go-WASM lifecycle already on main with the scoped
  // runtime-surface modules. Measured: 1_291_115 / 342_587 / 276_762.
  // Bumped raw 1_295_000 -> 1_296_000 for v0.31.15's subtype-aware duck RTT
  // scheduler and retained projection-matrix contract. Measured: 1_295_043 /
  // 343_699 / 277_538; compressed budgets retain their prior ceilings.
  // Bumped raw 1_310_000 -> 1_311_000 for the G2 QualityLadder governor
  // (bidirectional work-based ABR: rung promote/demote, postEffects
  // admitted-set filtering, layer-group visibility filter) plus G1's
  // live-patchable postFXMaxPixels escape hatch. gzip/brotli headroom
  // unchanged. Measured: 1_310_466 / 347_360 / 280_648.
  // Rebased onto main (water-parity/p6-interaction merged in the interim).
  // Bumped raw 1_311_000 -> 1_314_000 and brotli 281_000 -> 282_000; gzip
  // headroom unchanged. Measured: 1_313_230 / 347_786 / 281_009.
  // v0.33.0: bumped raw 1_314_000 -> 1_317_000 and gzip 348_000 -> 349_000
  // for the Points QualityLadder gating (Points.QualityGroup + scene-level
  // PointQualityGroups name mapping + per-frame draw filter), the
  // non-destructive SCENE_CMD_SET_POST_UNIFORMS command, and the
  // adaptiveQuality+ladder warning fix. Brotli headroom unchanged. Measured:
  // 1_315_391 / 348_289 / 281_535.
  // v0.33.2: bumped brotli 282_000 -> 283_000 for the WebGPU persistent
  // frame-error resilience ladder (demote post-FX / fall back to WebGL),
  // the postFX allocation error-scope guard, and the probe's minimal-
  // descriptor fresh-adapter retry. raw/gzip headroom unchanged. Measured:
  // 1_316_839 / 348_799 / 282_024.
  // Bumped raw 1_317_000 -> 1_318_000 for the WEBGL_debug_renderer_info
  // Firefox-deprecation-warning fix (try the plain gl.VENDOR/gl.RENDERER
  // query first, only fall back to the extension when masked/empty).
  // gzip/brotli headroom unchanged. Measured: 1_317_049 / 348_868 / 282_141.
  // v0.34.0: bumped raw 1_318_000 -> 1_320_000 and gzip 349_000 -> 350_000
  // for persistent scene engines across soft navigations
  // (window.__gosx_reusable_engines / disposePage+mountAllEngines reuse
  // skip in 30-tail.js). Brotli headroom unchanged. Measured:
  // 1_318_570 / 349_334 / 282_590.
  // Bumped raw 1_320_000 -> 1_322_000 for the Scene3D command bridge split
  // bootstrap loader and recovery API. Measured: 1_321_296 / 349_930 / 282_863.
  // Bumped gzip 350_000 -> 351_000 and brotli 283_000 -> 284_000 for
  // command-ready gating. Measured: 1_321_861 / 350_094 / 283_144.
  // Bumped raw 1_322_000 -> 1_324_000 for camera-depth parity assertions.
  // Bumped raw 1_324_000 -> 1_327_000 for declarative motion text splitting
  // (data-gosx-motion-split / -stagger). Measured 1_324_757, +1_905 raw over
  // the previous bundle; gzip and brotli ceilings are unchanged and still fit.
  // The cost buys back more than it spends in any app that used it: it exists
  // so per-character reveal scripts stop being hand-written per app, and
  // retiring one such script removed a 13.4KB minified bundle from the first
  // consumer to migrate.
  // Bumped raw 1_327_000 -> 1_345_000, gzip 351_000 -> 357_000, and brotli
  // 284_000 -> 289_000 for the controller host plus video parity integration:
  // bootstrap.js now carries declarative headless controllers, while the video
  // engine carries subtitle timing/prefs, audio source selection, fullscreen,
  // telemetry, and HLS/audio/quality parity work. Measured: 1_342_674 /
  // 355_800 / 287_691.
  //
  // Bumped raw 1_345_000 -> 1_372_000, gzip 357_000 -> 365_000, brotli 289_000
  // -> 295_000. Two sources, both measured in isolation with the builder's own
  // esbuild settings:
  //
  //   1. WebGPU GPU picking in 16a-scene-webgpu.js: raw +11_087, gzip +3_553,
  //      brotli +2_933.
  //   2. The text-layout engine split: the engine moved out of 00-textlayout.js
  //      into 01-textlayout-engine.ts and now runs in its own IIFE. The monolith
  //      still carries it, so it pays the seam without collecting the saving —
  //      forwarders in core, bridge reads in the engine, and no cross-IIFE
  //      identifier mangling. Roughly raw +12_000, gzip +3_000, brotli +2_000.
  //
  // The monolith is the legacy single-file bundle. No app ships it: apps load
  // bootstrap-runtime.js plus feature chunks, and those went DOWN. See the
  // bootstrap-lite.js and bootstrap-runtime.js notes below.
  // Measured: 1_366_591 / 363_390 / 293_904.
  //
  // Bumped raw 1_372_000 -> 1_376_000, gzip 365_000 -> 366_000, brotli
  // 295_000 -> 296_500. Measured 1_371_043 / 364_206 / 295_076. Two sources
  // pull in opposite directions:
  //
  //   1. The WebGPU light-fidelity work added +8_704 minified to
  //      16a-scene-webgpu.js: all seven light types instead of two, and a light
  //      buffer that grows 8 -> 256 instead of truncating. That is what pushed
  //      brotli past the old ceiling.
  //   2. The WebGL chunk split gives the monolith raw -4_029 / gzip -1_888 /
  //      brotli -839. The monolith keeps 16-scene-webgl.js inline, so it pays
  //      the bridge seam and collects none of the lazy-load saving. It still
  //      comes out ahead because the same change deleted the dead
  //      fighter-debug helpers from 20-scene-mount.js and moved 3_679 chars of
  //      GLSL comment prose out of the shipped shader strings into JS comments.
  //      Text inside a shader string ships; a JS comment does not.
  //
  // The new ceilings hold about 0.35% headroom, which is the usual rounding
  // allowance for this gate.
  //
  // Bumped raw 1_376_000 -> 1_390_000, gzip 366_000 -> 370_000, brotli
  // 296_500 -> 300_000 for the WebGPU advanced-feature work. Measured before
  // 1_371_043 / 364_206 / 295_076; after 1_384_693 / 368_545 / 298_410, so
  // raw +13_650, gzip +4_339, brotli +3_334. Four sources, all in
  // 16a-scene-webgpu.js and 16b-scene-compute.js:
  //
  //   1. Render bundles. The recorder that fingerprints the frame's command
  //      stream, the bundle cache, the eligibility gate and the memoized frame
  //      bind group. This is the largest of the four and the one that buys a
  //      per-frame saving on every redrawing mesh scene.
  //   2. Per-pass GPU timing through timestampWrites, the standard API.
  //      encoder.writeTimestamp is non-standard and Chromium removed it, so
  //      before this a Chromium page measured no GPU time at all.
  //   3. The built-in GPU cull kernel, which scales the bounding radius per
  //      instance. Without the scale term an instance its transform scales up
  //      is culled while it is on screen, so it vanishes.
  //   4. shader-f16 variants of the bloom blur and FXAA. The shader BODY is
  //      written once against precision aliases, so only the two-line preamble
  //      and two extra var statements are new bytes.
  //
  // Partly offset by moving 32 whole-line WGSL comments out of the shader
  // strings in 16a-scene-webgpu.js into JS comments: raw -1_432, gzip -517,
  // brotli -392 in this bundle. Text inside a shader string ships to every
  // visitor; a JS comment does not.
  //
  // Ratcheted down raw 1_390_000 -> 1_362_000, gzip 370_000 -> 363_500, brotli
  // 300_000 -> 294_500. 15-scene-ir-schema-strict.ts left every bundle: it
  // re-validates server-generated SceneIR, it publishes
  // window.__gosx_validate_scene_ir_strict, and nothing reads that global.
  // Measured before 1_384_788 / 368_563 / 298_245; after 1_357_472 / 362_216 /
  // 293_071.
  //
  // Bumped raw 1_362_000 -> 1_365_000, gzip 363_500 -> 366_500, brotli
  // 294_500 -> 297_000. Two independent feature sets landed in this bundle when
  // the audit branch merged main, so all three figures passed their ceiling.
  // Measured after the merge: 1_363_465 raw, 364_934 gzip, 295_439 brotli.
  //
  // NOTE for whoever reads this next: the assertions run raw first and stop at
  // the first failure, so a raw overage HIDES the compressed overages behind it.
  // Measure all three from the files before you decide a bump is raw-only.
  //
  // Bumped gzip 351_000 -> 352_000 for the post-effect kind canonicalizer
  // (SCENE_POST_KIND_CANONICAL in 10-runtime-scene-core.js). Measured:
  // 1_325_828 / 351_066 / 283_825 — +66 gzip bytes, raw and brotli ceilings
  // unchanged and still fit. The table is the fix: normalizeScenePostEffect
  // used to lowercase kind, which silently un-dispatched every camelCase post
  // effect ("customPost"/"toneMapping"/"colorGrade") on both render backends.
  // Bumped brotli 284_000 -> 285_000 for reserved auto-uniform resolution on
  // the WebGL custom post path (createScenePostProcessor now takes the Selena
  // resolver; applyCustomPost resolves every declared field through it).
  // Measured: 1_325_976 / 351_143 / 284_054 — +229 brotli bytes, raw and gzip
  // ceilings unchanged and still fit. The cost is the fix: WebGL customPost
  // read only the author uniform map, so reserved uniforms such as `time`
  // stayed 0 and every time-driven post effect rendered a static frame.
  // Bumped raw 1_327_000 -> 1_341_000, gzip 352_000 -> 356_000, brotli
  // 285_000 -> 288_000 for render-truth telemetry: the shared helpers in
  // 15a-scene-postfx-shared.ts (per-effect post-chain records, the timestamped
  // device-loss/fallback journal, Dawn-versus-wgpu implementation identity,
  // getCompilationInfo capture) plus the WebGL and WebGPU call sites that feed
  // them. Measured: 1_337_953 / 355_010 / 286_800 — +11_977 raw, +3_867 gzip,
  // +2_746 brotli. The cost buys the ability to tell "the effect is in the
  // chain" apart from "the effect drew": a customPost pass was tuned across
  // three sessions while producing zero pixels because every existing
  // attribute reported the former and none reported the latter.
  // Re-measured on top of the procedural point generator (PR #94), which the
  // original render-truth measurement predated. Measured: 1_342_558 / 357_345
  // / 288_596.
  // Bumped raw 1_345_000 -> 1_347_000 for material-fallback render truth: the
  // WebGL renderer now counts, names and warns about every draw that used a
  // different material than the author declared, and the shared publisher
  // stamps mesh-material-fallback plus a decoded detail string. Measured:
  // 1_345_941 / 358_320 / 289_235 — +1_383 raw. The gzip and brotli ceilings
  // are unchanged and still fit. The cost buys the end of a silent
  // substitution: a Selena plane drew with its companion StandardMaterial for
  // months while every counter read healthy.
  //
  // Merged with per-object WebGPU pipeline validation: the six asynchronous
  // pipeline builds no longer push a device-global error scope, which two
  // overlapping builds used to pop in the wrong order and so report one
  // build's error against the other. They now read the two signals that
  // belong to the object: the create*PipelineAsync promise and
  // getCompilationInfo(). The chunk also carries the new render-truth
  // pipeline rejection counter, so a kernel the driver refuses is one
  // attribute read. Combined the two PRs push gzip past the old 358_500
  // ceiling (measured 358_639); bumped gzip 358_500 -> 359_000. Measured
  // on the merged bundle: 1_346_320 / 358_639 / 289_898. That measurement
  // predates the procedural point generator below (a parallel history off
  // the same 1_327_000 base) landing on this branch.
  //
  // One entry, both histories. This branch added procedural point clouds
  // (11b-scene-points-generate.ts): the canonical sin/log/exp/pow kernel plus
  // the box-scatter expander. Measured on that branch alone: 1_330_627 /
  // 353_413 / 285_862. The kernel is ~3.6KB raw of ported Go math that cannot
  // be replaced with Math.sin/Math.pow without losing bit-exact parity with
  // the server. It buys far more than it costs: the m31labs.dev starfield
  // alone drops an 852_163-byte inline manifest to a ~300-byte descriptor,
  // and the saving scales with every deterministic point layer any app ships.
  // Merging the two histories (render truth + per-object pipeline validation
  // from main, procedural point clouds from this branch) puts all three
  // figures over either side's ceiling alone, so the ceiling below is set
  // from measurement of the merged bundle.
  //
  // Bumped raw 1_365_000 -> 1_366_500 for the Points and Sprite ray pick
  // (sceneRaycastPickPoints in 17-scene-input.ts). Measured after the change:
  // 1_365_161 raw, 365_590 gzip, 296_053 brotli, so gzip and brotli are still
  // INSIDE their ceilings and neither moves. Measure all three before you raise
  // one: this test asserts raw first and stops there, so a raw overage hides a
  // compressed overage behind it.
  //
  // Bumped raw 1_366_500 -> 1_376_000, gzip 366_500 -> 368_500, brotli 297_000
  // -> 298_500 for the per-feature Scene3D split. The monolith carries EVERY
  // chunk, so it pays the split's bridges without collecting any of its saving:
  // the lazy loaders for the compute and decompress chunks, the call-time
  // resolvers that replaced load-time snapshots, and the typeof guards on the
  // shared API object.
  //
  // Two measurements, both from the same source snapshot, so the concurrent
  // WebGPU probe and ray-pick work sits in both columns:
  //   before this split  1_368_537 raw / 366_444 gzip / 296_437 brotli
  //   after this split   1_374_685 raw / 367_754 gzip / 297_810 brotli
  // The split therefore costs the monolith 6_148 raw, 1_310 gzip and 1_373
  // brotli. Raw was ALREADY over its 1_366_500 ceiling before the split, by
  // 2_037 bytes, from work in flight on this branch.
  //
  // All three figures are measured from the files, because the assertions run
  // raw first and stop, so a raw overage hides the compressed overages.
  // Re-measured after the KTX2 reader (19a-scene-ktx2.ts) and both renderer
  // upload paths landed in the monolith: 1_381_612 raw, 370_028 gzip, 299_340
  // brotli. Ceilings raw 1_376_000 -> 1_383_000, gzip 368_500 -> 370_500,
  // brotli 298_500 -> 300_000, each measured from the file rather than added
  // to the previous ceiling.
  //
  // Merged main's render-truth telemetry and per-object WebGPU pipeline
  // validation on top of this branch's split + KTX2 measurement above.
  // Ceiling re-set from measurement of the merged bundle: 1_397_872 raw,
  // 375_182 gzip, 303_695 brotli.
  //
  // Final audit slices add observable telemetry delivery, atomic model
  // hydration, renderer resource teardown and page/mount Scene3D diagnostics.
  // Measured after the single canonical regeneration: 1_413_092 / 379_757 /
  // 307_683; ceilings are the next narrow rounded values.
  // Final integrated retained-geometry, HDR/IBL, model-hydration and
  // resource-ready artifact: 1_457_286 / 393_510 / 316_534.
  // FINAL-FIX-19 adds retained-resource retirement, per-renderer planner
  // accounting, and change-only WebGL telemetry publication. Exact regenerated
  // measurement: 1_458_092 / 393_850 / 316_914. Only the breached raw ceiling
  // moves; compressed ceilings retain their prior headroom.
  // WebGPU point-billboard viewport guards add 138 raw bytes while compressed
  // output remains inside the existing ceilings.
  // HTML texture raster lifecycle diagnostics and style/font capture:
  // 1_466_817 / 396_394 / 319_142.
  // HTML texture upload settlement keeps the accessible DOM mirror visible
  // until the active renderer confirms success, including split WebGPU/WebGL
  // bundles. DOM-region custom-post tracking brings the combined exact
  // measurement to 1_475_286 / 399_336 / 320_944. Stable observer
  // subscriptions bring the totals to 1_475_412 / 399_353 / 321_214.
  // Canvas-replacement remeasurement and browser-side uniform-name validation
  // bring the final totals to 1_475_522 / 399_375 / 320_983.
  // Declarative Scene3D status bindings replace demo scripts and CSS :has().
  // Merged with main's retained-geometry and quality-ladder work; exact
  // combined measurement: 1_481_931 / 401_314 / 322_353.
  // Merging main's declarative submit-action fixes with the Scene3D status
  // bindings yields the combined generated bundle measured here.
  // 16a bind-group and pipeline-key memoization (see the WebGPU chunk
  // note below). Exact merged measurement: 1_486_231 / 402_762 / 323_723.
  // Open post-init engine-factory registration plus the late-mount hook
  // (cold-cache chunk race fix) add ~680 raw across the shared bootstrap
  // head and the engine tail; every bundle and route ceiling below moves
  // by its share of that. Exact measured totals per entry.
  // Scene3D first-content reveal exact measurement: 1_486_988 / 402_918 /
  // 323_691. Brotli retains its prior headroom.
  // v0.38.0: bumped raw 1_486_988 -> 1_492_950, gzip 402_918 -> 404_688,
  // brotli 323_723 -> 325_342 for the island-VM core (hub connect/disconnect,
  // island dispose, hydration, and event-delegation tails; shared namespace
  // init guard). Exact measurement: 1_492_950 / 404_688 / 325_342.
  // O6 generated ABI, verified loader, mailbox and host-facade cutover. Exact
  // regenerated bytes; future changes ratchet against this authority build.
  // Bumped raw 1_522_281 -> 1_522_287 for the O-series propagation merge
  // (Stack 04's dual navigation dispatch/guard plus the widened DRY-gate
  // scan folded in with Stack 05's mailbox work). gzip and brotli headroom
  // widened. Measured: 1_522_287 / 412_442 / 330_930.
  // Final integration adds main's environment-map/beacon sources, the typed
  // ABI facade, and restored boolean-attribute semantics. Regenerated exactly:
  // 1_526_695 / 413_606 / 332_200.
  //
  // Bumped raw 1_526_695 -> 1_526_702 for the bootstrap-src TypeScript
  // migration. The transpiled sources shift esbuild's identifier mangling
  // order, so a few minified names change length. The output stays
  // semantically identical: total bundle growth is 8 bytes over 1.69 MB.
  // Bumped raw 1_526_702 -> 1_530_000, gzip 413_638 -> 415_000, brotli
  // 332_200 -> 333_300 for the split-GLB point overlay merge (gltf baseSrc
  // fetch + name-keyed patch), quantized _POINT_SIZE decode, and the
  // memoized manifest parse with opt-in data-gosx-release text drop.
  // Measured: 1_529_671 / 414_563 / 332_950, plus rounding headroom.
  // Bumped raw 1_530_000 -> 1_531_500 for the material-clock animation
  // source (sceneHasTimeDrivenMaterials): a time-uniform material now keeps
  // the render loop running so shader-clock scenes stop freezing.
  // Bumped raw 1_531_500 -> 1_533_000, gzip 415_400 -> 415_700, brotli
  // 333_600 -> 334_000 for the WebGL loss-recovery watchdog: a
  // WebGL-preferring scene stuck on the lost stub or the Canvas2D stand-in
  // now rebuilds a real WebGL renderer with capped, backed-off attempts —
  // `webglcontextrestored` is not guaranteed after an involuntary loss.
  // Measured: 1_531_976 / 415_197 / 333_609.
  // Bumped raw 1_533_000 -> 1_535_000, gzip 415_700 -> 416_300, brotli
  // 334_000 -> 334_600 for live-bound regions (gosx#217): declarative
  // data-gosx-live-* text binding in navigation.ts, plus periodic polling,
  // ETag conditional requests, and scroll preservation added to the
  // existing data-gosx-region fragment-swap primitive in regions.ts.
  // Measured: 1_534_529 / 416_028 / 334_368.
  // Bumped raw 1_535_000 -> 1_537_000 and gzip 416_300 -> 417_000 for
  // strict-CSP script metadata, active-document nonce propagation, and the
  // managed script DOM loader. Measured: 1_535_760 / 416_501 / 334_319.
  // Bumped for the four client fixes restored after main was squashed.
  // Measured: 1_537_175 / 416_632 / 334_727.
  // v0.52.0: the framework-owned disclosure authority now ships in every
  // runtime surface so modal focus, Escape, Tab, inert background, and
  // navigation teardown do not require application JavaScript. Measured:
  // 1_540_600 / 417_606 / 335_287, plus narrow rounding headroom.
  // Indexed BufferGeometry adds uint32 index retention, indexed backend draws,
  // exact indexed picking, and indexed shadow submission. Measured:
  // 1_547_149 / 419_508 / 336_549, plus narrow rounding headroom.
  // Variable-width morph transport measured at raw 1547188 / gzip 419932 / brotli 337252.
  // Live glTF deformation (skin OR weights OR node-TRS animation playback,
  // authored-matrix handling) rebuilt assets measured 1_559_039 / 423_270 /
  // 340_270; all three caps raised with narrow rounding headroom.
  // Reused glTF mesh node identity rebuild measured 1_559_474 / 423_430 /
  // 340_185; raw and gzip caps raised with narrow headroom, brotli unchanged
  // (improved below its 340_300 cap).
  // Strip/fan topology rebuild (TRIANGLE_STRIP/TRIANGLE_FAN extraction)
  // measured 1_559_777 / 423_556 / 340_350; all three caps raised with
  // narrow rounding headroom.
  // Material IOR authored-key support measured 1_561_091 / 423_972 /
  // 340_649; caps set from measured bytes plus small headroom.
  // Authored specular color plumbing (pre-typed-copy) measured
  // 1_564_667 / 424_753 / 341_352; caps raised with narrow headroom.
  // Measured: bootstrap.js 1567838/425622/341812 raw/gzip/brotli.
  // Specular-intensity alpha texture slice measured 1568528/425727/342055;
  // all three caps raised with narrow rounding headroom.
  // Specular f32 packing + WGSL updates measured 1571127/426569/342530;
  // all three caps raised with narrow rounding headroom.
  // Specular-color decoding measured 1571241/426629/342751; caps set to the
  // exact measured values.
  // Specular-color patch measured 1572890/426803/342577; raw and gzip raised
  // with narrow rounding headroom; brotli cap unchanged.
  // Initial shadow allocation fix measured
  // 1573965/427214/342907; all three caps raised with narrow rounding headroom.
  // Final rebuild removed dead activeShadowCount; measured 343015 brotli,
  // so the brotli cap was raised with narrow rounding headroom.
  // Combined orrery pause/reduced-motion, authored-index, and multi-buffer
  // glTF foundation work measured after regenerating from the merged source:
  // 1_578_296 / 428_783 / 344_121 raw/gzip/brotli. Keep the loader's approved
  // raw allocation at 1_578_550; gzip moves 428_500 -> 428_900 and Brotli
  // 344_050 -> 344_250 for narrow measured headroom.
  // gosx#217: event-mode live binds (data-gosx-live-mode="event"), region
  // append/prepend growth modes, hub reconnect backoff, and the earlier
  // boolean-attribute live bind (data-gosx-live-bind-attr targeting
  // hidden/disabled) plus its Object.create(null) target-map hardening, all
  // carried by navigation.ts/regions.ts/hubs.ts in the monolith. Measured:
  // 1_580_179 / 429_352 / 344_765. Caps raised with narrow rounding headroom.
  // gosx#217 review follow-up: hub-identity scoping (data-gosx-live-hub),
  // page-wide cue mute (data-gosx-cue-toggle), and the region-key/-cursor
  // shape validation. Measured: 1_580_623 / 429_444 / 345_193.
  // CUBICSPLINE playback replayed onto that runtime measured
  // 1_581_011 / 429_650 / 345_085. Raise raw 1_580_800 -> 1_581_100 only;
  // gzip/brotli remain unchanged, leaving exact margins 89 / 50 / 315.
  // Solid selected-mesh highlighting replaces generated triangle edges with a
  // material-profile lift. Measured: 1_577_268 / 429_688 / 345_584; only the
  // Brotli ceiling moves to the next 100-byte boundary.
  // v0.55.0: keyed soft-navigation reconciliation, automatic same-origin
  // link/form interception, and Scene3D command-diff reuse replace full-page
  // reloads while preserving live controls and canvases. Measured:
  // 1_583_642 / 431_409 / 346_635, with narrow rounding headroom.
  // Retained procedural shadow meshes add one-time tangent generation and
  // unindexed GPU shadow draws, replacing per-frame world-space CPU baking.
  // Measured: 1_584_206 / 431_882 / 347_007. This sub-0.1% drift stays inside
  // the governed tolerance, so the reviewed baseline intentionally does not
  // ratchet to the latest artifact byte count.
  // v0.56.6: transactional rigid GLB membership, shared-appearance cohorts,
  // bounded 48 MiB rigid residency, and the private retained-CSS record stamp
  // measure 1_641_331 / 449_265 / 361_298. Only gzip exceeded its governed
  // envelope; 432_916 keeps the exact reviewed hard limit at 449_300.
  // Allocation-free fallback mesh attribute transforms measure
  // 1_641_760 / 449_493 / 361_563. Only gzip exceeds the v0.56.6 envelope;
  // 433_109 sets the minimum exact hard limit at 449_493.
  // Immutable authored-shader world-bake reuse measures
  // 1_644_810 / 450_272 / 362_067. Only gzip exceeds that envelope;
  // 433_888 keeps the exact governed hard limit at 450_272.
  // Typed world-mesh attribute builders measure 1_645_660 / 450_589 /
  // 362_277. Only gzip exceeds that envelope; 434_205 keeps the exact
  // governed hard limit at 450_589.
  // The retained Scene3D pose-frame hook adds 241 raw bytes to the optional
  // Scene3D feature and 69 gzip bytes to this legacy monolith. The decoder
  // and validation live in the lazily fetched command chunk below.
  // The opt-in binary instance-transform fast path (scene.InstanceStreamFrame)
  // adds a tiny forwarding method to mount.ts's handle; the fast path itself
  // ships in its own lazy bootstrap-feature-scene3d-instance-stream.js chunk,
  // outside this monolith. Only gzip exceeds that envelope; 434_400 keeps
  // narrow rounding headroom.
  // The instance-stream lazy-load bridge (instance-stream-bridge.ts) adds a
  // small loader IIFE to the same monolith, so the chunk it lazy-loads can
  // ship outside this bundle instead of eagerly. Measured: 1_648_132 /
  // 451_153 / 362_586. Only gzip exceeds the prior envelope; 435_200 keeps
  // narrow rounding headroom.
  // Bounding the pending-frame coalescing (per (mount, batch) instead of
  // per frame) added a small header-parsing helper to the same loader IIFE.
  // Measured: 1_649_209 / 451_571 / 362_775. Only gzip was within 13 bytes
  // of the prior hard limit; 436_000 restores real headroom.
  // Scroll-driven camera scenes now track the display cadence during active
  // input (scene.Props.ScrollFrameRate), and camera proximity reaches Selena
  // materials on both render paths. Measured: 1_649_935 / 452_098 / 363_101.
  // Raw and brotli exceeded the prior hard limit; bumped raw 1_584_000 ->
  // 1_584_500 and brotli 346_700 -> 346_800 for narrow rounding headroom.
  // Gzip stays at 436_000: its hard limit already clears the new measurement.
  // The computed-morph repeated-blend fix (prior-array plumbing plus a
  // cross-renderer output-buffer staleness guard) measured 1_650_075 /
  // 452_182 / 363_298. Raw and brotli exceeded the prior hard limit; bumped
  // raw 1_584_500 -> 1_589_000, gzip 436_000 -> 438_000, and brotli 346_800
  // -> 350_000 for headroom.
  // Marking the point-sprite color/fog/alpha/size varyings @interpolate(flat)
  // combines with the above on merge.
  // glTF material-shading parity fixes (spec-default metallic/roughness,
  // vec3 emissiveFactor, normal/occlusion factors, sRGB environment decode,
  // roughness-LOD env sampling, single-application exposure, the optional
  // rim term) plus the WebGPU material-uniform struct growth from 208 to
  // 256 bytes combines with the above on merge.
  // Custom per-vertex float BufferAttributes (Go scene.BufferAttribute
  // lowering, WebGL2 Selena attribute binding, WebGPU custom vertex-buffer
  // slots, the __proto__-safe normalized attribute map) combines with all
  // three on this merge.
  // Perspective spot shadows (WebGL and WebGPU one-map slots, fail-closed
  // validation, retirement) combines with all of the above on this merge.
  // Caps re-measured from the merged source below.
  // Adaptive vsync-divisor frame pacing (opt-in scene.Props.FramePacing)
  // adds the pacing governor and its telemetry to the same monolith, on
  // top of glTF material-shading parity and the WebGPU material-uniform
  // struct growth. Caps re-measured from the fully merged source below.
  // The GPU-driven host and Elio kernels now ship inline after compute.ts.
  // Measured: 1_714_299 / 470_983 / 378_710. Gzip target 453_200 -> 454_600,
  // the smallest 100-byte step that clears the hard limit; raw and brotli stay.
  // GPU frame timing, HDR post color and browser skies add to the monolith.
  // Measured: 1_723_671 / 474_492 / 381_358. Targets raw 1_655_000 ->
  // 1_658_200, gzip 454_600 -> 458_200 and brotli 364_200 -> 365_000, the
  // smallest 100-byte steps that clear the hard limits.
  // Scene3D's glTF material path now preserves authored emission factors.
  // Measured: 1_726_029 / 475_444 / 381_598. Targets raw 1_658_200 ->
  // 1_660_500, gzip 458_200 -> 459_100 and brotli 365_000 -> 365_300, the
  // smallest 100-byte steps that clear the hard limits.
  // Scene3D hub bindings add setup and disposal telemetry to the monolith.
  // Measured: 1_729_670 / 476_378 / 382_315. Targets raw 1_660_500 ->
  // 1_664_200, gzip 459_100 -> 460_000 and brotli 365_300 -> 366_000, the
  // smallest 100-byte steps that clear the hard limits.
  // The GPU-driven renderer seam adds culling, shadow, occlusion and telemetry.
  // Measured: 1_731_259 / 476_950 / 382_656. Targets raw 1_664_200 ->
  // 1_665_800, gzip 460_000 -> 460_600 and brotli 366_000 -> 366_300, the
  // smallest 100-byte steps that clear the hard limits.
  // Declarative code-copy controls add 1,276 raw, 368 gzip, and 436 Brotli
  // bytes on the merged GPU-driven base. Measured: 1_732_535 / 477_318 /
  // 383_092. Raise only the reviewed targets needed to retain the governed
  // hard limit: raw 1_665_800 -> 1_667_100, gzip 460_600 -> 461_000, and
  // Brotli 366_300 -> 366_800.
  // Responsive Scene3D fill sizing adds 340 raw bytes. Measured after the fix:
  // 1_732_875 raw. Raise the raw target by the smallest 100-byte step needed.
  // The complete motion fix measures 1,772,143 / 489,381 / 392,878. Reviewed
  // hard-limit headroom is 2,793 / 1,103 / 1,206 bytes.
  // Walking adds a small control hook; shared sub-feature loading reduces raw
  // and gzip. The legacy monolith measures 1_781_215 / 492_868 / 395_925;
  // Brotli's changed dictionary exceeds the old hard cap by 141 bytes. Raise
  // only that target by 200 bytes. Selective routes use the smaller base chunk.
  // The physical daylight sky (shared GLSL/WGSL scattering and its params) adds measured bytes; targets rise by the smallest 100-byte steps that clear them.
  // Persistent hub connections then add 2,002 / 661 / 517 bytes (approved
  // exception under decision 0014).
  // Normal-map tiling merged with main measures 1_788_852 / 495_502 / 397_774 bytes.
  // Raise only exceeded targets in 100-byte steps; governed allowances stay fixed.
  // Raise only exceeded targets in 100-byte steps; governed allowances stay fixed.
  // The physical sky measures 1_787_265 / 494_518 / 397_055; targets rise by the
  // smallest 100-byte steps that clear the hard limits.
  // Environment.Ocean (the two ocean passes and the shared packing) measures
  // 1_811_342 / 503_343 / 402_536; targets rise by the smallest 100-byte steps.
  // Mip-chain bloom and RenderBeforeModels on top of the ocean: targets rise by the smallest 100-byte steps that clear the measured sizes.
  // Persistent hub connections merged from main add 2,002 raw bytes (decision 0014).
  // Combined bundle: 1,887,915 raw / 528,221 gzip / 420,885 Brotli bytes.
  // Compressed targets rise in the smallest 100-byte steps that clear measured limits.
  // Integrated renderer changes: raw 1822402 -> 1835400 (measured 1900894); gzip 511900 -> 515500 (measured 531860); brotli 404600 -> 407600 (measured 423962). Existing allowances stay fixed.
  // Integrated renderer changes: raw 1835400 -> 1837200 (measured 1902707); gzip 515500 -> 516200 (measured 532498); brotli 407600 -> 407700 (measured 424069). Existing allowances stay fixed.
  // Integrated renderer changes: raw 1837200 -> 1837300 (measured 1902801). Existing allowances stay fixed.
  // Integrated renderer changes: raw 1837300 -> 1844000 (measured 1909487); gzip 516200 -> 518300 (measured 534587); brotli 407700 -> 409300 (measured 425593). Existing allowances stay fixed.
  // Integrated renderer changes: raw 1844000 -> 1849600 (measured 1915132); gzip 518300 -> 520100 (measured 536390); brotli 409300 -> 410700 (measured 427029). Existing allowances stay fixed.
  // Integrated performance governor and retained geometry: raw 1849600 -> 1850300 (measured 1915746); gzip 520100 -> 520300 (measured 536600). Existing allowances stay fixed.
  // Bounded WebGPU detail cache reuse and retirement adds 1,098 raw, 345 gzip,
  // and 125 Brotli bytes. Raise only breached targets in 100-byte steps;
  // the shared governed allowances remain fixed.
  // 2026-12-03 shared Selena post passes: measured raw 2393852, gzip 698978, brotli 568526 bytes.
  // Only exhausted targets move to their exact minima; allowance policy is unchanged.
  // 2026-12-03 shared Selena post passes: measured raw 2393986, brotli 568889 bytes.
  // Only exhausted targets move to their exact minima; allowance policy is unchanged.
  // PR #964 measured 2434733 B raw, 711202 B gzip, 579072 B brotli.
  // PR #964 measured 579147 B brotli.
  {
    // PR #975 measured 707602 B gzip, 576133 B brotli.
    // PR #975 measured 2422965 B raw, 707577 B gzip, 576062 B brotli.
    // PR #1001 measured 2415073 B raw, 705262 B gzip, 574678 B brotli.
    // PR #1000 measured 2413156 B raw, 704796 B gzip, 574259 B brotli.
    // Merge with main preserves sampler wrapping and signed normal-map scales: raw 1852200 -> 1854000 (measured 1919449); gzip 520900 -> 521500 (measured 537869); brotli 411200 -> 411700 (measured 428049). Governed allowances stay fixed.
    // Model-root transform routing adds 203 measured Brotli bytes (430090 ->
    // 430293). Raise only this exceeded target; governed allowances stay fixed.
    // Pending-pose and CPU playback retention adds 551 more Brotli bytes
    // (430293 -> 430844); only the exceeded target moves, by 500 bytes.
    // Wave 1 M1 (#557): island gesture events (decision 0014 exception,
    // owner-approved 2026-10-08 at +539 raw). Measured 1911072 / 524570 / 432280,
    // +390 raw over main's 1910682. Targets stay at the approved figures.
    // Wave 1 M2: exact controller chords. Measured 1924165 / 529134 / 435804;
    // delta +199 / +81 / +178. Existing hard limits cover the change.
    // Rendering integration measures 1934026 raw, +193 over the rendering
    // branch. Carry that merged chord cost into its exact raw target only;
    // retain the 65536 allowance and unchanged gzip/Brotli targets.
    // Float32 views with current main measure 1,934,729 raw bytes. Use the
    // minimum reviewed target under the unchanged 65,536-byte allowance.
    // Retained scene caches and transferred frame buffers add 737 raw bytes
    // beyond the previous allowance; compressed targets remain unchanged.
    // Colour lifetime and frame-cached snapshots measure 1,940,344 raw bytes.
    // Raise only the raw target by 470 B to the exact minimum; keep the 65,536 B allowance.
    // Combined main plus shared sailing presentation measures 1,940,718 raw bytes; only the exhausted raw target rises.
    // Frame review repairs on sailing main measure 1,941,865 raw bytes. Raise the target by exactly 1,147 bytes; keep the 65,536-byte allowance.
    // WebGPU image mip chains merged with the reserved-dispatch and spread guards measure 1,944,367 raw bytes. Raise the target by exactly 1,736 bytes; keep the 65,536-byte allowance.
    // Merged lazy pipelines measure 1,950,775 raw bytes; raise only this target by 6,408 B under the unchanged allowance.
    // Native touch deduplication and the cross-chunk bridge measure 1969984 raw / 544188 gzip; targets use only the exhausted minima under unchanged allowances.
    // Typed night lighting and held-signal deduplication: only the exhausted gzip minimum moves; allowances remain unchanged.
    // Reused baked shadow bounds measure 544730 gzip bytes; preserve the 16384-byte allowance.
    // Fighting-hub edge sends, absolute held input and crowd batch records together measure 1983246 raw / 550575 gzip / 453528 brotli bytes; only the exhausted minimums move; allowances remain unchanged.
    // Sampled clip frames (GSP4 decoder, stateless clip sampler, mount hooks) measure 1993370 raw / 554046 gzip / 456587 brotli monolith bytes; only exhausted minimums move to the exact measured value; allowances remain unchanged.
    // Explicit failed-texture preparation retry in both renderers adds 406 raw,
    // 166 gzip and 111 Brotli bytes after the cache-hit lookup reduction.
    // Retain the governed allowances and all other targets.
    // Baseline = shipped size with #474 (decision 0014 exception, owner-approved 2026-10-07); measured 432728.
    // Portable U8 KTX2 upload grows the combined bootstrap by 557 measured
    // raw bytes; keep the existing 65,536-byte allowance fixed.
    // Easing a camera that carries TransitionMS adds 1,557 raw / 546 gzip / 1,014
    // Brotli bytes to the monolith; only exhausted minimums move; allowances remain unchanged.
    // The camera and motion-frame review fixes (a player's input ends a move, orbit-only calls leave one
    // running, a failed hydration ends a held frame's wait) add 124 raw / 19 gzip bytes and save 361 Brotli bytes.
    // Ending a camera move on ControlZoom navigation and marking a hydration that threw as failed
    // change the monolith by +312 raw / +163 gzip / +79 Brotli bytes; only exhausted minimums move;
    // allowances remain unchanged.
    // A runtime that decodes a signal batch itself needs no page-side decode: the store keeps each
    // signal as JSON text until something reads it, a change that a later write replaced is not
    // announced, the notify function gains a batch method, and the engine context can hand a batch
    // to the runtime's exports. The monolith grows by 2,774 raw / 880 gzip / 776 Brotli bytes; only
    // exhausted minimums move; allowances remain unchanged.
    // The merge with main's tone-mapping change measures 2,060,737 raw and 472,729 Brotli bytes; only
    // the raw and Brotli minimums move, to the smallest values that clear them.
    // 2026-10-28: explicit planar-mirror participation (Mesh.PlanarReflection) changes the monolith by +674 raw / +134 gzip / +93 Brotli
    // bytes; only exhausted minimums move; allowances remain unchanged.
    // The merge of main's planar-mirror change with the call mailboxes measures 2,058,855 raw, 574,702 gzip and 472,278 Brotli bytes on the monolith;
    // only the raw, gzip and Brotli minimums move, to the smallest values that clear them.
    // The merge of main at 0e48b8acd5 (planar-mirror change and call mailboxes) measures 2,061,634 raw, 575,527 gzip and 472,822 Brotli bytes on the monolith;
    // only the raw, gzip and Brotli minimums move, to the smallest values that clear them.
  // 31 October 2026 (spectral ocean renderer, supersedes #737): measured raw 2,064,095 / gzip 576,417 / brotli 473,661 bytes; only the exhausted targets move, to their exact minima under the unchanged allowance. The spectral ocean renderer's plumbing in this shared chunk (see bootstrap-feature-scene3d-ocean-fft.js for the lazy renderer).
    // The combined compiler/runtime and island optimizations measure 476119 Brotli bytes;
    // increase only the exhausted target by 15 bytes, with no added allowance.
    // Blender asset path (joint palette texture, KHR_lights_punctual, UV set selection, GOSX_texture_variants) adds about 5,000 raw bytes to the monolith; only exhausted minimums move, under the unchanged allowance.
    // 9 November 2026 (game frame owner, PR #793: frame-owner.ts, typed-array reuse in the bundle build and binary worker input records): measured raw 2,081,573 / gzip 582,928 / brotli 478,787; only the exhausted targets move to their exact minima under the unchanged allowance.
    // 8 November 2026 (one shared audio mixer, 05-document-env.ts): the monolith grows by the mixer's five
    // buses, ducking, element routing and camera-following listener (measured raw 2,077,324). Only the
    // exhausted raw target moves, to its exact minimum under the unchanged allowance.
    // 9 November 2026 (merge train 2: the audio mixer, PR 799, merged after PR 793 on main): measured raw 2,086,694 /
    // gzip 584,679 / brotli 479,980. Both PRs moved these targets, so each is set to its exact minimum
    // under the unchanged allowance.
    // 2026-11-09 Selena scene lighting: bootstrap.js carries the Selena lighting module inline; raw measures 2090948 bytes; only this exhausted target moves (2021158 -> 2025412), allowance unchanged.
    // 2026-11-09 Selena scene lighting: bootstrap.js carries the Selena lighting module inline; gzip measures 586109 bytes; only this exhausted target moves (568295 -> 569725), allowance unchanged.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured bootstrap.js raw 2146839; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured bootstrap.js gzip 603321; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 9 November 2026 (unshadowed PBR fragment for frames without a shadow slot): measured bootstrap.js raw 2147244, gzip 603575 and brotli 494103; only the exhausted targets move (raw 2081303 -> 2081708, gzip 586937 -> 587191, brotli 477642 -> 477719) under the unchanged allowance.
    // 2026-11-09 Selena surface materials and shared multiscatter BRDF: bootstrap.js raw measures 2105338 bytes; only this exhausted target moves (2025412 -> 2039802), allowance unchanged.
    // 2026-11-09 Selena surface materials and shared multiscatter BRDF: bootstrap.js gzip measures 590592 bytes; only this exhausted target moves (569725 -> 574208), allowance unchanged.
    // train 5 (#806 Selena surface outputs and multiscatter BRDF, merged onto train 4): measured bootstrap.js gzip 608048; only this exhausted target moves (587191 -> 591664), allowance unchanged.
    // train 5 (#806 Selena surface outputs and multiscatter BRDF, merged onto train 4): measured bootstrap.js raw 2161665; only this exhausted target moves (2081708 -> 2096129), allowance unchanged.
    // train 5 (#822 Selena data textures): measured bootstrap.js gzip 608419; only this exhausted target moves (591664 -> 592035), allowance unchanged.
    // train 5 (#822 Selena data textures): measured bootstrap.js raw 2162788; only this exhausted target moves (2096129 -> 2097252), allowance unchanged.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured bootstrap.js gzip 609803; only this exhausted target moves (592035 -> 593419), allowance unchanged.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured bootstrap.js raw 2167653; only this exhausted target moves (2097252 -> 2102117), allowance unchanged.
    // Second UV stream and meshopt decoding (asset-ext.ts, asset-meshopt.ts, loader hooks) add about 12,000 raw bytes to the monolith; only exhausted minimums move, under the unchanged allowance.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured bootstrap.js gzip 614160; only this exhausted target moves (593419 -> 597776), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured bootstrap.js raw 2179382; only this exhausted target moves (2102117 -> 2113846), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt, with the UV1 program choice in sceneWebGLAuthoredProgram): measured bootstrap.js gzip 614168; only this exhausted target moves (597776 -> 597784), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt, with the UV1 program choice in sceneWebGLAuthoredProgram): measured bootstrap.js raw 2179398; only this exhausted target moves (2113846 -> 2113862), allowance unchanged.
    // 2026-11-09 shader warm-up and text atlases (base shims for their opt-in chunks, renderer hooks, WebGPU Selena indexed-draw fix): bootstrap.js raw measures 2153172 bytes; only this exhausted target moves (2081708 -> 2087636), allowance unchanged.
    // 2026-11-09 shader warm-up and text atlases (base shims for their opt-in chunks, renderer hooks, WebGPU Selena indexed-draw fix): bootstrap.js gzip measures 605541 bytes; only this exhausted target moves (587191 -> 589157), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured bootstrap.js gzip 616262; only this exhausted target moves (597784 -> 599878), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured bootstrap.js raw 2185326; only this exhausted target moves (2113862 -> 2119790), allowance unchanged.
    // 9 November 2026 (Environment.Crowds): the crowd chunk loader and environment pass-through in the Scene3D base chunk, one draw and one dispose statement per renderer chunk, and the crowd frame dispatch in the bridge: measured raw 2092405, gzip 586570, brotli 481495; only these exhausted targets move to their exact minima (2025412 -> 2026869, 569725 -> 570186, 464599 -> 465111), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured bootstrap.js gzip 616550; only this exhausted target moves (599878 -> 600166), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured bootstrap.js raw 2186783; only this exhausted target moves (2119790 -> 2121247), allowance unchanged.
    // train 5 (#797 gosx export static bundle telemetry check): measured bootstrap.js gzip 616604; only this exhausted target moves (600166 -> 600220), allowance unchanged.
    // train 5 (#797 gosx export static bundle telemetry check): measured bootstrap.js raw 2187020; only this exhausted target moves (2121247 -> 2121484), allowance unchanged.
    // train 5 (#809 projected decals and motion blur, on #802's newer renderer code): measured bootstrap.js gzip 617105; only this exhausted target moves (600220 -> 600721), allowance unchanged.
    // train 5 (#809 projected decals and motion blur, on #802's newer renderer code): measured bootstrap.js raw 2188256; only this exhausted target moves (2121484 -> 2122720), allowance unchanged.
    // 9 November 2026 (lazy post-effect chunks: TAA with the WebGL2 motion vectors, depth of field and auto exposure leave the renderer chunks and the monolith for the per-backend postfx chunks): measured raw 2142189 / gzip 604727 / brotli 494761; lock in the saving, targets drop to their exact minima (raw 2122720 -> 2076653, gzip 600721 -> 588343, brotli 488103 -> 478377), allowances unchanged.
    // 9 November 2026 (PR #834 Scene3D chunk loading, merged with main: the bounded Scene3D chunk wait and feature issue report in the runtime core, the gated-chunk failure report, the terrain/crowd fallback removal, and the WebGPU device-loss re-probe wait): measured bootstrap.js gzip 604962; only this exhausted target moves (588343 -> 588578), allowance unchanged.
    // 9 November 2026 (PR #834 Scene3D chunk loading, merged with main: the bounded Scene3D chunk wait and feature issue report in the runtime core, the gated-chunk failure report, the terrain/crowd fallback removal, and the WebGPU device-loss re-probe wait): measured bootstrap.js raw 2142825; only this exhausted target moves (2076653 -> 2077289), allowance unchanged.
    // 10 November 2026 (Scene3D frame scans, merged with v0.60.0 main: the kept water-source scan result, the focus proxies' interactive-object list, crowd partition reuse with its touch contract, and the crowd's frustum culls in their own submit): measured bootstrap.js gzip 605882; only this exhausted target moves (588578 -> 589498), allowance unchanged.
    // 10 November 2026 (Scene3D frame scans, merged with v0.60.0 main: the kept water-source scan result, the focus proxies' interactive-object list, crowd partition reuse with its touch contract, and the crowd's frustum culls in their own submit): measured bootstrap.js raw 2144945; only this exhausted target moves (2077289 -> 2079409), allowance unchanged.
    // The monolith embeds the deferred disclosure helper for offline use.
    // It measures 607081 gzip and 497089 Brotli after splitting the engines chunk.
    // 18 November 2026 (WebGPU skinned meshes keep their skin output, bind group, UV buffer and TAA copy on the scene object): measured bootstrap.js gzip 607107; only this exhausted target moves (590697 -> 590723), allowance unchanged.
    // 18 November 2026 (WebGPU draws retained Selena meshes from their own vertex buffers): measured bootstrap.js raw 2148005; only this exhausted target moves (2082445 -> 2082469), allowance unchanged.
    // 18 November 2026 (WebGPU draws retained Selena meshes from their own vertex buffers): measured bootstrap.js gzip 607136; only this exhausted target moves (590723 -> 590752), allowance unchanged.
    // 18 November 2026 (WebGPU frees the CPU copy of the packed skin input once uploaded): measured bootstrap.js gzip 607203; only this exhausted target moves (590752 -> 590819), allowance unchanged.
    // 19 November 2026 (Per-team Selena surface materials on instanced meshes (owner-approved 19 Nov 2026)): measured bootstrap.js raw 2148923, gzip 607557; the targets rise by exactly the measured overages (2082469 -> 2083387, 590819 -> 591173), allowance unchanged.
    // 19 November 2026 (per-model morph weights for athletes, owner-approved 19 Nov 2026): measured bootstrap.js raw 2151264; the target rises by exactly the measured overage (2083387 -> 2085728), allowance unchanged.
    // 19 November 2026 (per-model morph weights for athletes, owner-approved 19 Nov 2026): measured bootstrap.js gzip 608285; the target rises by exactly the measured overage (591173 -> 591901), allowance unchanged.
    // 20 November 2026 (gear on joints and per-model material values for athletes, owner-approved 19 Nov 2026): measured bootstrap.js raw 2154286; the target rises by exactly the measured overage (2085728 -> 2088750), allowance unchanged.
    // 20 November 2026 (gear on joints and per-model material values for athletes, owner-approved 19 Nov 2026): measured bootstrap.js gzip 609525; the target rises by exactly the measured overage (591901 -> 593141), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract closure-free WebGPU helpers): measured bootstrap.js.gz gzip 609886; only this exhausted target moves (593141 -> 593502), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu water helpers into dedicated module): measured bootstrap.js.gz gzip 610334; only this exhausted target moves (593502 -> 593950), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU frame and pass timing): measured bootstrap.js raw 2156294; only this exhausted target moves (2088750 -> 2090758), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU frame and pass timing): measured bootstrap.js.gz gzip 610400; only this exhausted target moves (593950 -> 594016), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU mesh, skinning, and morph helpers): measured bootstrap.js raw 2159512; only this exhausted target moves (2090758 -> 2093976), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU mesh, skinning, and morph helpers): measured bootstrap.js.gz gzip 610887; only this exhausted target moves (594016 -> 594503), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu uniform and bind group helpers): measured bootstrap.js raw 2166304; only this exhausted target moves (2093976 -> 2100768), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu uniform and bind group helpers): measured bootstrap.js.gz gzip 611842; only this exhausted target moves (594503 -> 595458), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU target and pipeline helpers): measured bootstrap.js raw 2167875; only this exhausted target moves (2100768 -> 2102339), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU target and pipeline helpers): measured bootstrap.js.gz gzip 611899; only this exhausted target moves (595458 -> 595515), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 6b: the PBR, colour, surface, line and points pipeline getters leave the renderer closure on the pipeline state object): measured bootstrap.js raw 2171722; only this exhausted target moves (2102339 -> 2106186), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 6b: the PBR, colour, surface, line and points pipeline getters leave the renderer closure on the pipeline state object): measured bootstrap.js.gz gzip 612541; only this exhausted target moves (595515 -> 596157), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 7: Selena render, compute and post pipelines and bind groups leave the renderer closure with an explicit Selena state object): measured bootstrap.js raw 2171765; only this exhausted target moves (2106186 -> 2106229), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 8: water uniforms, bind groups, system lifecycle and quality profile leave the renderer closure with an explicit water state object): measured bootstrap.js raw 2175577; only this exhausted target moves (2106229 -> 2110041), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 8: water uniforms, bind groups, system lifecycle and quality profile leave the renderer closure with an explicit water state object): measured bootstrap.js.gz gzip 612590; only this exhausted target moves (596157 -> 596206), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 10: the water caustics, object texture and shadow passes and updateWaterSystems leave the renderer closure on the water state object): measured bootstrap.js raw 2176576; only this exhausted target moves (2110041 -> 2111040), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 11: shadow passes, the PBR draw pass, instanced culling and the instanced draw passes leave the renderer closure with an explicit draw state object): measured bootstrap.js raw 2178779; only this exhausted target moves (2111040 -> 2113243), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 11: shadow passes, the PBR draw pass, instanced culling and the instanced draw passes leave the renderer closure with an explicit draw state object): measured bootstrap.js.gz gzip 612970; only this exhausted target moves (596206 -> 596586), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 12: lines, surfaces, points, compute particles, board labels and the picker leave the renderer closure on the draw state object): measured bootstrap.js raw 2181176; only this exhausted target moves (2113243 -> 2115640), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 13: telemetry attributes, frame statistics, error scopes and canvas configuration leave the renderer closure with an explicit telemetry state object): measured bootstrap.js raw 2186464; only this exhausted target moves (2115640 -> 2120928), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 13: telemetry attributes, frame statistics, error scopes and canvas configuration leave the renderer closure with an explicit telemetry state object): measured bootstrap.js.gz gzip 613229; only this exhausted target moves (596586 -> 596845), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14a: the closure's remaining helpers, lifecycle and post-processing toggles leave the renderer closure on the state objects): measured bootstrap.js raw 2188760; only this exhausted target moves (2120928 -> 2123224), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14a: the closure's remaining helpers, lifecycle and post-processing toggles leave the renderer closure on the state objects): measured bootstrap.js.gz gzip 613485; only this exhausted target moves (596845 -> 597101), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14b: render, dispose, diagnostics and the device handle leave the renderer closure on the root state object): measured bootstrap.js raw 2191717; only this exhausted target moves (2123224 -> 2126181), allowance unchanged.
    // Per-model joint scales for athletes (owner-approved 20 Nov 2026): measured bootstrap.js raw 2192762; the target rises by exactly the measured overage (2126181 -> 2127226), allowance unchanged.
    // Per-model joint scales for athletes (owner-approved 20 Nov 2026): measured bootstrap.js gzip 613881; the target rises by exactly the measured overage (597101 -> 597497), allowance unchanged.
    // GPU-time quality governor (adaptiveBudget "gpu") and the render-pass GPU span when the frame timer reads 0 on Metal (coordinator-approved 20 Nov 2026): measured bootstrap.js raw 2193673; the target rises by exactly the measured overage (2127226 -> 2128137), allowance unchanged.
    // The same change: measured bootstrap.js gzip 613927; the target rises by exactly the measured overage (597497 -> 597543), allowance unchanged.
    // 20 November 2026 (lag fix: skinned morph snapshots and model material revisions, after the owner's lag report): measured bootstrap.js raw 2193793; the target rises by exactly the measured overage (2128137 -> 2128257), allowance unchanged.
    // 20 November 2026 (lag fix: skinned morph snapshots and model material revisions, after the owner's lag report): measured bootstrap.js.gz gzip 613991; the target rises by exactly the measured overage (597543 -> 597607), allowance unchanged.
    // Opt-in physical light model, on top of the lag fix (coordinator-approved 20 Nov 2026): measured bootstrap.js raw 2195347; the target rises by exactly the measured overage (2128257 -> 2129811), allowance unchanged.
    // The same change: measured bootstrap.js gzip 614472; the target rises by exactly the measured overage (597607 -> 598088), allowance unchanged.
    // 20 November 2026 (skinned players cast shadows: the planner keeps their cast flag, gear never casts, a shadow-caster draw counter; needed by the fidelity lane): measured bootstrap.js raw 2195602; the target rises by exactly the measured overage (2129811 -> 2130066), allowance unchanged.
    // 20 November 2026 (skinned players cast shadows: the planner keeps their cast flag, gear never casts, a shadow-caster draw counter; needed by the fidelity lane): measured bootstrap.js.gz gzip 614534; the target rises by exactly the measured overage (598088 -> 598150), allowance unchanged.
    // GPU budget keeps quality when the GPU timer is late (coordinator-approved 20 Nov 2026): measured bootstrap.js raw 2195638; the target rises by exactly the measured overage (2130066 -> 2130102), allowance unchanged.
    // 20 November 2026 (gear merged into the skinned body: one mesh and one draw per player; measured overage, approved by the coordinator under decision 0019): measured bootstrap.js raw 2197859; the target rises by exactly the measured overage (2130102 -> 2132323), allowance unchanged.
    // 20 November 2026 (gear merged into the skinned body: one mesh and one draw per player; measured overage, approved by the coordinator under decision 0019): measured bootstrap.js.gz gzip 615292; the target rises by exactly the measured overage (598150 -> 598908), allowance unchanged.
    // 20 November 2026 (shadow caster and skinning counters per pass; the shadow pass split into helpers; measured overage, approved by the coordinator under decision 0019): measured bootstrap.js raw 2197911; the target rises by exactly the measured overage (2132323 -> 2132375), allowance unchanged.
    // 20 November 2026 (shadow caster and skinning counters per pass; the shadow pass split into helpers; measured overage, approved by the coordinator under decision 0019): measured bootstrap.js.gz gzip 615401; the target rises by exactly the measured overage (598908 -> 599017), allowance unchanged.
    // IBL state on the mount for page checks (coordinator-approved 20 Nov 2026): measured bootstrap.js raw 2198599; the target rises by exactly the measured overage (2132375 -> 2133063), allowance unchanged.
    // IBL state on the mount for page checks (coordinator-approved 20 Nov 2026): measured bootstrap.js.gz gzip 615594; the target rises by exactly the measured overage (599017 -> 599210), allowance unchanged.
    // 20 November 2026 (retain skinned morph meshes, a revision for every model object; measured overage, approved by the coordinator under decision 0019): measured bootstrap.js raw 2198641; the target rises by exactly the measured overage (2133063 -> 2133105), allowance unchanged.
    // 20 November 2026 (retain skinned morph meshes, a revision for every model object; measured overage, approved by the coordinator under decision 0019): measured bootstrap.js.gz gzip 615634; the target rises by exactly the measured overage (599210 -> 599250), allowance unchanged.
    // 21 November 2026 (skinned morph folds limited per frame, a revision for every model object; measured overage, approved by the coordinator under decision 0019): measured bootstrap.js raw 2198863; the target rises by exactly the measured overage (2133105 -> 2133327), allowance unchanged.
    // 21 November 2026 (planner, material-signature and upload counters; measured overage, approved by the coordinator under decision 0019): measured bootstrap.js raw 2199333; the target rises by exactly the measured overage (2133327 -> 2133797), allowance unchanged.
    // 21 November 2026 (planner, material-signature and upload counters; measured overage, approved by the coordinator under decision 0019): measured bootstrap.js.gz gzip 615840; the target rises by exactly the measured overage (599250 -> 599456), allowance unchanged.
    // 21 November 2026 (memoized WebGPU material signatures, a revision for skinned model objects only; measured overage, approved by the coordinator under decision 0019): measured bootstrap.js raw 2199642; the target rises by exactly the measured overage (2133797 -> 2134106), allowance unchanged.
    // 21 November 2026 (memoized WebGPU material signatures, a revision for skinned model objects only; measured overage, approved by the coordinator under decision 0019): measured bootstrap.js.gz gzip 615939; the target rises by exactly the measured overage (599456 -> 599555), allowance unchanged.
    // whole-frame GPU timing on tile GPUs, a frame-end marker that loads the presented image (measured overage, approved by the coordinator under decision 0019): measured bootstrap.js raw 2200298; the target rises by exactly the measured overage (2134106 -> 2134762), allowance unchanged.
    // whole-frame GPU timing on tile GPUs, a frame-end marker that loads the presented image (measured overage, approved by the coordinator under decision 0019): measured bootstrap.js.gz gzip 616087; the target rises by exactly the measured overage (599555 -> 599703), allowance unchanged.
    // whole-frame GPU timing on tile GPUs, the frame-end marker's end bounds the tail (measured overage, approved by the coordinator under decision 0019): measured bootstrap.js raw 2200357; the target rises by exactly the measured overage (2134762 -> 2134821), allowance unchanged.
    // whole-frame GPU timing on tile GPUs, the frame-end marker's end bounds the tail (measured overage, approved by the coordinator under decision 0019): measured bootstrap.js.gz gzip 616100; the target rises by exactly the measured overage (599703 -> 599716), allowance unchanged.
    // the governor reads the frame-end span on tile GPUs; skinning pass stamps (measured overage, approved by the coordinator under decision 0019): measured bootstrap.js raw 2200883; the target rises by exactly the measured overage (2134821 -> 2135347), allowance unchanged.
    // the governor reads the frame-end span on tile GPUs; skinning pass stamps (measured overage, approved by the coordinator under decision 0019): measured bootstrap.js.gz gzip 616259; the target rises by exactly the measured overage (599716 -> 599875), allowance unchanged.
    // Render split (encodeWebGPUPostAndFrameEnd moves post-processing and the frame-end marker out of render), measured overage, approved by the coordinator under decision 0019: measured bootstrap.js raw 2201275; the target rises by exactly the measured overage (2135347 -> 2135739), allowance unchanged.
    // Render split (encodeWebGPUPostAndFrameEnd moves post-processing and the frame-end marker out of render), measured overage, approved by the coordinator under decision 0019: measured bootstrap.js.gz gzip 616523; the target rises by exactly the measured overage (599875 -> 600139), allowance unchanged.
    // 21 November 2026 (skin input buffer sized exactly; measured overage, approved by the coordinator under decision 0019): measured bootstrap.js raw 2201277; the target rises by exactly the measured overage (2135739 -> 2135741), allowance unchanged.
    // 21 November 2026 (skin input buffer sized exactly; measured overage, approved by the coordinator under decision 0019): measured bootstrap.js.gz gzip 616525; the target rises by exactly the measured overage (600139 -> 600141), allowance unchanged.
    // Uchimura (GT) tone curve with the exact sRGB encode and a one-code dither on both renderers, measured overage, approved by the coordinator under decision 0019: measured bootstrap.js raw 2203152; the target rises by exactly the measured overage (2135741 -> 2137616), allowance unchanged.
    // Uchimura (GT) tone curve with the exact sRGB encode and a one-code dither on both renderers, measured overage, approved by the coordinator under decision 0019: measured bootstrap.js.gz gzip 617045; the target rises by exactly the measured overage (600141 -> 600661), allowance unchanged.
    // WebGPU frame counters (21 Nov 2026): the shadow-caster count survives the frame-stats reset, and each frame publishes the sample count and target format it drew with; measured overage, approved by the coordinator under decision 0019: measured bootstrap.js raw 2203448; the target rises by exactly the measured overage (2137616 -> 2137912), allowance unchanged.
    // WebGPU frame counters (21 Nov 2026): the shadow-caster count survives the frame-stats reset, and each frame publishes the sample count and target format it drew with; measured overage, approved by the coordinator under decision 0019: measured bootstrap.js.gz gzip 617075; the target rises by exactly the measured overage (600661 -> 600691), allowance unchanged.
    // WebGL skinned shadow casters (22 Nov 2026): skinned casters draw their animated pose into the WebGL shadow maps; measured overage, approved by the coordinator under decision 0019: measured bootstrap.js raw 2205244; the target rises by exactly the measured overage (2137912 -> 2139708), allowance unchanged.
    // WebGL skinned shadow casters (22 Nov 2026): skinned casters draw their animated pose into the WebGL shadow maps; measured overage, approved by the coordinator under decision 0019: measured bootstrap.js.gz gzip 617641; the target rises by exactly the measured overage (600691 -> 601257), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap.js raw 2205464; the target rises by exactly the measured overage (2139708 -> 2139928), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap.js.gz gzip 617685; the target rises by exactly the measured overage (601257 -> 601301), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap.js raw 2207261; the target rises by exactly the measured overage (2139928 -> 2141725), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap.js.gz gzip 618325; the target rises by exactly the measured overage (601301 -> 601941), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap.js raw 2207652; the target rises by exactly the measured overage (2141725 -> 2142116), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap.js.gz gzip 618456; the target rises by exactly the measured overage (601941 -> 602072), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap.js raw 2207918; the target rises by exactly the measured overage (2142116 -> 2142382), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap.js.gz gzip 618573; the target rises by exactly the measured overage (602072 -> 602189), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap.js raw 2209090; the target rises by exactly the measured overage (2142382 -> 2143554), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap.js.gz gzip 618889; the target rises by exactly the measured overage (602189 -> 602505), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap.js raw 2210700; the target rises by exactly the measured overage (2143609 -> 2145164), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap.js.gz gzip 619405; the target rises by exactly the measured overage (602510 -> 603021), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap.js raw 2210703; the target rises by exactly the measured overage (2145164 -> 2145167), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap.js.gz gzip 619408; the target rises by exactly the measured overage (603021 -> 603024), allowance unchanged.
    // Post effect parameter patch command (SCENE_CMD_SET_POST_EFFECT_PARAMS: the command, its validation and its counters), measured overage: measured bootstrap.js raw 2212249 and bootstrap.js.gz gzip 619705; the targets rise by exactly the measured overage (2145167 -> 2146713, 603024 -> 603321), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap.js raw 2212273 (a Selena URL texture on WebGPU gets the standard material texture sampler); the target rises by exactly the measured overage (2146713 -> 2146737), allowance unchanged.
    // Scene readiness report (FrameStats pending and failed resources, complete frames, the first-complete-frame event, and each renderer's texture readiness count), measured overage: measured bootstrap.js raw 2214200; the target rises by exactly the measured overage (2146737 -> 2148664), allowance unchanged.
    // Scene readiness report (FrameStats pending and failed resources, complete frames, the first-complete-frame event, and each renderer's texture readiness count), measured overage: measured bootstrap.js.gz gzip 620243; the target rises by exactly the measured overage (603321 -> 603859), allowance unchanged.
    // Exact Scene3D output and implicit background transfers measure 620313 gzip bytes.
    // Wave A (scene3d foundations, audio DSP streaming, mobile variants, Elio graph sync): measured bootstrap.js raw 2247330; only this exhausted target moves (2173064 -> 2181794), allowance unchanged.
    // v0.62+ capabilities + Tier 1 hardening exact minima.
    // 3 December 2026, shared Elio cull after the instanced TAA merge:
    // measured 697442 gzip / 567928 Brotli bytes. Only these exhausted targets
    // rise by 60 / 264 bytes; both 16384-byte allowances stay fixed.
    // 3 December 2026 (shared script loader merged with the glTF blob URL fix (#923)): measured bootstrap.js gzip 697161 against hard limit 696986; only this exhausted target rises by the measured 175 bytes (680602 -> 680777), allowance unchanged.
    // 3 December 2026 (shared script loader merged with the generated post shaders (#920)): measured bootstrap.js raw 2392631 against hard limit 2388240; only this exhausted target rises by the measured 4391 bytes (2322704 -> 2327095), allowance unchanged.
    // 3 December 2026 (shared script loader merged with the generated post shaders (#920)): measured bootstrap.js gzip 698651 against hard limit 697161; only this exhausted target rises by the measured 1490 bytes (680777 -> 682267), allowance unchanged.
    // 3 December 2026 (The Scene3D viewport gate (deferUntil: visible) adds an IntersectionObserver path to the deferred-engine mounter; limits rise by the measured bytes.): measured bootstrap.js raw 2393162 against hard limit 2392631; only this exhausted target rises by the measured 531 bytes (2327095 -> 2327626), allowance unchanged.
    // 3 December 2026 (The Scene3D viewport gate (deferUntil: visible) adds an IntersectionObserver path to the deferred-engine mounter; limits rise by the measured bytes.): measured bootstrap.js gzip 698853 against hard limit 698651; only this exhausted target rises by the measured 202 bytes (682267 -> 682469), allowance unchanged.
    // 4 December 2026 (pixel surface fit: whole-number scale with a fractional fallback and crisp-only pixelated rendering in the engine mount): measured bootstrap.js raw 2393337 against hard limit 2393162; only this exhausted target rises by the measured 175 bytes (2327626 -> 2327801), allowance unchanged.
    // 4 December 2026 (pixel surface fit: whole-number scale with a fractional fallback and crisp-only pixelated rendering in the engine mount): measured bootstrap.js gzip 698879 against hard limit 698853; only this exhausted target rises by the measured 26 bytes (682469 -> 682495), allowance unchanged.
    // 4 December 2026 (lit 2D runtime mount: engine.LitSurface dispatch and the lit2d chunk registration): measured bootstrap.js raw 2393479 against hard limit 2393337; only this exhausted target rises by the measured 142 bytes (2327801 -> 2327943), allowance unchanged.
    // 4 December 2026 (lit 2D runtime mount: engine.LitSurface dispatch and the lit2d chunk registration): measured bootstrap.js.gz gzip 698968 against hard limit 698879; only this exhausted target rises by the measured 89 bytes (682495 -> 682584), allowance unchanged.
    // 6 December 2026 (hub binary frames: GSXR frames reach the Go runtime and the JS codec): measured bootstrap.js raw 2394099 against hard limit 2393479; only this exhausted target rises by the measured 620 bytes (2327943 -> 2328563), allowance unchanged.
    // 6 December 2026 (WebGPU skinned-rig first-use staging (#973) merged with main): measured bootstrap.js raw 2395002 against hard limit 2394099; only this exhausted target rises by the measured 903 bytes (2328563 -> 2329466), allowance unchanged.
    // 6 December 2026 (WebGPU skinned-rig first-use staging (#973) merged with main): measured bootstrap.js.gz gzip 699151 against hard limit 698968; only this exhausted target rises by the measured 183 bytes (682584 -> 682767), allowance unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992) merged with main): measured bootstrap.js raw 2397456 against hard limit 2395002; only this exhausted target rises by the measured 2454 bytes (2329466 -> 2331920), allowance unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992) merged with main): measured bootstrap.js.gz gzip 699912 against hard limit 699151; only this exhausted target rises by the measured 761 bytes (682767 -> 683528), allowance unchanged.
    // 6 December 2026 (PR #976 (scene environment swap, animated-model reuse) merged with main after #995): measured bootstrap.js raw 2398230 against hard limit 2397456; only this exhausted target rises by the measured 774 bytes (2331920 -> 2332694), allowance unchanged.
    // 6 December 2026 (PR #976 (scene environment swap, animated-model reuse) merged with main after #995): measured bootstrap.js.gz gzip 700221 against hard limit 699912; only this exhausted target rises by the measured 309 bytes (683528 -> 683837), allowance unchanged.
    // 6 December 2026 (PR #998 (Scene3D overlay draw) merged with main after #976): measured bootstrap.js raw 2402076 against hard limit 2398230; only this exhausted target rises by the measured 3846 bytes (2332694 -> 2336540), allowance unchanged.
    // 6 December 2026 (PR #998 (Scene3D overlay draw) merged with main after #976): measured bootstrap.js.gz gzip 701233 against hard limit 700221; only this exhausted target rises by the measured 1012 bytes (683837 -> 684849), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured bootstrap.js raw 2404180 against hard limit 2402076; only this exhausted target rises by the measured 2104 bytes (2336540 -> 2338644), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured bootstrap.js.gz gzip 702040 against hard limit 701233; only this exhausted target rises by the measured 807 bytes (684849 -> 685656), allowance unchanged.
    // 6 December 2026 (PR #999 merged with main): measured bootstrap.js raw 2405401 against hard limit 2404180; only this exhausted target rises by the measured 1221 bytes (2338644 -> 2339865), allowance unchanged.
    // 6 December 2026 (PR #999 merged with main): measured bootstrap.js.gz gzip 702392 against hard limit 702040; only this exhausted target rises by the measured 352 bytes (685656 -> 686008), allowance unchanged.
    // 7 December 2026 (WebGPU startup optimizations, in-flight frame pacing, idle VRAM trim, review fixes): measured bootstrap.js gzip 703413; exact passing minima.
    // NeDO deformables (lazy deformable chunk, host hooks in scene-core/mount/webgpu): measured bootstrap.js raw 2411368 / gzip 704033 against hard limit 2408596 / 703413; only these exhausted targets rise by measured deltas (+2772 / +620), allowance unchanged.
    // Wave 8 Scene3D overhaul (gpt-6-luna): exhausted gzip target moves 695391 -> 696630 (measured 713014), allowance unchanged.
    // Wave 9 next-gen rendering & optimization overhaul (gpt-6-luna): exhausted gzip target moves 696630 -> 697134 (measured 713518), allowance unchanged.
    // Wave 11 Scene3D beauty overhaul (gpt-6-luna): exhausted gzip target moves 698903 -> 699498 (measured 715882), allowance unchanged.
    // Wave 12 Scene3D rendering upgrade (gpt-6-luna): exhausted gzip target moves 699498 -> 699692 (measured 716076), allowance unchanged.
    // Wave 13 hardening: exhausted raw/gzip targets move 2369828 -> 2370215 and 701681 -> 701819 (measured 2435751 / 718203), allowances unchanged.
    file: "bootstrap.js", raw: 2370215, gzip: 701819,
    // 2026-11-09 Selena scene lighting: bootstrap.js carries the Selena lighting module inline; brotli measures 480983 bytes; only this exhausted target moves (463596 -> 464599), allowance unchanged.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured bootstrap.js brotli 494026; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 2026-11-09 Selena surface materials and shared multiscatter BRDF: bootstrap.js brotli measures 484107 bytes; only this exhausted target moves (464599 -> 467723), allowance unchanged.
    // train 5 (#806 Selena surface outputs and multiscatter BRDF, merged onto train 4): measured bootstrap.js brotli 497403; only this exhausted target moves (477719 -> 481019), allowance unchanged.
    // train 5 (#822 Selena data textures): measured bootstrap.js brotli 497758; only this exhausted target moves (481019 -> 481374), allowance unchanged.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured bootstrap.js brotli 498848; only this exhausted target moves (481374 -> 482464), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured bootstrap.js brotli 502076; only this exhausted target moves (482464 -> 485692), allowance unchanged.
    // 2026-11-09 shader warm-up and text atlases (base shims for their opt-in chunks, renderer hooks, WebGPU Selena indexed-draw fix): bootstrap.js brotli measures 495852 bytes; only this exhausted target moves (477719 -> 479468), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured bootstrap.js brotli 503399; only this exhausted target moves (485692 -> 487015), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured bootstrap.js brotli 504027; only this exhausted target moves (487015 -> 487643), allowance unchanged.
    // train 5 (#809 projected decals and motion blur, on #802's newer renderer code): measured bootstrap.js brotli 504487; only this exhausted target moves (487643 -> 488103), allowance unchanged.
    // 9 November 2026 (PR #834 Scene3D chunk loading, merged with main: the bounded Scene3D chunk wait and feature issue report in the runtime core, the gated-chunk failure report, the terrain/crowd fallback removal, and the WebGPU device-loss re-probe wait): measured bootstrap.js brotli 494813; only this exhausted target moves (478377 -> 478429), allowance unchanged.
    // 10 November 2026 (Scene3D frame scans, merged with v0.60.0 main: the kept water-source scan result, the focus proxies' interactive-object list, crowd partition reuse with its touch contract, and the crowd's frustum culls in their own submit): measured bootstrap.js brotli 495845; only this exhausted target moves (478429 -> 479461), allowance unchanged.
    // 19 November 2026 (Per-team Selena surface materials on instanced meshes (owner-approved 19 Nov 2026)): measured bootstrap.js brotli 497092; the target rises by exactly the measured overage (480705 -> 480708), allowance unchanged.
    // 19 November 2026 (per-model morph weights for athletes, owner-approved 19 Nov 2026): measured bootstrap.js brotli 497702; the target rises by exactly the measured overage (480708 -> 481318), allowance unchanged.
    // 20 November 2026 (gear on joints and per-model material values for athletes, owner-approved 19 Nov 2026): measured bootstrap.js brotli 498284; the target rises by exactly the measured overage (481318 -> 481900), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU mesh, skinning, and morph helpers): measured bootstrap.js.br brotli 498399; only this exhausted target moves (481900 -> 482015), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu uniform and bind group helpers): measured bootstrap.js.br brotli 498824; only this exhausted target moves (482015 -> 482440), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU target and pipeline helpers): measured bootstrap.js.br brotli 499040; only this exhausted target moves (482440 -> 482656), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 6b: the PBR, colour, surface, line and points pipeline getters leave the renderer closure on the pipeline state object): measured bootstrap.js.br brotli 499191; only this exhausted target moves (482656 -> 482807), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14b: render, dispose, diagnostics and the device handle leave the renderer closure on the root state object): measured bootstrap.js.br brotli 499335; only this exhausted target moves (482807 -> 482951), allowance unchanged.
    // GPU-time quality governor and the render-pass GPU span fallback (coordinator-approved 20 Nov 2026): measured bootstrap.js.br brotli 499628; the target rises by exactly the measured overage (482951 -> 483244), allowance unchanged.
    // 20 November 2026 (lag fix: skinned morph snapshots and model material revisions, after the owner's lag report): measured bootstrap.js.br brotli 499814; the target rises by exactly the measured overage (483244 -> 483430), allowance unchanged.
    // Opt-in physical light model, on top of the lag fix: measured bootstrap.js.br brotli 500258; the target rises by exactly the measured overage (483430 -> 483874), allowance unchanged.
    // 20 November 2026 (gear merged into the skinned body: one mesh and one draw per player; measured overage, approved by the coordinator under decision 0019): measured bootstrap.js.br brotli 500605; the target rises by exactly the measured overage (483874 -> 484221), allowance unchanged.
    // 20 November 2026 (shadow caster and skinning counters per pass; the shadow pass split into helpers; measured overage, approved by the coordinator under decision 0019): measured bootstrap.js.br brotli 500887; the target rises by exactly the measured overage (484221 -> 484503), allowance unchanged.
    // IBL state on the mount for page checks (coordinator-approved 20 Nov 2026): measured bootstrap.js.br brotli 500969; the target rises by exactly the measured overage (484503 -> 484585), allowance unchanged.
    // 20 November 2026 (retain skinned morph meshes, a revision for every model object; measured overage, approved by the coordinator under decision 0019): measured bootstrap.js.br brotli 501418; the target rises by exactly the measured overage (484585 -> 485034), allowance unchanged.
    // whole-frame GPU timing on tile GPUs, a frame-end marker that loads the presented image (measured overage, approved by the coordinator under decision 0019): measured bootstrap.js.br brotli 501470; the target rises by exactly the measured overage (485034 -> 485086), allowance unchanged.
    // Render split (encodeWebGPUPostAndFrameEnd moves post-processing and the frame-end marker out of render), measured overage, approved by the coordinator under decision 0019: measured bootstrap.js.br brotli 502070; the target rises by exactly the measured overage (485086 -> 485686), allowance unchanged.
    // Uchimura (GT) tone curve with the exact sRGB encode and a one-code dither on both renderers, measured overage, approved by the coordinator under decision 0019: measured bootstrap.js.br brotli 502162; the target rises by exactly the measured overage (485686 -> 485778), allowance unchanged.
    // WebGL skinned shadow casters (22 Nov 2026): skinned casters draw their animated pose into the WebGL shadow maps; measured overage, approved by the coordinator under decision 0019: measured bootstrap.js.br brotli 502255; the target rises by exactly the measured overage (485778 -> 485871), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap.js.br brotli 502880; the target rises by exactly the measured overage (485871 -> 486496), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap.js.br brotli 503413; the target rises by exactly the measured overage (486553 -> 487029), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap.js.br brotli 503946; the target rises by exactly the measured overage (487264 -> 487562), allowance unchanged.
    // Post effect parameter patch command (SCENE_CMD_SET_POST_EFFECT_PARAMS: the command, its validation and its counters), measured overage: measured bootstrap.js.br brotli 504514; the target rises by exactly the measured overage (487562 -> 488130), allowance unchanged.
    // Scene readiness report (FrameStats pending and failed resources, complete frames, the first-complete-frame event, and each renderer's texture readiness count), measured overage: measured bootstrap.js.br brotli 505081; the target rises by exactly the measured overage (488130 -> 488697), allowance unchanged.
    // Wave A: measured bootstrap.js brotli 514227; only exhausted target moves (495600 -> 497843), allowance unchanged.
    // 2026-11-30: WebGPU ocean+clouds WGSL deduplication shifts compressed brotli to 543172; raise only exhausted target by +368 (526420 -> 526788), allowance unchanged.
    // v0.62+ capabilities + Tier 1 hardening exact minimum.
    // 2026-12-03: AOT VM-startup guards and correct float stream uploads measure 567664 B; raise only the exhausted target by 107 B, allowance unchanged.
    // 3 December 2026 (shared script loader merged with the generated post shaders (#920)): measured bootstrap.js brotli 568492 against hard limit 567457; only this exhausted target rises by the measured 1035 bytes (551073 -> 552108), allowance unchanged.
    // 3 December 2026 (The Scene3D viewport gate (deferUntil: visible) adds an IntersectionObserver path to the deferred-engine mounter; limits rise by the measured bytes.): measured bootstrap.js brotli 568715 against hard limit 568492; only this exhausted target rises by the measured 223 bytes (552108 -> 552331), allowance unchanged.
    // 4 December 2026 (pixel surface fit: whole-number scale with a fractional fallback and crisp-only pixelated rendering in the engine mount): measured bootstrap.js brotli 568781 against hard limit 568715; only this exhausted target rises by the measured 66 bytes (552331 -> 552397), allowance unchanged.
    // 6 December 2026 (hub binary frames: GSXR frames reach the Go runtime and the JS codec): measured bootstrap.js.br brotli 569313 against hard limit 568781; only this exhausted target rises by the measured 532 bytes (552397 -> 552929), allowance unchanged.
    // 6 December 2026 (WebGPU skinned-rig first-use staging (#973) merged with main): measured bootstrap.js.br brotli 569445 against hard limit 569313; only this exhausted target rises by the measured 132 bytes (552929 -> 553061), allowance unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992) merged with main): measured bootstrap.js.br brotli 570001 against hard limit 569445; only this exhausted target rises by the measured 556 bytes (553061 -> 553617), allowance unchanged.
    // 6 December 2026 (PR #976 (scene environment swap, animated-model reuse) merged with main after #995): measured bootstrap.js.br brotli 570497 against hard limit 570001; only this exhausted target rises by the measured 496 bytes (553617 -> 554113), allowance unchanged.
    // 6 December 2026 (PR #998 (Scene3D overlay draw) merged with main after #976): measured bootstrap.js.br brotli 571174 against hard limit 570497; only this exhausted target rises by the measured 677 bytes (554113 -> 554790), allowance unchanged.
    // 6 December 2026 (Scene3D overlay helpers moved next to their callers): measured bootstrap.js.br brotli 571359 against hard limit 571174; only this exhausted target rises by the measured 185 bytes (554790 -> 554975), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured bootstrap.js.br brotli 571665 against hard limit 571359; only this exhausted target rises by the measured 306 bytes (554975 -> 555281), allowance unchanged.
    // 6 December 2026 (PR #999 merged with main): measured bootstrap.js.br brotli 572061 against hard limit 571665; only this exhausted target rises by the measured 396 bytes (555281 -> 555677), allowance unchanged.
    // 7 December 2026 (WebGPU startup optimizations, GPU pacing, review fixes): measured bootstrap.js.br brotli 573005; exact passing minimum.
    // NeDO deformables native Selena/PBR pass routing: measured bootstrap.js.br brotli 573358 against hard limit 573154; only exhausted target rises (+204), allowance unchanged.
    // Retaining the original mesh for deformable Selena attributes measures 573421 B Brotli.
    // Wave 13 hardening: exhausted brotli target moves 563598 -> 563638 (measured 580022), allowance unchanged.
    brotli: 563638 },
  // Bumped raw 124_000 -> 126_000, gzip 34_000 -> 35_000, brotli 29_000 ->
  // 30_000 for the same generic region/action/stream contracts. Bumped raw
  // 126_000 -> 129_000 for the core request transport bridge. Bumped raw
  // 129_000 -> 131_000 for latest-request coordination and response helpers.
  // Bumped raw 131_000 -> 134_000 for the shared runtime DOM replacement
  // lifecycle. Bumped raw 134_000 -> 137_000 and gzip 35_000 -> 36_000 for
  // core keyed block reconciliation. Measured: 134_038 / 35_153 / 30_819.
  // Bumped brotli 31_000 -> 32_000 for the core transport scope that owns
  // latest-request cancellation and parent lifecycle abort composition.
  // Measured: 136_788 / 35_895 / 31_387.
  // Bumped raw 137_000 -> 140_000 and gzip 36_000 -> 37_000 for the scoped
  // DOM/event bridge. Measured: 138_522 / 36_319 / 31_767.
  // Bumped brotli 32_000 -> 33_000 for the public telemetry namespace.
  // Measured: 139_617 / 36_585 / 32_004.
  // Bumped raw to 144_000 and gzip to 38_000 for the shared surface failure
  // reporting policy. Measured: 142_195 / 37_102 / 32_459.
  // Bumped raw 144_000 -> 147_000 for the framework-owned scoped scheduler.
  // Bumped gzip 38_000 -> 39_000 and brotli 33_000 -> 34_000 for the shared
  // failure-reporting policy. Measured: 146_370 / 38_093 / 33_312.
  // Bumped raw 147_000 -> 148_000 for fragment-aware streaming replacement,
  // which routes marker swaps through the core DOM lifecycle. Measured:
  // 147_702 / 38_506 / 33_521.
  // Bumped raw 148_000 -> 149_000 for scoped portal ownership, which cleans
  // up body-mounted overlays with their owning surface. Measured:
  // 148_081 / 38_641 / 33_659.
  // Bumped raw 149_000 -> 150_000 for lifecycle-aware keyed stream updates.
  // Measured: 149_154 / 38_850 / 33_866.
  // Bumped raw 155_000 -> 158_000 for declarative motion text splitting.
  // Measured 156_406; gzip and brotli ceilings unchanged and still fit.
  //
  // RATCHETED DOWN, raw 158_000 -> 124_000, gzip 41_000 -> 33_500, brotli
  // 36_000 -> 29_500. The browser text-layout engine left this bundle for the
  // lazily fetched bootstrap-feature-textlayout.js chunk. It was 42_751 of
  // 157_086 minified bytes here (27.2%) and it loaded on every page, whether or
  // not the page held a text block. Measured before 165_503 / 43_650 / 37_955;
  // after 122_824 / 33_056 / 28_965. Both figures come from the same
  // bootstrap-src snapshot, so no other in-flight work is folded in.
  //
  // Bumped raw 124_000 -> 124_500 for the ten-name publication block at the end
  // of 10-runtime-scene-utils.ts. That block is what lets the Scene3D chunk
  // drop its duplicate copy of the whole file, so the route pays 554 raw bytes
  // here to save 45_750 there. Measured before 122_824 / 33_056 / 28_965;
  // after 123_378 / 33_194 / 29_089.
  //
  // Observable transport outcomes and queue health are available on every
  // runtime surface. Final measurement: 125_629 / 34_137 / 29_910.
  // Main's declarative submit-action handling is part of the shared runtime.
  // Combined post-merge measurement: 127_742 / 34_679 / 30_385.
  // v0.38.0: bumped raw 127_742 -> 127_869, gzip 34_679 -> 34_718 for the
  // island-VM core shared namespace init guard. Brotli headroom unchanged.
  // Exact measurement: 127_869 / 34_718 / 30_381.
  // Bumped raw 141_596 -> 141_682, gzip 38_297 -> 38_310, brotli 33_462 ->
  // 33_519 for the O-series propagation merge (Stack 04's dual navigation
  // dispatch/guard folded in with Stack 05's mailbox work). Measured:
  // 141_682 / 38_310 / 33_519.
  // Bumped raw 141_682 -> 142_000, gzip 38_323 -> 38_500, brotli 33_519 ->
  // 33_700 for the memoized manifest parse (window.__gosx_manifest) and the
  // opt-in data-gosx-release text drop. Measured: 141_870 / 38_407 / 33_558,
  // plus rounding headroom.
  // Bumped raw 142_000 -> 145_000, gzip 38_500 -> 39_500, brotli 33_700 ->
  // 34_500 for live-bound regions (gosx#217): declarative
  // data-gosx-live-* text binding — periodic polling, its region-scoped
  // interaction guard, and ETag/body-diff conditional requests. Measured:
  // 144_189 / 39_212 / 34_215, plus rounding headroom.
  // v0.52.0 disclosure authority. Measured: 148_060 / 40_423 / 35_255,
  // plus narrow rounding headroom.
  // gosx#217: event-mode live binds, region append/prepend, and hub
  // reconnect backoff (navigation.ts/regions.ts/hubs.ts, all carried by the
  // runtime chunk). Measured raw 149_876; gzip and brotli stayed under
  // their existing caps. Raw cap raised with narrow rounding headroom.
  // gosx#217 review follow-up: hub-identity scoping, cue mute, and the
  // region-key/-cursor validation (navigation.ts/regions.ts, both carried
  // by the runtime chunk). Measured: 150_160 / 41_135 / 35_887.
  // v0.55.0 soft-navigation reconciliation and declarative link/form routing
  // live in this always-on chunk. Measured: 156_318 / 42_985 / 37_518.
  // The complete motion fix measures 190,789 / 53,839 / 46,948. Reviewed
  // hard-limit headroom is 1,991 / 1,076 / 1,037 bytes.
  // Native document liveness adds 961 raw / 292 gzip / 260 Brotli bytes.
  // Move only the exceeded reviewed raw/Brotli targets by those exact deltas;
  // preserve the governed allowance and the existing gzip headroom.
  // Dormant gamepad lifecycle adds 524 raw / 220 gzip / 151 Brotli bytes.
  // Measured 194,549 raw / 53,987 gzip / 48,304 Brotli. Raise only the
  // breached targets to their minimum passing values; the size policy stays fixed.
  // Waiting for action bodies changes only code order: raw bytes are unchanged.
  // Move four exhausted Brotli targets by their measured four-byte excess.
  // The lazily decoded signal store, the batch notify method and the loader's publication of the
  // runtime's exports add 1,789 raw / 506 gzip / 330 Brotli bytes to the runtime core; only the
  // exhausted raw and Brotli minimums move.
  // 9 November 2026 (PR #834 Scene3D chunk loading, merged with main: the bounded Scene3D chunk wait and feature issue report in the runtime core, the gated-chunk failure report, the terrain/crowd fallback removal, and the WebGPU device-loss re-probe wait): measured bootstrap-runtime.js brotli 50501; only this exhausted target moves (47997 -> 48096), allowance unchanged.
  // 9 November 2026 (PR #834 Scene3D chunk loading, merged with main: the bounded Scene3D chunk wait and feature issue report in the runtime core, the gated-chunk failure report, the terrain/crowd fallback removal, and the WebGPU device-loss re-probe wait): measured bootstrap-runtime.js gzip 56500; only this exhausted target moves (53573 -> 53809), allowance unchanged.
  // 9 November 2026 (PR #834 Scene3D chunk loading, merged with main: the bounded Scene3D chunk wait and feature issue report in the runtime core, the gated-chunk failure report, the terrain/crowd fallback removal, and the WebGPU device-loss re-probe wait): measured bootstrap-runtime.js raw 201125; only this exhausted target moves (190718 -> 191547), allowance unchanged.
  // Wave A: CSS hot-swap SSE, Safari tier heuristic, Audio DSP + streaming; exhausted targets move to exact minima.
  // v0.62+ capabilities exact minima.
  // 3 December 2026 (The Scene3D viewport gate (deferUntil: visible) adds an IntersectionObserver path to the deferred-engine mounter; limits rise by the measured bytes.): measured bootstrap-runtime.js brotli 52133 against hard limit 52107; only this exhausted target rises by the measured 26 bytes (49625 -> 49651), allowance unchanged.
  // 4 December 2026 (lit 2D runtime mount: engine.LitSurface dispatch and the lit2d chunk registration): measured bootstrap-runtime.js.br brotli 52151 against hard limit 52134; only this exhausted target rises by the measured 17 bytes (49651 -> 49668), allowance unchanged.
  // PR #964 measured 58488 B gzip, 52358 B brotli.
  {
    // PR #1000 measured 52266 B brotli.
     file: "bootstrap-runtime.js", raw: 195094, gzip: 55702, brotli: 49864 },
  // Bumped raw 102_000 -> 105_000 for the same transport bridge. Bumped raw
  // 105_000 -> 107_000 for latest-request coordination. Bumped raw
  // 107_000 -> 110_000 for the shared runtime DOM replacement lifecycle.
  // Bumped raw 110_000 -> 113_000, gzip 28_000 -> 30_000, brotli 25_000 ->
  // 27_000 for core keyed block reconciliation. Measured: 110_218 /
  // 28_476 / 25_131.
  // Bumped raw 113_000 -> 116_000 for the scoped DOM/event bridge. Measured:
  // 114_701 / 29_611 / 26_117.
  // Bumped raw to 120_000 and gzip to 31_000 for the shared surface failure
  // reporting policy. Measured: 118_374 / 30_396 / 26_878.
  // Bumped raw 120_000 -> 123_000 for the framework-owned scoped scheduler.
  // Bumped gzip 31_000 -> 32_000 for the shared failure-reporting policy.
  // Measured: 122_545 / 31_423 / 27_675.
  // Bumped raw 123_000 -> 125_000 for fragment-aware streaming replacement.
  // Measured: 123_877 / 31_803 / 27_965.
  // Bumped raw 125_000 -> 126_000 and brotli 28_000 -> 29_000 for scoped
  // portal ownership. Measured: 124_256 / 31_923 / 28_023.
  // Bumped raw 126_000 -> 127_000 and gzip 32_000 -> 33_000 for
  // lifecycle-aware keyed stream updates. Measured: 125_329 / 32_131 /
  // 28_268.
  // Bumped raw 131_000 -> 133_000 for declarative motion text splitting.
  // Measured 131_083; gzip and brotli ceilings unchanged and still fit.
  //
  // RATCHETED DOWN, raw 133_000 -> 97_000, gzip 34_000 -> 26_000, brotli
  // 30_000 -> 23_000. Same cause as bootstrap-runtime.js: the text-layout engine
  // was 42_738 of 131_137 minified bytes here (32.6%) and now ships as a lazily
  // fetched chunk. Measured before 138_518 / 36_131 / 31_765; after
  // 95_866 / 25_543 / 22_713.
  //
  // The lite surface carries the same audited observable telemetry transport.
  // Final measurement: 98_110 / 26_463 / 23_574.
  // The same submit-action handling reaches the lite bundle. Brotli remains
  // within its existing ceiling; raw/gzip measure 100_220 / 26_981.
  // v0.38.0: bumped raw 100_220 -> 100_347, gzip 26_981 -> 27_027 for the
  // island-VM core shared namespace init guard. Brotli headroom unchanged.
  // Exact measurement: 100_347 / 27_027 / 24_037.
  // Bumped raw 105_536 -> 105_622, gzip 27_963 -> 27_965 for the O-series
  // propagation merge (Stack 04's dual navigation dispatch/guard folded in
  // with Stack 05's mailbox work). Brotli headroom unchanged. Measured:
  // 105_622 / 27_965 / 24_830.
  // Bumped raw 105_622 -> 108_500, gzip 27_965 -> 29_200, brotli 24_841 ->
  // 26_100 for live-bound regions (gosx#217): declarative
  // data-gosx-live-* text binding in navigation.ts, plus periodic polling,
  // ETag conditional requests, and scroll preservation added to the
  // existing data-gosx-region fragment-swap primitive in regions.ts — both
  // ride in the lite bundle. Measured: 107_874 / 28_741 / 25_605.
  // v0.52.0 disclosure authority. Measured: 111_565 / 29_882 / 26_549,
  // plus narrow rounding headroom.
  // gosx#217: same navigation.ts/regions.ts growth as bootstrap-runtime.js
  // above, carried by the lite chunk. Measured raw 113_378; gzip and brotli
  // stayed under their existing caps. Raw cap raised with narrow rounding
  // headroom.
  // gosx#217 review follow-up: same navigation.ts/regions.ts growth as
  // bootstrap-runtime.js above, carried by the lite chunk. Measured:
  // 113_659 / 30_609 / 27_146.
  // The complete motion fix measures 147,576 / 41,324 / 36,551. Reviewed
  // hard-limit headroom is 1,944 / 1,096 / 1,039 bytes.
  // The lite core carries the same document liveness guard: +961 raw / +294 Brotli.
  // The same store, batch method and export publication add 1,555 raw / 425 gzip / 363 Brotli bytes
  // to the lite core; only the exhausted raw and Brotli minimums move.
  // Wave A: Safari memory tier heuristic + audio DSP hooks; exhausted targets move to exact minima.
  // v0.62+ capabilities exact minima.
  { file: "bootstrap-lite.js", raw: 155214, gzip: 43907, brotli: 39858 },
  // Bumped raw 510_000 -> 512_000 for the WebGL Selena executor. Bumped gzip
  // 140_000 -> 140_500 for static GLB live model records and transform
  // reprojection used by baked computed meshes.
  //
  // Bumped raw 512_000 -> 525_000, gzip 140_500 -> 144_000, brotli 116_000 ->
  // 119_000: same gate-rot catch-up as bootstrap.js above — c75e7ee landed
  // this chunk at raw 522_576, over the 512_000 budget it set, while make
  // test-js skipped this file; the M1 ortho-2D board work adds ~0.9KB on top
  // (measured now: 523_496 / 143_391 / 118_066, plus rounding headroom).
  //
  // Bumped raw 525_000 -> 526_000: async WebGPU validation for compute particle
  // payload kernels (pushErrorScope/popErrorScope + createComputePipelineAsync
  // replacing the old synchronous try/catch path in 16b-scene-compute.js).
  // Measured: 525_173 / 143_759 / 118_429, plus rounding headroom.
  //
  // Bumped raw 526_000 -> 528_000: S1 galaxy triad shaderLib dedup —
  // inflateManifestShaderLibs / inflateSceneShaderLib / SHADER_LIB_FIELDS
  // included in the scene3d feature chunk. Measured: 526_888 / 143_947 /
  // 118_583 + rounding headroom.
  //
  // Bumped raw 528_000 -> 531_000, gzip 144_500 -> 145_500, brotli 119_500 ->
  // 120_000: S2+S3 galaxy authored-shader rungs — Points authored GL program
  // (ensurePointsAuthoredGLProgram, applyPointsAuthoredCustomUniforms in 16-
  // scene-webgl.js) and SHADER_LIB_FIELDS registry extensions in 10-runtime-
  // scene-core.js. Measured: 530_221 / 144_963 / 119_289 + rounding headroom.
  //
  // Bumped raw 531_000 -> 533_000, gzip 145_500 -> 146_000: custom post-effect
  // WebGL2 path (createSceneCustomPostProgram, applyCustomPost, SCENE_POST_
  // CUSTOM_POST = "customPost" constant, case in PBR post chain). Measured:
  // 532_176 / 145_525 / 119_692 + rounding headroom.
  //
  // Bumped raw 533_000 -> 534_000: S4 GLB-point authored-profile — extend
  // sceneApplyNamedMaterialToPoints to carry authored-shader envelope + extend
  // SHADER_LIB_FIELDS for "materials" collection. Measured: 533_232 / 145_655 /
  // 119_826 + rounding headroom.
  //
  // Bumped brotli 120_000 -> 120_500: ComputeParticles normalization now keeps
  // computeWGSL and authored render fields. Measured: 533_791 / 145_799 / 120_081.
  //
  // Bumped raw 534_000 -> 535_000: compute-particle async validation lifecycle
  // guard prevents disposed systems from publishing late pipelines. Measured:
  // 534_310 / 145_945 / 120_003.
  //
  // Bumped raw 535_000 -> 537_000, gzip 146_000 -> 147_000, brotli 120_500 ->
  // 121_000: Scene3D foreground frame-cap props and animation-chain throttle.
  // Measured: 536_361 / 146_509 / 120_436.
  //
  // Bumped raw 537_000 -> 542_000, gzip 147_000 -> 149_000, brotli 121_000 ->
  // 122_500: Scene3D WebGPU device-loss fallback now swaps to a fresh canvas,
  // rebinds canvas interaction/context listeners, and probes WebGL before 2D.
  // Measured: 540_677 / 147_715 / 121_554.
  //
  // Bumped raw 542_000 -> 546_000, gzip 149_000 -> 149_500, brotli 122_500 ->
  // 123_000: Slice 2 browser-gpu-cull — createSceneInstancedCullSystem + exports
  // in 16b-scene-compute.js (the scene3d feature chunk includes 16b).
  // Measured: 545_325 / 148_714 / 122_349 + rounding headroom.
  //
  // Bumped raw 546_000 -> 548_500: Slice 3 WebGL2 CPU-cull fallback —
  // instancePassesCullTest in 11-scene-math.ts + CPU cull path in
  // 16-scene-webgl.js (drawInstancedMeshes: hasCullConfig gate, survivor
  // compaction, dynamic VBO upload). Measured: 547_225 / 149_287 / 122_821.
  //
  // Bumped raw 548_500 -> 550_000, brotli 123_000 -> 124_000: P2.4b unified-motion
  // WASM apply seam — applyWasmMotionFrame (lazy motionProgram base64 load via
  // sceneBase64Decode + __gosx_motion_load/refs, per-frame __gosx_motion_tick with
  // grow-and-re-tick on truncation, packed LE-float64 decode loop mapping
  // position/scale/quat-rotation to SET_TRANSFORM commands through
  // applySceneCommands) in 20-scene-mount.js + sceneQuatToEulerXYZ in
  // 11-scene-math.ts. Flag-gated on window.__gosx_motion_wasm; inert when unset.
  // Measured: 548_880 / 149_960 / 123_499 + rounding headroom.
  //
  // Bumped raw 550_000 -> 552_500: P4-M3 unified-motion WASM mixer bridge for
  // glTF MODEL animation — 20-scene-mount.js routers (sceneModelWasmMixerActive,
  // sceneAdvanceWasmModelMixer grow-and-retick out buffer, sceneModelRecordPlay|
  // Stop|WasPlaying, wasmMixer create+add_clip in scenePrepareModelSkinPlayback,
  // sceneDestroyModelWasmMixers on teardown) calling sceneAnimWasmClipJSON /
  // sceneAnimWasmDecodePose from the animation chunk. Skinning unchanged. Flag-
  // gated on window.__gosx_motion_wasm; inert when unset. gzip/brotli still fit.
  // Measured: 551_222 / 150_493 / 123_833 + rounding headroom.
  //
  // Bumped raw 552_500 -> 553_500, gzip 150_500 -> 151_500: C3 unified-motion
  // WASM MATERIAL-UNIFORM apply seam — applyWasmMaterialMotionFrame (lazy
  // materialMotionProgram base64 load via sceneBase64Decode +
  // __gosx_motion_load/refs, per-frame __gosx_motion_tick with grow-and-retick,
  // packed LE-float64 decode mapping arity-enum width to material customUniforms
  // writes via sceneResolveMaterialUniforms) in 20-scene-mount.js +
  // sceneResolveMaterialUniforms in 10-runtime-scene-core.js + a live
  // __gosxScene3DState mount handle. Flag-gated on window.__gosx_motion_wasm;
  // inert when unset. brotli still fits. Measured: 552_885 / 150_875 / 123_944
  // + rounding headroom.
  //
  // Bumped raw 553_500 -> 556_000, gzip 151_500 -> 152_000, brotli 124_000 ->
  // 125_000: integration merge — main's GPU-cull telemetry seam folded into the
  // scene3d chunk alongside the unified-motion seams above. Measured: 554_885 /
  // 151_570 / 124_729 + rounding headroom.
  // Bumped raw 556_000 -> 640_000, gzip 152_000 -> 175_000, brotli 125_000 ->
  // 144_000: scene3d/water system modules (checkpoint f6c21364) — WaterSystem
  // geometry/material/lighting in the shared scene core. Measured 629_079 /
  // 171_055 / 140_608. (No 06/07 here — base-only primitives.)
  // Bumped raw 640_000 -> 665_000, gzip 175_000 -> 182_000, brotli 144_000 ->
  // 149_000: water-demo Selena convergence (see bootstrap.js note). Measured:
  // 660_045 / 180_076 / 147_794 + sub-1% rounding headroom.
  //
  // Bumped raw 665_000 -> 667_000, brotli 149_000 -> 150_000: E6 typed audio
  // authoring surface's dedicated "audio" hub-event cue path in
  // 20-scene-mount.js (see bootstrap.js note). gzip headroom unchanged.
  // Measured: 665_662 / 181_802 / 149_179 + sub-1% rounding headroom.
  //
  // Bumped raw 667_000 -> 673_000, gzip 182_000 -> 184_000, brotli 150_000 ->
  // 151_000: WebGL GPU-skinned Selena materials + gameplay post preset/FXAA
  // (see bootstrap.js note). Measured: 670_458 / 183_192 / 150_191 + sub-1%
  // rounding headroom.
  // Bumped raw 673_000 -> 675_000, gzip 184_000 -> 185_000, brotli 151_000 ->
  // 152_000 for the WebGL water performance slice above. Measured:
  // 673_640 / 184_371 / 151_257.
  // Shared fixed clock plus WebGL adaptive resources/timer ring. Measured:
  // 689_945 / 189_731 / 155_635.
  // Bumped raw 693_000 -> 696_000, gzip 191_000 -> 192_000, and Brotli
  // 157_000 -> 157_500 for the typed water surface-resolution and linear-HDR
  // contracts. Measured: 695_570 / 191_539 / 157_108.
  // Bumped raw 700_000 -> 701_000 and gzip 192_000 -> 193_000 for the
  // target-aware water RTT scheduler and retained projection matrices.
  // Measured: 700_047 / 192_112 / 158_295.
  // Bumped raw 712_000 -> 714_000 for the G2 QualityLadder governor and G1's
  // live-patchable postFXMaxPixels escape hatch (same delta as the
  // bootstrap.js monolith above — this chunk carries the same Scene3D mount
  // source). gzip/brotli headroom unchanged. Measured: 713_428 / 195_299 /
  // 160_687.
  // Rebased onto main (water-parity/p6-interaction merged in the interim).
  // Bumped raw 714_000 -> 715_000; gzip/brotli headroom unchanged. Measured:
  // 714_469 / 195_532 / 160_964.
  // v0.33.0: bumped raw 715_000 -> 718_000 and gzip 196_000 -> 197_000 for
  // the same Points QualityLadder gating + SCENE_CMD_SET_POST_UNIFORMS +
  // adaptiveQuality warning fix as the bootstrap.js monolith above (this
  // chunk carries the same Scene3D mount source). Brotli headroom unchanged.
  // Measured: 716_627 / 196_059 / 161_446.
  // Bumped raw 718_000 -> 722_000, gzip 197_000 -> 198_000, and Brotli
  // 162_000 -> 163_000 for the Scene3D command bridge loader plus public
  // command/recovery APIs. Measured: 720_967 / 197_155 / 162_407.
  // Bumped raw 722_000 -> 723_000 for camera-depth parity coverage.
  // Measured: 722_238 / 197_155 / 162_407.
  //
  // RATCHETED DOWN, raw 723_000 -> 575_000, gzip 198_000 -> 157_000, brotli
  // 163_000 -> 130_000. 16-scene-webgl.js left this chunk for the lazily
  // fetched bootstrap-feature-scene3d-webgl.js. A WebGPU-capable browser
  // downloaded both GPU backends and drew with one of them, so the WebGL
  // renderer was 151_301 minified bytes a Chromium page never executed.
  // 16c-scene-shared-pbr.ts keeps the backend-agnostic 37-symbol closure eager.
  // Measured before 722_708 / 197_507 / 162_733; after 571_407 / 155_678 /
  // 128_930. Both figures come from the same bootstrap-src snapshot, so the
  // concurrent WebGPU light-fidelity work sits in both columns.
  // Bumped raw 575_000 -> 578_000, gzip 157_000 -> 158_000, brotli 130_000 ->
  // 131_000 for the built-in GPU cull kernel in 16b-scene-compute.js, plus its
  // CPU oracle and the transform fingerprint that skips a static mesh's
  // per-frame instance upload. Measured before 571_407 / 155_678 / 128_930;
  // after 574_475 / 156_864 / 129_877.
  //
  // Ratcheted down raw 578_000 -> 532_000, gzip 158_000 -> 146_500, brotli
  // 131_000 -> 121_800. Two cuts. First, this chunk no longer carries its own
  // copy of 10-runtime-scene-utils.ts; bootstrap-runtime.js already ships that
  // file, so the Chromium Scene3D route downloaded the same 42_096 source
  // bytes twice. 26d-feature-scene3d-prefix.js bridges the ten names this
  // chunk reads. Second, 15-scene-ir-schema-strict.ts left every bundle.
  // Measured before 574_532 / 156_879 / 129_941; after 528_782 / 145_264 /
  // 120_684.
  // WebGL2 renderer chunk, split out of bootstrap-feature-scene3d.js. Fetched
  // when backendSelectionOrder puts WebGL first (Safari, Firefox on most
  // platforms, ForceWebGL, RequireWebGL, a WebGPU feature gap), and when a
  // WebGPU device loss walks the fallback ladder down to WebGL. Measured:
  // 152_354 / 42_873 / 36_926.
  //
  // Note the compression cost of the split, the same trade the text-layout
  // chunk records below. Inside the base chunk this code contributed 151_301
  // raw and 33_803 brotli. Standalone it costs 148_439 raw and 35_555 brotli,
  // because a separate chunk loses the shared compression context. Moving
  // 3_679 chars of GLSL comment prose out of the shipped shader strings paid
  // back most of the seam: a WebGL page now saves 2_862 raw and 678 gzip and
  // pays only +1_752 brotli, while a WebGPU page saves 33_803 brotli.
  //
  // Keep this budget tight so the chunk cannot absorb unrelated code and turn
  // that trade the wrong way. Measured: 148_439 / 41_151 / 35_555.
  //
  // Bumped raw 151_000 -> 191_000, gzip 41_800 -> 51_800, brotli 36_100 ->
  // 44_200. Three payloads moved INTO this chunk from the base scene3d chunk,
  // because 16-scene-webgl.js is their only caller in the tree:
  //   1. 16e-scene-webgl-legacy.ts, the legacy vertex-colour renderer.
  //   2. 15a1-scene-texture-budget.ts, the texture-unit table and IBL budget.
  //   3. 16b-scene-hdr.ts, the Radiance HDR decoder.
  //
  // This is a move, not growth. A WebGL page paid for all three before, inside
  // the base chunk; it now pays for them here. A WebGPU page stops paying
  // altogether. Measured before 148_601 / 41_187 / 35_506; after 190_060 /
  // 51_373 / 43_892, so this chunk gained 41_459 raw / 10_186 gzip / 8_386
  // brotli while the base chunk gave up 74_571 / 21_250 / 17_547.
  //
  // Re-measured with the KTX2 upload branch: 190_956 / 51_630 / 44_100.
  //
  // Merged main's render-truth telemetry: this chunk carries 15a-scene-postfx
  // -shared.js and 16-scene-webgl.js, both render-truth call sites. Ceiling
  // re-set from measurement of the merged bundle: 194_403 / 52_664 / 45_104.
  // Final integrated measurement: 209_702 / 57_564 / 49_044.
  // FINAL-FIX-19 exact measurement: 209_610 / 57_612 / 49_007.
  // HTML-surface texture-load notification: measured gzip 57_622.
  // Current main's retained-geometry path brings the exact merged chunk to
  // 211_969 / 58_395 / 49_669.
  // Bumped brotli 49_983 -> 50_018 for the O-series propagation merge. Raw
  // and gzip headroom unchanged. Measured: 213_368 / 58_765 / 50_018.
  // Bumped raw 213_368 -> 214_000, gzip 58_765 -> 59_000, brotli 50_018
  // -> 50_200 for the reserved `time` auto-uniform on the authored
  // points path: the frame clock now overrides the authored placeholder,
  // matching the WGSL packer. Measured: 213_478 / 58_799 / 50_056.
  // Indexed BufferGeometry exact measurement: 215_520 / 59_273 / 50_350.
  // Measured: WebGL chunk 216900/59714/50773.
  // Raised for the specular-intensity texture slice (material slot6, shadows
  // begin7, 19 fragment samplers). Measured: 217769/59923/50835.
  // Specular-color patch measured 219449/60299/51206; all three caps raised
  // with narrow rounding headroom.
  // Initial shadow allocation fix measured 220525/60745/51463; raw and gzip
  // raised with narrow rounding headroom; brotli cap unchanged.
  // Final rebuild removed dead activeShadowCount; measured 51554 brotli,
  // so the brotli cap was raised with narrow rounding headroom.
  // Instanced animated crowds add renderer-local pose textures, shared rigid
  // geometry, conservative animated bounds, and a skinned shadow path. The
  // v0.56.5 release build measures 235_455 / 65_712 / 55_866; retain narrow
  // rounding headroom so later growth remains visible.
  // GPU-driven crowd motion adds a second full color-pass and shadow-pass
  // vertex shader (motion-key interpolation plus in-shader clip-table
  // lookup), the clip-table/motion-record batching state, and the
  // persistent-buffer upload path. The build with frame caching measures
  // 251_292 / 70_024 / 59_410;
  // retain narrow rounding headroom so later growth remains visible.
  // Environment.Ocean (the two ocean passes and the shared packing) measures
  // 263_410 / 74_722 / 62_954; targets rise by the smallest 100-byte steps.
  // Mip-chain bloom and RenderBeforeModels on top of the ocean: targets rise by the smallest 100-byte steps that clear the measured sizes.
  // Integrated renderer changes: raw 276700 -> 280700 (measured 294646); gzip 79500 -> 80600 (measured 84544); brotli 66800 -> 67700 (measured 70990). Existing allowances stay fixed.
  // Integrated renderer changes: raw 280700 -> 282400 (measured 296459); gzip 80600 -> 81200 (measured 85212); brotli 67700 -> 68200 (measured 71507). Existing allowances stay fixed.
  // Integrated renderer changes: raw 282400 -> 282500 (measured 296528); brotli 68200 -> 68300 (measured 71617). Existing allowances stay fixed.
  // Integrated renderer changes: raw 282500 -> 285100 (measured 299257); gzip 81200 -> 81900 (measured 85904); brotli 68300 -> 68800 (measured 72190). Existing allowances stay fixed.
  // Integrated renderer changes: raw 285100 -> 290400 (measured 304900); gzip 81900 -> 83500 (measured 87668); brotli 68800 -> 70100 (measured 73585). Existing allowances stay fixed.
  // PR #964 measured 367449 B raw, 114065 B gzip, 98990 B brotli.
  {
    // PR #975 measured 366042 B raw, 113642 B gzip, 98604 B brotli.
    // Merge with main preserves sampler wrapping and signed normal-map scales: raw 290400 -> 290800 (measured 305260); gzip 83500 -> 83600 (measured 87766). Governed allowances stay fixed.
    // BLEND texture coverage with current main measures 73,953 Brotli bytes. Use the
    // minimum target under the unchanged 5% allowance; retain raw and gzip.
    // Wind-ripple warping measures 73,997 Brotli bytes; the minimum target rises by 24 bytes.
  // 31 October 2026 (spectral ocean renderer, supersedes #737): measured brotli 76,462 bytes; only the exhausted targets move, to their exact minima under the unchanged allowance. The spectral ocean renderer's plumbing in this shared chunk (see bootstrap-feature-scene3d-ocean-fft.js for the lazy renderer).
    // 2026-11-09 Selena scene lighting: the WebGL chunk gains the on-demand lighting loader, the classic-lighting fallback, array uniforms and shadow-map binding; gzip measures 89793 bytes; only this exhausted target moves (85027 -> 85517), allowance unchanged.
    // 2026-11-09 Selena scene lighting: the WebGL chunk gains the on-demand lighting loader, the classic-lighting fallback, array uniforms and shadow-map binding; brotli measures 78115 bytes; only this exhausted target moves (74082 -> 74395), allowance unchanged.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured bootstrap-feature-scene3d-webgl.js raw 316979; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured bootstrap-feature-scene3d-webgl.js gzip 94738; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured bootstrap-feature-scene3d-webgl.js brotli 82187; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 2026-11-09 Selena surface materials and shared multiscatter BRDF: bootstrap-feature-scene3d-webgl.js raw measures 309152 bytes; only this exhausted target moves (290800 -> 294430), allowance unchanged.
    // 2026-11-09 Selena surface materials and shared multiscatter BRDF: bootstrap-feature-scene3d-webgl.js brotli measures 79942 bytes; only this exhausted target moves (74395 -> 76135), allowance unchanged.
    // 2026-11-09 Selena surface materials and shared multiscatter BRDF: bootstrap-feature-scene3d-webgl.js gzip measures 92088 bytes; only this exhausted target moves (85517 -> 87702), allowance unchanged.
    // train 5 (#806 Selena surface outputs and multiscatter BRDF, merged onto train 4): measured bootstrap-feature-scene3d-webgl.js brotli 84134; only this exhausted target moves (78467 -> 80127), allowance unchanged.
    // train 5 (#806 Selena surface outputs and multiscatter BRDF, merged onto train 4): measured bootstrap-feature-scene3d-webgl.js gzip 97081; only this exhausted target moves (90462 -> 92458), allowance unchanged.
    // train 5 (#806 Selena surface outputs and multiscatter BRDF, merged onto train 4): measured bootstrap-feature-scene3d-webgl.js raw 324735; only this exhausted target moves (302439 -> 309271), allowance unchanged.
    // train 5 (#822 Selena data textures): measured bootstrap-feature-scene3d-webgl.js brotli 84231; only this exhausted target moves (80127 -> 80220), allowance unchanged.
    // train 5 (#822 Selena data textures): measured bootstrap-feature-scene3d-webgl.js gzip 97479; only this exhausted target moves (92458 -> 92837), allowance unchanged.
    // train 5 (#822 Selena data textures): measured bootstrap-feature-scene3d-webgl.js raw 325514; only this exhausted target moves (309271 -> 310013), allowance unchanged.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured bootstrap-feature-scene3d-webgl.js brotli 84808; only this exhausted target moves (80220 -> 80769), allowance unchanged.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured bootstrap-feature-scene3d-webgl.js gzip 97966; only this exhausted target moves (92837 -> 93301), allowance unchanged.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured bootstrap-feature-scene3d-webgl.js raw 327443; only this exhausted target moves (310013 -> 311850), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured bootstrap-feature-scene3d-webgl.js brotli 84935; only this exhausted target moves (80769 -> 80890), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured bootstrap-feature-scene3d-webgl.js gzip 98111; only this exhausted target moves (93301 -> 93439), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured bootstrap-feature-scene3d-webgl.js raw 327924; only this exhausted target moves (311850 -> 312308), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt, with the UV1 program choice in sceneWebGLAuthoredProgram): measured bootstrap-feature-scene3d-webgl.js gzip 98115; only this exhausted target moves (93439 -> 93442), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt, with the UV1 program choice in sceneWebGLAuthoredProgram): measured bootstrap-feature-scene3d-webgl.js raw 327947; only this exhausted target moves (312308 -> 312330), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured bootstrap-feature-scene3d-webgl.js brotli 85054; only this exhausted target moves (80890 -> 81003), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured bootstrap-feature-scene3d-webgl.js gzip 98311; only this exhausted target moves (93442 -> 93629), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured bootstrap-feature-scene3d-webgl.js raw 328248; only this exhausted target moves (312330 -> 312617), allowance unchanged.
    // 9 November 2026 (Environment.Crowds): the crowd chunk loader and environment pass-through in the Scene3D base chunk, one draw and one dispose statement per renderer chunk, and the crowd frame dispatch in the bridge: measured gzip 89867, brotli 78167; only these exhausted targets move to their exact minima (85517 -> 85587, 74395 -> 74444), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured bootstrap-feature-scene3d-webgl.js brotli 85118; only this exhausted target moves (81003 -> 81064), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured bootstrap-feature-scene3d-webgl.js gzip 98407; only this exhausted target moves (93629 -> 93721), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured bootstrap-feature-scene3d-webgl.js raw 328804; only this exhausted target moves (312617 -> 313146), allowance unchanged.
    // train 5 (#809 projected decals and motion blur, on #802's newer renderer code): measured bootstrap-feature-scene3d-webgl.js brotli 85257; only this exhausted target moves (81064 -> 81197), allowance unchanged.
    // train 5 (#809 projected decals and motion blur, on #802's newer renderer code): measured bootstrap-feature-scene3d-webgl.js raw 329046; only this exhausted target moves (313146 -> 313377), allowance unchanged.
    // 9 November 2026 (lazy post-effect chunks: TAA with the WebGL2 motion vectors, depth of field and auto exposure leave the renderer chunks and the monolith for the per-backend postfx chunks): measured raw 311446 / gzip 93179 / brotli 80756; lock in the saving, targets drop to their exact minima (raw 313377 -> 296615, gzip 93721 -> 88741, brotli 81197 -> 76910), allowances unchanged.
    // 19 November 2026 (Per-team Selena surface materials on instanced meshes (owner-approved 19 Nov 2026)): measured bootstrap-feature-scene3d-webgl.js raw 312982, gzip 93470, brotli 80939; the targets rise by exactly the measured overages (297568 -> 298103, 88845 -> 89027, 76929 -> 77092), allowance unchanged.
    // Opt-in physical light model (coordinator-approved 20 Nov 2026): measured bootstrap-feature-scene3d-webgl.js raw 313547; the target rises by exactly the measured overage (298103 -> 298641), allowance unchanged.
    // The same change: measured bootstrap-feature-scene3d-webgl.js.gz gzip 93610; the target rises by exactly the measured overage (89027 -> 89158), allowance unchanged.
    // The same change: measured bootstrap-feature-scene3d-webgl.js.br brotli 81142; the target rises by exactly the measured overage (77092 -> 77287), allowance unchanged.
    // IBL state on the mount for page checks (coordinator-approved 20 Nov 2026): measured bootstrap-feature-scene3d-webgl.js raw 313604; the target rises by exactly the measured overage (298641 -> 298671), allowance unchanged.
    // Uchimura (GT) tone curve with the exact sRGB encode and a one-code dither on both renderers, measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgl.js raw 314468; the target rises by exactly the measured overage (298671 -> 299534), allowance unchanged.
    // Uchimura (GT) tone curve with the exact sRGB encode and a one-code dither on both renderers, measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgl.js.gz gzip 93853; the target rises by exactly the measured overage (89158 -> 89395), allowance unchanged.
    // Uchimura (GT) tone curve with the exact sRGB encode and a one-code dither on both renderers, measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgl.js.br brotli 81291; the target rises by exactly the measured overage (77287 -> 77426), allowance unchanged.
    // WebGL skinned shadow casters (22 Nov 2026): skinned casters draw their animated pose into the WebGL shadow maps; measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgl.js raw 316224; the target rises by exactly the measured overage (299534 -> 301247), allowance unchanged.
    // WebGL skinned shadow casters (22 Nov 2026): skinned casters draw their animated pose into the WebGL shadow maps; measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgl.js.gz gzip 94303; the target rises by exactly the measured overage (89395 -> 89833), allowance unchanged.
    // WebGL skinned shadow casters (22 Nov 2026): skinned casters draw their animated pose into the WebGL shadow maps; measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgl.js.br brotli 81645; the target rises by exactly the measured overage (77426 -> 77773), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgl.js raw 316335; the target rises by exactly the measured overage (301247 -> 301272), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgl.js.br brotli 81720; the target rises by exactly the measured overage (77773 -> 77831), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgl.js raw 317105; the target rises by exactly the measured overage (301272 -> 302041), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgl.js.gz gzip 94564; the target rises by exactly the measured overage (89833 -> 90072), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgl.js.br brotli 81801; the target rises by exactly the measured overage (77831 -> 77909), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgl.js raw 318603; the target rises by exactly the measured overage (302041 -> 303500), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgl.js.gz gzip 95045; the target rises by exactly the measured overage (90072 -> 90541), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgl.js.br brotli 82215; the target rises by exactly the measured overage (77909 -> 78319), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgl.js.br brotli 82244; the target rises by exactly the measured overage (78319 -> 78328), allowance unchanged.
    // Scene readiness report (FrameStats pending and failed resources, complete frames, the first-complete-frame event, and each renderer's texture readiness count), measured overage: measured bootstrap-feature-scene3d-webgl.js raw 318756; the target rises by exactly the measured overage (303500 -> 303581), allowance unchanged.
    // Scene readiness report (FrameStats pending and failed resources, complete frames, the first-complete-frame event, and each renderer's texture readiness count), measured overage: measured bootstrap-feature-scene3d-webgl.js.gz gzip 95202; the target rises by exactly the measured overage (90541 -> 90674), allowance unchanged.
    // Scene readiness report (FrameStats pending and failed resources, complete frames, the first-complete-frame event, and each renderer's texture readiness count), measured overage: measured bootstrap-feature-scene3d-webgl.js.br brotli 82335; the target rises by exactly the measured overage (78328 -> 78418), allowance unchanged.
    // Shared exact sRGB encoder measures 318815 raw and 82428 Brotli bytes.
    // Wave A: double-sided normals, Elio scene graph sync, shadowCulling; exact minima.
    // v0.62+ capabilities + Tier 1 hardening exact minima.
  // 2026-12-03 TrackInstances: raw measured 362680 bytes; target 345397 -> 345409 (overage 13); gzip measured 112590 bytes; target 107119 -> 107228 (overage 115); brotli measured 97760 bytes; target 92953 -> 93104 (overage 159). Allowances unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992)): measured bootstrap-feature-scene3d-webgl.js raw 362954 against hard limit 362680; only this exhausted target rises by the measured 274 bytes (345409 -> 345683), allowance unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992)): measured bootstrap-feature-scene3d-webgl.js.gz gzip 112654 against hard limit 112590; only this exhausted target rises by the measured 64 bytes (107228 -> 107292), allowance unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992) merged with main): measured bootstrap-feature-scene3d-webgl.js.br brotli 97829 against hard limit 97760; only this exhausted target rises by the measured 69 bytes (93104 -> 93173), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured bootstrap-feature-scene3d-webgl.js raw 363539 against hard limit 362968; only this exhausted target rises by the measured 571 bytes (345683 -> 346254), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured bootstrap-feature-scene3d-webgl.js.gz gzip 112895 against hard limit 112657; only this exhausted target rises by the measured 238 bytes (107292 -> 107530), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured bootstrap-feature-scene3d-webgl.js.br brotli 98010 against hard limit 97832; only this exhausted target rises by the measured 178 bytes (93173 -> 93351), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured bootstrap-feature-scene3d-webgl.js raw 363602 against hard limit 363567; only this exhausted target rises by the measured 35 bytes (346254 -> 346289), allowance unchanged.
    // v0.64.0 runtime TS/optimization bundle: gzip 108652 -> 109318, brotli 94321 -> 94814, exact passing minima.
    // Wave 8 Scene3D overhaul (gpt-6-luna): exhausted gzip target moves 109318 -> 109547 (measured 115025), allowance unchanged.
    // Wave 12 Scene3D rendering upgrade (gpt-6-luna): exhausted gzip/brotli targets move to exact passing minima (109547 -> 109732, 94814 -> 95037; measured 115219 / 99789), allowances unchanged.
    file: "bootstrap-feature-scene3d-webgl.js", raw: 350002, gzip: 109791, brotli: 95151 },
  // Bumped raw 723_000 -> 730_000, gzip 198_000 -> 201_000, brotli 163_000 ->
  // 166_000 for procedural point clouds (11b-scene-points-generate.ts) — the
  // same canonical math kernel and box-scatter expander added to bootstrap.js
  // above; this chunk carries the same Scene3D scene sources. Measured:
  // 727_318 / 199_778 / 164_522.
  //
  // One entry, both histories. The audit branch ratcheted this chunk DOWN when
  // 16-scene-webgl.js moved to its own lazily fetched chunk, and main raised it
  // for procedural point clouds. Set from measurement after the merge: 533_048
  // raw, 147_437 gzip, 122_182 brotli.
  //
  // RATCHETED DOWN, raw 535_000 -> 465_000, gzip 149_000 -> 128_500, brotli
  // 124_000 -> 107_000. Four payloads left this chunk, and every one of them
  // now loads only for a scene that reaches it:
  //   1. The legacy vertex-colour WebGL renderer (16e-scene-webgl-legacy.ts)
  //      joined the WebGL chunk. Only createSceneWebGLResult calls it, and the
  //      PBR factory it backs up already ships there, so a WebGPU page could
  //      never run it.
  //   2. The particle systems and the GPU instanced cull (16b-scene-compute.js)
  //      became bootstrap-feature-scene3d-compute.js.
  //   3. The quantized decoder and the point generators (11a, 11b) became
  //      bootstrap-feature-scene3d-decompress.js.
  //   4. The texture-unit table, the IBL budget (15a1) and the Radiance HDR
  //      decoder (16b-scene-hdr.ts) joined the WebGL chunk, their only caller.
  //
  // Measured before 538_114 / 148_997 / 123_683; after 463_543 / 127_747 /
  // 106_136. That is -74_571 raw, -21_250 gzip and -17_547 brotli off every
  // Scene3D page, whatever the scene draws. Both figures come from the same
  // bootstrap-src snapshot.
  //
  // Keep this budget tight. A file that drifts back in cancels a saving no
  // other gate can see, because a per-page transfer has no test.
  //
  // Merged with render-truth telemetry and per-object WebGPU pipeline
  // validation. On the pre-split monolith those two features cost this same
  // scene3d bundle raw 723_000 -> 740_000 (15a's shared render-truth helpers,
  // 16-scene-webgl.js's per-effect chain marking and mesh/point
  // submitted-versus-drawn counters, 20-scene-mount.js's single
  // backend-truth JSON record, and 16b-scene-compute.js's
  // sceneShaderModuleError reading getCompilationInfo per module instead of
  // a device-global error scope). After this branch's per-feature split,
  // 15a and 16-scene-webgl.js ship in bootstrap-feature-scene3d-webgl.js
  // (below) and sceneShaderModuleError ships in
  // bootstrap-feature-scene3d-compute.js (below); this chunk only gains
  // 20-scene-mount.js's backend-truth record. Ceiling set from measurement:
  // 472_688 / 130_602 / 108_631.
  //
  // Atomic model hydration, deterministic cleanup and scoped telemetry landed
  // in the final audit. Measured: 484_997 / 133_999 / 111_308.
  // Final integrated measurement: 496_933 / 137_294 / 113_937.
  // FINAL-FIX-19 exact measurement: 497_103 / 137_333 / 113_960.
  // HTML texture raster lifecycle diagnostics and style/font capture:
  // 505_522 / 139_885 / 116_180.
  // HTML upload settlement plus DOM-region custom-post tracking:
  // 513_610 / 142_456 / 118_147. Stable observer subscriptions bring the
  // totals to 513_736 / 142_509 / 118_210. Canvas-replacement
  // remeasurement and browser-side uniform-name validation bring the final
  // totals to 513_846 / 142_528 / 118_140.
  // Declarative renderer/fallback/quality outputs add 1_048 reusable raw bytes.
  // Merged with main's retained-geometry and quality-ladder work; exact
  // combined measurement: 518_329 / 143_807 / 119_210.
  // Scene3D first-content reveal exact measurement: 519_113 / 143_984 /
  // 119_406.
  // Bumped brotli 121_831 -> 121_832 for the O-series propagation merge. Raw
  // and gzip headroom unchanged. Measured: 531_047 / 147_078 / 121_832.
  // Final main + O-series authority build: 533_809 / 147_802 / 122_610.
  //
  // Bumped raw 533_809 -> 533_817 for the bootstrap-src TypeScript
  // migration (esbuild identifier-mangling shift, semantically identical).
  // Bumped raw 533_817 -> 534_500, gzip 147_802 -> 148_200, brotli 122_610
  // -> 123_000 for the memoized-manifest water shader source path
  // (mount-backend prefers window.__gosx_manifest over a DOM re-parse).
  // Measured: 533_909 / 147_844 / 122_634, plus rounding headroom.
  // Bumped raw 534_500 -> 535_500 for the material-clock animation source
  // in mount.ts (raw-props uniform scan feeding sceneAnimationState).
  // Bumped raw 535_500 -> 537_000, gzip 148_500 -> 148_800, brotli 123_300
  // -> 123_500 for the WebGL loss-recovery watchdog. Measured: 535_969 /
  // 148_477 / 123_144.
  // Bumped gzip 148_800 -> 148_850 for complete prepared-scene light cache
  // invalidation. Measured: 538_069 / 148_810 / 123_368.
  // Indexed BufferGeometry exact measurement: 539_531 / 149_304 / 123_908.
  // Live glTF deformation rebuild including node-TRS playback measured
  // 543_190 / 150_137 / 124_474; all three caps raised with narrow headroom.
  // Material IOR authored-key support measured 543_852 / 150_353 / 124_735;
  // caps set from measured bytes plus small headroom.
  // Authored specular color plumbing (pre-typed-copy) measured
  // 547_422 / 151_079 / 125_285; caps raised with narrow headroom.
  // Orrery pause/reduced-motion and authored-index fixes measured
  // 547_457 / 151_409 / 125_421 raw/gzip/brotli after restoring the
  // pause-control guards. Raw remains within the existing ceiling; gzip
  // 151_200 -> 151_450. Brotli remains within the allocated 125_600 cap.
  // v0.56.6's transactional rigid membership, shared-appearance cohort path,
  // 48 MiB bounded residency and private retained-CSS record stamp measure
  // 577_910 / 160_859 / 133_219. Exact governed hard limits are
  // 577_951 / 160_900 / 133_245.
  // Allocation-free fallback mesh attribute transforms measure
  // 578_318 / 160_967 / 133_423. Baselines below set exact minimum hard
  // limits equal to those reviewed artifacts.
  // Immutable authored-shader world-bake reuse measures
  // 581_374 / 161_972 / 134_213. Baselines below set exact minimum hard
  // limits equal to those reviewed artifacts.
  // Typed world-mesh attribute builders measure 582_224 / 162_304 / 134_535.
  // Baselines below set exact minimum hard limits equal to those artifacts.
  // The opt-in binary instance-transform fast path (scene.InstanceStreamFrame)
  // adds a tiny forwarding method to mount.ts's handle; the fast path itself
  // ships in its own lazy bootstrap-feature-scene3d-instance-stream.js chunk,
  // outside this base chunk. Narrow rounding headroom on raw and gzip; brotli
  // fits the prior envelope.
  // The instance-stream lazy-load bridge (instance-stream-bridge.ts) adds its
  // loader IIFE here, in this base chunk, so the actual chunk it lazy-loads
  // stays outside it. Measured: 584_696 / 162_859 / 134_858.
  // Perspective spot shadows add the shared-PBR one-map slot, fail-closed
  // validation, and depth padding to this base chunk. Measured:
  // 587_941 / 164_203 / 135_919. Raw and gzip exceeded the prior hard limit;
  // bumped raw 559_000 -> 564_000 and gzip 156_000 -> 159_500 for headroom.
  // Merged with the computed-morph repeated-blend fix. Measured:
  // 588_019 / 164_285 / 135_995. Brotli exceeded the prior hard limit by 20
  // bytes; bumped 129_500 -> 130_000 for headroom.
  // Custom per-vertex float BufferAttributes (Selena retained-geometry
  // eligibility, WebGL2/WebGPU custom attribute binding) combines with the
  // above on this merge. Caps re-measured from the merged source below.
  // GPU-driven crowd motion adds motion-frame dispatch and telemetry. Frame
  // pacing also adds its governor and telemetry. The build with frame
  // caching measures 594_098 / 166_371 / 137_740.
  // The physical daylight sky (shared GLSL/WGSL scattering and its params) adds measured bytes; targets rise by the smallest 100-byte steps that clear them.
  // Normal-map tiling merged with main measures 619_158 / 175_346 / 144_510 bytes.
  // Raise only exceeded targets in 100-byte steps; governed allowances stay fixed.
  // Raise only exceeded targets in 100-byte steps; governed allowances stay fixed.
  // The physical sky measures 620_165 / 175_266 / 144_289; targets rise by the
  // smallest 100-byte steps that clear the hard limits.
  // Environment.Ocean (the two ocean passes and the shared packing) measures
  // 624_328 / 177_226 / 145_904; targets rise by the smallest 100-byte steps.
  // Mip-chain bloom and RenderBeforeModels on top of the ocean: targets rise by the smallest 100-byte steps that clear the measured sizes.
  // Integrated renderer changes: raw 610500 -> 612600 (measured 643229); gzip 175100 -> 175700 (measured 184411); brotli 144350 -> 144800 (measured 151967). Existing allowances stay fixed.
  // Integrated renderer changes: raw 612600 -> 612700 (measured 643254). Existing allowances stay fixed.
  // Integrated renderer changes: brotli 144800 -> 144900 (measured 152043). Existing allowances stay fixed.
  // Integrated performance governor and retained geometry: raw 612700 -> 613300 (measured 643941); gzip 175700 -> 175900 (measured 184689); brotli 144900 -> 145200 (measured 152357). Existing allowances stay fixed.
  // Portrait reset reads the authored camera: measured 644799 / 184952 / 152586.
  // PR #964 measured 652863 B raw, 190998 B gzip, 162178 B brotli.
  {
    // PR #975 measured 651996 B raw, 190745 B gzip, 162086 B brotli.
    // PR #1001 measured 649802 B raw, 190117 B gzip, 161561 B brotli.
    // PR #1000 measured 649713 B raw, 190045 B gzip, 161469 B brotli.
    // Merge with main preserves sampler wrapping and signed normal-map scales: raw 614100 -> 614200 (measured 644895). Governed allowances stay fixed.
    // Model-root command routing adds 219 measured Brotli bytes (152729 ->
    // 152948); this is the smallest 100-byte target step that clears the cap.
    // Pending-pose and CPU playback retention adds 564 more Brotli bytes
    // (152948 -> 153512); the smallest clearing target step is 500 bytes.
    // Integrated baked shadow bounds measure 645370 raw bytes; keep the 5% allowance.
    // Easing a camera that carries TransitionMS adds 1,534 raw / 566 gzip / 441 Brotli bytes;
    // only exhausted minimums move; allowances remain unchanged.
    // The review fixes add 127 raw / 12 gzip / 80 Brotli bytes; only exhausted minimums move.
    // The same two changes change this chunk by +310 raw / +75 gzip / +142 Brotli bytes; only exhausted
    // minimums move.
    // 2026-10-28: explicit planar-mirror participation changes this chunk by +671 raw / +147 gzip / +194 Brotli bytes;
    // only exhausted minimums move.
  // 31 October 2026 (spectral ocean renderer, supersedes #737): measured raw 677,797 / gzip 193,531 / brotli 164,635 bytes; only the exhausted targets move, to their exact minima under the unchanged allowance. The spectral ocean renderer's plumbing in this shared chunk (see bootstrap-feature-scene3d-ocean-fft.js for the lazy renderer).
    // 9 November 2026 (game frame owner, PR #793: frame-owner.ts, typed-array reuse in the bundle build and binary worker input records): measured raw 684,260 / gzip 195,862 / brotli 166,549; only the exhausted targets move to their exact minima under the unchanged allowance.
    // 9 November 2026 (merge train 2: the audio mixer, PR 799, merged after PR 793 on main): measures raw 684,349 /
    // gzip 195,902 / brotli 166,532. Both PRs moved these targets, so each is set to its exact minimum
    // under the unchanged allowance; the Brotli target falls 17 bytes to its minimum.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured bootstrap-feature-scene3d.js raw 687952; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured bootstrap-feature-scene3d.js gzip 197116; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // train 5 (#822 Selena data textures): measured bootstrap-feature-scene3d.js gzip 197258; only this exhausted target moves (187787 -> 187864), allowance unchanged.
    // train 5 (#822 Selena data textures): measured bootstrap-feature-scene3d.js raw 688133; only this exhausted target moves (655363 -> 655364), allowance unchanged.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured bootstrap-feature-scene3d.js gzip 197516; only this exhausted target moves (187864 -> 188110), allowance unchanged.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured bootstrap-feature-scene3d.js raw 689236; only this exhausted target moves (655364 -> 656415), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured bootstrap-feature-scene3d.js gzip 197845; only this exhausted target moves (188110 -> 188423), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured bootstrap-feature-scene3d.js raw 690283; only this exhausted target moves (656415 -> 657412), allowance unchanged.
    // 2026-11-09 shader warm-up and text atlases (base shims for their opt-in chunks, renderer hooks, WebGPU Selena indexed-draw fix): bootstrap-feature-scene3d.js raw measures 688934 bytes; only this exhausted target moves (655363 -> 656127), allowance unchanged.
    // 2026-11-09 shader warm-up and text atlases (base shims for their opt-in chunks, renderer hooks, WebGPU Selena indexed-draw fix): bootstrap-feature-scene3d.js gzip measures 197378 bytes; only this exhausted target moves (187787 -> 187979), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured bootstrap-feature-scene3d.js gzip 198209; only this exhausted target moves (188423 -> 188770), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured bootstrap-feature-scene3d.js raw 691265; only this exhausted target moves (657412 -> 658347), allowance unchanged.
    // 9 November 2026 (Environment.Crowds): the crowd chunk loader and environment pass-through in the Scene3D base chunk, one draw and one dispose statement per renderer chunk, and the crowd frame dispatch in the bridge: measured raw 684903, gzip 196115, brotli 166774; only these exhausted targets move to their exact minima (651761 -> 652288, 186573 -> 186776, 158601 -> 158832), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured bootstrap-feature-scene3d.js gzip 198301; only this exhausted target moves (188770 -> 188858), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured bootstrap-feature-scene3d.js raw 691819; only this exhausted target moves (658347 -> 658875), allowance unchanged.
    // train 5 (#809 projected decals and motion blur, on #802's newer renderer code): measured bootstrap-feature-scene3d.js gzip 198407; only this exhausted target moves (188858 -> 188959), allowance unchanged.
    // train 5 (#809 projected decals and motion blur, on #802's newer renderer code): measured bootstrap-feature-scene3d.js raw 692025; only this exhausted target moves (658875 -> 659071), allowance unchanged.
    // 9 November 2026 (lazy post-effect chunks: TAA with the WebGL2 motion vectors, depth of field and auto exposure leave the renderer chunks and the monolith for the per-backend postfx chunks): measured raw 691776 / gzip 198309 / brotli 168501; lock in the saving, targets drop to their exact minima (raw 659071 -> 658834, gzip 188959 -> 188865, brotli 160616 -> 160477), allowances unchanged.
    // 9 November 2026 (PR #834 Scene3D chunk loading, merged with main: the bounded Scene3D chunk wait and feature issue report in the runtime core, the gated-chunk failure report, the terrain/crowd fallback removal, and the WebGPU device-loss re-probe wait): measured bootstrap-feature-scene3d.js gzip 198596; only this exhausted target moves (188865 -> 189139), allowance unchanged.
    // 9 November 2026 (PR #834 Scene3D chunk loading, merged with main: the bounded Scene3D chunk wait and feature issue report in the runtime core, the gated-chunk failure report, the terrain/crowd fallback removal, and the WebGPU device-loss re-probe wait): measured bootstrap-feature-scene3d.js raw 692403; only this exhausted target moves (658834 -> 659431), allowance unchanged.
    // 10 November 2026 (Scene3D frame scans, merged with v0.60.0 main: the kept water-source scan result, the focus proxies' interactive-object list, crowd partition reuse with its touch contract, and the crowd's frustum culls in their own submit): measured bootstrap-feature-scene3d.js gzip 199300; only this exhausted target moves (189139 -> 189809), allowance unchanged.
    // 10 November 2026 (Scene3D frame scans, merged with v0.60.0 main: the kept water-source scan result, the focus proxies' interactive-object list, crowd partition reuse with its touch contract, and the crowd's frustum culls in their own submit): measured bootstrap-feature-scene3d.js raw 694543; only this exhausted target moves (659431 -> 661469), allowance unchanged.
    // 18 November 2026 (animation graph root placement: the clip-frame hook passes the mount's live transform patch to the lazy animation graph chunk, which moves a model to the root its frame carries): measured bootstrap-feature-scene3d.js raw 694692 / gzip 199354; only these exhausted targets move to their exact minima (661608 -> 661611, 189848 -> 189861), allowances unchanged. The raw growth is the one argument; the gzip growth follows from the minifier renaming identifiers around it.
    // 19 November 2026 (per-model morph weights for athletes, owner-approved 19 Nov 2026): measured bootstrap-feature-scene3d.js raw 696203; the target rises by exactly the measured overage (661611 -> 663122), allowance unchanged.
    // 19 November 2026 (per-model morph weights for athletes, owner-approved 19 Nov 2026): measured bootstrap-feature-scene3d.js gzip 199836; the target rises by exactly the measured overage (189861 -> 190342), allowance unchanged.
    // 20 November 2026 (gear on joints and per-model material values for athletes, owner-approved 19 Nov 2026): measured bootstrap-feature-scene3d.js raw 699205; the target rises by exactly the measured overage (663122 -> 666048), allowance unchanged.
    // 20 November 2026 (gear on joints and per-model material values for athletes, owner-approved 19 Nov 2026): measured bootstrap-feature-scene3d.js gzip 200840; the target rises by exactly the measured overage (190342 -> 191322), allowance unchanged.
    // Per-model joint scales for athletes (owner-approved 20 Nov 2026): measured bootstrap-feature-scene3d.js raw 699895; the target rises by exactly the measured overage (666048 -> 666592), allowance unchanged.
    // Per-model joint scales for athletes (owner-approved 20 Nov 2026): measured bootstrap-feature-scene3d.js gzip 200965; the target rises by exactly the measured overage (191322 -> 191398), allowance unchanged.
    // Per-model joint scales for athletes, review fixes (owner-approved 20 Nov 2026): measured bootstrap-feature-scene3d.js raw 699951; the target rises by exactly the measured overage (666592 -> 666621), allowance unchanged.
    // Per-model joint scales for athletes, review fixes (owner-approved 20 Nov 2026): measured bootstrap-feature-scene3d.js gzip 201124; the target rises by exactly the measured overage (191398 -> 191554), allowance unchanged.
    // GPU-time quality governor and the render-pass GPU span fallback (coordinator-approved 20 Nov 2026): measured bootstrap-feature-scene3d.js raw 700114; the target rises by exactly the measured overage (666621 -> 666782), allowance unchanged.
    // 20 November 2026 (lag fix: skinned morph snapshots and model material revisions, after the owner's lag report): measured bootstrap-feature-scene3d.js raw 700190; the target rises by exactly the measured overage (666782 -> 666850), allowance unchanged.
    // Opt-in physical light model, on top of the lag fix: measured bootstrap-feature-scene3d.js raw 700268; the target rises by exactly the measured overage (666850 -> 666925), allowance unchanged.
    // The same change: measured bootstrap-feature-scene3d.js.gz gzip 201164; the target rises by exactly the measured overage (191554 -> 191586), allowance unchanged.
    // 20 November 2026 (skinned players cast shadows: the planner keeps their cast flag, gear never casts, a shadow-caster draw counter; needed by the fidelity lane): measured bootstrap-feature-scene3d.js raw 700294; the target rises by exactly the measured overage (666925 -> 666947), allowance unchanged.
    // 20 November 2026 (skinned players cast shadows: the planner keeps their cast flag, gear never casts, a shadow-caster draw counter; needed by the fidelity lane): measured bootstrap-feature-scene3d.js.gz gzip 201169; the target rises by exactly the measured overage (191586 -> 191589), allowance unchanged.
    // GPU budget keeps quality when the GPU timer is late: measured bootstrap-feature-scene3d.js raw 700330; the target rises by exactly the measured overage (666947 -> 666982), allowance unchanged.
    // GPU budget keeps quality when the GPU timer is late: measured bootstrap-feature-scene3d.js.gz gzip 201179; the target rises by exactly the measured overage (191589 -> 191599), allowance unchanged.
    // 20 November 2026 (gear merged into the skinned body: one mesh and one draw per player; measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d.js raw 700955; the target rises by exactly the measured overage (666982 -> 667605), allowance unchanged.
    // 20 November 2026 (gear merged into the skinned body: one mesh and one draw per player; measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d.js.gz gzip 201377; the target rises by exactly the measured overage (191599 -> 191797), allowance unchanged.
    // IBL state on the mount for page checks (coordinator-approved 20 Nov 2026): measured bootstrap-feature-scene3d.js raw 701439; the target rises by exactly the measured overage (667605 -> 668058), allowance unchanged.
    // IBL state on the mount for page checks (coordinator-approved 20 Nov 2026): measured bootstrap-feature-scene3d.js.gz gzip 201511; the target rises by exactly the measured overage (191797 -> 191921), allowance unchanged.
    // IBL state on the mount for page checks (coordinator-approved 20 Nov 2026): measured bootstrap-feature-scene3d.js.gz gzip 201521; the target rises by exactly the measured overage (191921 -> 191924), allowance unchanged.
    // 20 November 2026 (retain skinned morph meshes, a revision for every model object; measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d.js raw 701488; the target rises by exactly the measured overage (668058 -> 668085), allowance unchanged.
    // 20 November 2026 (retain skinned morph meshes, a revision for every model object; measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d.js.gz gzip 201546; the target rises by exactly the measured overage (191924 -> 191949), allowance unchanged.
    // 21 November 2026 (planner, material-signature and upload counters; measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d.js raw 701865; the target rises by exactly the measured overage (668085 -> 668460), allowance unchanged.
    // 21 November 2026 (planner, material-signature and upload counters; measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d.js.gz gzip 201715; the target rises by exactly the measured overage (191949 -> 192117), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d.js raw 702086; the target rises by exactly the measured overage (668460 -> 668663), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d.js raw 703868; the target rises by exactly the measured overage (668663 -> 670434), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d.js.gz gzip 202326; the target rises by exactly the measured overage (192117 -> 192720), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d.js.gz gzip 202370; the target rises by exactly the measured overage (192720 -> 192734), allowance unchanged.
    // Post effect parameter patch command (SCENE_CMD_SET_POST_EFFECT_PARAMS: the command, its validation and its counters), measured overage: measured bootstrap-feature-scene3d.js raw 705528; the target rises by exactly the measured overage (670473 -> 672004), allowance unchanged.
    // Post effect parameter patch command (SCENE_CMD_SET_POST_EFFECT_PARAMS: the command, its validation and its counters), measured overage: measured bootstrap-feature-scene3d.js.gz gzip 202829; the target rises by exactly the measured overage (192778 -> 193190), allowance unchanged.
    // Scene readiness report (FrameStats pending and failed resources, complete frames, the first-complete-frame event, and each renderer's texture readiness count), measured overage: measured bootstrap-feature-scene3d.js raw 707116; the target rises by exactly the measured overage (672004 -> 673515), allowance unchanged.
    // Scene readiness report (FrameStats pending and failed resources, complete frames, the first-complete-frame event, and each renderer's texture readiness count), measured overage: measured bootstrap-feature-scene3d.js.gz gzip 203253; the target rises by exactly the measured overage (193190 -> 193593), allowance unchanged.
    // Wave A: planner cache fast-path, shadowCulling, ETC2/ASTC KTX2 support; exact minima.
    // v0.62+ capabilities + Tier 1 hardening exact minima.
    // 6 December 2026 (Scene3D ribbon trail (#992)): measured bootstrap-feature-scene3d.js raw 641379 against hard limit 639478; only this exhausted target rises by the measured 1901 bytes (609026 -> 610927), allowance unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992)): measured bootstrap-feature-scene3d.js.gz gzip 187465 against hard limit 186982; only this exhausted target rises by the measured 483 bytes (178078 -> 178561), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured bootstrap-feature-scene3d.js raw 643576 against hard limit 641474; only this exhausted target rises by the measured 2102 bytes (610927 -> 613029), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured bootstrap-feature-scene3d.js.gz gzip 188092 against hard limit 187490; only this exhausted target rises by the measured 602 bytes (178561 -> 179163), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured bootstrap-feature-scene3d.js raw 645309 against hard limit 643681; only this exhausted target rises by the measured 1628 bytes (613029 -> 614657), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured bootstrap-feature-scene3d.js.gz gzip 188733 against hard limit 188122; only this exhausted target rises by the measured 611 bytes (179163 -> 179774), allowance unchanged.
    // 7 December 2026 (WebGPU watchdog compile grace, in-flight pacing, idle VRAM trim, review fixes): measured raw 645899, gzip 188970; exact passing minima.
    // NeDO deformables (lazy deformable chunk hooks): measured bootstrap-feature-scene3d.js raw 647389 / gzip 189303 against hard limit 645955 / 188971; only exhausted targets rise (+1366 / +317), allowance unchanged.
    // v0.64.0 runtime TS/optimization bundle: raw 621774 -> 621945, gzip 182413 -> 183156, exact passing minima.
    // Wave B WebGPU upgrades (S3D-13, S3D-44, S3D-47, S3D-50) and Wave A/C changes: raw 621945 -> 622282, gzip 183156 -> 183222, exact passing minima, allowance unchanged.
    // Wave 8 Scene3D overhaul (gpt-6-luna): exhausted gzip target moves 183509 -> 183698 (measured 192883), allowance unchanged.
    // Wave 9 next-gen rendering & planner fast paths (gpt-6-luna): exhausted gzip target moves 183698 -> 184166 (measured 193375), allowance unchanged.
    file: "bootstrap-feature-scene3d.js", raw: 626641, gzip: 185100,
    // Moving model controls and validating the lazy API reduces core Brotli bytes
    // from 153692 to 153112. Lock in the saving; allowances stay fixed.
    // Ocean scene-clock alignment measures 161438 B; raise only this exceeded
    // target by 32 B, retaining the governed 5% allowance.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured bootstrap-feature-scene3d.js brotli 167630; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured bootstrap-feature-scene3d.js brotli 168023; only this exhausted target moves (159699 -> 160021), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured bootstrap-feature-scene3d.js brotli 168245; only this exhausted target moves (160021 -> 160233), allowance unchanged.
    // 2026-11-09 shader warm-up and text atlases (base shims for their opt-in chunks, renderer hooks, WebGPU Selena indexed-draw fix): bootstrap-feature-scene3d.js brotli measures 167872 bytes; only this exhausted target moves (159699 -> 159878), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured bootstrap-feature-scene3d.js brotli 168412; only this exhausted target moves (160233 -> 160392), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured bootstrap-feature-scene3d.js brotli 168647; only this exhausted target moves (160392 -> 160616), allowance unchanged.
    // 9 November 2026 (PR #834 Scene3D chunk loading, merged with main: the bounded Scene3D chunk wait and feature issue report in the runtime core, the gated-chunk failure report, the terrain/crowd fallback removal, and the WebGPU device-loss re-probe wait): measured bootstrap-feature-scene3d.js brotli 168872; only this exhausted target moves (160477 -> 160830), allowance unchanged.
    // 10 November 2026 (Scene3D frame scans, merged with v0.60.0 main: the kept water-source scan result, the focus proxies' interactive-object list, crowd partition reuse with its touch contract, and the crowd's frustum culls in their own submit): measured bootstrap-feature-scene3d.js brotli 169522; only this exhausted target moves (160830 -> 161449), allowance unchanged.
    // 19 November 2026 (per-model morph weights for athletes, owner-approved 19 Nov 2026): measured bootstrap-feature-scene3d.js brotli 170048; the target rises by exactly the measured overage (161621 -> 161966), allowance unchanged.
    // 20 November 2026 (gear on joints and per-model material values for athletes, owner-approved 19 Nov 2026): measured bootstrap-feature-scene3d.js brotli 170413; the target rises by exactly the measured overage (161966 -> 162314), allowance unchanged.
    // Per-model joint scales for athletes (owner-approved 20 Nov 2026): measured bootstrap-feature-scene3d.js brotli 170635; the target rises by exactly the measured overage (162314 -> 162519), allowance unchanged.
    // Per-model joint scales for athletes, review fixes (owner-approved 20 Nov 2026): measured bootstrap-feature-scene3d.js brotli 170686; the target rises by exactly the measured overage (162519 -> 162560), allowance unchanged.
    // GPU-time quality governor and the render-pass GPU span fallback (coordinator-approved 20 Nov 2026): measured bootstrap-feature-scene3d.js.br brotli 170862; the target rises by exactly the measured overage (162560 -> 162734), allowance unchanged.
    // 20 November 2026 (lag fix: skinned morph snapshots and model material revisions, after the owner's lag report): measured bootstrap-feature-scene3d.js.br brotli 170913; the target rises by exactly the measured overage (162734 -> 162776), allowance unchanged.
    // 20 November 2026 (skinned players cast shadows: the planner keeps their cast flag, gear never casts, a shadow-caster draw counter; needed by the fidelity lane): measured bootstrap-feature-scene3d.js.br brotli 171040; the target rises by exactly the measured overage (162776 -> 162901), allowance unchanged.
    // 20 November 2026 (gear merged into the skinned body: one mesh and one draw per player; measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d.js.br brotli 171127; the target rises by exactly the measured overage (162901 -> 162981), allowance unchanged.
    // IBL state on the mount for page checks (coordinator-approved 20 Nov 2026): measured bootstrap-feature-scene3d.js.br brotli 171199; the target rises by exactly the measured overage (162981 -> 163049), allowance unchanged.
    // 20 November 2026 (retain skinned morph meshes, a revision for every model object; measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d.js.br brotli 171268; the target rises by exactly the measured overage (163049 -> 163115), allowance unchanged.
    // 21 November 2026 (planner, material-signature and upload counters; measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d.js.br brotli 171430; the target rises by exactly the measured overage (163115 -> 163274), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d.js.br brotli 171824; the target rises by exactly the measured overage (163274 -> 163660), allowance unchanged.
    // Post effect parameter patch command (SCENE_CMD_SET_POST_EFFECT_PARAMS: the command, its validation and its counters), measured overage: measured bootstrap-feature-scene3d.js.br brotli 172335; the target rises by exactly the measured overage (163660 -> 164152), allowance unchanged.
    // Scene readiness report (FrameStats pending and failed resources, complete frames, the first-complete-frame event, and each renderer's texture readiness count), measured overage: measured bootstrap-feature-scene3d.js.br brotli 172642; the target rises by exactly the measured overage (164152 -> 164434), allowance unchanged.
    // Wave A: planner cache fast-path, shadowCulling, ETC2/ASTC KTX2 support; exact minimum.
    // v0.62+ capabilities + Tier 1 hardening exact minimum.
    // 6 December 2026 (Scene3D ribbon trail (#992)): measured bootstrap-feature-scene3d.js.br brotli 159062 against hard limit 158851; only this exhausted target rises by the measured 211 bytes (151286 -> 151497), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured bootstrap-feature-scene3d.js.br brotli 159842 against hard limit 159072; only this exhausted target rises by the measured 770 bytes (151497 -> 152267), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured bootstrap-feature-scene3d.js.br brotli 160359 against hard limit 159881; only this exhausted target rises by the measured 478 bytes (152267 -> 152745), allowance unchanged.
    // 7 December 2026 (WebGPU watchdog compile grace, in-flight pacing, idle VRAM trim): measured brotli 160567 against 160383; exact passing minimum.
    // NeDO deformables (lazy deformable chunk hooks): measured bootstrap-feature-scene3d.js.br brotli 160851 against hard limit 160568; only exhausted target rises (+271), allowance unchanged.
    // v0.64.0 runtime TS/optimization bundle: brotli 154999 -> 155994, exact passing minimum.
    // Wave B WebGPU upgrades (S3D-13, S3D-44, S3D-47, S3D-50) and Wave A/C changes: brotli 155994 -> 156210, exact passing minimum, allowance unchanged.
    // v0.65.0 lazy Scene3D splat chunk dispatch hooks: brotli 156232 -> 156637, exact +405 B over measured 164449 vs 164044, allowance unchanged.
    // Wave 8 Scene3D overhaul (gpt-6-luna): exhausted brotli target moves 156637 -> 156742 (measured 164580), allowance unchanged.
    // Wave 9 next-gen rendering & planner fast paths (gpt-6-luna): exhausted brotli target moves 156742 -> 157126 (measured 164983), allowance unchanged.
    brotli: 157971 },
  // The compute chunk: the WGSL particle simulation, the CPU particle
  // fallback, the particle force registry and the GPU instanced-cull system.
  // The mount fetches it when the scene declares a compute particle system or
  // an instanced mesh, and the island renderer advertises its URL only then.
  // Measured: 31_046 / 9_174 / 8_281.
  // The host caps instance-buffer growth at the binding limit. Measured:
  // 61_176 / 17_826 / 16_072. Targets 61_100 / 17_800 / 16_100 ->
  // 61_200 / 17_900 / 16_100, rounded up to the next 100 bytes.
  // Opt-in grounded first-person controls, physics, accessible inputs and DOM
  // overlays live in a separate lazy chunk. Measured 11_013 / 4_596 / 4_116;
  // caps round up by at most 100 bytes. Sharing sub-feature loaders keeps the
  // base Scene3D chunk below its previous raw, gzip and Brotli sizes, so these
  // bytes are excluded from every existing first-load route budget.
  // Moving decks outside the land bounds measure 13_390 / 5_434 / 4_972.
  // Raise only the exhausted raw target to its exact minimum. Compressed
  // targets, allowances, monolith and first-load route limits stay fixed.
  // Sparse terrain sampling adds 244 raw bytes; the optional walk hard cap
  // becomes the measured 13,634 bytes, with compressed targets unchanged.
  { file: "bootstrap-feature-scene3d-walk.js", raw: 11659, gzip: 4600, brotli: 4200 },
  // Environment.Terrain, Scatter bands and Environment.Wind: the CDLOD
  // selection, both terrain passes and the shared wind state. The mount fetches
  // it only for a scene that declares terrain, wind or banded scatter batches.
  // Measured 38_021 / 11_164 / 10_380; targets round up to the next 100 bytes.
  // Wave A: TerrainLayer.Normal in WGSL/GLSL; exact minimum.
  // v0.62+ capabilities exact minima.
  // Wave 12 Scene3D rendering upgrade (gpt-6-luna): WebGL2 terrain height-contrast + noise breakup move exhausted gzip/brotli targets to exact passing minima (11505 -> 11667, 10708 -> 10793; measured 12691 / 11817), allowances unchanged.
  { file: "bootstrap-feature-scene3d-terrain.js", raw: 41809, gzip: 11667, brotli: 10793 },
  // 6 December 2026 (iff-2112 port branch merged with main 9b0ac93 (#995, #997, #998)): measured bootstrap-feature-scene3d-compute.js.gz gzip 18919 against hard limit 18596; only this exhausted target rises by the measured 323 bytes (17572 -> 17895), allowance unchanged.
  // 6 December 2026 (iff-2112 port branch merged with main 9b0ac93 (#995, #997, #998)): measured bootstrap-feature-scene3d-compute.js.br brotli 17530 against hard limit 17200; only this exhausted target rises by the measured 330 bytes (16176 -> 16506), allowance unchanged.
  // Wave B WebGPU upgrades (S3D-13, S3D-44, S3D-47, S3D-50) and Wave A/C changes: gzip 17895 -> 17907, brotli 16506 -> 16509, exact passing minima, allowance unchanged.
  // Wave 8 Scene3D overhaul (gpt-6-luna): exhausted gzip/brotli targets move to exact passing minima (measured 18976 / 17608), allowance unchanged.
  // Wave 10 full-stack engine overhaul (gpt-6-luna): exhausted gzip/brotli targets move to exact passing minima (17952 -> 18213, 16584 -> 16814), allowance unchanged.
  { file: "bootstrap-feature-scene3d-compute.js", raw: 60304, gzip: 18252, brotli: 16820 },
  // The decompress chunk: the quantized-array decoder, the progressive and
  // level-of-detail ladders, and the procedural point generators. The mount
  // fetches it before it builds the scene state, and only for a scene that
  // carries a compressed array, a generator descriptor or a compression
  // policy. Measured: 9_100 / 3_569 / 3_111.
  { file: "bootstrap-feature-scene3d-decompress.js", raw: 9500, gzip: 3800, brotli: 3300 },
  // New split command chunk for lazy public Scene3D command dispatch. Measured:
  // 2_249 / 960 / 811.
  // GSP2 decoding, validation, and retained pose application are loaded only
  // for command users. The bounded per-target queue and async error telemetry
  // measure 8_135 / 2_972 / 2_661 after generation.
  // GSP3 (GPU-driven crowd motion) adds its own decoder, per-target queue,
  // fallback-to-PoseFrame-then-JSON-commands chain, and retained-motion
  // application, doubling this chunk: the two wire formats and their queues
  // are independent, so nothing here is shared/deduplicated with GSP2's own
  // copy of the same shape. Measured: 13_839 / 3_606 / 3_158; all three caps
  // raised with narrow rounding headroom. The merged build measures
  // 13_888 / 3_631 / 3_181.
  // Holding a motion frame until the models hydrate (the retry in waitForCommandMount and
  // the pending result) adds 326 raw / 87 gzip / 42 Brotli bytes; only exhausted minimums move.
  // Ending the wait when a hydration failed adds 26 raw / 8 gzip / 10 Brotli bytes; only exhausted minimums move.
  // Timed pose frames (pose-interp.ts, the page-side interpolation for a simulation that
  // runs in a Web Worker) add 3435 raw / 1249 gzip / 1184 Brotli bytes to this optional chunk,
  // which loads only when a page dispatches Scene3D commands or frames. The raw target was
  // already at its hard limit; all three move to the smallest value that clears the new size.
  // 18 November 2026 (animation graph root placement): applyMountedClipFrame takes the mount's
  // live transform patch and hands it to the animation chunk's applyClipFrame. Measured raw
  // 28405 / gzip 9265; only these exhausted targets move to their exact minima
  // (26353 -> 26357, 8240 -> 8241), allowances unchanged.
  // Wave A: table-driven command dispatch + TextDecoder hoist; exact minima.
  { file: "bootstrap-feature-scene3d-command.js", raw: 19505, gzip: 8196, brotli: 7493 },
  // Split out on first timed pose dispatch, so command-only pages do not pay for pose interpolation.
  { file: "bootstrap-feature-scene3d-pose-interp.js", raw: 3185, gzip: 1449, brotli: 1348 },
  // Strict initial-hydrate decoding is a separate progressive chunk. The
  // server emits it only for a shared-runtime Scene3D entry with a program
  // reference, before the main deferred Scene3D feature script. Static scenes
  // therefore keep the existing initial-route ceilings. Canonical measured:
  // 2_115 / 988 / 879, with narrow next-boundary headroom.
  { file: "bootstrap-feature-scene3d-hydrate.js", raw: 2200, gzip: 1000, brotli: 900 },
  // Spectral ocean chunk, fetched only when environment.ocean.spectrum is set: the Elio v0.6.0 generated kernel module,
  // the Elio graph runner (WebGPU compute scheduler and WebGL2 gather scheduler), the wake and the surface shader patches.
  // Measured 262,099 / 37,800 / 31,969 bytes (raw / gzip / Brotli); targets rise to the next 100 bytes.
  // New budget, spectral ocean renderer (31 October 2026, supersedes #737). The owner approved this lazy chunk's size.
  // 9 November 2026 (water frame on Metal): the graph runner now submits its compute passes in a command buffer of its own when GPU
  // timing is on, so a frame of ~400 stamped passes no longer loses the device on Apple GPUs. Measured gzip 41,766 against the
  // 41,693 hard limit; only the exhausted gzip target moves, to the next 100 bytes, under the unchanged allowance.
  // Wave 8 Scene3D overhaul (gpt-6-luna): exhausted raw target moves 265145 -> 266149 (measured 279457), allowance unchanged.
  { file: "bootstrap-feature-scene3d-ocean-fft.js", raw: 266149, gzip: 41106, brotli: 35000 },
  // Bumped raw 130_000 -> 135_000, gzip 32_000 -> 33_500, brotli 28_000 ->
  // 29_000 for the WebGPU Selena executor. Bumped raw 135_000 -> 143_000,
  // gzip 33_500 -> 36_000, brotli 29_000 -> 31_000 for Elio compute skinning
  // and GPU-deformed PBR vertex buffers.
  //
  // Bumped raw 143_000 -> 155_000, gzip 36_000 -> 38_500, brotli 31_000 ->
  // 33_500: gate-rot catch-up — c75e7ee landed this chunk at raw 152_242,
  // over the 143_000 budget it set in the same commit; 6d4e3dc (Selena custom
  // materials on skinned meshes) added ~1KB more unbumped; and the M1 ortho-2D
  // board work (camera branch + board adapter + BoardFill attach) adds ~0.6KB
  // (measured now: 153_827 / 38_175 / 33_084, plus rounding headroom).
  //
  // Bumped raw 155_000 -> 156_000, gzip 38_500 -> 39_000: M4 galaxy payload
  // kernel seam in 16b-scene-compute.js. Measured: 155_313 / 38_593 / 33_405.
  //
  // Bumped raw 156_000 -> 160_000, gzip 39_000 -> 40_000, brotli 33_500 ->
  // 35_000: S2+S3 galaxy authored-shader rungs — pointsAuthoredUserUniformBGL,
  // pointsAuthoredVertexPipelineLayout, pointsAuthoredStoragePipelineLayout,
  // buildAuthoredPointsVertexPipelineAsync, buildAuthoredParticleRenderPipeline
  // Async, ensurePointsAuthoredUserUniformBuffer in 16a-scene-webgpu.js.
  // Measured: 159_799 / 39_354 / 34_047 + rounding headroom.
  //
  // Bumped raw 160_000 -> 164_000, gzip 40_000 -> 41_000: custom post-effect
  // WebGPU path (buildCustomPostPipelineAsync, getSelenaPostBGL, getDepthSampler,
  // ensureCustomPostUniformBuffer, SCENE_POST_CUSTOM_POST case in apply loop +
  // SCENE_POST_CUSTOM_POST constant bridged via 26e prefix). Measured:
  // 162_911 / 40_201 / 34_738 + rounding headroom.
  //
  // Bumped raw 164_000 -> 165_000: authored draw ownership diagnostics for
  // WebGPU points and compute-particle render paths. Measured: 164_048 /
  // 40_382 / 34_816; compressed budgets still have headroom.
  //
  // Bumped raw 165_000 -> 167_000, gzip 41_000 -> 41_500, brotli 35_000 ->
  // 35_500: scoped GPUDevice popErrorScope guards for custom post, authored
  // points, and authored particle render async callbacks. Measured:
  // 166_165 / 40_940 / 35_214.
  //
  // Bumped raw 167_000 -> 173_000, gzip 41_500 -> 43_500, brotli 35_500 ->
  // 37_500: M1 GPU-text slice 2 — the canvas-board LABEL glyph pass (BoardText
  // Selena material WGSL + layout, per-font coverage atlas via OffscreenCanvas,
  // drawBoardLabels per-glyph quad layout reusing getSelenaPipeline, hasLabelData
  // gate) in 16a-scene-webgpu.js. Measured: 171_595 / 43_048 / 36_971 + rounding
  // headroom.
  //
  // Bumped raw 173_000 -> 181_000, gzip 43_500 -> 45_500, brotli 37_500 ->
  // 39_000: Slice 2 browser-gpu-cull — WGSL_PBR_INSTANCED_CULL_VERTEX +
  // WGPU_PBR_INSTANCED_CULL_VERTEX_LAYOUT + wgpuCreatePBRInstancedCullPipeline +
  // getPBRInstancedCullPipeline + createSceneInstancedCullSystem in 16b +
  // updateInstancedCullSystems + extractFrustumPlanesJS + indirect-draw branch
  // in drawInstancedMeshes. Measured: 180_246 / 44_932 / 38_599 + rounding headroom.
  // Bumped raw 181_000 -> 181_200: cull telemetry poll/readback reorder (Bug 1) +
  // unlit derivation from kind/materialKind in materialUniformData (Bug 2).
  // Measured: 181_038 + headroom.
  // Bumped raw 181_200 -> 315_000, gzip 45_500 -> 73_000, brotli 39_000 ->
  // 62_000: the water WGSL pipelines in 16a-scene-webgpu.js (WaterSystem pool /
  // caustics / reflection / refraction passes, checkpoint f6c21364) — the bulk
  // of this surface. Measured 309_066 / 71_882 / 60_545.
  // Bumped raw 315_000 -> 331_000, gzip 73_000 -> 77_000, brotli 62_000 ->
  // 64_500: water-demo Selena convergence (see bootstrap.js note) — the
  // descriptor-driven WGSL water renderer lands here. Measured: 328_062 /
  // 76_090 / 63_619 + sub-1% rounding headroom.
  // Bumped raw 331_000 -> 333_000, gzip 77_000 -> 78_000, brotli 64_500 ->
  // 65_000 for exact in-memory frame proof plus 4 Hz broad DOM diagnostics.
  // Measured: 331_872 / 76_994 / 64_334.
  // WebGPU fixed ticks plus timestamp ring and atomic adaptive RTT swaps.
  // Measured: 344_693 / 80_230 / 67_009.
  // Bumped raw 349_000 -> 351_000, gzip 81_500 -> 82_000, and Brotli 68_000
  // -> 68_500 for sampled water-state mirrors and physical-cell normal uniforms. Measured:
  // 350_203 / 81_776 / 68_108.
  // Bumped raw 354_000 -> 356_000, gzip 83_000 -> 83_500, and Brotli 69_000
  // -> 69_500 for water at-rest gating (energy proxy + pass skips), uniform
  // upload dedup counters, and world-space soft-shadow wiring. Measured:
  // 355_149 / 82_988 / 69_192.
  // Bumped raw 356_000 -> 358_000, gzip 83_500 -> 83_800, and Brotli 69_500
  // -> 70_000 (water-parity/p6 Fix 1): the queued multi-drop-per-frame drain
  // (dispatchWaterDropEvents + sceneWaterDropEvents/EventID/EventEntry
  // helpers, mirroring dispatchWaterObjectDisplacementEvents) so a fast
  // pointer stroke's whole drop burst lands in one frame instead of
  // coalescing to the single latest drop. Measured: 357_196 / 83_302 / 69_503.
  //
  // RATCHETED DOWN, raw 358_000 -> 344_000, gzip 83_800 -> 80_500, brotli
  // 70_000 -> 67_500, even though WebGPU GPU picking added raw +11_087 / gzip
  // +3_553 / brotli +2_933 in the same window. 16b-scene-compute.js used to ship
  // in this chunk AND in bootstrap-feature-scene3d.js, so a Chromium Scene3D page
  // downloaded the same 27_651 minified bytes twice. The file now ships once, in
  // the base scene3d chunk, and 26e1-feature-scene3d-webgpu-compute-bridge.ts
  // hands 16a the two symbols it reads lexically. Measured before 369_250 /
  // 87_335 / 72_806; after 341_499 / 79_699 / 66_886, a saving of 27_751 raw /
  // 7_636 gzip / 5_920 brotli. Both figures come from the same bootstrap-src
  // snapshot, so the picking work sits in both columns.
  //
  // Bumped raw 344_000 -> 353_000, gzip 80_500 -> 83_000, brotli 67_500 ->
  // 69_700 for the WebGPU light-fidelity work: all seven light types instead of
  // two (spot cones, hemisphere gradients, rect-area shape), type codes 0-4
  // byte-identical to WebGL, and a light buffer that grows 8 -> 256 on demand
  // and reports past that instead of truncating. All 16 WGSL shaders validate
  // under naga. That work added +8_704 minified on its own; the WebGL split
  // below does not touch this chunk. Measured: 350_051 / 82_311 / 69_000.
  // Bumped raw 353_000 -> 364_000, gzip 83_000 -> 86_500, brotli 69_700 ->
  // 72_200 for the WebGPU advanced-feature work: render bundles, per-pass GPU
  // timing through timestampWrites, and the shader-f16 post variants. Measured
  // before 350_051 / 82_311 / 69_000; after 360_574 / 85_389 / 71_574, so raw
  // +10_523, gzip +3_078, brotli +2_574. That figure is already net of moving
  // 32 whole-line WGSL comments out of the shader strings (raw -1_432).
  //
  // This is the chunk that pays for the frame-time win, and it is the right
  // place for it: only a WebGPU browser downloads it.
  // Text-layout engine chunk, split out of 00-textlayout.js. Fetched when the
  // document holds a data-gosx-text-layout element, or when a Scene3D manifest
  // ships a Label. Measured: 42_323 / 10_778 / 9_631.
  //
  // Note the compression cost of the split: the engine contributed about 8_990
  // brotli bytes while it rode inside bootstrap-runtime.js and costs 9_631 as a
  // standalone chunk, because a standalone chunk loses the shared compression
  // context. A page that needs text layout therefore pays about +641 brotli, and
  // a page that does not saves 8_990. Keep this budget tight so the chunk cannot
  // absorb unrelated code and turn that trade the wrong way.
  { file: "bootstrap-feature-textlayout.js", raw: 44000, gzip: 11200, brotli: 10000 },
  // Bumped raw 358_000 -> 359_000: mesh draw telemetry (mesh-draw-calls /
  // mesh-view-culled split via webGPUCountViewCulledMeshObjects + a
  // meshDrawCalls accumulator threaded through drawPBRObjects) plus the
  // doubleSided-aware Selena cullMode option for static and skinned meshes.
  // gzip/brotli unchanged and still fit. Measured: 358_470 / 83_676 / 69_856.
  //
  // One entry, both histories. Set from measurement after the merge: 361_500 raw,
  // 85_775 gzip, 71_783 brotli.
  // Re-measured with the KTX2 upload branch: 362_557 / 86_070 / 72_060. All
  // three still fit the ceilings below, so none of them moves.
  //
  // Merged with main's render-truth telemetry on the WebGPU path: the
  // post-chain dispatch record marked at fullscreenPass, explicit
  // pending/failed reporting for customPost, getCompilationInfo capture on
  // all nine authored Selena shader modules, the uncapturederror listener
  // and the device-loss journal entry. Main measured this addition alone at
  // 361_210 / 84_519 / 70_450 (raw 359_000 -> 364_000) against a base without
  // the KTX2 upload branch above. Ceiling re-set from measurement of the
  // merged bundle: 365_415 raw (gzip and brotli keep their existing headroom
  // at 87_101 and 72_916).
  // Final renderer teardown/resource accounting measures 365_863 / 87_380 /
  // 73_252, so only the breached gzip ceiling moves.
  // Final integrated measurement: 381_179 / 91_911 / 76_934.
  // FINAL-FIX-19 exact measurement: 381_939 / 92_096 / 77_192.
  // WebGPU point-billboard viewport guards measure 382_077 / 92_098 / 77_082.
  // 16a bind-group and pipeline-key memoization removes the per-frame
  // createBindGroup churn and the ~13 KB per-frame pipeline cache-key
  // rebuild across the point layers. Costs 1_566 raw in this chunk.
  // Exact merged measurement: 383_752 / 92_793 / 77_621.
  // Bumped brotli 77_881 -> 77_915 for the O-series propagation merge. Raw
  // and gzip headroom unchanged. Measured: 384_977 / 93_123 / 77_915.
  // Final build includes the environment-map bindings: 386_741 / 93_538 /
  // 78_254.
  // Bumped raw 386_741 -> 388_000, gzip 93_538 -> 94_000, brotli 78_254 ->
  // 78_800 for the memoized-manifest water shader ingest (ingestManifestValue
  // reads window.__gosx_manifest before falling back to a DOM text re-parse).
  // Measured: 387_272 / 93_709 / 78_460, plus rounding headroom.
  // Indexed BufferGeometry exact measurement: 389_362 / 94_293 / 79_001.
  // Measured: WebGPU chunk 390659/94660/79194 (only raw exceeded; compressed caps kept).
  // Specular-intensity alpha texture slice measured 391349/94759/79319
  // (only raw exceeded again; compressed caps kept).
  // Specular f32 packing + WGSL updates measured 393946/95539/80043;
  // all three caps raised with narrow rounding headroom.
  // Specular-color decoding measured 394066/95596/80055; caps set to the
  // exact measured values.
  // Environment.Ocean (the two ocean passes and the shared packing) measures
  // 414_783 / 103_155 / 85_635; targets rise by the smallest 100-byte steps.
  // Mip-chain bloom and RenderBeforeModels on top of the ocean: targets rise by the smallest 100-byte steps that clear the measured sizes.
  // Integrated renderer changes: raw 426766 -> 431400 (measured 452906); gzip 107996 -> 109300 (measured 114670); brotli 89655 -> 90600 (measured 95093). Existing allowances stay fixed.
  // Integrated renderer changes: raw 431400 -> 435000 (measured 456669); gzip 109300 -> 110400 (measured 115831); brotli 90600 -> 91500 (measured 95974). Existing allowances stay fixed.
  // 2026-12-03 shared Selena post passes: measured raw 469271, gzip 140525, brotli 119764 bytes.
  // Only exhausted targets move to their exact minima; allowance policy is unchanged.
  // 2026-12-03 shared Selena post passes: measured raw 469404, gzip 140581, brotli 119893 bytes.
  // Only exhausted targets move to their exact minima; allowance policy is unchanged.
  // PR #964 measured 485598 B raw, 145570 B gzip, 123986 B brotli.
  {
    // PR #975 measured 479022 B raw, 143778 B gzip, 122438 B brotli.
    // PR #1001 measured 476370 B raw, 143072 B gzip, 121816 B brotli.
    // Merge with main preserves sampler wrapping and signed normal-map scales: raw 436000 -> 436600 (measured 458426); gzip 110700 -> 111000 (measured 116451); brotli 91800 -> 92100 (measured 96629). Governed allowances stay fixed.
    // Detail cache lifecycle adds 1,086 raw / 314 gzip / 280 Brotli WebGPU bytes.
    // Raise only breached measured targets; the size policy stays fixed.
    // WebGPU crowd batches add 33,158 raw / 9,869 gzip / 8,087 brotli bytes to this chunk; only the exhausted minimums move to exact measured values; allowances remain unchanged.
  // 31 October 2026 (spectral ocean renderer, supersedes #737): measured raw 492,098 / gzip 130,214 / brotli 110,507 bytes; only the exhausted targets move, to their exact minima under the unchanged allowance. The spectral ocean renderer's plumbing in this shared chunk (see bootstrap-feature-scene3d-ocean-fft.js for the lazy renderer).
    // 9 November 2026 (Environment.Crowds): the crowd chunk loader and environment pass-through in the Scene3D base chunk, one draw and one dispose statement per renderer chunk, and the crowd frame dispatch in the bridge: measured raw 496079, gzip 131752, brotli 111768; only these exhausted targets move to their exact minima (472107 -> 472456, 125366 -> 125478, 106166 -> 106445), allowance unchanged.
    // 9 November 2026 (lazy post-effect chunks: TAA with the WebGL2 motion vectors, depth of field and auto exposure leave the renderer chunks and the monolith for the per-backend postfx chunks): measured raw 517885 / gzip 139959 / brotli 118204; lock in the saving, targets drop to their exact minima (raw 518040 -> 493223, gzip 139517 -> 133294, brotli 117797 -> 112575), allowances unchanged.
  // 2026-12-03 TrackInstances: raw measured 464557 bytes; target 442168 -> 442435 (overage 280); gzip measured 139118 bytes; target 132402 -> 132493 (overage 95). Allowances unchanged.
    file: "bootstrap-feature-scene3d-webgpu.js",
    // Baseline = shipped size with #474 (decision 0014 exception, owner-approved 2026-10-07); measured 461857.
    // Merged WebGPU sources measure 118,032 gzip bytes; raise only this target by 1,411 B under the unchanged 5% allowance.
    // Explicit failed-texture retry adds 74 gzip bytes to this chunk; retain
    // its other targets and the governed allowance.
    // 2026-11-09 Selena scene lighting: the WebGPU chunk gains the on-demand lighting loader and the shadow-map texture binding; raw measures 495713 bytes; only this exhausted target moves (471044 -> 472107), allowance unchanged.
    // 2026-11-09 Selena scene lighting: the WebGPU chunk gains the on-demand lighting loader and the shadow-map texture binding; gzip measures 131635 bytes; only this exhausted target moves (125057 -> 125366), allowance unchanged.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured bootstrap-feature-scene3d-webgpu.js raw 531040; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured bootstrap-feature-scene3d-webgpu.js gzip 142554; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 2026-11-09 Selena surface materials and shared multiscatter BRDF: bootstrap-feature-scene3d-webgpu.js raw measures 503577 bytes; only this exhausted target moves (472107 -> 479597), allowance unchanged.
    // 2026-11-09 Selena surface materials and shared multiscatter BRDF: bootstrap-feature-scene3d-webgpu.js gzip measures 134021 bytes; only this exhausted target moves (125366 -> 127639), allowance unchanged.
    // train 5 (#806 Selena surface outputs and multiscatter BRDF, merged onto train 4): measured bootstrap-feature-scene3d-webgpu.js gzip 145127; only this exhausted target moves (136285 -> 138216), allowance unchanged.
    // train 5 (#806 Selena surface outputs and multiscatter BRDF, merged onto train 4): measured bootstrap-feature-scene3d-webgpu.js raw 539342; only this exhausted target moves (507434 -> 513659), allowance unchanged.
    // train 5 (#822 Selena data textures): measured bootstrap-feature-scene3d-webgpu.js gzip 145434; only this exhausted target moves (138216 -> 138508), allowance unchanged.
    // train 5 (#822 Selena data textures): measured bootstrap-feature-scene3d-webgpu.js raw 540234; only this exhausted target moves (513659 -> 514508), allowance unchanged.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured bootstrap-feature-scene3d-webgpu.js gzip 145967; only this exhausted target moves (138508 -> 139016), allowance unchanged.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured bootstrap-feature-scene3d-webgpu.js raw 542045; only this exhausted target moves (514508 -> 516233), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured bootstrap-feature-scene3d-webgpu.js gzip 146103; only this exhausted target moves (139016 -> 139145), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured bootstrap-feature-scene3d-webgpu.js raw 542647; only this exhausted target moves (516233 -> 516806), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured bootstrap-feature-scene3d-webgpu.js gzip 146185; only this exhausted target moves (139145 -> 139223), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured bootstrap-feature-scene3d-webgpu.js raw 542904; only this exhausted target moves (516806 -> 517051), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured bootstrap-feature-scene3d-webgpu.js gzip 146252; only this exhausted target moves (139223 -> 139287), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured bootstrap-feature-scene3d-webgpu.js raw 543242; only this exhausted target moves (517051 -> 517373), allowance unchanged.
    // train 5 (#809 projected decals and motion blur, on #802's newer renderer code): measured bootstrap-feature-scene3d-webgpu.js gzip 146493; only this exhausted target moves (139287 -> 139517), allowance unchanged.
    // train 5 (#809 projected decals and motion blur, on #802's newer renderer code): measured bootstrap-feature-scene3d-webgpu.js raw 543942; only this exhausted target moves (517373 -> 518040), allowance unchanged.
    // 10 November 2026 (Scene3D frame scans, merged with v0.60.0 main: the kept water-source scan result, the focus proxies' interactive-object list, crowd partition reuse with its touch contract, and the crowd's frustum culls in their own submit): measured bootstrap-feature-scene3d-webgpu.js gzip 140023; only this exhausted target moves (133294 -> 133355), allowance unchanged.
    // 18 November 2026 (WebGPU skinned meshes keep their skin output, bind group, UV buffer and TAA copy on the scene object): measured bootstrap-feature-scene3d-webgpu.js gzip 140027; only this exhausted target moves (133355 -> 133359), allowance unchanged.
    // 18 November 2026 (WebGPU draws retained Selena meshes from their own vertex buffers): measured bootstrap-feature-scene3d-webgpu.js gzip 140050; only this exhausted target moves (133359 -> 133381), allowance unchanged.
    // 18 November 2026 (WebGPU frees the CPU copy of the packed skin input once uploaded): measured bootstrap-feature-scene3d-webgpu.js gzip 140105; only this exhausted target moves (133381 -> 133433), allowance unchanged.
    // 19 November 2026 (Per-team Selena surface materials on instanced meshes (owner-approved 19 Nov 2026)): measured bootstrap-feature-scene3d-webgpu.js raw 518080, gzip 140320; the targets rise by exactly the measured overages (493223 -> 493418, 133433 -> 133648), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract closure-free WebGPU helpers): measured bootstrap-feature-scene3d-webgpu.js raw 518090; only this exhausted target moves (493418 -> 493419), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract closure-free WebGPU helpers): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 140770; only this exhausted target moves (133648 -> 134066), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu water helpers into dedicated module): measured bootstrap-feature-scene3d-webgpu.js raw 518177; only this exhausted target moves (493419 -> 493501), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu water helpers into dedicated module): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 141034; only this exhausted target moves (134066 -> 134318), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU frame and pass timing): measured bootstrap-feature-scene3d-webgpu.js raw 520570; only this exhausted target moves (493501 -> 495781), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU frame and pass timing): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 141550; only this exhausted target moves (134318 -> 134809), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU mesh, skinning, and morph helpers): measured bootstrap-feature-scene3d-webgpu.js raw 523950; only this exhausted target moves (495781 -> 499000), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU mesh, skinning, and morph helpers): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 142159; only this exhausted target moves (134809 -> 135389), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu uniform and bind group helpers): measured bootstrap-feature-scene3d-webgpu.js raw 530950; only this exhausted target moves (499000 -> 505666), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu uniform and bind group helpers): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 143037; only this exhausted target moves (135389 -> 136225), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU target and pipeline helpers): measured bootstrap-feature-scene3d-webgpu.js raw 532588; only this exhausted target moves (505666 -> 507226), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU target and pipeline helpers): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 143180; only this exhausted target moves (136225 -> 136361), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 6b: the PBR, colour, surface, line and points pipeline getters leave the renderer closure on the pipeline state object): measured bootstrap-feature-scene3d-webgpu.js raw 536725; only this exhausted target moves (507226 -> 511166), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 6b: the PBR, colour, surface, line and points pipeline getters leave the renderer closure on the pipeline state object): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 143697; only this exhausted target moves (136361 -> 136854), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 7: Selena render, compute and post pipelines and bind groups leave the renderer closure with an explicit Selena state object): measured bootstrap-feature-scene3d-webgpu.js raw 537682; only this exhausted target moves (511166 -> 512078), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 7: Selena render, compute and post pipelines and bind groups leave the renderer closure with an explicit Selena state object): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 144315; only this exhausted target moves (136854 -> 137442), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 8: water uniforms, bind groups, system lifecycle and quality profile leave the renderer closure with an explicit water state object): measured bootstrap-feature-scene3d-webgpu.js raw 542112; only this exhausted target moves (512078 -> 516297), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 8: water uniforms, bind groups, system lifecycle and quality profile leave the renderer closure with an explicit water state object): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 144669; only this exhausted target moves (137442 -> 137780), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 8: water uniforms, bind groups, system lifecycle and quality profile leave the renderer closure with an explicit water state object): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 144676; only this exhausted target moves (137780 -> 137786), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 9: water Selena draw builders and the pool and surface draw passes leave the renderer closure on the water state object): measured bootstrap-feature-scene3d-webgpu.js raw 543576; only this exhausted target moves (516297 -> 517691), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 9: water Selena draw builders and the pool and surface draw passes leave the renderer closure on the water state object): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 144744; only this exhausted target moves (137786 -> 137851), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 10: the water caustics, object texture and shadow passes and updateWaterSystems leave the renderer closure on the water state object): measured bootstrap-feature-scene3d-webgpu.js raw 544677; only this exhausted target moves (517691 -> 518740), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 10: the water caustics, object texture and shadow passes and updateWaterSystems leave the renderer closure on the water state object): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 145004; only this exhausted target moves (137851 -> 138099), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 11: shadow passes, the PBR draw pass, instanced culling and the instanced draw passes leave the renderer closure with an explicit draw state object): measured bootstrap-feature-scene3d-webgpu.js raw 547707; only this exhausted target moves (518740 -> 521625), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 11: shadow passes, the PBR draw pass, instanced culling and the instanced draw passes leave the renderer closure with an explicit draw state object): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 145674; only this exhausted target moves (138099 -> 138737), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 12: lines, surfaces, points, compute particles, board labels and the picker leave the renderer closure on the draw state object): measured bootstrap-feature-scene3d-webgpu.js raw 551165; only this exhausted target moves (521625 -> 524919), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 13: telemetry attributes, frame statistics, error scopes and canvas configuration leave the renderer closure with an explicit telemetry state object): measured bootstrap-feature-scene3d-webgpu.js raw 556744; only this exhausted target moves (524919 -> 530232), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 13: telemetry attributes, frame statistics, error scopes and canvas configuration leave the renderer closure with an explicit telemetry state object): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 146159; only this exhausted target moves (138737 -> 139199), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14a: the closure's remaining helpers, lifecycle and post-processing toggles leave the renderer closure on the state objects): measured bootstrap-feature-scene3d-webgpu.js raw 559319; only this exhausted target moves (530232 -> 532684), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14a: the closure's remaining helpers, lifecycle and post-processing toggles leave the renderer closure on the state objects): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 146534; only this exhausted target moves (139199 -> 139556), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14b: render, dispose, diagnostics and the device handle leave the renderer closure on the root state object): measured bootstrap-feature-scene3d-webgpu.js raw 563040; only this exhausted target moves (532684 -> 536228), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14b: render, dispose, diagnostics and the device handle leave the renderer closure on the root state object): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 146604; only this exhausted target moves (139556 -> 139622), allowance unchanged.
    // 20 November 2026 (WebGPU renderer split, property renaming: esbuild renames 215 private state-object fields in this chunk only): measured raw 539995, gzip 144270, brotli 121698; lock in the saving, targets drop to their exact minima (raw 536228 -> 514281, gzip 139622 -> 137400, brotli 117449 -> 115902), allowances unchanged.
    // GPU-time quality governor and the render-pass GPU span fallback (coordinator-approved 20 Nov 2026): measured bootstrap-feature-scene3d-webgpu.js raw 540818; the target rises by exactly the measured overage (514281 -> 515103), allowance unchanged.
    // The same change: measured bootstrap-feature-scene3d-webgpu.js.gz gzip 144467; the target rises by exactly the measured overage (137400 -> 137597), allowance unchanged.
    // Opt-in physical light model (coordinator-approved 20 Nov 2026): measured bootstrap-feature-scene3d-webgpu.js raw 541467; the target rises by exactly the measured overage (515103 -> 515711), allowance unchanged.
    // The same change: measured bootstrap-feature-scene3d-webgpu.js.gz gzip 144632; the target rises by exactly the measured overage (137597 -> 137752), allowance unchanged.
    // 20 November 2026 (skinned players cast shadows: the planner keeps their cast flag, gear never casts, a shadow-caster draw counter; needed by the fidelity lane): measured bootstrap-feature-scene3d-webgpu.js raw 541695; the target rises by exactly the measured overage (515711 -> 515909), allowance unchanged.
    // 20 November 2026 (skinned players cast shadows: the planner keeps their cast flag, gear never casts, a shadow-caster draw counter; needed by the fidelity lane): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 144722; the target rises by exactly the measured overage (137752 -> 137834), allowance unchanged.
    // 20 November 2026 (shadow caster and skinning counters per pass; the shadow pass split into helpers; measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d-webgpu.js raw 541732; the target rises by exactly the measured overage (515909 -> 515936), allowance unchanged.
    // 20 November 2026 (shadow caster and skinning counters per pass; the shadow pass split into helpers; measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 144858; the target rises by exactly the measured overage (137834 -> 137966), allowance unchanged.
    // IBL state on the mount for page checks (coordinator-approved 20 Nov 2026): measured bootstrap-feature-scene3d-webgpu.js raw 541868; the target rises by exactly the measured overage (515936 -> 516071), allowance unchanged.
    // IBL state on the mount for page checks (coordinator-approved 20 Nov 2026): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 144878; the target rises by exactly the measured overage (137966 -> 137979), allowance unchanged.
    // 21 November 2026 (planner, material-signature and upload counters; measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d-webgpu.js raw 541957; the target rises by exactly the measured overage (516071 -> 516153), allowance unchanged.
    // 21 November 2026 (planner, material-signature and upload counters; measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 144908; the target rises by exactly the measured overage (137979 -> 138009), allowance unchanged.
    // 21 November 2026 (memoized WebGPU material signatures, a revision for skinned model objects only; measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d-webgpu.js raw 542246; the target rises by exactly the measured overage (516153 -> 516438), allowance unchanged.
    // 21 November 2026 (memoized WebGPU material signatures, a revision for skinned model objects only; measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 144947; the target rises by exactly the measured overage (138009 -> 138046), allowance unchanged.
    // whole-frame GPU timing on tile GPUs, a frame-end marker that loads the presented image (measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d-webgpu.js raw 542904; the target rises by exactly the measured overage (516438 -> 517082), allowance unchanged.
    // whole-frame GPU timing on tile GPUs, a frame-end marker that loads the presented image (measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 145230; the target rises by exactly the measured overage (138046 -> 138327), allowance unchanged.
    // whole-frame GPU timing on tile GPUs, the frame-end marker's end bounds the tail (measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d-webgpu.js raw 542963; the target rises by exactly the measured overage (517082 -> 517108), allowance unchanged.
    // the governor reads the frame-end span on tile GPUs; skinning pass stamps (measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d-webgpu.js raw 543466; the target rises by exactly the measured overage (517108 -> 517610), allowance unchanged.
    // the governor reads the frame-end span on tile GPUs; skinning pass stamps (measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 145316; the target rises by exactly the measured overage (138327 -> 138399), allowance unchanged.
    // Render split (encodeWebGPUPostAndFrameEnd moves post-processing and the frame-end marker out of render), measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgpu.js raw 543824; the target rises by exactly the measured overage (517610 -> 517943), allowance unchanged.
    // Render split (encodeWebGPUPostAndFrameEnd moves post-processing and the frame-end marker out of render), measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgpu.js.gz gzip 145644; the target rises by exactly the measured overage (138399 -> 138724), allowance unchanged.
    // Uchimura (GT) tone curve with the exact sRGB encode and a one-code dither on both renderers, measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgpu.js raw 544690; the target rises by exactly the measured overage (517943 -> 518792), allowance unchanged.
    // Uchimura (GT) tone curve with the exact sRGB encode and a one-code dither on both renderers, measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgpu.js.gz gzip 145799; the target rises by exactly the measured overage (138724 -> 138862), allowance unchanged.
    // WebGPU frame counters (21 Nov 2026): the shadow-caster count survives the frame-stats reset, and each frame publishes the sample count and target format it drew with; measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgpu.js raw 544972; the target rises by exactly the measured overage (518792 -> 519032), allowance unchanged.
    // WebGPU frame counters (21 Nov 2026): the shadow-caster count survives the frame-stats reset, and each frame publishes the sample count and target format it drew with; measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgpu.js.gz gzip 145942; the target rises by exactly the measured overage (138862 -> 138998), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgpu.js raw 545044; the target rises by exactly the measured overage (519032 -> 519092), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgpu.js.gz gzip 145974; the target rises by exactly the measured overage (138998 -> 139024), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgpu.js raw 545173; the target rises by exactly the measured overage (519092 -> 519218), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgpu.js.gz gzip 146023; the target rises by exactly the measured overage (139024 -> 139071), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgpu.js raw 545197 (a Selena URL texture on WebGPU gets the standard material texture sampler); the target rises by exactly the measured overage (519218 -> 519236), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgpu.js.gz gzip 146036 (a Selena URL texture on WebGPU gets the standard material texture sampler); the target rises by exactly the measured overage (139071 -> 139082), allowance unchanged.
    // Scene readiness report (FrameStats pending and failed resources, complete frames, the first-complete-frame event, and each renderer's texture readiness count), measured overage: measured bootstrap-feature-scene3d-webgpu.js raw 545363; the target rises by exactly the measured overage (519236 -> 519401), allowance unchanged.
    // Scene readiness report (FrameStats pending and failed resources, complete frames, the first-complete-frame event, and each renderer's texture readiness count), measured overage: measured bootstrap-feature-scene3d-webgpu.js.gz gzip 146110; the target rises by exactly the measured overage (139082 -> 139155), allowance unchanged.
    // v0.62+ capabilities + Tier 1 hardening exact minima.
    // 3 December 2026 (NaN-safe bloom sample select in the generated compose shader, merged with the glTF blob URL fix (#923)): measured bootstrap-feature-scene3d-webgpu.js raw 469494 against hard limit 469404; only this exhausted target rises by the measured 90 bytes (447051 -> 447141), allowance unchanged.
    // 3 December 2026 (NaN-safe bloom sample select in the generated compose shader, merged with the glTF blob URL fix (#923)): measured bootstrap-feature-scene3d-webgpu.js gzip 140604 against hard limit 140581; only this exhausted target rises by the measured 23 bytes (133886 -> 133909), allowance unchanged.
    // 6 December 2026 (WebGPU skinned-rig first-use staging (#973) merged with main): measured bootstrap-feature-scene3d-webgpu.js raw 470390 against hard limit 469499; only this exhausted target rises by the measured 891 bytes (447141 -> 448032), allowance unchanged.
    // 6 December 2026 (WebGPU skinned-rig first-use staging (#973) merged with main): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 140844 against hard limit 140605; only this exhausted target rises by the measured 239 bytes (133909 -> 134148), allowance unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992) merged with main): measured bootstrap-feature-scene3d-webgpu.js raw 470749 against hard limit 470434; only this exhausted target rises by the measured 315 bytes (448032 -> 448347), allowance unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992) merged with main): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 140911 against hard limit 140856; only this exhausted target rises by the measured 55 bytes (134148 -> 134203), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured bootstrap-feature-scene3d-webgpu.js raw 471314 against hard limit 470765; only this exhausted target rises by the measured 549 bytes (448347 -> 448896), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured bootstrap-feature-scene3d-webgpu.js.gz gzip 141304 against hard limit 140914; only this exhausted target rises by the measured 390 bytes (134203 -> 134593), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured bootstrap-feature-scene3d-webgpu.js raw 471359 against hard limit 471341; only this exhausted target rises by the measured 18 bytes (448896 -> 448914), allowance unchanged.
    // 6 December 2026 (Scene3D overlay helpers moved next to their callers): measured bootstrap-feature-scene3d-webgpu.js raw 471587 against hard limit 471360; only this exhausted target rises by the measured 227 bytes (448914 -> 449141), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured bootstrap-feature-scene3d-webgpu.js raw 471637 against hard limit 471599; only this exhausted target rises by the measured 38 bytes (449141 -> 449179), allowance unchanged.
    // 7 December 2026 (WebGPU lazy shader modules, frame-1 pre-warming, direct warmed pass, in-flight pacing, idle VRAM trim, review fixes): measured raw 473870, gzip 142244; exact passing minima.
    // NeDO deformables (deformableHost shadowInfo and pass hooks in WebGPU): measured bootstrap-feature-scene3d-webgpu.js gzip 142412 against hard limit 142373; only exhausted target rises (+39), allowance unchanged.
    // The deformable Selena owner change measures 142462 B gzip.
    // v0.64.0 runtime TS/optimization bundle: gzip 138648 -> 139549, exact passing minimum.
    // Wave B WebGPU upgrades (S3D-13, S3D-44, S3D-47, S3D-50) and Wave A/C changes: raw 462474 -> 465730, gzip 139549 -> 140223, exact passing minima, allowance unchanged.
    // Wave 8 Scene3D overhaul (gpt-6-luna): exhausted gzip target moves 140715 -> 140869 (measured 147913), allowance unchanged.
    // Wave 9 next-gen rendering (gpt-6-luna): PCSS shadows & lazy dispatch move exhausted gzip target 140869 -> 141259 (measured 148322), allowance unchanged.
    // Wave 11 Scene3D beauty overhaul (gpt-6-luna): exhausted gzip target moves 141813 -> 142359 (measured 149477), allowance unchanged.
    // Wave 12 Scene3D rendering upgrade (gpt-6-luna): exhausted gzip target moves 142359 -> 142387 (measured 149507), allowance unchanged.
    raw: 466901, gzip: 143398,
    // Baseline = shipped size with #474 (decision 0014 exception, owner-approved 2026-10-07); measured 97961.
    // 2026-11-09 Selena scene lighting: the WebGPU chunk gains the on-demand lighting loader and the shadow-map texture binding; brotli measures 111475 bytes; only this exhausted target moves (106069 -> 106166), allowance unchanged.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured bootstrap-feature-scene3d-webgpu.js brotli 120625; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 2026-11-09 Selena surface materials and shared multiscatter BRDF: bootstrap-feature-scene3d-webgpu.js brotli measures 113504 bytes; only this exhausted target moves (106166 -> 108099), allowance unchanged.
    // train 5 (#806 Selena surface outputs and multiscatter BRDF, merged onto train 4): measured bootstrap-feature-scene3d-webgpu.js brotli 122461; only this exhausted target moves (115316 -> 116629), allowance unchanged.
    // train 5 (#822 Selena data textures): measured bootstrap-feature-scene3d-webgpu.js brotli 122680; only this exhausted target moves (116629 -> 116838), allowance unchanged.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured bootstrap-feature-scene3d-webgpu.js brotli 123066; only this exhausted target moves (116838 -> 117205), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured bootstrap-feature-scene3d-webgpu.js brotli 123294; only this exhausted target moves (117205 -> 117422), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured bootstrap-feature-scene3d-webgpu.js brotli 123420; only this exhausted target moves (117422 -> 117542), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured bootstrap-feature-scene3d-webgpu.js brotli 123527; only this exhausted target moves (117542 -> 117644), allowance unchanged.
    // train 5 (#809 projected decals and motion blur, on #802's newer renderer code): measured bootstrap-feature-scene3d-webgpu.js brotli 123687; only this exhausted target moves (117644 -> 117797), allowance unchanged.
    // 10 November 2026 (Scene3D frame scans, merged with v0.60.0 main: the kept water-source scan result, the focus proxies' interactive-object list, crowd partition reuse with its touch contract, and the crowd's frustum culls in their own submit): measured bootstrap-feature-scene3d-webgpu.js brotli 118224; only this exhausted target moves (112575 -> 112594), allowance unchanged.
    // 18 November 2026 (WebGPU draws retained Selena meshes from their own vertex buffers): measured bootstrap-feature-scene3d-webgpu.js brotli 118303; only this exhausted target moves (112594 -> 112669), allowance unchanged.
    // 19 November 2026 (Per-team Selena surface materials on instanced meshes (owner-approved 19 Nov 2026)): measured bootstrap-feature-scene3d-webgpu.js brotli 118428; the target rises by exactly the measured overage (112669 -> 112794), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract closure-free WebGPU helpers): measured bootstrap-feature-scene3d-webgpu.js.br brotli 118631; only this exhausted target moves (112794 -> 112981), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU frame and pass timing): measured bootstrap-feature-scene3d-webgpu.js.br brotli 118750; only this exhausted target moves (112981 -> 113095), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU mesh, skinning, and morph helpers): measured bootstrap-feature-scene3d-webgpu.js.br brotli 119089; only this exhausted target moves (113095 -> 113418), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu uniform and bind group helpers): measured bootstrap-feature-scene3d-webgpu.js.br brotli 119804; only this exhausted target moves (113418 -> 114099), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU target and pipeline helpers): measured bootstrap-feature-scene3d-webgpu.js.br brotli 119959; only this exhausted target moves (114099 -> 114246), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 6b: the PBR, colour, surface, line and points pipeline getters leave the renderer closure on the pipeline state object): measured bootstrap-feature-scene3d-webgpu.js.br brotli 120314; only this exhausted target moves (114246 -> 114584), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 7: Selena render, compute and post pipelines and bind groups leave the renderer closure with an explicit Selena state object): measured bootstrap-feature-scene3d-webgpu.js.br brotli 120526; only this exhausted target moves (114584 -> 114786), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 8: water uniforms, bind groups, system lifecycle and quality profile leave the renderer closure with an explicit water state object): measured bootstrap-feature-scene3d-webgpu.js.br brotli 120998; only this exhausted target moves (114786 -> 115236), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 9: water Selena draw builders and the pool and surface draw passes leave the renderer closure on the water state object): measured bootstrap-feature-scene3d-webgpu.js.br brotli 121338; only this exhausted target moves (115236 -> 115560), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 10: the water caustics, object texture and shadow passes and updateWaterSystems leave the renderer closure on the water state object): measured bootstrap-feature-scene3d-webgpu.js.br brotli 121552; only this exhausted target moves (115560 -> 115763), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 11: shadow passes, the PBR draw pass, instanced culling and the instanced draw passes leave the renderer closure with an explicit draw state object): measured bootstrap-feature-scene3d-webgpu.js.br brotli 121950; only this exhausted target moves (115763 -> 116142), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 12: lines, surfaces, points, compute particles, board labels and the picker leave the renderer closure on the draw state object): measured bootstrap-feature-scene3d-webgpu.js.br brotli 122166; only this exhausted target moves (116142 -> 116348), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 13: telemetry attributes, frame statistics, error scopes and canvas configuration leave the renderer closure with an explicit telemetry state object): measured bootstrap-feature-scene3d-webgpu.js.br brotli 122675; only this exhausted target moves (116348 -> 116833), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14a: the closure's remaining helpers, lifecycle and post-processing toggles leave the renderer closure on the state objects): measured bootstrap-feature-scene3d-webgpu.js.br brotli 122755; only this exhausted target moves (116833 -> 116909), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14b: render, dispose, diagnostics and the device handle leave the renderer closure on the root state object): measured bootstrap-feature-scene3d-webgpu.js.br brotli 123322; only this exhausted target moves (116909 -> 117449), allowance unchanged.
    // The same change: measured bootstrap-feature-scene3d-webgpu.js.br brotli 121952; the target rises by exactly the measured overage (115902 -> 116156), allowance unchanged.
    // Opt-in physical light model: measured bootstrap-feature-scene3d-webgpu.js.br brotli 121983; the target rises by exactly the measured overage (116156 -> 116175), allowance unchanged.
    // 20 November 2026 (shadow caster and skinning counters per pass; the shadow pass split into helpers; measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d-webgpu.js.br brotli 122097; the target rises by exactly the measured overage (116175 -> 116288), allowance unchanged.
    // IBL state on the mount for page checks (coordinator-approved 20 Nov 2026): measured bootstrap-feature-scene3d-webgpu.js.br brotli 122290; the target rises by exactly the measured overage (116288 -> 116475), allowance unchanged.
    // 21 November 2026 (memoized WebGPU material signatures, a revision for skinned model objects only; measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d-webgpu.js.br brotli 122342; the target rises by exactly the measured overage (116475 -> 116518), allowance unchanged.
    // whole-frame GPU timing on tile GPUs, a frame-end marker that loads the presented image (measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d-webgpu.js.br brotli 122497; the target rises by exactly the measured overage (116518 -> 116671), allowance unchanged.
    // Render split (encodeWebGPUPostAndFrameEnd moves post-processing and the frame-end marker out of render), measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgpu.js.br brotli 122795; the target rises by exactly the measured overage (116671 -> 116961), allowance unchanged.
    // Uchimura (GT) tone curve with the exact sRGB encode and a one-code dither on both renderers, measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgpu.js.br brotli 123011; the target rises by exactly the measured overage (116961 -> 117162), allowance unchanged.
    // WebGPU frame counters (21 Nov 2026): the shadow-caster count survives the frame-stats reset, and each frame publishes the sample count and target format it drew with; measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgpu.js.br brotli 123030; the target rises by exactly the measured overage (117162 -> 117171), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgpu.js.br brotli 123156; the target rises by exactly the measured overage (117216 -> 117295), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-webgpu.js.br brotli 123192 (a Selena URL texture on WebGPU gets the standard material texture sampler); the target rises by exactly the measured overage (117295 -> 117327), allowance unchanged.
    // Shared exact sRGB encoder measures 123209 Brotli bytes.
    // v0.62+ capabilities + Tier 1 hardening exact minimum.
    // 6 December 2026 (WebGPU skinned-rig first-use staging (#973) merged with main): measured bootstrap-feature-scene3d-webgpu.js.br brotli 120036 against hard limit 119893; only this exhausted target rises by the measured 143 bytes (114183 -> 114326), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured bootstrap-feature-scene3d-webgpu.js.br brotli 120305 against hard limit 120043; only this exhausted target rises by the measured 262 bytes (114326 -> 114588), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured bootstrap-feature-scene3d-webgpu.js.br brotli 120479 against hard limit 120318; only this exhausted target rises by the measured 161 bytes (114588 -> 114749), allowance unchanged.
    // 7 December 2026 (WebGPU startup and GPU pacing): measured brotli 121013 against 120487; exact passing minimum.
    // NeDO deformables native Selena/PBR pass routing: measured bootstrap-feature-scene3d-webgpu.js.br brotli 121342 against hard limit 121265; only exhausted target rises (+73), allowance unchanged.
    // v0.64.0 runtime TS/optimization bundle: brotli 118081 -> 118861, exact passing minimum.
    // Wave B WebGPU upgrades (S3D-13, S3D-44, S3D-47, S3D-50) and Wave A/C changes: brotli 118861 -> 119550, exact passing minimum, allowance unchanged.
    // Wave 8 Scene3D overhaul (gpt-6-luna): exhausted brotli target moves 119768 -> 120218 (measured 126229), allowance unchanged.
    // Wave 9 next-gen rendering (gpt-6-luna): PCSS shadows & lazy dispatch move exhausted brotli target 120218 -> 120557 (measured 126585), allowance unchanged.
    // Wave 11 Scene3D beauty overhaul (gpt-6-luna): exhausted brotli target moves 121128 -> 121416 (measured 127487), allowance unchanged.
    // Wave 12 Scene3D rendering upgrade (gpt-6-luna): exhausted brotli target moves 121416 -> 121423 (measured 127495), allowance unchanged.
    brotli: 122164 },
  // Bumped raw 22_000 -> 27_500, gzip 8_000 -> 10_300, brotli 7_000 -> 9_200
  // for the KTX2 work: the variant swap in 19-scene-gltf.js and the browser
  // KTX2 reader in 19a-scene-ktx2.ts, which ships in this chunk because only
  // 19-scene-gltf.js reads it lexically. A page that loads no model asset never
  // fetches any of it.
  //
  // Three measurements, all from the same bootstrap-src snapshot:
  //   base (no KTX2, no Scene3D split)  20_236 / 7_749 / 6_843
  //   with the variant swap only        21_840 / 8_279 / 7_327
  //   with the reader registered        27_018 / 10_105 / 8_990
  // The Scene3D chunk split changes no file in this chunk, so none of this
  // growth is the split. All three figures are read from the files, because
  // the assertions run raw first and stop. main carries no KTX2 work, so its
  // corresponding measurement (22_000 / 8_000 / 7_000) predates all of this
  // and is superseded by it.
  // Final integrated measurement: 29_276 / 11_004 / 9_772.
  // Bumped brotli 9_800 -> 9_801 for the O-series propagation merge. Raw
  // and gzip headroom unchanged. Measured: 29_276 / 11_005 / 9_801.
  // Bumped raw 29_500 -> 32_000, gzip 11_100 -> 11_900, brotli 9_801 ->
  // 10_600 for split scene loading: the point-overlay collector and merge
  // (gosx.baseSrc follow + name-keyed patch of colors/positions/sizes) and
  // the quantized _POINT_SIZE decode via extras pointSizeScale. Measured:
  // 31_308 / 11_635 / 10_374, plus rounding headroom.
  // Budget: cubic-spline channel-width fix measured 10_626 B Brotli (from 10_599); ceiling raised 10_600 -> 10_700; raw/gzip caps unchanged.
  // Live glTF deformation playback (skins, weights, node TRS) and
  // authored-matrix handling measured 38_735 / 14_332 / 12_780; all three
  // caps raised with narrow headroom.
  // Reused glTF mesh node identity rebuild measured 39_170 / 14_476 /
  // 12_914; all three caps raised with narrow headroom.
  // Same strip/fan topology rebuild measured 39_473 / 14_604 / 13_057;
  // all three caps raised with narrow rounding headroom.
  // Multi-buffer glTF foundation (buffer-indexed accessors, sparse overlays,
  // embedded images and mixed GLB/.gltf buffers) measured
  // 44_944 / 16_128 / 14_351. The old 40_650 / 15_000 / 13_400 ceilings
  // move to 45_000 / 16_200 / 14_420, leaving 56 / 72 / 69 bytes of
  // rounding headroom.
  // Volume transmission adds 340 raw / 97 gzip / 78 Brotli bytes for scene capture, mip filtering and volume controls. Targets move only by this measured delta.
  // Portable U8 KTX2 upload: 49,409 raw / 15,575 Brotli measured in this
  // chunk. Move only exhausted minima under the existing allowances.
  // 19 November 2026 (per-model morph weights for athletes, owner-approved 19 Nov 2026): measured bootstrap-feature-scene3d-gltf.js raw 63154; the target rises by exactly the measured overage (59385 -> 60184), allowance unchanged.
  // 19 November 2026 (per-model morph weights for athletes, owner-approved 19 Nov 2026): measured bootstrap-feature-scene3d-gltf.js brotli 20059; the target rises by exactly the measured overage (18853 -> 19035), allowance unchanged.
  // 19 November 2026 (per-model morph weights for athletes, owner-approved 19 Nov 2026): measured bootstrap-feature-scene3d-gltf.js gzip 21911; the target rises by exactly the measured overage (20653 -> 20878), allowance unchanged.
    // 20 November 2026 (lag fix: skinned morph snapshots and model material revisions, after the owner's lag report): measured bootstrap-feature-scene3d-gltf.js raw 63198; the target rises by exactly the measured overage (60184 -> 60188), allowance unchanged.
    // 20 November 2026 (lag fix: skinned morph snapshots and model material revisions, after the owner's lag report): measured bootstrap-feature-scene3d-gltf.js.gz gzip 21933; the target rises by exactly the measured overage (20878 -> 20889), allowance unchanged.
    // 20 November 2026 (lag fix: skinned morph snapshots and model material revisions, after the owner's lag report): measured bootstrap-feature-scene3d-gltf.js.br brotli 20063; the target rises by exactly the measured overage (19035 -> 19039), allowance unchanged.
    // 20 November 2026 (gear merged into the skinned body: one mesh and one draw per player; measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d-gltf.js raw 64799; the target rises by exactly the measured overage (60188 -> 61789), allowance unchanged.
    // 20 November 2026 (gear merged into the skinned body: one mesh and one draw per player; measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d-gltf.js.gz gzip 22457; the target rises by exactly the measured overage (20889 -> 21412), allowance unchanged.
    // 20 November 2026 (gear merged into the skinned body: one mesh and one draw per player; measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d-gltf.js.br brotli 20584; the target rises by exactly the measured overage (19039 -> 19560), allowance unchanged.
    // 21 November 2026 (skinned morph folds limited per frame, a revision for every model object; measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d-gltf.js raw 65015; the target rises by exactly the measured overage (61789 -> 61925), allowance unchanged.
    // 21 November 2026 (skinned morph folds limited per frame, a revision for every model object; measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d-gltf.js.gz gzip 22549; the target rises by exactly the measured overage (21412 -> 21478), allowance unchanged.
    // 21 November 2026 (skinned morph folds limited per frame, a revision for every model object; measured overage, approved by the coordinator under decision 0019): measured bootstrap-feature-scene3d-gltf.js.br brotli 20660; the target rises by exactly the measured overage (19560 -> 19636), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-gltf.js raw 65434; the target rises by exactly the measured overage (61925 -> 62337), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-gltf.js.gz gzip 22693; the target rises by exactly the measured overage (21478 -> 21619), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured bootstrap-feature-scene3d-gltf.js.br brotli 20757; the target rises by exactly the measured overage (19636 -> 19733), allowance unchanged.
  // Wave A: ETC2 + ASTC KTX2 container decoding; exact minima.
  // 3 December 2026 (glTF blob URLs tied to a keeper that hydrated material copies carry, fixing early revocation found by the v0.62.0 receipt run): measured bootstrap-feature-scene3d-gltf.js raw 97278 against hard limit 97151; the target rises by exactly the measured overage (92524 -> 92651), allowance unchanged.
  // 3 December 2026 (same change): measured bootstrap-feature-scene3d-gltf.js.gz gzip 31094 against hard limit 31030; the target rises by exactly the measured overage (29552 -> 29616), allowance unchanged.
  // 3 December 2026 (same change): measured bootstrap-feature-scene3d-gltf.js.br brotli 28440 against hard limit 28413; the target rises by exactly the measured overage (27060 -> 27087), allowance unchanged.
  {
    // PR #975 measured 97293 B raw, 31102 B gzip, 28456 B brotli.
     file: "bootstrap-feature-scene3d-gltf.js", raw: 92660, gzip: 29621, brotli: 27101 },
  // Live deformation rebuild measured 8_162 raw; raw 8_000 -> 8_500; gzip and
  // brotli caps unchanged (measured 3_428 / 3_081, well inside 4_000 caps).
  // CUBICSPLINE playback measured 8_551 / 3_636 / 3_260; raw moves to the
  // next 100-byte boundary while compressed caps remain unchanged.
  // v0.56.5 adds explicit animation name/time/loop commands and the shared
  // crowd-pose runtime. Measured 13_925 / 5_491 / 4_911, with narrow rounding
  // headroom.
  // GPU-driven crowd motion adds the clip-table builder, the shader-mirror
  // pose-rows/angle-lerp/interpolation-factor/TRS-compose functions, and the
  // GSP3 record read/write helpers. Measured: 16_950 / 6_714 / 5_955; all
  // three caps raised with narrow rounding headroom. The merged build
  // measures 17_457 / 6_841 / 6_055.
  // Per-model joint scales for athletes (owner-approved 20 Nov 2026): measured bootstrap-feature-scene3d-animation.js raw 28029; the target rises by exactly the measured overage (25634 -> 25981), allowance unchanged.
  // Per-model joint scales for athletes (owner-approved 20 Nov 2026): measured bootstrap-feature-scene3d-animation.js brotli 9667; the target rises by exactly the measured overage (8452 -> 8643), allowance unchanged.
  // Per-model joint scales for athletes (owner-approved 20 Nov 2026): measured bootstrap-feature-scene3d-animation.js gzip 10490; the target rises by exactly the measured overage (9326 -> 9466), allowance unchanged.
  // 6 December 2026 (exact pose skip and batched animation feedback in the animation graph and sampler chunks): measured bootstrap-feature-scene3d-animation.js raw 29203 against hard limit 28029; only this exhausted target rises by the measured 1174 bytes (25981 -> 27155), allowance unchanged.
  // 6 December 2026 (exact pose skip and batched animation feedback in the animation graph and sampler chunks): measured bootstrap-feature-scene3d-animation.js.gz gzip 10811 against hard limit 10490; only this exhausted target rises by the measured 321 bytes (9466 -> 9787), allowance unchanged.
  // 6 December 2026 (exact pose skip and batched animation feedback in the animation graph and sampler chunks): measured bootstrap-feature-scene3d-animation.js.br brotli 9961 against hard limit 9667; only this exhausted target rises by the measured 294 bytes (8643 -> 8937), allowance unchanged.
  { file: "bootstrap-feature-scene3d-animation.js", raw: 27155, gzip: 9787, brotli: 8937 },
  // Animation graph chunk (new, opt-in): GSA1 decoding, layered clip
  // sampling with bone masks and additive layers, humanoid rig mapping and
  // retargeting, two-bone and look-at IK, cross-model contact IK for paired
  // moves, joint-detail level of detail with re-skinning, and bone scale. It
  // loads only on pages that require the "scene3d-animation-graph" feature,
  // and no renderer set includes it. Measured 44_905 / 16_338 / 15_088;
  // targets are the next 100 bytes.
  // 25 November 2026 (end-bone aim for two-bone chains: a palm normal, a weight, swing and twist limits, overflow into forearm twist): measured bootstrap-feature-scene3d-animation-graph.js raw 48359 / gzip 17527 / brotli 16174, up from 46279 / 16809 / 15527. Each target moves to the lowest value that keeps the measured size inside its hard limit (45000 -> 46056, 16400 -> 16503, 15100 -> 15150); the allowance rules are unchanged.
  // 6 December 2026 (exact pose skip and batched animation feedback in the animation graph and sampler chunks): measured bootstrap-feature-scene3d-animation-graph.js raw 61151 against hard limit 58655; only this exhausted target rises by the measured 2496 bytes (55861 -> 58357), allowance unchanged.
  // 6 December 2026 (exact pose skip and batched animation feedback in the animation graph and sampler chunks): measured bootstrap-feature-scene3d-animation-graph.js.gz gzip 21699 against hard limit 20996; only this exhausted target rises by the measured 703 bytes (19972 -> 20675), allowance unchanged.
  // 6 December 2026 (exact pose skip and batched animation feedback in the animation graph and sampler chunks): measured bootstrap-feature-scene3d-animation-graph.js.br brotli 19951 against hard limit 19231; only this exhausted target rises by the measured 720 bytes (18207 -> 18927), allowance unchanged.
  // PR #964 measured 64910 B raw, 22738 B gzip, 20810 B brotli.
  // Wave 8 Scene3D overhaul (gpt-6-luna): exhausted raw target moves 61819 -> 61996 (measured 65096), allowance unchanged.
  // Wave 10 full-stack engine overhaul (gpt-6-luna): exhausted raw target moves 61996 -> 62664 (measured 65797), allowance unchanged.
  { file: "bootstrap-feature-scene3d-animation-graph.js", raw: 62664, gzip: 21655, brotli: 19786 },
  // bootstrap-feature-engines.js carries the video factory, so it now also
  // carries 28-video-sync-fallback.ts (the JS drift engine): raw 52_000 ->
  // 58_000, gzip 16_000 -> 18_500, brotli 14_500 -> 16_500.
  //
  // Bumped again for the canvas2d paint loop (26b1-canvas2d-painter.ts + the
  // _startCanvasSurfaceRAF render loop in 26b-feature-engines-prefix.js):
  // raw 58_000 -> 62_000, gzip 18_500 -> 20_000, brotli 16_500 -> 18_000.
  //
  // Bumped raw 62_000 -> 64_000 for the canvas2d INTERACTION loop
  // (_bridgeCanvasBoardEvents in 26b-feature-engines-prefix.js: drag-to-pan,
  // wheel-to-zoom, click-to-pick dispatching to __gosx_canvas_event). Compressed
  // headroom unchanged — gzip/brotli stay well under their budgets.
  //
  // Bumped raw 64_000 -> 66_000 (gzip 20_000 -> 21_000, brotli 18_000 -> 19_000)
  // for the canvas2d MARQUEE + KEYBOARD-NAV loop (shift-drag marquee overlay +
  // CANVAS_EVENT_MARQUEE, arrow-key CANVAS_EVENT_NAV, Escape-to-clear in
  // _bridgeCanvasBoardEvents) — interaction parity with the DOM site-map board.
  //
  // Bumped raw 66_000 -> 66_500 for video engine resilience: bitmap WebVTT cue
  // placement, muted autoplay fallback, and fatal HLS network/media recovery.
  // Direct compressed budgets still hold.
  //
  // Bumped raw 66_500 -> 70_000, gzip 21_000 -> 22_000, brotli 19_000 -> 19_700
  // for the DOM label overlay (26b2-canvas-board-labels.ts): __gosx_canvas_board_labels_sync
  // and __gosx_canvas_board_labels_dispose. Measured: 69_141 / 21_901 / 19_540,
  // plus sub-1% rounding headroom.
  //
  // Bumped raw 70_000 -> 73_000, gzip 22_000 -> 23_000, brotli 19_700 -> 20_500
  // for the M1 slice-4 WebGPU backend routing in 26b-feature-engines-prefix.js
  // (_startCanvasSurfaceWebGPURAF + the probe/factory/fallback/dispose helpers
  // that route a canvas2d surface to the 16a WebGPU renderer behind the
  // data-gosx-canvas-backend flag). Measured: 71_680 / 22_600 / 20_186, plus
  // sub-1% rounding headroom.
  //
  // Bumped raw 73_000 -> 76_000, gzip 23_000 -> 24_000, brotli 20_500 -> 21_300
  // for CanvasBoard WebGPU HTML overlays in 26b2-canvas-board-labels.ts:
  // keyed RenderBundle.HTML reconciliation, pointer-event handling, and
  // focus-preserving editable DOM sync. Measured: 75_180 / 23_446 / 20_888,
  // plus sub-1% rounding headroom.
  //
  // Bumped raw 76_000 -> 78_500, gzip 24_000 -> 24_500, brotli 21_300 -> 21_700
  // for the window.__gosx_runtime_api bridge (+ full local fallback
  // implementations) of sceneRenderCamera, sceneLabelClassName,
  // normalizeTextLayoutOverflow, normalizeSceneLabelCollision/WhiteSpace/Align,
  // normalizeSceneHTMLMode/PointerEvents, and clamp01 in
  // 26b-feature-engines-prefix.js — normalizeEngineRenderBundle (30-tail.js)
  // referenced these across the feature-bundle IIFE boundary with nothing
  // defining them, throwing ReferenceError and silently dropping every
  // runtime:"shared" engine's render bundle on split-bundle pages that never
  // load bootstrap-feature-scene3d.js. Measured: 77_893 / 24_123 / 21_494,
  // plus sub-1% rounding headroom.
  //
  // Bumped raw 78_500 -> 85_000, gzip 24_500 -> 26_000, brotli 21_700 ->
  // 23_300: video-player-primitives — audioTracks/audioTrack, seekable/
  // isLive/liveEdgeLag, qualityLevels/qualityLevel, opt-in localStorage
  // preference persistence, and PiP + input-lock command/signal wiring in
  // the video engine factory (30-tail.js), merged with the runtime_api
  // bridge line above. Measured: 84_129 / 25_836 / 23_000 + sub-1%
  // rounding headroom.
  //
  // Bumped raw 85_000 -> 86_000, gzip 26_000 -> 26_500: hidden-at-hydration
  // canvas2d backing-store recovery in _initEngineSurfaceCanvasSize
  // (26b-feature-engines-prefix.js) — _canvasDeclaredSize +
  // _measuredCanvasCSSBox walk up the ancestor chain for a real (>1px) box
  // when the canvas's own getBoundingClientRect() is still self-referentially
  // collapsed (hydrated while hidden, or a host CSS selector that no longer
  // matches after a DOM-nesting change), and additionally observe that
  // ancestor so a later layout change re-triggers the fix. Measured:
  // 85_024 / 26_115 / 23_259; brotli unchanged.
  // Bumped for the Go-WASM engine lifecycle described by the monolith budget
  // above. Measured: 94_446 / 28_907 / 25_685.
  // v0.34.0: bumped raw 95_000 -> 96_000 for mountAllEngines' soft-nav
  // reuse-skip branch (see the monolith budget note above; this chunk
  // carries the same mountAllEngines source). gzip/brotli headroom
  // unchanged. Measured: 95_091 / 29_111 / 25_840.
  // Bumped raw 96_000 -> 105_000, gzip 29_500 -> 32_000, and brotli 26_000 ->
  // 28_500 for the video parity additions carried by the engines feature
  // chunk. Measured: 103_662 / 31_450 / 27_897.
  // Sending a signal batch to a runtime that decodes it, through the runtime's exports when it has
  // them, adds 990 raw / 323 gzip / 249 Brotli bytes to the engines chunk; only the exhausted
  // minimums move.
    // The merge of main at 0e48b8acd5 (planar-mirror change and call mailboxes) measures 115,579 raw and 30,545 Brotli bytes on the monolith;
    // only the raw and Brotli minimums move, to the smallest values that clear them.
  // 3 December 2026 (The Scene3D viewport gate (deferUntil: visible) adds an IntersectionObserver path to the deferred-engine mounter; limits rise by the measured bytes.): measured bootstrap-feature-engines.js raw 60030 against hard limit 60004; only this exhausted target rises by the measured 26 bytes (57146 -> 57172), allowance unchanged.
  // 3 December 2026 (The Scene3D viewport gate (deferUntil: visible) adds an IntersectionObserver path to the deferred-engine mounter; limits rise by the measured bytes.): measured bootstrap-feature-engines.js gzip 17861 against hard limit 17850; only this exhausted target rises by the measured 11 bytes (16826 -> 16837), allowance unchanged.
  // 3 December 2026 (The Scene3D viewport gate (deferUntil: visible) adds an IntersectionObserver path to the deferred-engine mounter; limits rise by the measured bytes.): measured bootstrap-feature-engines.js brotli 16328 against hard limit 16323; only this exhausted target rises by the measured 5 bytes (15299 -> 15304), allowance unchanged.
  // 4 December 2026 (pixel surface fit: whole-number scale with a fractional fallback and crisp-only pixelated rendering in the engine mount): measured bootstrap-feature-engines.js raw 60205 against hard limit 60031; only this exhausted target rises by the measured 174 bytes (57172 -> 57346), allowance unchanged.
  // 4 December 2026 (pixel surface fit: whole-number scale with a fractional fallback and crisp-only pixelated rendering in the engine mount): measured bootstrap-feature-engines.js.gz gzip 17918 against hard limit 17861; only this exhausted target rises by the measured 57 bytes (16837 -> 16894), allowance unchanged.
  // 4 December 2026 (pixel surface fit: whole-number scale with a fractional fallback and crisp-only pixelated rendering in the engine mount): measured bootstrap-feature-engines.js.br brotli 16368 against hard limit 16328; only this exhausted target rises by the measured 40 bytes (15304 -> 15344), allowance unchanged.
  // 4 December 2026 (lit 2D runtime mount: engine.LitSurface dispatch and the lit2d chunk registration): measured bootstrap-feature-engines.js raw 60325 against hard limit 60214; only this exhausted target rises by the measured 111 bytes (57346 -> 57457), allowance unchanged.
  // 4 December 2026 (lit 2D runtime mount: engine.LitSurface dispatch and the lit2d chunk registration): measured bootstrap-feature-engines.js.gz gzip 17963 against hard limit 17918; only this exhausted target rises by the measured 45 bytes (16894 -> 16939), allowance unchanged.
  // 4 December 2026 (lit 2D runtime mount: engine.LitSurface dispatch and the lit2d chunk registration): measured bootstrap-feature-engines.js.br brotli 16432 against hard limit 16368; only this exhausted target rises by the measured 64 bytes (15344 -> 15408), allowance unchanged.
  { file: "bootstrap-feature-engines.js", raw: 57457, gzip: 16939, brotli: 15408 },
  // 5 December 2026 (lit 2D unlit path, R2): new build-only chunk bootstrap-feature-lit2d.js; the target is set from the measured R2 size, raw 54723 / gzip 14064 / brotli 12789, each at its exact measured value, allowance unchanged.
  { file: "bootstrap-feature-lit2d.js", raw: 54723, gzip: 14064, brotli: 12789 },
  { file: "bootstrap-feature-video.js", raw: 51053, gzip: 15724, brotli: 14674 },
  { file: "../runtime/host/host-compat.js", raw: 5707, gzip: 1014, brotli: 895 },
  { file: "bootstrap-feature-deferred-engines.js", raw: 2948, gzip: 1245, brotli: 1106 },
  // New split controller host chunk. Measured: 9_390 / 3_103 / 2_759.
  // Wave 1 M2: exact chords and anyModifiers. Measured: 14481 / 4002 / 3663;
  // delta +199 / +86 / +100. Existing hard limits cover the change.
  // v0.64.0 runtime TS/optimization bundle: raw 6972 -> 6973, gzip 2238 -> 2239, exact passing minima.
  { file: "bootstrap-feature-controllers.js", raw: 6973, gzip: 2239, brotli: 1922 },
  // Optional projected intents, drag/drop, and modal focus. Loaded only for
  // configured input contracts: storage: measured 7_630 / 2_928 / 2_655.
  // Wave 1 M3: pointerGesture helper shared with the workbench chunk.
  // Measured 8061 / 3179 / 2909; delta +555 / +240 / +229.
  // Prior targets grow by each measured delta rounded up to 100 bytes.
  { file: "bootstrap-controller-input.js", raw: 8230, gzip: 3230, brotli: 2960 },
  // Bumped brotli 12_325 -> 12_333 for the O-series propagation merge. Raw
  // and gzip headroom unchanged. Measured: 44_189 / 13_739 / 12_333.
  // Persistent hub connections add 1,936 / 604 / 511 bytes. The prior raw
  // hard limit had only 10 bytes left; targets grow by the measured change.
  // Fighting-hub edge sends and the scene-committed ready gate add 1,685 / 641 / 555 bytes; targets grow by the measured change.
  // Absolute held-input mode adds 1,408 / 437 / 376 bytes; targets grow by the measured change.
  // v0.62+ capabilities exact minima (typed actions + GSXR binary signal codec).
  // 6 December 2026 (hub binary frames: GSXR frames reach the Go runtime and the JS codec): measured bootstrap-feature-hubs.js raw 63445 against hard limit 62772; only the exhausted targets rise to their exact minima under the unchanged allowance.
  { file: "bootstrap-feature-hubs.js", raw: 60455, gzip: 19936, brotli: 18139 },
  // v0.38.0: bumped raw 10_000 -> 14_000 for the island-VM core hub
  // connect/disconnect, island dispose, hydration, and event-delegation
  // tails carried by this chunk. gzip/brotli headroom unchanged. Exact
  // measurement: 12_963 / 3_560 / 3_184.
  // Wave 1 M1 (#557): island gesture events (decision 0014 exception,
  // owner-approved 2026-10-08 at +536 raw). Measured 19156 / 4577 / 4182,
  // +390 / +185 / +177 over main's 18766 / 4392 / 4005; targets are the
  // measurement rounded up to 100 bytes.
  // v0.62+ capabilities exact minima (streaming SSR + AOT WASM loader/hydration).
  // v0.64.0 runtime TS/optimization bundle: gzip 6921 -> 6925, exact passing minimum.
  // Wave 13 hardening: host hydration AOT fallback SHA-256 verification + bounded relay inboundBuffer move exhausted raw/gzip/brotli targets 20906 -> 21290, 6925 -> 7062, and 6325 -> 6415 (measured 23338 / 8086 / 7439), allowances unchanged.
  { file: "bootstrap-feature-islands.js", raw: 21290, gzip: 7062, brotli: 6415 },
  // Wave 1 M3: drag handles, style binds, tabs and collapsible.
  // Measured 12976 / 5007 / 4598; delta +8539 / +3031 / +2821
  // from M2's 4437 / 1976 / 1777. M2 targets 4900 / 2200 / 2000
  // grew to 12900 / 5100 / 4700 for M3 controls. Lifecycle fixes in
  // rounds 1-3 add 539 / 176 / 164 over the first M3; these targets
  // and the governed allowances still cover the reviewed output.
  // Studio shell S0: command.Action.Submit (owner approved 2026-10-13).
  // Measured 13421 / 5166 / 4738; delta +445 / +159 / +140. Targets are the
  // measurement rounded up to 100 bytes.
  { file: "bootstrap-feature-workbench.js", raw: 13500, gzip: 5200, brotli: 4800 },
];

// The routes below carry the same 1 November 2026 night-sky growth as the chunks above; their targets are the exact minima.
const routeBudgets = [
  // PR #964 measured 92348 B gzip, 83595 B brotli.
  {
    // PR #1000 measured 92167 B gzip, 83503 B brotli.
    name: "video selective runtime",
    files: ["bootstrap-runtime.js", "bootstrap-feature-engines.js", "bootstrap-feature-video.js"],
    // raw bumped 160_000 -> 164_000 for 28-video-sync-fallback.ts folded into
    // the engines surface. Bumped again 164_000 -> 167_000 (gzip 46_000 ->
    // 48_000) for the canvas2d paint loop folded into the engines surface.
    // Bumped raw 167_000 -> 169_000 (brotli 42_000 -> 43_000) for the canvas2d
    // interaction loop (_bridgeCanvasBoardEvents); gzip headroom unchanged.
    // Bumped raw 169_000 -> 171_000 (gzip 48_000 -> 49_000) for the canvas2d
    // marquee + keyboard-nav loop (shift-drag marquee, arrow-key nav, Escape).
    // Bumped brotli 43_000 -> 43_100 for the video resilience additions above.
    // Bumped raw 171_000 -> 175_000, gzip 49_000 -> 50_000, brotli 43_100 -> 44_100
    // for the DOM label overlay (26b2-canvas-board-labels.ts). Measured:
    // 173_758 / 49_610 / 43_879, plus sub-1% rounding headroom.
    // Bumped raw 175_000 -> 178_000, gzip 50_000 -> 51_000, brotli 44_100 -> 45_000
    // for the M1 slice-4 WebGPU backend routing folded into the engines surface
    // (_startCanvasSurfaceWebGPURAF + probe/fallback/dispose). Measured:
    // 176_297 / 50_309 / 44_525, plus sub-1% rounding headroom.
    //
    // Bumped raw 178_000 -> 179_000: S4 GLB-point authored-profile — bootstrap-
    // runtime.js carries the SHADER_LIB_FIELDS extension for "materials"
    // collection. Measured: 178_189 / 50_768 / 44_938, plus rounding headroom.
    // Bumped raw 179_000 -> 183_000, gzip 51_000 -> 52_200, brotli 45_000 ->
    // 46_200 for the CanvasBoard WebGPU HTML overlay helper folded into the
    // engines surface. Measured: 181_639 / 51_556 / 45_591, plus rounding
    // headroom.
    // Bumped raw 183_000 -> 190_000, gzip 52_200 -> 54_000, brotli 46_200 ->
    // 47_500: bootstrap-runtime.js now carries the declarative interaction
    // primitives 06-declarative-actions.js + 07-declarative-regions.js
    // (data-gosx-action / -submit-on / -set / -region). Measured 187_357 /
    // 53_135 / 46_874, plus sub-1% rounding headroom.
    // Bumped raw 190_000 -> 191_000, brotli 47_500 -> 47_800 for the
    // engines-prefix window.__gosx_runtime_api bridge (see the
    // bootstrap-feature-engines.js budget note above). gzip headroom
    // unchanged. Measured: 190_224 / 53_972 / 47_629, plus rounding headroom.
    // Bumped gzip 54_000 -> 54_200 for CSRF token attachment in
    // 06-declarative-actions.js's actionFetch (gosxCSRFToken() reads
    // <meta name="csrf-token">, attaches X-CSRF-Token on POST/PUT/PATCH/
    // DELETE — see session.Manager.Protect). Measured: 190_508 / 54_077 /
    // 47_753, plus rounding headroom.
    // Bumped raw 191_000 -> 198_000, gzip 54_200 -> 56_500, brotli 47_800 ->
    // 50_000: video-player-primitives folded into the engines surface,
    // merged with the runtime_api bridge + CSRF lines above. Measured:
    // 196_744 / 55_790 / 49_259, plus sub-1% rounding headroom.
    // Bumped raw 198_000 -> 211_000, gzip 56_500 -> 60_000, brotli 50_000 ->
    // 50_500 for the generic runtime-surface lifecycle registry carried by
    // bootstrap-runtime.js. The current measured total is 205_984 / 58_060 /
    // 51_177, plus rounding headroom.
    // Bumped raw 211_000 -> 213_000 for the same core request transport
    // bridge carried by bootstrap-runtime.js. Bumped raw 213_000 -> 217_000,
    // gzip 60_000 -> 62_000, brotli 53_000 -> 54_000 for the shared runtime
    // DOM replacement lifecycle. Bumped raw 217_000 -> 220_000 for core
    // keyed block reconciliation. Measured: 218_167 / 60_989 / 53_819.
    // Bumped raw 220_000 -> 222_000, gzip 62_000 -> 62_500, brotli 54_000 ->
    // 55_000 for the scoped core transport requester. Measured: 220_917 /
    // 61_731 / 54_387.
    // Bumped raw 222_000 -> 224_000 for the scoped DOM/event bridge. Measured:
    // 222_651 / 62_155 / 54_767.
    // Bumped brotli 55_000 -> 56_000 for the public telemetry namespace.
    // Measured: 223_746 / 62_421 / 55_004.
    // Bumped raw to 228_000 for the shared surface failure reporting policy.
    // Bumped raw to 231_000 for the scoped surface scheduler. Measured:
    // 228_459 / 62_938 / 55_459.
    // Bumped brotli 56_000 -> 57_000 for the shared failure-reporting policy.
    // Current measured total: 230_499 / 63_929 / 56_312.
    // Bumped raw 231_000 -> 234_000 and gzip 64_000 -> 65_000 for the
    // fragment-aware stream lifecycle shared by runtime and engines routes.
    // Measured: 231_831 / 64_376 / 56_521.
    // Combined v0.31.6 selective route: 248_331 / 68_808 / 60_591.
    // Bumped raw 250_000 -> 253_000 for declarative motion text splitting.
    // Measured 251_895; gzip and brotli ceilings unchanged and still fit.
    // document-env carries the motion subsystem, so every surface that
    // includes it picks up the same addition.
    // Bumped raw 253_000 -> 263_000, gzip 70_000 -> 73_500, and brotli 62_000
    // -> 64_500 for the video parity additions carried by the engines feature
    // chunk. Measured: 260_846 / 72_330 / 63_636.
    //
    // RATCHETED DOWN, raw 263_000 -> 229_000, gzip 73_500 -> 65_500, brotli
    // 64_500 -> 57_800. bootstrap-runtime.js gave up the text-layout engine to
    // bootstrap-feature-textlayout.js, and a video route holds no text block.
    // Measured before 269_305 / 75_133 / 65_911; after 226_626 / 64_539 / 56_921.
    //
    // Merged with main's FINDING-001 fix: the motion reveal guard now compares
    // against a per-page-load token instead of a plain boolean
    // (GOSX_MOTION_LIFE_TOKEN), so a stale value from a different page life
    // can no longer suppress the reveal. Main measured this fix alone (against
    // a base without the text-layout split above) at 252_472 / 70_035 / 61_684
    // (gzip 70_000 -> 70_100). Ceiling re-set from measurement of the merged
    // route.
    // Final observable-telemetry measurement: 229_436 / 65_617 / 57_847.
    // Main's declarative submit-action handling is shared by the selective
    // runtime; record the combined post-merge measurement.
    //
    // v0.38.0: bumped raw 231_974 -> 232_101, gzip 66_291 -> 66_330 for the
    // island-VM core shared namespace init guard carried by
    // bootstrap-runtime.js. Brotli headroom unchanged. Exact measurement:
    // 232_101 / 66_330 / 58_408.
    //
    // Bumped raw 251_469 -> 251_555, gzip 70_815 -> 70_828, brotli 62_277 ->
    // 62_334 for the O-series propagation merge (Stack 04's dual navigation
    // dispatch/guard folded in with Stack 05's mailbox work). Measured:
    // 251_555 / 70_828 / 62_334.
    //
    // Bumped raw 251_555 -> 251_800, gzip 70_850 -> 71_000, brotli 62_334 ->
    // 62_500: bootstrap-runtime.js now memoizes the manifest parse, publishes
    // it as window.__gosx_manifest, and honors the opt-in data-gosx-release
    // text drop. Measured: 251_676 / 70_934 / 62_385, plus rounding headroom.
    // Bumped raw 251_800 -> 254_500, gzip 71_000 -> 72_200, brotli 62_500 ->
    // 63_500 for live-bound regions (gosx#217): declarative
    // data-gosx-live-* text binding in navigation.ts (bootstrap-runtime.js),
    // plus periodic polling, ETag conditional requests, and scroll
    // preservation added to the existing data-gosx-region fragment-swap
    // primitive in regions.ts (bootstrap-feature-engines.js). Measured:
    // 253_960 / 71_709 / 63_054, plus rounding headroom.
    // Bumped raw 254_500 -> 255_000 for the same strict-CSP runtime script
    // metadata and nonce propagation. Measured: 254_644 / 72_004 / 63_239.
    // v0.52.0 disclosure authority is part of bootstrap-runtime.js. Measured
    // selective total: 257_866 / 72_950 / 64_082, plus narrow headroom.
    // Bumped raw 259_000 -> 260_000 for event-mode live binds, region
    // append/prepend, and hub reconnect backoff (gosx#217 extension).
    // Measured selective total: 259_682 / 73_492 / 64_547, plus narrow
    // headroom on gzip/brotli too (both were within single-digit percent of
    // their prior caps already).
    // The complete motion fix measures 300,712 / 86,428 / 75,806 on this route.
    // Reviewed hard-limit headroom is 2,003 / 1,142 / 1,054 bytes.
    // CSS compilation (cssCompiled bindings skipped when scroll timelines are
    // supported) adds about 840 raw bytes to the shared motion core.
    // M0 manifest-driven feature loader, probe API and inert edit/boot seams
    // (owner-approved one-time core cost, 2026-10-08). Bumped raw 288_689 ->
    // 289_289 and brotli 73_139 -> 73_439: the measured growth rounded up to
    // the next 100 bytes (see the PR table). Gzip fits its existing cap. The
    // rounding leaves room for the one engines-chunk hook M2 adds, so no later
    // milestone needs a second raise.
    // Native ESM interop adds 639 raw / 199 gzip / 177 Brotli bytes to the
    // engines chunk for normalized HTTP(S) imports, shared loads, and retry
    // after rejection. Move only the raw and Brotli reviewed targets by the
    // measured delta (289_289 + 639 = 289_928; 73_439 + 177 = 73_616). Retain
    // the 5% allowance, existing gzip target, and all other route budgets.
    // Document liveness + engine mount guards add 1,155 raw / 327 gzip /
    // 355 Brotli bytes. Preserve both independently measured additions.
    // Dormant gamepad input adds the same 524 raw bytes to this route.
    // Measured 305,783 raw. Move only the breached raw target to its minimum
    // passing value; compressed targets and the governed allowance stay fixed.
    // The engine worker thread hook adds 246 raw bytes to the engines chunk
    // (measured 308,317 raw, 78,760 Brotli); only the exhausted raw and Brotli minimums move.
    // The signal batch changes add 2,779 raw / 829 gzip / 579 Brotli bytes to this route (the lazily
    // decoded store, the batch method, the export publication and the direct batch send); only
    // exhausted minimums move.
    // The merge of main at 0e48b8acd5 (planar-mirror change and call mailboxes) measures 311,321 raw, 88,207 gzip and 79,462 Brotli bytes on this route;
    // only the raw, gzip and Brotli minimums move, to the smallest values that clear them.
    // 9 November 2026 (PR #834 Scene3D chunk loading, merged with main: the bounded Scene3D chunk wait and feature issue report in the runtime core, the gated-chunk failure report, the terrain/crowd fallback removal, and the WebGPU device-loss re-probe wait): measured video selective runtime raw 316704; only this exhausted target moves (300794 -> 301622), allowance unchanged.
    // 6 December 2026 (iff-2112 port branch merged with main 9b0ac93 (#995, #997, #998)): measured video selective runtime raw 316557 against hard limit 316210; only this exhausted target rises by the measured 347 bytes (301152 -> 301499), allowance unchanged.
    raw: 301499, // v0.62+ capabilities exact minimum; allowance unchanged.

    // 4 December 2026 (lit 2D runtime mount: engine.LitSurface dispatch and the lit2d chunk registration): measured video selective runtime.gz gzip 92129 against hard limit 92115; only this exhausted target rises by the measured 14 bytes (87728 -> 87742), allowance unchanged.
    gzip: 87950, // v0.62+ capabilities exact minimum; allowance unchanged.
    // 3 December 2026 (The Scene3D viewport gate (deferUntil: visible) adds an IntersectionObserver path to the deferred-engine mounter; limits rise by the measured bytes.): measured video selective runtime brotli 83266 against hard limit 83235; only this exhausted target rises by the measured 31 bytes (79271 -> 79302), allowance unchanged.
    // 4 December 2026 (pixel surface fit: whole-number scale with a fractional fallback and crisp-only pixelated rendering in the engine mount): measured video selective runtime brotli 83306 against hard limit 83268; only this exhausted target rises by the measured 38 bytes (79302 -> 79340), allowance unchanged.
    // 4 December 2026 (lit 2D runtime mount: engine.LitSurface dispatch and the lit2d chunk registration): measured video selective runtime.br brotli 83388 against hard limit 83307; only this exhausted target rises by the measured 81 bytes (79340 -> 79421), allowance unchanged.
    brotli: 79614, // v0.62+ capabilities exact minimum; allowance unchanged.
    maxMonolithFraction: 0.25,
  },
  // Scene3D had no route budget until now, so the four-chunk Scene3D surface
  // could grow without any gate: only the per-chunk budgets applied, and moving
  // bytes between chunks hid inside them. 16b-scene-compute.js shipped twice for
  // several releases for exactly that reason.
  //
  // Both Scene3D routes below take the worst case, a scene that ships a Label,
  // so they also cover the text-layout chunk. Neither route can meet the 25%
  // monolith fraction the video route holds — Scene3D IS most of the monolith —
  // so maxMonolithFraction stays unset for them.
  // Volume transmission adds 8052 raw / 2713 gzip / 1689 Brotli bytes for scene capture, mip filtering and volume controls. Targets move only by this measured delta.
  // Integrated renderer changes: raw 1368000 -> 1376100 (measured 1441615); gzip 378700 -> 380900 (measured 397252); brotli 315900 -> 317500 (measured 333305). Existing allowances stay fixed.
  // Integrated renderer changes: raw 1376100 -> 1376200 (measured 1441640). Existing allowances stay fixed.
  // Integrated renderer changes: raw 1376200 -> 1380000 (measured 1445470); gzip 380900 -> 382100 (measured 398454); brotli 317500 -> 318400 (measured 334262). Existing allowances stay fixed.
  // Integrated renderer changes: brotli 318400 -> 318500 (measured 334336). Existing allowances stay fixed.
  // Integrated performance governor and retained geometry: raw 1380000 -> 1380600 (measured 1446100); gzip 382100 -> 382400 (measured 398697); brotli 318500 -> 318700 (measured 334615). Existing allowances stay fixed.
  // 2026-12-03 shared Selena post passes: measured raw 1448994, gzip 423668, brotli 365168 bytes.
  // Only exhausted targets move to their exact minima; allowance policy is unchanged.
  // 2026-12-03 shared Selena post passes: measured raw 1449127, gzip 423724, brotli 365297 bytes.
  // Only exhausted targets move to their exact minima; allowance policy is unchanged.
  // PR #964 measured 1478111 B raw, 432673 B gzip, 372933 B brotli.
  {
    // PR #975 measured 1470004 B raw, 430447 B gzip, 371201 B brotli.
    // PR #1001 measured 1465158 B raw, 429113 B gzip, 370054 B brotli.
    // PR #1000 measured 1463347 B raw, 428431 B gzip, 369478 B brotli.
    // Merge with main preserves sampler wrapping and signed normal-map scales: raw 1382600 -> 1383300 (measured 1448801); gzip 382900 -> 383300 (measured 399615); brotli 319200 -> 319600 (measured 335476). Governed allowances stay fixed.

    // Normal-map tiling merged with main measures 1_369_019 / 372_787 / 313_785 bytes.
    // Raise only exceeded targets in 100-byte steps; governed allowances stay fixed.
    // Sampler wrap preservation and signed/zero normal scales measure 1,369,776 / 373,152 / 314,130 raw/gzip/brotli bytes.
  // Raise only exceeded targets in 100-byte steps; governed allowances stay fixed.
  // 31 October 2026 (spectral ocean renderer, supersedes #737): measured raw 1,523,737 / gzip 422,500 / brotli 364,276 bytes; only the exhausted targets move, to their exact minima under the unchanged allowance. This is the spectral ocean renderer's plumbing in the shared Scene3D chunks, not the lazy ocean chunk: the scene normalizer, the lazy-chunk hooks, the graph hand-offs in the ocean passes and the vessel sampler.
  // 9 November 2026 (lazy post-effect chunks: TAA with the WebGL2 motion vectors, depth of field and auto exposure leave the renderer chunks and the monolith for the per-backend postfx chunks): measured raw 1568014 / gzip 438603 / brotli 377314; lock in the saving, targets drop to their exact minima (raw 1528784 -> 1502478, gzip 428851 -> 422219, brotli 366501 -> 360930), allowances unchanged.
  name: "Scene3D Chromium route (WebGPU, with labels)",
    files: [
      "bootstrap-runtime.js",
      "bootstrap-feature-engines.js",
      "bootstrap-feature-scene3d.js",
      "bootstrap-feature-scene3d-webgpu.js",
      "bootstrap-feature-textlayout.js",
      "bootstrap-feature-scene3d-overlay-dom.js",
    ],
    // Measured before the 16b dedup 1_361_263 / 359_975 / 301_450; after
    // 1_333_156 / 352_523 / 296_171.
    //
    // RATCHETED DOWN, raw 1_340_000 -> 1_196_000, gzip 354_500 -> 315_000,
    // brotli 298_000 -> 266_000. This route no longer carries
    // bootstrap-feature-scene3d-webgl.js: a WebGPU-capable browser used to
    // download both GPU backends and draw with one of them. It fetches the
    // WebGL chunk only after a WebGPU device loss, which the separate
    // device-loss route below gates.
    //
    // Measured before 1_341_708 / 355_135 / 298_285; after 1_190_407 /
    // 313_306 / 264_482, a saving of 151_301 raw / 41_829 gzip / 33_803 brotli.
    // Both figures come from the same bootstrap-src snapshot, so the concurrent
    // WebGPU light-fidelity work sits in both columns and cannot flatter the
    // delta. For scale: three.js core is roughly 170 KB gzip, and this route is
    // now 313 KB gzip for a full Scene3D page with labels, down from 355 KB.
    //
    // Bumped raw 1_196_000 -> 1_210_000, gzip 315_000 -> 319_000, brotli
    // 266_000 -> 269_500 for the WebGPU advanced-feature work. Measured before
    // 1_190_407 / 313_306 / 264_482; after 1_203_998 / 317_570 / 268_003, so
    // raw +13_591, gzip +4_264, brotli +3_521.
    //
    // Stated plainly: this route grew by 4.3 KB gzip, from 313 KB to 318 KB.
    // three.js core is roughly 170 KB gzip for a comparable app. The bytes buy
    // render-bundle replay, which removes most per-frame draw encoding on a
    // redrawing mesh scene, real per-pass GPU timings, half-precision bloom and
    // FXAA, and a cull kernel that no longer drops a scaled-up instance. A
    // frame-time win is worth 4 KB on a route that already carries a renderer.
    //
    // Ratcheted down raw 1_210_000 -> 1_163_000, gzip 319_000 -> 308_000,
    // brotli 269_500 -> 261_000. Two cuts, both in the base scene3d chunk:
    // the duplicate copy of 10-runtime-scene-utils.ts this route already had
    // inside bootstrap-runtime.js, and the dev-only strict SceneIR validator.
    // Measured before 1_206_251 / 318_235 / 268_477; after 1_158_990 /
    // 306_310 / 259_184. That is -47_261 raw / -11_925 gzip / -9_293 brotli.
    //
    // Bumped raw 1_163_000 -> 1_165_000, gzip 308_000 -> 310_500, brotli
    // 261_000 -> 263_000, for the same reason as bootstrap.js above: two feature
    // sets in one route when the audit branch merged main. Measured after the
    // merge: 1_163_921 raw, 308_635 gzip.
    //
    // Bumped raw 1_165_000 -> 1_166_500 for the Points and Sprite ray pick in
    // 17-scene-input.ts, which this route carries inside the base scene3d chunk.
    // Measured after the change: 1_165_611 raw, 309_298 gzip, 261_293 brotli. Both
    // compressed figures are still INSIDE their ceilings, so neither moves.
    //
    // RATCHETED DOWN, raw 1_166_500 -> 1_097_000, gzip 310_500 -> 290_000,
    // brotli 263_000 -> 245_500 for the per-feature split of the base scene3d
    // chunk. The legacy vertex-colour renderer, the texture-unit table and the
    // Radiance HDR decoder followed the WebGL renderer, which this route never
    // loads. The particle systems and the quantized decoder became gated
    // chunks, which a scene with labels and meshes does not reach.
    //
    // Measured before 1_168_987 / 310_195 / 262_091; after 1_095_473 / 289_240
    // / 244_821. That is -73_514 raw, -20_955 gzip and -17_270 brotli, and both
    // figures come from the same bootstrap-src snapshot. Stated plainly: a full
    // Scene3D page with labels is now 282 KB gzip, down from 303 KB.
    //
    // Merged with main's render-truth telemetry and per-object WebGPU
    // pipeline validation (see the bootstrap-feature-scene3d.js and
    // bootstrap-feature-scene3d-webgpu.js budgets above; this route carries
    // both). Ceiling re-set from measurement of the merged route:
    // 1_108_083 / 293_291 / 248_309.
    // Final hydration/lifecycle/telemetry measurement:
    // 1_122_619 / 297_774 / 252_038.
    // Final integrated measurement: 1_149_871 / 305_600 / 258_349.
    // FINAL-FIX-19 exact measurement: 1_150_801 / 305_824 / 258_630.
    // WebGPU point-billboard viewport guards add 138 raw bytes while
    // compressed output remains inside the existing ceilings.
    // HTML texture surfaces: exact measured route totals.
    // Upload settlement and the split-renderer notification bridge add only
    // a small cost while preventing invisible DOM fallback after a decode or
    // GPU upload failure. DOM-region tracking brings the combined exact route
    // totals to 1_168_987 / 311_462 / 263_322. Merging current main's
    // retained-geometry and quality-ladder work with declarative status
    // bindings, plus main's declarative submit-action fix, brings the exact
    // route total to:
    // 16a memoization rides in through the WebGPU chunk. Exact merged
    // route measurement: 1_176_526 / 313_698 / 264_905.
    // Scene3D first-content reveal exact measurement: 1_177_310 / 313_875 / 265_101.
    // v0.38.0: bumped raw 1_177_310 -> 1_177_437, gzip 313_875 -> 313_914 for
    // the island-VM core shared namespace init guard carried by
    // bootstrap-runtime.js. Brotli headroom unchanged. Exact measurement:
    // 1_177_437 / 313_914 / 265_097.
    //
    // Bumped raw 1_210_036 -> 1_210_050 for the O-series propagation merge.
    // gzip and brotli headroom widened. Measured: 1_210_050 / 321_836 /
    // 271_743.
    //
    // Bumped raw 1_214_379 -> 1_214_387 for the bootstrap-src TypeScript
    // migration. The cause is the same identifier-mangling shift recorded on
    // the bootstrap.js budget above.
    //
    // Bumped raw 1_214_387 -> 1_216_500, gzip 322_997 -> 323_700, brotli
    // 272_806 -> 273_500 for the split-GLB point overlay merge and quantized
    // _POINT_SIZE decode in the gltf surface, plus the memoized manifest
    // parse in bootstrap-runtime.js. Measured: 1_215_328 raw.
    //
    // Bumped raw 1_216_500 -> 1_218_500, gzip 323_700 -> 324_300, brotli
    // 273_500 -> 274_100 for the WebGL loss-recovery watchdog in the scene
    // mount. Measured: 1_217_388 / 323_925 / 273_646.
    // Bumped raw 1_218_500 -> 1_221_000, gzip 324_300 -> 325_200, brotli
    // 274_100 -> 274_900 for live-bound regions (gosx#217) carried by
    // bootstrap-runtime.js and bootstrap-feature-engines.js. Measured:
    // 1_219_707 / 324_730 / 274_303, plus rounding headroom.
    // Bumped for the restored client fixes. Measured: 1_221_816 / 325_234 / 274_642.
    // v0.55.0 route audit: 1_245_867 / 333_157 / 281_573. The previous
    // baseline accidentally described a dual-backend-era payload; use rounded
    // current-route baselines and let the shared policy govern future growth.
    // GPU-driven instancing config carries the mode through scene state and
    // both mount paths, after the instanced cache-owner fix. Measured:
    // 1_305_322 / 351_407 / 296_071. Gzip target 335_000 -> 335_100 is the
    // smallest 100-byte step that clears the hard limit.
    // Imported glTF material factors add 973 gzip and 526 brotli bytes to
    // this route. The merged route now measures 1_313_202 raw.
    // Full-frame GPU timing adds 256 gzip bytes and 384 Brotli bytes after
    // the G01 cache merge; HDR presentation adds 128 gzip bytes. The opt-in
    // sky route measures 353_377 gzip / 297_877 Brotli bytes. Keep both the
    // material and latest-main additions within the shared route budget.
    // The GPU-driven renderer seam adds culling, shadow, occlusion and telemetry.
    // Measured: 1_314_987 / 355_012 / 298_857. Targets raw 1_251_000 ->
    // 1_252_500, gzip 338_200 -> 338_700 and brotli 284_500 -> 284_700, the
    // smallest 100-byte steps that clear the hard limits.
    // Declarative copy controls increase this route by 1,276 raw, 406 gzip,
    // and 255 Brotli bytes. The merged route measures 1_316_263 / 355_418 /
    // 299_112. Raise raw to 1_254_000, gzip to 339_100, and Brotli to 284_900.
    // Responsive fill sizing measures this route at 1_316_603 raw and 355_507
    // gzip. Raise gzip by the smallest 100-byte step needed; raw and Brotli
    // remain within the existing main budgets.
    // The complete motion fix measures 1,355,038 / 367,463 / 309,371 on this
    // route. Raising gzip's target by 100 bytes leaves 1,247 / 1,121 / 1,219
    // bytes of hard-limit headroom for raw, gzip, and Brotli.
    // Curve signals and camera rails add the piecewise curve evaluator to the
    // shared motion core. The route now measures 1_356_360 / 368_049 / 309_771,
    // +1_322 raw / +586 gzip / +400 Brotli. Raise raw to 1_292_000; gzip and
    // Brotli remain within their existing targets.
    // CSS compilation (cssCompiled bindings skipped when scroll timelines are
    // supported) adds about 840 raw bytes to the shared motion core.
    // Scene3D node focus proxies and perspective HTML add about 7.7 KB raw to Scene3D routes; targets raised to the measured size plus about 150 bytes of headroom.
    // The focus layer is created lazily and its helpers avoid implicit-any parameters (arguments[n]); targets re-raised to the measured size plus about 150 bytes of headroom.
    // The physical daylight sky (shared GLSL/WGSL scattering and its params) adds measured bytes; targets rise by the smallest 100-byte steps that clear them.
    // The physical sky measures 1_369_726 / 372_535 / 313_438; targets rise by the
    // smallest 100-byte steps that clear the hard limits.
    // Environment.Ocean (the two ocean passes and the shared packing) measures
    // 1_384_507 / 378_461 / 317_677; targets rise by the smallest 100-byte steps.
    // Mip-chain bloom and RenderBeforeModels on top of the ocean: targets rise by the smallest 100-byte steps that clear the measured sizes.
    // Merged runtime navigation adds 63 raw bytes; retain the existing measured allowance.
    // Detail resource reuse and retirement adds 1,086 raw, 314 gzip and 280
    // Brotli bytes to this route. Keep the shared allowances unchanged.
    // The same two-backend retry adds 74 gzip bytes to this route after the
    // cache-hit lookup reduction; retain the 16,384 B cap.
    // Camera easing adds 1,534 raw / 566 gzip / 441 Brotli bytes to this route; only exhausted minimums move;
    // allowances remain unchanged. The camera and motion-frame review fixes add 127 raw / 12 gzip / 80 Brotli bytes
    // to this route; only exhausted minimums move.
    // Ending a camera move on ControlZoom navigation and marking a hydration that threw as failed
    // change this route by +310 raw / +75 gzip / +142 Brotli bytes; only exhausted minimums move.
    // The signal batch changes add 2,779 raw / 829 gzip / 579 Brotli bytes to this route (the lazily
    // decoded store, the batch method, the export publication and the direct batch send); only
    // exhausted minimums move.
    // 2026-10-28: explicit planar-mirror participation changes this route by +671 raw / +147 gzip / +194 Brotli bytes;
    // only exhausted minimums move.
    // The merge with main's planar-mirror change measures 1,520,852 raw, 421,691 gzip and 363,405 Brotli bytes on this route;
    // The merge of main's planar-mirror change with the call mailboxes measures 1,518,296 raw, 420,933 gzip and 362,880 Brotli bytes on this route;
    // only the raw, gzip and Brotli minimums move, to the smallest values that clear them.
    // The merge of main at 0e48b8acd5 (planar-mirror change and call mailboxes) measures 1,521,077 raw, 421,753 gzip and 363,528 Brotli bytes on this route;
    // only the raw, gzip and Brotli minimums move, to the smallest values that clear them.
    // 8 November 2026: the game frame owner measures 1,532,469 raw, 425,922 gzip and 367,031 Brotli bytes on this route;
    // only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 9 November 2026 (merge train 2: the audio mixer, PR 799, merged after PR 793 on main): measures 1,537,064 raw,
    // 427,458 gzip and 368,337 Brotli bytes on this route; both PRs moved these targets, so each is set to its exact minimum.
    // 2026-11-09 Selena scene lighting: Scene3D Chromium route (WebGPU, with labels) includes the larger WebGL/WebGPU chunks (on-demand lighting loader and Selena lighting bindings); raw measures 1538180 bytes; only this exhausted target moves (1471528 -> 1472644), allowance unchanged.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured Scene3D Chromium route (WebGPU, with labels) raw 1577110; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 9 November 2026 (unshadowed PBR fragment for frames without a shadow slot): measured Scene3D Chromium route (WebGPU, with labels) raw 1577510, gzip 440048 and brotli 378718; only the exhausted targets move (raw 1511574 -> 1511974, gzip 423532 -> 423664, brotli 362303 -> 362334) under the unchanged allowance.
    // 2026-11-09 Selena surface materials and shared multiscatter BRDF: Scene3D Chromium route (WebGPU, with labels) raw measures 1546044 bytes; only this exhausted target moves (1472644 -> 1480508), allowance unchanged.
    // train 5 (#806 Selena surface outputs and multiscatter BRDF, merged onto train 4): measured Scene3D Chromium route (WebGPU, with labels) raw 1585412; only this exhausted target moves (1511974 -> 1519876), allowance unchanged.
    // train 5 (#822 Selena data textures): measured Scene3D Chromium route (WebGPU, with labels) raw 1586485; only this exhausted target moves (1519876 -> 1520949), allowance unchanged.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured Scene3D Chromium route (WebGPU, with labels) raw 1589399; only this exhausted target moves (1520949 -> 1523863), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured Scene3D Chromium route (WebGPU, with labels) raw 1591048; only this exhausted target moves (1523863 -> 1525512), allowance unchanged.
    // 2026-11-09 shader warm-up and text atlases (base shims for their opt-in chunks, renderer hooks, WebGPU Selena indexed-draw fix): Scene3D Chromium route (WebGPU, with labels) raw measures 1578780 bytes; only this exhausted target moves (1511974 -> 1513244), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured Scene3D Chromium route (WebGPU, with labels) raw 1592287; only this exhausted target moves (1525512 -> 1526751), allowance unchanged.
    // 9 November 2026 (Environment.Crowds): the crowd chunk loader and environment pass-through in the Scene3D base chunk, one draw and one dispose statement per renderer chunk, and the crowd frame dispatch in the bridge: raw measures 1539100 bytes; only this exhausted target moves (1472644 -> 1473564), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured Scene3D Chromium route (WebGPU, with labels) raw 1593179; only this exhausted target moves (1526751 -> 1527643), allowance unchanged.
    // train 5 (#797 gosx export static bundle telemetry check): measured Scene3D Chromium route (WebGPU, with labels) raw 1593414; only this exhausted target moves (1527643 -> 1527878), allowance unchanged.
    // train 5 (#809 projected decals and motion blur, on #802's newer renderer code): measured Scene3D Chromium route (WebGPU, with labels) raw 1594320; only this exhausted target moves (1527878 -> 1528784), allowance unchanged.
    // 9 November 2026 (PR #834 Scene3D chunk loading, merged with main: the bounded Scene3D chunk wait and feature issue report in the runtime core, the gated-chunk failure report, the terrain/crowd fallback removal, and the WebGPU device-loss re-probe wait): measured Scene3D Chromium route (WebGPU, with labels) raw 1569513; only this exhausted target moves (1502478 -> 1503977), allowance unchanged.
    // 10 November 2026 (Scene3D frame scans, merged with v0.60.0 main: the kept water-source scan result, the focus proxies' interactive-object list, crowd partition reuse with its touch contract, and the crowd's frustum culls in their own submit): measured Scene3D Chromium route (WebGPU, with labels) raw 1571644; only this exhausted target moves (1503977 -> 1506108), allowance unchanged.
    // 20 November 2026 (gear on joints and per-model material values for athletes, owner-approved 19 Nov 2026): measured Scene3D Chromium route (WebGPU, with labels) raw 1579320; the target rises by exactly the measured overage (1511456 -> 1513784), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract closure-free WebGPU helpers): measured Scene3D Chromium route (WebGPU, with labels) raw 1579330; only this exhausted target moves (1513784 -> 1513794), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu water helpers into dedicated module): measured Scene3D Chromium route (WebGPU, with labels) raw 1579417; only this exhausted target moves (1513794 -> 1513881), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU frame and pass timing): measured Scene3D Chromium route (WebGPU, with labels) raw 1581810; only this exhausted target moves (1513881 -> 1516274), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU mesh, skinning, and morph helpers): measured Scene3D Chromium route (WebGPU, with labels) raw 1585190; only this exhausted target moves (1516274 -> 1519654), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu uniform and bind group helpers): measured Scene3D Chromium route (WebGPU, with labels) raw 1592190; only this exhausted target moves (1519654 -> 1526654), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU target and pipeline helpers): measured Scene3D Chromium route (WebGPU, with labels) raw 1593828; only this exhausted target moves (1526654 -> 1528292), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 6b: the PBR, colour, surface, line and points pipeline getters leave the renderer closure on the pipeline state object): measured Scene3D Chromium route (WebGPU, with labels) raw 1597965; only this exhausted target moves (1528292 -> 1532429), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 7: Selena render, compute and post pipelines and bind groups leave the renderer closure with an explicit Selena state object): measured Scene3D Chromium route (WebGPU, with labels) raw 1598922; only this exhausted target moves (1532429 -> 1533386), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 8: water uniforms, bind groups, system lifecycle and quality profile leave the renderer closure with an explicit water state object): measured Scene3D Chromium route (WebGPU, with labels) raw 1603352; only this exhausted target moves (1533386 -> 1537816), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 9: water Selena draw builders and the pool and surface draw passes leave the renderer closure on the water state object): measured Scene3D Chromium route (WebGPU, with labels) raw 1604816; only this exhausted target moves (1537816 -> 1539280), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 10: the water caustics, object texture and shadow passes and updateWaterSystems leave the renderer closure on the water state object): measured Scene3D Chromium route (WebGPU, with labels) raw 1605917; only this exhausted target moves (1539280 -> 1540381), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 11: shadow passes, the PBR draw pass, instanced culling and the instanced draw passes leave the renderer closure with an explicit draw state object): measured Scene3D Chromium route (WebGPU, with labels) raw 1608947; only this exhausted target moves (1540381 -> 1543411), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 12: lines, surfaces, points, compute particles, board labels and the picker leave the renderer closure on the draw state object): measured Scene3D Chromium route (WebGPU, with labels) raw 1612405; only this exhausted target moves (1543411 -> 1546869), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 13: telemetry attributes, frame statistics, error scopes and canvas configuration leave the renderer closure with an explicit telemetry state object): measured Scene3D Chromium route (WebGPU, with labels) raw 1617984; only this exhausted target moves (1546869 -> 1552448), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14a: the closure's remaining helpers, lifecycle and post-processing toggles leave the renderer closure on the state objects): measured Scene3D Chromium route (WebGPU, with labels) raw 1620559; only this exhausted target moves (1552448 -> 1555023), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14b: render, dispose, diagnostics and the device handle leave the renderer closure on the root state object): measured Scene3D Chromium route (WebGPU, with labels) raw 1624280; only this exhausted target moves (1555023 -> 1558744), allowance unchanged.
    // Wave C: Chromium WebGPU route exact minimum.
    // 3 December 2026 (shared script loader merged with the generated post shaders (#920)): measured Scene3D Chromium route (WebGPU, with labels) raw 1447662 against hard limit 1443243; only this exhausted target rises by the measured 4419 bytes (1377707 -> 1382126), allowance unchanged.
    // 3 December 2026 (The Scene3D viewport gate (deferUntil: visible) adds an IntersectionObserver path to the deferred-engine mounter; limits rise by the measured bytes.): measured Scene3D Chromium route (WebGPU, with labels) raw 1447769 against hard limit 1447662; only this exhausted target rises by the measured 107 bytes (1382126 -> 1382233), allowance unchanged.
    // 4 December 2026 (pixel surface fit: whole-number scale with a fractional fallback and crisp-only pixelated rendering in the engine mount): measured Scene3D Chromium route (WebGPU, with labels) raw 1447944 against hard limit 1447769; only this exhausted target rises by the measured 175 bytes (1382233 -> 1382408), allowance unchanged.
    // 4 December 2026 (lit 2D runtime mount: engine.LitSurface dispatch and the lit2d chunk registration): measured Scene3D Chromium route (WebGPU, with labels) raw 1448082 against hard limit 1447944; only this exhausted target rises by the measured 138 bytes (1382408 -> 1382546), allowance unchanged.
    // 6 December 2026 (WebGPU skinned-rig first-use staging (#973) merged with main): measured Scene3D Chromium route (WebGPU, with labels) raw 1448978 against hard limit 1448082; only this exhausted target rises by the measured 896 bytes (1382546 -> 1383442), allowance unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992) merged with main): measured Scene3D Chromium route (WebGPU, with labels) raw 1451238 against hard limit 1448978; only this exhausted target rises by the measured 2260 bytes (1383442 -> 1385702), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured Scene3D Chromium route (WebGPU, with labels) raw 1454000 against hard limit 1451238; only this exhausted target rises by the measured 2762 bytes (1385702 -> 1388464), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured Scene3D Chromium route (WebGPU, with labels) raw 1454045 against hard limit 1454000; only this exhausted target rises by the measured 45 bytes (1388464 -> 1388509), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured Scene3D Chromium route (WebGPU, with labels) raw 1456056 against hard limit 1454045; only this exhausted target rises by the measured 2011 bytes (1388509 -> 1390520), allowance unchanged.
    // 7 December 2026 (WebGPU startup and GPU pacing): measured raw 1458798 against 1456056; exact passing minimum.
    // NeDO deformables (lazy deformable chunk hooks in mount/webgpu): measured Scene3D Chromium route (WebGPU, with labels) raw 1461573 against hard limit 1458885; only this exhausted target rises by the measured 2688 bytes (1393349 -> 1396037), allowance unchanged.
    // Wave B WebGPU upgrades (S3D-13, S3D-44, S3D-47, S3D-50) and Wave A/C changes: raw 1412575 -> 1414260, exact passing minimum, allowance unchanged.
    raw: 1416811, // v0.62+ Wave 3 integrated AAA pipeline exact minimum
    // 2026-11-09 Selena scene lighting: Scene3D Chromium route (WebGPU, with labels) includes the larger WebGL/WebGPU chunks (on-demand lighting loader and Selena lighting bindings); gzip measures 427783 bytes; only this exhausted target moves (411074 -> 411399), allowance unchanged.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured Scene3D Chromium route (WebGPU, with labels) gzip 439916; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 2026-11-09 Selena surface materials and shared multiscatter BRDF: Scene3D Chromium route (WebGPU, with labels) gzip measures 430169 bytes; only this exhausted target moves (411399 -> 413785), allowance unchanged.
    // train 5 (#806 Selena surface outputs and multiscatter BRDF, merged onto train 4): measured Scene3D Chromium route (WebGPU, with labels) gzip 442489; only this exhausted target moves (423664 -> 426105), allowance unchanged.
    // train 5 (#822 Selena data textures): measured Scene3D Chromium route (WebGPU, with labels) gzip 442938; only this exhausted target moves (426105 -> 426554), allowance unchanged.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured Scene3D Chromium route (WebGPU, with labels) gzip 443729; only this exhausted target moves (426554 -> 427345), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured Scene3D Chromium route (WebGPU, with labels) gzip 444194; only this exhausted target moves (427345 -> 427810), allowance unchanged.
    // 2026-11-09 shader warm-up and text atlases (base shims for their opt-in chunks, renderer hooks, WebGPU Selena indexed-draw fix): Scene3D Chromium route (WebGPU, with labels) gzip measures 440483 bytes; only this exhausted target moves (423664 -> 424099), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured Scene3D Chromium route (WebGPU, with labels) gzip 444640; only this exhausted target moves (427810 -> 428256), allowance unchanged.
    // 9 November 2026 (Environment.Crowds): the crowd chunk loader and environment pass-through in the Scene3D base chunk, one draw and one dispose statement per renderer chunk, and the crowd frame dispatch in the bridge: gzip measures 428113 bytes; only this exhausted target moves (411399 -> 411729), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured Scene3D Chromium route (WebGPU, with labels) gzip 444799; only this exhausted target moves (428256 -> 428415), allowance unchanged.
    // train 5 (#797 gosx export static bundle telemetry check): measured Scene3D Chromium route (WebGPU, with labels) gzip 444888; only this exhausted target moves (428415 -> 428504), allowance unchanged.
    // train 5 (#809 projected decals and motion blur, on #802's newer renderer code): measured Scene3D Chromium route (WebGPU, with labels) gzip 445235; only this exhausted target moves (428504 -> 428851), allowance unchanged.
    // 9 November 2026 (PR #834 Scene3D chunk loading, merged with main: the bounded Scene3D chunk wait and feature issue report in the runtime core, the gated-chunk failure report, the terrain/crowd fallback removal, and the WebGPU device-loss re-probe wait): measured Scene3D Chromium route (WebGPU, with labels) gzip 439140; only this exhausted target moves (422219 -> 422756), allowance unchanged.
    // 10 November 2026 (Scene3D frame scans, merged with v0.60.0 main: the kept water-source scan result, the focus proxies' interactive-object list, crowd partition reuse with its touch contract, and the crowd's frustum culls in their own submit): measured Scene3D Chromium route (WebGPU, with labels) gzip 439908; only this exhausted target moves (422756 -> 423524), allowance unchanged.
    // 19 November 2026 (per-model morph weights for athletes, owner-approved 19 Nov 2026): measured Scene3D Chromium route (WebGPU, with labels) gzip 441563; the target rises by exactly the measured overage (424979 -> 425179), allowance unchanged.
    // 20 November 2026 (gear on joints and per-model material values for athletes, owner-approved 19 Nov 2026): measured Scene3D Chromium route (WebGPU, with labels) gzip 442567; the target rises by exactly the measured overage (425179 -> 426183), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract closure-free WebGPU helpers): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 443017; only this exhausted target moves (426183 -> 426633), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu water helpers into dedicated module): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 443281; only this exhausted target moves (426633 -> 426897), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU frame and pass timing): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 443797; only this exhausted target moves (426897 -> 427413), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU mesh, skinning, and morph helpers): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 444406; only this exhausted target moves (427413 -> 428022), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu uniform and bind group helpers): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 445284; only this exhausted target moves (428022 -> 428900), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU target and pipeline helpers): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 445427; only this exhausted target moves (428900 -> 429043), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 6b: the PBR, colour, surface, line and points pipeline getters leave the renderer closure on the pipeline state object): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 445944; only this exhausted target moves (429043 -> 429560), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 7: Selena render, compute and post pipelines and bind groups leave the renderer closure with an explicit Selena state object): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 446562; only this exhausted target moves (429560 -> 430178), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 8: water uniforms, bind groups, system lifecycle and quality profile leave the renderer closure with an explicit water state object): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 446916; only this exhausted target moves (430178 -> 430532), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 8: water uniforms, bind groups, system lifecycle and quality profile leave the renderer closure with an explicit water state object): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 446923; only this exhausted target moves (430532 -> 430539), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 9: water Selena draw builders and the pool and surface draw passes leave the renderer closure on the water state object): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 446991; only this exhausted target moves (430539 -> 430607), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 10: the water caustics, object texture and shadow passes and updateWaterSystems leave the renderer closure on the water state object): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 447251; only this exhausted target moves (430607 -> 430867), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 11: shadow passes, the PBR draw pass, instanced culling and the instanced draw passes leave the renderer closure with an explicit draw state object): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 447921; only this exhausted target moves (430867 -> 431537), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 13: telemetry attributes, frame statistics, error scopes and canvas configuration leave the renderer closure with an explicit telemetry state object): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 448406; only this exhausted target moves (431537 -> 432022), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14a: the closure's remaining helpers, lifecycle and post-processing toggles leave the renderer closure on the state objects): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 448781; only this exhausted target moves (432022 -> 432397), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14b: render, dispose, diagnostics and the device handle leave the renderer closure on the root state object): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 448851; only this exhausted target moves (432397 -> 432467), allowance unchanged.
    // Uchimura (GT) tone curve with the exact sRGB encode and a one-code dither on both renderers, measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route (WebGPU, with labels).gz gzip 448923; the target rises by exactly the measured overage (432467 -> 432539), allowance unchanged.
    // WebGPU frame counters (21 Nov 2026): the shadow-caster count survives the frame-stats reset, and each frame publishes the sample count and target format it drew with; measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route (WebGPU, with labels).gz gzip 449066; the target rises by exactly the measured overage (432539 -> 432682), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route (WebGPU, with labels).gz gzip 449675; the target rises by exactly the measured overage (432682 -> 433291), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route (WebGPU, with labels).gz gzip 449728; the target rises by exactly the measured overage (433293 -> 433344), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route (WebGPU, with labels).gz gzip 449800; the target rises by exactly the measured overage (433344 -> 433416), allowance unchanged.
    // Post effect parameter patch command (SCENE_CMD_SET_POST_EFFECT_PARAMS: the command, its validation and its counters), measured overage: measured Scene3D Chromium route (WebGPU, with labels).gz gzip 450259; the target rises by exactly the measured overage (433461 -> 433875), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route (WebGPU, with labels).gz gzip 450272 (a Selena URL texture on WebGPU gets the standard material texture sampler); the target rises by exactly the measured overage (433875 -> 433888), allowance unchanged.
    // Scene readiness report (FrameStats pending and failed resources, complete frames, the first-complete-frame event, and each renderer's texture readiness count), measured overage: measured Scene3D Chromium route (WebGPU, with labels).gz gzip 450770; the target rises by exactly the measured overage (433888 -> 434386), allowance unchanged.
    // Wave C: Chromium WebGPU route exact minimum (+1 B after 2026-11-30 ocean+clouds WGSL fix; measured 472565, allowance unchanged).
    // 3 December 2026 (shared script loader merged with the generated post shaders (#920)): measured Scene3D Chromium route (WebGPU, with labels) gzip 423334 against hard limit 421888; only this exhausted target rises by the measured 1446 bytes (405504 -> 406950), allowance unchanged.
    // 3 December 2026 (The Scene3D viewport gate (deferUntil: visible) adds an IntersectionObserver path to the deferred-engine mounter; limits rise by the measured bytes.): measured Scene3D Chromium route (WebGPU, with labels) gzip 423366 against hard limit 423334; only this exhausted target rises by the measured 32 bytes (406950 -> 406982), allowance unchanged.
    // 4 December 2026 (pixel surface fit: whole-number scale with a fractional fallback and crisp-only pixelated rendering in the engine mount): measured Scene3D Chromium route (WebGPU, with labels) gzip 423423 against hard limit 423366; only this exhausted target rises by the measured 57 bytes (406982 -> 407039), allowance unchanged.
    // 4 December 2026 (lit 2D runtime mount: engine.LitSurface dispatch and the lit2d chunk registration): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 423472 against hard limit 423423; only this exhausted target rises by the measured 49 bytes (407039 -> 407088), allowance unchanged.
    // 6 December 2026 (WebGPU skinned-rig first-use staging (#973) merged with main): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 423712 against hard limit 423472; only this exhausted target rises by the measured 240 bytes (407088 -> 407328), allowance unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992) merged with main): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 424262 against hard limit 423712; only this exhausted target rises by the measured 550 bytes (407328 -> 407878), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 425282 against hard limit 424262; only this exhausted target rises by the measured 1020 bytes (407878 -> 408898), allowance unchanged.
    // 6 December 2026 (Scene3D overlay helpers moved next to their callers): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 425291 against hard limit 425282; only this exhausted target rises by the measured 9 bytes (408898 -> 408907), allowance unchanged.
    // 6 December 2026 (Scene3D overlay helpers moved next to their callers): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 425302 against hard limit 425291; only this exhausted target rises by the measured 11 bytes (408907 -> 408918), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 425941 against hard limit 425302; only this exhausted target rises by the measured 639 bytes (408918 -> 409557), allowance unchanged.
    // 7 December 2026 (WebGPU startup, GPU pacing, review fixes): measured gzip 427100; exact passing minimum.
    // NeDO deformables (lazy deformable chunk hooks in mount/webgpu): measured Scene3D Chromium route (WebGPU, with labels).gz gzip 427561 against hard limit 427100; only this exhausted target rises by the measured 461 bytes (410716 -> 411177), allowance unchanged.
    // NeDO deformables native Selena/PBR pass, TAA velocity hook, and backface orientation: measured Scene3D Chromium route (WebGPU, with labels).gz gzip 427584 against hard limit 427566; only exhausted target rises (+18), allowance unchanged.
    // The deformable Selena owner change measures 427634 B gzip.
    // Wave 8 Scene3D overhaul (gpt-6-luna): exhausted gzip target moves 417384 -> 417765 (measured 434149), allowance unchanged.
    // Wave 9 next-gen rendering (gpt-6-luna): exhausted gzip target moves 417765 -> 418962 (measured 435346), allowance unchanged.
    // Wave 11 Scene3D beauty overhaul (gpt-6-luna): exhausted gzip target moves 419440 -> 420014 (measured 436398), allowance unchanged.
    // Wave 12 Scene3D rendering upgrade (gpt-6-luna): exhausted gzip target moves 420014 -> 420044 (measured 436428), allowance unchanged.
    gzip: 422316,
    // Retained pending poses and CPU playback add 564 measured Brotli bytes;
    // move only this exceeded route target, keeping allowances unchanged.
    // Baseline = shipped size with #474 (decision 0014 exception, owner-approved 2026-10-07); measured 337941.
    // 2026-11-09 Selena scene lighting: Scene3D Chromium route (WebGPU, with labels) includes the larger WebGL/WebGPU chunks (on-demand lighting loader and Selena lighting bindings); brotli measures 368439 bytes; only this exhausted target moves (351953 -> 352055), allowance unchanged.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured Scene3D Chromium route (WebGPU, with labels) brotli 378687; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 2026-11-09 Selena surface materials and shared multiscatter BRDF: Scene3D Chromium route (WebGPU, with labels) brotli measures 370468 bytes; only this exhausted target moves (352055 -> 354084), allowance unchanged.
    // train 5 (#806 Selena surface outputs and multiscatter BRDF, merged onto train 4): measured Scene3D Chromium route (WebGPU, with labels) brotli 380523; only this exhausted target moves (362334 -> 364139), allowance unchanged.
    // train 5 (#822 Selena data textures): measured Scene3D Chromium route (WebGPU, with labels) brotli 380762; only this exhausted target moves (364139 -> 364378), allowance unchanged.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured Scene3D Chromium route (WebGPU, with labels) brotli 381521; only this exhausted target moves (364378 -> 365137), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured Scene3D Chromium route (WebGPU, with labels) brotli 381971; only this exhausted target moves (365137 -> 365587), allowance unchanged.
    // 2026-11-09 shader warm-up and text atlases (base shims for their opt-in chunks, renderer hooks, WebGPU Selena indexed-draw fix): Scene3D Chromium route (WebGPU, with labels) brotli measures 379007 bytes; only this exhausted target moves (362334 -> 362623), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured Scene3D Chromium route (WebGPU, with labels) brotli 382264; only this exhausted target moves (365587 -> 365880), allowance unchanged.
    // 9 November 2026 (Environment.Crowds): the crowd chunk loader and environment pass-through in the Scene3D base chunk, one draw and one dispose statement per renderer chunk, and the crowd frame dispatch in the bridge: brotli measures 368974 bytes; only this exhausted target moves (352055 -> 352590), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured Scene3D Chromium route (WebGPU, with labels) brotli 382606; only this exhausted target moves (365880 -> 366222), allowance unchanged.
    // train 5 (#797 gosx export static bundle telemetry check): measured Scene3D Chromium route (WebGPU, with labels) brotli 382783; only this exhausted target moves (366222 -> 366399), allowance unchanged.
    // train 5 (#809 projected decals and motion blur, on #802's newer renderer code): measured Scene3D Chromium route (WebGPU, with labels) brotli 382885; only this exhausted target moves (366399 -> 366501), allowance unchanged.
    // 9 November 2026 (PR #834 Scene3D chunk loading, merged with main: the bounded Scene3D chunk wait and feature issue report in the runtime core, the gated-chunk failure report, the terrain/crowd fallback removal, and the WebGPU device-loss re-probe wait): measured Scene3D Chromium route (WebGPU, with labels) brotli 377794; only this exhausted target moves (360930 -> 361410), allowance unchanged.
    // 10 November 2026 (Scene3D frame scans, merged with v0.60.0 main: the kept water-source scan result, the focus proxies' interactive-object list, crowd partition reuse with its touch contract, and the crowd's frustum culls in their own submit): measured Scene3D Chromium route (WebGPU, with labels) brotli 378464; only this exhausted target moves (361410 -> 362080), allowance unchanged.
    // 19 November 2026 (per-model morph weights for athletes, owner-approved 19 Nov 2026): measured Scene3D Chromium route (WebGPU, with labels) brotli 379971; the target rises by exactly the measured overage (363574 -> 363587), allowance unchanged.
    // 20 November 2026 (gear on joints and per-model material values for athletes, owner-approved 19 Nov 2026): measured Scene3D Chromium route (WebGPU, with labels) brotli 380336; the target rises by exactly the measured overage (363587 -> 363952), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract closure-free WebGPU helpers): measured Scene3D Chromium route (WebGPU, with labels).br brotli 380539; only this exhausted target moves (363952 -> 364155), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU frame and pass timing): measured Scene3D Chromium route (WebGPU, with labels).br brotli 380658; only this exhausted target moves (364155 -> 364274), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU mesh, skinning, and morph helpers): measured Scene3D Chromium route (WebGPU, with labels).br brotli 380997; only this exhausted target moves (364274 -> 364613), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu uniform and bind group helpers): measured Scene3D Chromium route (WebGPU, with labels).br brotli 381712; only this exhausted target moves (364613 -> 365328), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU target and pipeline helpers): measured Scene3D Chromium route (WebGPU, with labels).br brotli 381867; only this exhausted target moves (365328 -> 365483), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 6b: the PBR, colour, surface, line and points pipeline getters leave the renderer closure on the pipeline state object): measured Scene3D Chromium route (WebGPU, with labels).br brotli 382222; only this exhausted target moves (365483 -> 365838), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 7: Selena render, compute and post pipelines and bind groups leave the renderer closure with an explicit Selena state object): measured Scene3D Chromium route (WebGPU, with labels).br brotli 382434; only this exhausted target moves (365838 -> 366050), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 8: water uniforms, bind groups, system lifecycle and quality profile leave the renderer closure with an explicit water state object): measured Scene3D Chromium route (WebGPU, with labels).br brotli 382906; only this exhausted target moves (366050 -> 366522), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 9: water Selena draw builders and the pool and surface draw passes leave the renderer closure on the water state object): measured Scene3D Chromium route (WebGPU, with labels).br brotli 383246; only this exhausted target moves (366522 -> 366862), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 10: the water caustics, object texture and shadow passes and updateWaterSystems leave the renderer closure on the water state object): measured Scene3D Chromium route (WebGPU, with labels).br brotli 383460; only this exhausted target moves (366862 -> 367076), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 11: shadow passes, the PBR draw pass, instanced culling and the instanced draw passes leave the renderer closure with an explicit draw state object): measured Scene3D Chromium route (WebGPU, with labels).br brotli 383858; only this exhausted target moves (367076 -> 367474), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 12: lines, surfaces, points, compute particles, board labels and the picker leave the renderer closure on the draw state object): measured Scene3D Chromium route (WebGPU, with labels).br brotli 384074; only this exhausted target moves (367474 -> 367690), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 13: telemetry attributes, frame statistics, error scopes and canvas configuration leave the renderer closure with an explicit telemetry state object): measured Scene3D Chromium route (WebGPU, with labels).br brotli 384583; only this exhausted target moves (367690 -> 368199), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14a: the closure's remaining helpers, lifecycle and post-processing toggles leave the renderer closure on the state objects): measured Scene3D Chromium route (WebGPU, with labels).br brotli 384663; only this exhausted target moves (368199 -> 368279), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14b: render, dispose, diagnostics and the device handle leave the renderer closure on the root state object): measured Scene3D Chromium route (WebGPU, with labels).br brotli 385230; only this exhausted target moves (368279 -> 368846), allowance unchanged.
    // whole-frame GPU timing on tile GPUs, a frame-end marker that loads the presented image (measured overage, approved by the coordinator under decision 0019): measured Scene3D Chromium route (WebGPU, with labels).br brotli 385235; the target rises by exactly the measured overage (368846 -> 368851), allowance unchanged.
    // Render split (encodeWebGPUPostAndFrameEnd moves post-processing and the frame-end marker out of render), measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route (WebGPU, with labels).br brotli 385533; the target rises by exactly the measured overage (368851 -> 369149), allowance unchanged.
    // Uchimura (GT) tone curve with the exact sRGB encode and a one-code dither on both renderers, measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route (WebGPU, with labels).br brotli 385749; the target rises by exactly the measured overage (369149 -> 369365), allowance unchanged.
    // WebGPU frame counters (21 Nov 2026): the shadow-caster count survives the frame-stats reset, and each frame publishes the sample count and target format it drew with; measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route (WebGPU, with labels).br brotli 385768; the target rises by exactly the measured overage (369365 -> 369384), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route (WebGPU, with labels).br brotli 385869; the target rises by exactly the measured overage (369384 -> 369485), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route (WebGPU, with labels).br brotli 386349; the target rises by exactly the measured overage (369485 -> 369965), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route (WebGPU, with labels).br brotli 386452; the target rises by exactly the measured overage (370010 -> 370068), allowance unchanged.
    // Post effect parameter patch command (SCENE_CMD_SET_POST_EFFECT_PARAMS: the command, its validation and its counters), measured overage: measured Scene3D Chromium route (WebGPU, with labels).br brotli 386986; the target rises by exactly the measured overage (370107 -> 370602), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route (WebGPU, with labels).br brotli 387022 (a Selena URL texture on WebGPU gets the standard material texture sampler); the target rises by exactly the measured overage (370602 -> 370638), allowance unchanged.
    // Scene readiness report (FrameStats pending and failed resources, complete frames, the first-complete-frame event, and each renderer's texture readiness count), measured overage: measured Scene3D Chromium route (WebGPU, with labels).br brotli 387233; the target rises by exactly the measured overage (370638 -> 370849), allowance unchanged.
    // Exact Scene3D sRGB transfers bring the route's Brotli total to 387260 bytes.
    // Wave C: Chromium WebGPU route exact minimum.
    // 3 December 2026 (shared script loader merged with the generated post shaders (#920)): measured Scene3D Chromium route (WebGPU, with labels) brotli 365045 against hard limit 363861; only this exhausted target rises by the measured 1184 bytes (347477 -> 348661), allowance unchanged.
    // 3 December 2026 (The Scene3D viewport gate (deferUntil: visible) adds an IntersectionObserver path to the deferred-engine mounter; limits rise by the measured bytes.): measured Scene3D Chromium route (WebGPU, with labels) brotli 365076 against hard limit 365045; only this exhausted target rises by the measured 31 bytes (348661 -> 348692), allowance unchanged.
    // 4 December 2026 (pixel surface fit: whole-number scale with a fractional fallback and crisp-only pixelated rendering in the engine mount): measured Scene3D Chromium route (WebGPU, with labels).br brotli 365116 against hard limit 365076; only this exhausted target rises by the measured 40 bytes (348692 -> 348732), allowance unchanged.
    // 4 December 2026 (lit 2D runtime mount: engine.LitSurface dispatch and the lit2d chunk registration): measured Scene3D Chromium route (WebGPU, with labels).br brotli 365198 against hard limit 365116; only this exhausted target rises by the measured 82 bytes (348732 -> 348814), allowance unchanged.
    // 6 December 2026 (WebGPU skinned-rig first-use staging (#973) merged with main): measured Scene3D Chromium route (WebGPU, with labels).br brotli 365449 against hard limit 365198; only this exhausted target rises by the measured 251 bytes (348814 -> 349065), allowance unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992) merged with main): measured Scene3D Chromium route (WebGPU, with labels).br brotli 365654 against hard limit 365449; only this exhausted target rises by the measured 205 bytes (349065 -> 349270), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured Scene3D Chromium route (WebGPU, with labels).br brotli 366709 against hard limit 365654; only this exhausted target rises by the measured 1055 bytes (349270 -> 350325), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured Scene3D Chromium route (WebGPU, with labels).br brotli 367400 against hard limit 366709; only this exhausted target rises by the measured 691 bytes (350325 -> 351016), allowance unchanged.
    // 7 December 2026 (WebGPU startup and GPU pacing): measured brotli 368142 against 367400; exact passing minimum.
    // NeDO deformables native Selena/PBR pass routing: measured Scene3D Chromium route (WebGPU, with labels).br brotli 368755 against hard limit 368677; only exhausted target rises (+78), allowance unchanged.
    // Wave B WebGPU upgrades (S3D-13, S3D-44, S3D-47, S3D-50) and Wave A/C changes: brotli 357018 -> 357107, exact passing minimum, allowance unchanged.
    // v0.65.0 lazy Scene3D splat chunk dispatch hooks: brotli 357360 -> 357719, exact +359 B over measured 374103 vs 373744, allowance unchanged.
    // Wave 8 Scene3D overhaul (gpt-6-luna): exhausted brotli target moves 357719 -> 358402 (measured 374786), allowance unchanged.
    // Wave 9 next-gen rendering (gpt-6-luna): exhausted brotli target moves 358402 -> 359400 (measured 375784), allowance unchanged.
    // Wave 11 Scene3D beauty overhaul (gpt-6-luna): exhausted brotli target moves 359911 -> 360214 (measured 376598), allowance unchanged.
    // Wave 12 Scene3D rendering upgrade (gpt-6-luna): exhausted brotli target moves 360214 -> 360222 (measured 376606), allowance unchanged.
    brotli: 362031,
  },
  // Volume transmission adds 7086 raw / 2090 gzip / 1289 Brotli bytes for scene capture, mip filtering and volume controls. Targets move only by this measured delta.
  // Integrated renderer changes: raw 1215500 -> 1222300 (measured 1283355); gzip 348800 -> 350800 (measured 367126); brotli 293300 -> 294500 (measured 309202). Existing allowances stay fixed.
  // Integrated renderer changes: raw 1222300 -> 1224000 (measured 1285168); gzip 350800 -> 351500 (measured 367794); brotli 294500 -> 295000 (measured 309719). Existing allowances stay fixed.
  // Integrated renderer changes: raw 1224000 -> 1224100 (measured 1285262); brotli 295000 -> 295200 (measured 309893). Existing allowances stay fixed.
  // Integrated renderer changes: raw 1224100 -> 1226800 (measured 1288058); gzip 351500 -> 352200 (measured 368527); brotli 295200 -> 295700 (measured 310478). Existing allowances stay fixed.
  // Integrated renderer changes: raw 1226800 -> 1232200 (measured 1293711); gzip 352200 -> 354000 (measured 370299); brotli 295700 -> 297100 (measured 311908). Existing allowances stay fixed.
  // Integrated performance governor and retained geometry: raw 1232200 -> 1232700 (measured 1294321); gzip 354000 -> 354200 (measured 370528); brotli 297100 -> 297400 (measured 312187). Existing allowances stay fixed.
  // PR #964 measured 1359962 B raw, 401168 B gzip, 347937 B brotli.
  {
    // PR #975 measured 1357024 B raw, 400311 B gzip, 347367 B brotli.
    // PR #1001 measured 1352390 B raw, 398946 B gzip, 346220 B brotli.
    // PR #1000 measured 1352301 B raw, 398874 B gzip, 346128 B brotli.
    // Merge with main preserves sampler wrapping and signed normal-map scales: raw 1233600 -> 1234000 (measured 1295635); gzip 354500 -> 354600 (measured 370930). Governed allowances stay fixed.

    // Normal-map tiling merged with main measures 1_218_997 / 344_893 / 291_220 bytes.
    // Raise only exceeded targets in 100-byte steps; governed allowances stay fixed.
    // Sampler wrap preservation and signed/zero normal scales measure 1,219,453 / 345,033 / 291,295 raw/gzip/brotli bytes.
  // Raise only exceeded targets in 100-byte steps; governed allowances stay fixed.
  // 31 October 2026 (spectral ocean renderer, supersedes #737): measured raw 1,327,117 / gzip 379,893 / brotli 330,231 bytes; only the exhausted targets move, to their exact minima under the unchanged allowance. This is the spectral ocean renderer's plumbing in the shared Scene3D chunks, not the lazy ocean chunk: the scene normalizer, the lazy-chunk hooks, the graph hand-offs in the ocean passes and the vessel sampler.
  // 9 November 2026 (lazy post-effect chunks: TAA with the WebGL2 motion vectors, depth of field and auto exposure leave the renderer chunks and the monolith for the per-backend postfx chunks): measured raw 1361575 / gzip 391823 / brotli 339866; lock in the saving, targets drop to their exact minima (raw 1313888 -> 1296738, gzip 380741 -> 375439, brotli 328071 -> 323681), allowances unchanged.
  // 2026-12-03 TrackInstances: brotli measured 343068 bytes; target 326670 -> 326731 (overage 64). Allowances unchanged.
  name: "Scene3D Safari and Firefox route (WebGL, with labels)",
    files: [
      "bootstrap-runtime.js",
      "bootstrap-feature-engines.js",
      "bootstrap-feature-scene3d.js",
      "bootstrap-feature-scene3d-webgl.js",
      "bootstrap-feature-textlayout.js",
      "bootstrap-feature-scene3d-overlay-dom.js",
    ],
    // Measured before the text-layout split 992_013 / 272_640 / 228_644; after
    // 991_657 / 272_824 / 229_285. Raw fell and the compressed figures rose by
    // about 0.2%: a standalone chunk loses the shared compression context it had
    // inside bootstrap-runtime.js.
    //
    // The WebGL chunk split repeats that trade, and this route pays part of it.
    // Measured before 991_657 / 272_824 / 229_285; after 988_795 / 272_146 /
    // 231_037, so raw -2_862, gzip -678, brotli +1_752. A WebGL browser fetches
    // the same code either way, so the only cost is the lost cross-chunk brotli
    // context, about +0.8%. Raw and gzip both fell, because the split also moved
    // 3_679 chars of GLSL comment prose out of the shipped shader strings.
    //
    // The remaining brotli regression is deliberate and it is the cheaper side
    // of the trade: a WebGPU page saves 33_803 brotli, twenty times what a
    // WebGL page pays. Closing the gap needs two base bundles, one with WebGL
    // inline for WebGL browsers and one without it for WebGPU browsers, which
    // means the island renderer must choose between them. That is emitter work,
    // not runtime work.
    //
    // A Scene3D scene with no Label skips the text-layout chunk and measures
    // 946_472 / 261_368 / 221_406.
    //
    // Bumped brotli 232_200 -> 233_000 for the built-in GPU cull kernel in
    // 16b-scene-compute.js, which this route carries because WebGL uses 16b's
    // CPU particle path. Measured before 988_795 / 272_146 / 231_037; after
    // 991_863 / 273_332 / 231_984. A WebGL page never runs the kernel, so this
    // 947 brotli bytes is dead weight for it. Moving the cull system into a
    // WebGPU-only chunk would remove it, and that is chunking work, not
    // renderer work.
    //
    // Ratcheted down raw 993_000 -> 951_000, gzip 273_500 -> 263_000, brotli
    // 233_000 -> 224_000 for the same two cuts as the Chromium route.
    // Measured before 991_863 / 273_332 / 231_984; after 946_724 / 261_870 /
    // 222_915.
    //
    // Bumped for the audit-branch merge with main, set from measurement across
    // all five chunks in this route: 951_022 raw, 264_047 gzip, 224_313 brotli.
    // The raw figure passed its ceiling by only 22 bytes while gzip passed by
    // 1_047, which is why all three get measured rather than inferred from the
    // first assertion that happens to fail.
    //
    // RATCHETED DOWN, raw 953_000 -> 925_000, gzip 265_500 -> 255_500, brotli
    // 226_000 -> 217_500. The compute and decompress chunks left the base
    // chunk, and a mesh scene with labels reaches neither. The legacy renderer,
    // the texture-unit table and the HDR decoder only moved between two chunks
    // this route already loads, so they cost it nothing either way.
    //
    // Measured before 956_088 / 265_607 / 225_814; after 923_872 / 254_800 /
    // 216_861, so -32_216 raw, -10_807 gzip and -8_953 brotli.
    //
    // Merged with main's render-truth telemetry (this route carries 15a and
    // 16-scene-webgl.js through bootstrap-feature-scene3d.js and
    // bootstrap-feature-scene3d-webgl.js). Ceiling re-set from measurement of
    // the merged route: 937_071 / 258_854 / 220_497.
    // Final hydration/lifecycle/telemetry measurement:
    // 951_588 / 263_185 / 223_963.
    // Final integrated measurement: 978_394 / 271_253 / 230_459.
    // HTML texture upload settlement plus DOM-region custom-post tracking:
    // exact measured route totals. Merging current main with declarative
    // status bindings, plus main's declarative submit-action fix, brings the
    // exact route total to:
    // Scene3D first-content reveal exact measurement: 1_005_527 / 279_477 / 237_149.
    // v0.38.0: bumped raw 1_005_527 -> 1_005_654, gzip 279_477 -> 279_516 for
    // the island-VM core shared namespace init guard carried by
    // bootstrap-runtime.js. Brotli headroom unchanged. Exact measurement:
    // 1_005_654 / 279_516 / 237_145.
    //
    // Bumped raw 1_038_427 -> 1_038_441 for the O-series propagation merge.
    // gzip and brotli headroom widened. Measured: 1_038_441 / 287_478 /
    // 243_846.
    //
    // Bumped raw 1_041_014 -> 1_043_000, gzip 288_224 -> 289_000, brotli
    // 244_554 -> 245_300 for the split-GLB overlay merge, quantized
    // _POINT_SIZE decode, memoized manifest parse, and the scene3d water
    // source memo path. Measured: 1_041_424 raw.
    //
    // Bumped raw 1_043_000 -> 1_045_000 for the WebGL loss-recovery
    // watchdog. gzip and brotli headroom held. Measured: 1_043_484 /
    // 288_976 / 245_188.
    // Bumped raw 1_045_000 -> 1_047_500, gzip 289_000 -> 290_500, brotli
    // 245_300 -> 246_500 for live-bound regions (gosx#217) carried by
    // bootstrap-runtime.js and bootstrap-feature-engines.js. Measured:
    // 1_045_803 / 289_781 / 245_845, plus rounding headroom.
    // Bumped for the four client fixes restored after the main squash.
    // Measured: 1_048_022 / 290_324 / 246_238.
    // v0.52.0 disclosure authority is part of bootstrap-runtime.js. Measured
    // route total: 1_051_244 / 291_270 / 247_081, plus narrow headroom.
    // Indexed BufferGeometry exact measurement: 1_055_774 / 292_427 / 248_044.
    // Live glTF deformation rebuild including node-TRS playback measured
    // 1_059_433 / 293_260 / 248_610; all three caps raised with narrow headroom.
    // Material IOR authored-key support measured 1_060_409 / 293_610 /
    // 248_981; caps set from measured bytes plus small headroom.
    // Authored specular color plumbing (pre-typed-copy) measured
    // 1_063_979 / 294_336 / 249_531; caps raised with narrow headroom.
    // Measured: 1065114/294665/249782.
    // Raised for the specular-intensity texture slice. Measured:
    // 1066019/294879/249778.
    // Specular-color patch measured 1067699/295255/250149; all three caps
    // raised with narrow rounding headroom.
    // Initial shadow allocation fix measured 1068775/295701/250406; raw and
    // gzip raised with narrow rounding headroom; brotli cap unchanged.
    // Orrery pause/reduced-motion and authored-index fixes measured across
    // this five-chunk route: 1_068_638 / 295_977 / 250_761 raw/gzip/brotli.
    // Raw remains within the existing ceiling; gzip 295_750 -> 296_000 and
    // brotli 250_500 -> 250_950.
    // Bumped raw 1_069_000 -> 1_071_000, gzip 296_000 -> 296_600, brotli
    // 250_950 -> 251_400 for event-mode live binds, region append/prepend,
    // and hub reconnect backoff (gosx#217 extension). Measured:
    // 1_070_068 / 296_424 / 251_179, plus narrow rounding headroom.
    // v0.55.0 navigation reconciliation is shared by the WebGL route.
    // Measured: 1_073_248 / 298_070 / 252_956.
    // Retained procedural shadow meshes measured across this exact route:
    // 1_073_972 / 298_512 / 253_298. The reviewed baseline remains stable;
    // the shared warning/error policy absorbs this sub-0.2% implementation
    // drift without weakening the route-level gate.
    // v0.56.6's bounded rigid-membership/cohort path plus private retained-CSS
    // record stamp measures 1_123_870 / 313_470 / 265_588 on this route. Only
    // gzip exceeded its governed envelope; the exact hard limit is 313_500.
    // Allocation-free fallback mesh attribute transforms measure
    // 1_124_278 / 313_578 / 265_792. The compressed baselines below set the
    // minimum exact hard limits to those reviewed artifacts; raw still fits.
    // Immutable authored-shader world-bake reuse measures
    // 1_127_334 / 314_583 / 266_582. The exact governed hard limits follow.
    // Typed world-mesh attribute builders measure 1_128_184 / 314_915 /
    // 266_904. The baselines below set the minimum hard limits for those
    // reviewed route totals.
    // Retained pose-frame mount hook adds 241 bytes; the binary decoder is
    // deferred to bootstrap-feature-scene3d-command.js.
    //
    // The opt-in binary instance-transform fast path (scene.InstanceStreamFrame)
    // adds a tiny forwarding method to mount.ts's handle -- carried by
    // bootstrap-feature-scene3d.js on this route -- so every page pays a few
    // bytes even though the fast path itself ships in its own lazy chunk.
    // Narrow rounding headroom.
    //
    // The instance-stream lazy-load bridge (instance-stream-bridge.ts) adds
    // its loader IIFE to bootstrap-feature-scene3d.js, which this route also
    // carries. Measured: 1_130_656 / 315_470 / 267_227.
    // Bounding the pending-frame coalescing added a small header-parsing
    // helper to the same loader IIFE. Measured: 1_131_733 / 315_923 /
    // 267_505. Gzip was within 127 bytes of the prior hard limit; 301_500
    // restores real headroom.
    // glTF material-shading parity fixes plus the WebGPU material-uniform
    // struct growth (see the bootstrap.js note above) carried by
    // bootstrap-feature-scene3d.js and bootstrap-feature-scene3d-webgl.js on
    // this route. Measured: 1_134_981 / 316_709 / 268_296.
    // Perspective spot shadows add the WebGL one-map slot, fail-closed
    // validation, and retirement to bootstrap-feature-scene3d.js and
    // bootstrap-feature-scene3d-webgl.js, both carried by this route.
    // Measured: 1_134_321 / 317_007 / 268_471.
    // Custom per-vertex float BufferAttributes add WebGL2 Selena attribute
    // binding to bootstrap-feature-scene3d-webgl.js, carried by this route.
    // All three combine on this merge; caps re-measured from the merged
    // source below.
    // The complete motion fix measures 1,204,868 / 339,499 / 286,726 on this
    // route. Reviewed hard-limit headroom is 1,372 / 1,121 / 1,079 bytes.
    // Curve signals and camera rails add the piecewise curve evaluator to the
    // shared motion core: this route now measures 1_206_286 raw (+1_418). Raise
    // raw to 1_149_000; gzip and Brotli remain within their existing targets.
    // CSS compilation (cssCompiled bindings skipped when scroll timelines are
    // supported) adds about 840 raw bytes to the shared motion core.
    // Scene3D node focus proxies and perspective HTML add about 7.7 KB raw to Scene3D routes; targets raised to the measured size plus about 150 bytes of headroom.
    // The focus layer is created lazily and its helpers avoid implicit-any parameters (arguments[n]); targets re-raised to the measured size plus about 150 bytes of headroom.
    // The feature-path fix (keep every bootstrapFeature*Path, match only real
    // Scene3D labels, never let a failed text-layout load stop the mounts) adds
    // 21 raw bytes to bootstrap-runtime.js and 57 gzip bytes. That put this
    // route 3 bytes over its gzip limit; gzip target raised by 100 bytes.
    // The physical daylight sky (shared GLSL/WGSL scattering and its params) adds measured bytes; targets rise by the smallest 100-byte steps that clear them.
    // The physical sky measures 1_219_646 / 344_640 / 290_765; targets rise by the
    // smallest 100-byte steps that clear the hard limits.
    // Environment.Ocean (the two ocean passes and the shared packing) measures
    // 1_233_134 / 350_028 / 294_996; targets rise by the smallest 100-byte steps.
    // Mip-chain bloom and RenderBeforeModels on top of the ocean: targets rise by the smallest 100-byte steps that clear the measured sizes.
    // Main navigation growth: 1,276,174 raw / 307,695 Brotli bytes.
    // Camera easing adds 1,534 raw / 566 gzip / 441 Brotli bytes to this route; only exhausted minimums move;
    // allowances remain unchanged. The camera and motion-frame review fixes add 127 raw / 12 gzip / 80 Brotli bytes
    // to this route; only exhausted minimums move.
    // Ending a camera move on ControlZoom navigation and marking a hydration that threw as failed
    // change this route by +310 raw / +75 gzip / +142 Brotli bytes; only exhausted minimums move.
    // The signal batch changes add 2,779 raw / 829 gzip / 579 Brotli bytes to this route (the lazily
    // decoded store, the batch method, the export publication and the direct batch send); only
    // exhausted minimums move.
    // 2026-10-28: explicit planar-mirror participation changes this route by +671 raw / +147 gzip / +194 Brotli bytes;
    // only exhausted minimums move.
    // The merge with main's planar-mirror change measures 1,323,844 raw, 379,043 gzip and 329,342 Brotli bytes on this route;
    // The merge of main's planar-mirror change with the call mailboxes measures 1,321,288 raw, 378,285 gzip and 328,817 Brotli bytes on this route;
    // only the raw, gzip and Brotli minimums move, to the smallest values that clear them.
    // The merge of main at 0e48b8acd5 (planar-mirror change and call mailboxes) measures 1,324,069 raw, 379,105 gzip and 329,465 Brotli bytes on this route;
    // only the raw, gzip and Brotli minimums move, to the smallest values that clear them.
    // 8 November 2026: the game frame owner measures 1,337,929 raw, 383,889 gzip and 333,443 Brotli bytes on this route;
    // only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 9 November 2026 (merge train 2: the audio mixer, PR 799, merged after PR 793 on main): measures 1,342,524 raw,
    // 385,425 gzip and 334,749 Brotli bytes on this route; both PRs moved these targets, so each is set to its exact minimum.
    // 2026-11-09 Selena scene lighting: Scene3D Safari and Firefox route (WebGL, with labels) includes the larger WebGL/WebGPU chunks (on-demand lighting loader and Selena lighting bindings); raw measures 1343869 bytes; only this exhausted target moves (1278594 -> 1279875), allowance unchanged.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1363049; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 2026-11-09 Selena surface materials and shared multiscatter BRDF: Scene3D Safari and Firefox route (WebGL, with labels) raw measures 1351619 bytes; only this exhausted target moves (1279875 -> 1287256), allowance unchanged.
    // train 5 (#806 Selena surface outputs and multiscatter BRDF, merged onto train 4): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1370805; only this exhausted target moves (1299055 -> 1305528), allowance unchanged.
    // train 5 (#822 Selena data textures): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1371765; only this exhausted target moves (1305528 -> 1306442), allowance unchanged.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1374797; only this exhausted target moves (1306442 -> 1309330), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1376325; only this exhausted target moves (1309330 -> 1310789), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt, with the UV1 program choice in sceneWebGLAuthoredProgram): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1376348; only this exhausted target moves (1310789 -> 1310812), allowance unchanged.
    // 2026-11-09 shader warm-up and text atlases (base shims for their opt-in chunks, renderer hooks, WebGPU Selena indexed-draw fix): Scene3D Safari and Firefox route (WebGL, with labels) raw measures 1364335 bytes; only this exhausted target moves (1299055 -> 1299366), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1377631; only this exhausted target moves (1310812 -> 1312095), allowance unchanged.
    // 9 November 2026 (Environment.Crowds): the crowd chunk loader and environment pass-through in the Scene3D base chunk, one draw and one dispose statement per renderer chunk, and the crowd frame dispatch in the bridge: raw measures 1344970 bytes; only this exhausted target moves (1279875 -> 1280923), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1378741; only this exhausted target moves (1312095 -> 1313205), allowance unchanged.
    // train 5 (#797 gosx export static bundle telemetry check): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1378976; only this exhausted target moves (1313205 -> 1313440), allowance unchanged.
    // train 5 (#809 projected decals and motion blur, on #802's newer renderer code): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1379424; only this exhausted target moves (1313440 -> 1313888), allowance unchanged.
    // 9 November 2026 (PR #834 Scene3D chunk loading, merged with main: the bounded Scene3D chunk wait and feature issue report in the runtime core, the gated-chunk failure report, the terrain/crowd fallback removal, and the WebGPU device-loss re-probe wait): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1363074; only this exhausted target moves (1296738 -> 1298165), allowance unchanged.
    // 10 November 2026 (Scene3D frame scans, merged with v0.60.0 main: the kept water-source scan result, the focus proxies' interactive-object list, crowd partition reuse with its touch contract, and the crowd's frustum culls in their own submit): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1365214; only this exhausted target moves (1298165 -> 1300203), allowance unchanged.
    // 20 November 2026 (gear on joints and per-model material values for athletes, owner-approved 19 Nov 2026): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1374222; the target rises by exactly the measured overage (1307100 -> 1308867), allowance unchanged.
    // Per-model joint scales for athletes (owner-approved 20 Nov 2026): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1374912; the target rises by exactly the measured overage (1308867 -> 1309468), allowance unchanged.
    // Per-model joint scales for athletes, review fixes (owner-approved 20 Nov 2026): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1374968; the target rises by exactly the measured overage (1309468 -> 1309494), allowance unchanged.
    // GPU-time quality governor and the render-pass GPU span fallback (coordinator-approved 20 Nov 2026): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1375131; the target rises by exactly the measured overage (1309494 -> 1309656), allowance unchanged.
    // 20 November 2026 (lag fix: skinned morph snapshots and model material revisions, after the owner's lag report): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1375207; the target rises by exactly the measured overage (1309656 -> 1309724), allowance unchanged.
    // Opt-in physical light model, on top of the lag fix (coordinator-approved 20 Nov 2026): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1375850; the target rises by exactly the measured overage (1309724 -> 1310363), allowance unchanged.
    // GPU budget keeps quality when the GPU timer is late (coordinator-approved 20 Nov 2026): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1375912; the target rises by exactly the measured overage (1310363 -> 1310393), allowance unchanged.
    // 20 November 2026 (gear merged into the skinned body: one mesh and one draw per player; measured overage, approved by the coordinator under decision 0019): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1376537; the target rises by exactly the measured overage (1310393 -> 1311017), allowance unchanged.
    // IBL state on the mount for page checks (coordinator-approved 20 Nov 2026): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1377021; the target rises by exactly the measured overage (1311017 -> 1311485), allowance unchanged.
    // IBL state on the mount for page checks (coordinator-approved 20 Nov 2026): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1377085; the target rises by exactly the measured overage (1311485 -> 1311549), allowance unchanged.
    // 20 November 2026 (retain skinned morph meshes, a revision for every model object; measured overage, approved by the coordinator under decision 0019): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1377127; the target rises by exactly the measured overage (1311549 -> 1311591), allowance unchanged.
    // 21 November 2026 (planner, material-signature and upload counters; measured overage, approved by the coordinator under decision 0019): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1377504; the target rises by exactly the measured overage (1311591 -> 1311968), allowance unchanged.
    // 21 November 2026 (memoized WebGPU material signatures, a revision for skinned model objects only; measured overage, approved by the coordinator under decision 0019): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1377507; the target rises by exactly the measured overage (1311968 -> 1311971), allowance unchanged.
    // Uchimura (GT) tone curve with the exact sRGB encode and a one-code dither on both renderers, measured overage, approved by the coordinator under decision 0019: measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1378371; the target rises by exactly the measured overage (1311971 -> 1312835), allowance unchanged.
    // WebGL skinned shadow casters (22 Nov 2026): skinned casters draw their animated pose into the WebGL shadow maps; measured overage, approved by the coordinator under decision 0019: measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1380127; the target rises by exactly the measured overage (1312835 -> 1314591), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1380345; the target rises by exactly the measured overage (1314591 -> 1314809), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1382127; the target rises by exactly the measured overage (1314809 -> 1316591), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1382288; the target rises by exactly the measured overage (1316591 -> 1316752), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1383080; the target rises by exactly the measured overage (1316752 -> 1317544), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1384633; the target rises by exactly the measured overage (1317599 -> 1319097), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1384636; the target rises by exactly the measured overage (1319097 -> 1319100), allowance unchanged.
    // Post effect parameter patch command (SCENE_CMD_SET_POST_EFFECT_PARAMS: the command, its validation and its counters), measured overage: measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1386169; the target rises by exactly the measured overage (1319100 -> 1320633), allowance unchanged.
    // Scene readiness report (FrameStats pending and failed resources, complete frames, the first-complete-frame event, and each renderer's texture readiness count), measured overage: measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1387907; the target rises by exactly the measured overage (1320633 -> 1322371), allowance unchanged.
    // Exact Scene3D sRGB transfers bring the route's raw total to 1387947 bytes.
    // Wave C: Safari/Firefox WebGL route exact minimum.
    // 6 December 2026 (Scene3D ribbon trail (#992)): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1343443 against hard limit 1341555; only this exhausted target rises by the measured 1888 bytes (1277671 -> 1279559), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1346225 against hard limit 1343537; only this exhausted target rises by the measured 2688 bytes (1279559 -> 1282247), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1348021 against hard limit 1346360; only this exhausted target rises by the measured 1661 bytes (1282247 -> 1283908), allowance unchanged.
    // 7 December 2026 (shared scene3d pacing and idle trim): measured raw 1348576 against 1348104; exact passing minimum.
    // NeDO deformables (lazy deformable chunk hooks in mount/scene-core): measured Scene3D Safari and Firefox route (WebGL, with labels) raw 1350101 against hard limit 1348668; only exhausted target rises (+1366), allowance unchanged.
    raw: 1295201, // v0.62+ Wave 3 integrated AAA pipeline exact minimum
    // 2026-11-09 Selena scene lighting: Scene3D Safari and Firefox route (WebGL, with labels) includes the larger WebGL/WebGPU chunks (on-demand lighting loader and Selena lighting bindings); gzip measures 385941 bytes; only this exhausted target moves (369041 -> 369557), allowance unchanged.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured Scene3D Safari and Firefox route (WebGL, with labels) gzip 392100; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 2026-11-09 Selena surface materials and shared multiscatter BRDF: Scene3D Safari and Firefox route (WebGL, with labels) gzip measures 388236 bytes; only this exhausted target moves (369557 -> 371852), allowance unchanged.
    // train 5 (#806 Selena surface outputs and multiscatter BRDF, merged onto train 4): measured Scene3D Safari and Firefox route (WebGL, with labels) gzip 394443; only this exhausted target moves (375716 -> 378059), allowance unchanged.
    // train 5 (#822 Selena data textures): measured Scene3D Safari and Firefox route (WebGL, with labels) gzip 394983; only this exhausted target moves (378059 -> 378599), allowance unchanged.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured Scene3D Safari and Firefox route (WebGL, with labels) gzip 395728; only this exhausted target moves (378599 -> 379344), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured Scene3D Safari and Firefox route (WebGL, with labels) gzip 396202; only this exhausted target moves (379344 -> 379818), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt, with the UV1 program choice in sceneWebGLAuthoredProgram): measured Scene3D Safari and Firefox route (WebGL, with labels) gzip 396206; only this exhausted target moves (379818 -> 379822), allowance unchanged.
    // 2026-11-09 shader warm-up and text atlases (base shims for their opt-in chunks, renderer hooks, WebGPU Selena indexed-draw fix): Scene3D Safari and Firefox route (WebGL, with labels) gzip measures 392514 bytes; only this exhausted target moves (375716 -> 376130), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured Scene3D Safari and Firefox route (WebGL, with labels) gzip 396766; only this exhausted target moves (379822 -> 380382), allowance unchanged.
    // 9 November 2026 (Environment.Crowds): the crowd chunk loader and environment pass-through in the Scene3D base chunk, one draw and one dispose statement per renderer chunk, and the crowd frame dispatch in the bridge: gzip measures 386228 bytes; only this exhausted target moves (369557 -> 369844), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured Scene3D Safari and Firefox route (WebGL, with labels) gzip 396954; only this exhausted target moves (380382 -> 380570), allowance unchanged.
    // train 5 (#797 gosx export static bundle telemetry check): measured Scene3D Safari and Firefox route (WebGL, with labels) gzip 397043; only this exhausted target moves (380570 -> 380659), allowance unchanged.
    // train 5 (#809 projected decals and motion blur, on #802's newer renderer code): measured Scene3D Safari and Firefox route (WebGL, with labels) gzip 397125; only this exhausted target moves (380659 -> 380741), allowance unchanged.
    // 9 November 2026 (PR #834 Scene3D chunk loading, merged with main: the bounded Scene3D chunk wait and feature issue report in the runtime core, the gated-chunk failure report, the terrain/crowd fallback removal, and the WebGPU device-loss re-probe wait): measured Scene3D Safari and Firefox route (WebGL, with labels) gzip 392360; only this exhausted target moves (375439 -> 375976), allowance unchanged.
    // 10 November 2026 (Scene3D frame scans, merged with v0.60.0 main: the kept water-source scan result, the focus proxies' interactive-object list, crowd partition reuse with its touch contract, and the crowd's frustum culls in their own submit): measured Scene3D Safari and Firefox route (WebGL, with labels) gzip 393064; only this exhausted target moves (375976 -> 376680), allowance unchanged.
    // 20 November 2026 (gear on joints and per-model material values for athletes, owner-approved 19 Nov 2026): measured Scene3D Safari and Firefox route (WebGL, with labels) gzip 395717; the target rises by exactly the measured overage (378412 -> 379333), allowance unchanged.
    // Per-model joint scales for athletes (owner-approved 20 Nov 2026): measured Scene3D Safari and Firefox route (WebGL, with labels) gzip 395842; the target rises by exactly the measured overage (379333 -> 379458), allowance unchanged.
    // Per-model joint scales for athletes, review fixes (owner-approved 20 Nov 2026): measured Scene3D Safari and Firefox route (WebGL, with labels) gzip 396001; the target rises by exactly the measured overage (379458 -> 379617), allowance unchanged.
    // Opt-in physical light model (coordinator-approved 20 Nov 2026): measured Scene3D Safari and Firefox route (WebGL, with labels) gzip 396134; the target rises by exactly the measured overage (379617 -> 379750), allowance unchanged.
    // The same change: measured Scene3D Safari and Firefox route (WebGL, with labels) gzip 396181; the target rises by exactly the measured overage (379750 -> 379797), allowance unchanged.
    // 20 November 2026 (skinned players cast shadows: the planner keeps their cast flag, gear never casts, a shadow-caster draw counter; needed by the fidelity lane): measured Scene3D Safari and Firefox route (WebGL, with labels).gz gzip 396186; the target rises by exactly the measured overage (379797 -> 379802), allowance unchanged.
    // GPU budget keeps quality when the GPU timer is late: measured Scene3D Safari and Firefox route (WebGL, with labels) gzip 396196; the target rises by exactly the measured overage (379802 -> 379812), allowance unchanged.
    // 20 November 2026 (gear merged into the skinned body: one mesh and one draw per player; measured overage, approved by the coordinator under decision 0019): measured Scene3D Safari and Firefox route (WebGL, with labels).gz gzip 396394; the target rises by exactly the measured overage (379812 -> 380010), allowance unchanged.
    // IBL state on the mount for page checks (coordinator-approved 20 Nov 2026): measured Scene3D Safari and Firefox route (WebGL, with labels).gz gzip 396528; the target rises by exactly the measured overage (380010 -> 380144), allowance unchanged.
    // IBL state on the mount for page checks (coordinator-approved 20 Nov 2026): measured Scene3D Safari and Firefox route (WebGL, with labels).gz gzip 396532; the target rises by exactly the measured overage (380144 -> 380148), allowance unchanged.
    // 20 November 2026 (retain skinned morph meshes, a revision for every model object; measured overage, approved by the coordinator under decision 0019): measured Scene3D Safari and Firefox route (WebGL, with labels).gz gzip 396557; the target rises by exactly the measured overage (380148 -> 380173), allowance unchanged.
    // 21 November 2026 (planner, material-signature and upload counters; measured overage, approved by the coordinator under decision 0019): measured Scene3D Safari and Firefox route (WebGL, with labels).gz gzip 396726; the target rises by exactly the measured overage (380173 -> 380342), allowance unchanged.
    // 21 November 2026 (memoized WebGPU material signatures, a revision for skinned model objects only; measured overage, approved by the coordinator under decision 0019): measured Scene3D Safari and Firefox route (WebGL, with labels).gz gzip 396728; the target rises by exactly the measured overage (380342 -> 380344), allowance unchanged.
    // Uchimura (GT) tone curve with the exact sRGB encode and a one-code dither on both renderers, measured overage, approved by the coordinator under decision 0019: measured Scene3D Safari and Firefox route (WebGL, with labels).gz gzip 396977; the target rises by exactly the measured overage (380344 -> 380593), allowance unchanged.
    // WebGL skinned shadow casters (22 Nov 2026): skinned casters draw their animated pose into the WebGL shadow maps; measured overage, approved by the coordinator under decision 0019: measured Scene3D Safari and Firefox route (WebGL, with labels).gz gzip 397427; the target rises by exactly the measured overage (380593 -> 381043), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Safari and Firefox route (WebGL, with labels).gz gzip 398036; the target rises by exactly the measured overage (381043 -> 381652), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Safari and Firefox route (WebGL, with labels).gz gzip 398042; the target rises by exactly the measured overage (381652 -> 381658), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Safari and Firefox route (WebGL, with labels).gz gzip 398341; the target rises by exactly the measured overage (381658 -> 381957), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Safari and Firefox route (WebGL, with labels).gz gzip 398867; the target rises by exactly the measured overage (382002 -> 382483), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Safari and Firefox route (WebGL, with labels).gz gzip 398868; the target rises by exactly the measured overage (382483 -> 382484), allowance unchanged.
    // Post effect parameter patch command (SCENE_CMD_SET_POST_EFFECT_PARAMS: the command, its validation and its counters), measured overage: measured Scene3D Safari and Firefox route (WebGL, with labels).gz gzip 399282; the target rises by exactly the measured overage (382484 -> 382898), allowance unchanged.
    // Scene readiness report (FrameStats pending and failed resources, complete frames, the first-complete-frame event, and each renderer's texture readiness count), measured overage: measured Scene3D Safari and Firefox route (WebGL, with labels).gz gzip 399862; the target rises by exactly the measured overage (382898 -> 383478), allowance unchanged.
    // Wave C: Safari/Firefox WebGL route exact minimum.
    // 3 December 2026 (The Scene3D viewport gate (deferUntil: visible) adds an IntersectionObserver path to the deferred-engine mounter; limits rise by the measured bytes.): measured Scene3D Safari and Firefox route (WebGL, with labels) gzip 395352 against hard limit 395340; only this exhausted target rises by the measured 12 bytes (378956 -> 378968), allowance unchanged.
    // 4 December 2026 (pixel surface fit: whole-number scale with a fractional fallback and crisp-only pixelated rendering in the engine mount): measured Scene3D Safari and Firefox route (WebGL, with labels).gz gzip 395409 against hard limit 395352; only this exhausted target rises by the measured 57 bytes (378968 -> 379025), allowance unchanged.
    // 4 December 2026 (lit 2D runtime mount: engine.LitSurface dispatch and the lit2d chunk registration): measured Scene3D Safari and Firefox route (WebGL, with labels).gz gzip 395458 against hard limit 395409; only this exhausted target rises by the measured 49 bytes (379025 -> 379074), allowance unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992)): measured Scene3D Safari and Firefox route (WebGL, with labels).gz gzip 396005 against hard limit 395458; only this exhausted target rises by the measured 547 bytes (379074 -> 379621), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured Scene3D Safari and Firefox route (WebGL, with labels).gz gzip 396873 against hard limit 396005; only this exhausted target rises by the measured 868 bytes (379621 -> 380489), allowance unchanged.
    // 6 December 2026 (Scene3D overlay helpers moved next to their callers): measured Scene3D Safari and Firefox route (WebGL, with labels).gz gzip 396887 against hard limit 396873; only this exhausted target rises by the measured 14 bytes (380489 -> 380503), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured Scene3D Safari and Firefox route (WebGL, with labels).gz gzip 397524 against hard limit 396887; only this exhausted target rises by the measured 637 bytes (380503 -> 381140), allowance unchanged.
    // 7 December 2026 (shared scene3d pacing, idle trim, review fixes): measured gzip 397761; exact passing minimum.
    // NeDO deformables (lazy deformable chunk hooks): measured Scene3D Safari and Firefox route (WebGL, with labels).gz gzip 398094 against hard limit 397761; only exhausted target rises (+333), allowance unchanged.
    // Wave 11 Scene3D beauty overhaul (gpt-6-luna): exhausted gzip target moves 385349 -> 385493 (measured 401877), allowance unchanged.
    // Wave 12 Scene3D rendering upgrade (gpt-6-luna): exhausted gzip target moves 385493 -> 385756 (measured 402140), allowance unchanged.
    gzip: 387029,
    // Binding PBR after the ocean changes the Brotli dictionary: measured 307,863 bytes.
    // Shared frame progress on sailing main measures 316,447 Brotli bytes; the minimum target is 301,378 under the unchanged 5% allowance.
    // Merged sources measure 316,967 Brotli bytes; raise only this target by 215 B under the unchanged 5% allowance.
    // Integrated Float32-safe shadow bounds measure 318127 Brotli bytes; keep the 5% allowance.
    // 2026-11-09 Selena scene lighting: Scene3D Safari and Firefox route (WebGL, with labels) includes the larger WebGL/WebGPU chunks (on-demand lighting loader and Selena lighting bindings); brotli measures 335079 bytes; only this exhausted target moves (318808 -> 319122), allowance unchanged.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured Scene3D Safari and Firefox route (WebGL, with labels) brotli 340249; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 2026-11-09 Selena surface materials and shared multiscatter BRDF: Scene3D Safari and Firefox route (WebGL, with labels) brotli measures 336906 bytes; only this exhausted target moves (319122 -> 320862), allowance unchanged.
    // train 5 (#806 Selena surface outputs and multiscatter BRDF, merged onto train 4): measured Scene3D Safari and Firefox route (WebGL, with labels) brotli 342196; only this exhausted target moves (324292 -> 325901), allowance unchanged.
    // train 5 (#822 Selena data textures): measured Scene3D Safari and Firefox route (WebGL, with labels) brotli 342313; only this exhausted target moves (325901 -> 326012), allowance unchanged.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured Scene3D Safari and Firefox route (WebGL, with labels) brotli 343263; only this exhausted target moves (326012 -> 326917), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured Scene3D Safari and Firefox route (WebGL, with labels) brotli 343612; only this exhausted target moves (326917 -> 327249), allowance unchanged.
    // 2026-11-09 shader warm-up and text atlases (base shims for their opt-in chunks, renderer hooks, WebGPU Selena indexed-draw fix): Scene3D Safari and Firefox route (WebGL, with labels) brotli measures 340588 bytes; only this exhausted target moves (324292 -> 324369), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured Scene3D Safari and Firefox route (WebGL, with labels) brotli 343898; only this exhausted target moves (327249 -> 327521), allowance unchanged.
    // 9 November 2026 (Environment.Crowds): the crowd chunk loader and environment pass-through in the Scene3D base chunk, one draw and one dispose statement per renderer chunk, and the crowd frame dispatch in the bridge: brotli measures 335373 bytes; only this exhausted target moves (319122 -> 319402), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured Scene3D Safari and Firefox route (WebGL, with labels) brotli 344197; only this exhausted target moves (327521 -> 327813), allowance unchanged.
    // train 5 (#797 gosx export static bundle telemetry check): measured Scene3D Safari and Firefox route (WebGL, with labels) brotli 344374; only this exhausted target moves (327813 -> 327990), allowance unchanged.
    // train 5 (#809 projected decals and motion blur, on #802's newer renderer code): measured Scene3D Safari and Firefox route (WebGL, with labels) brotli 344455; only this exhausted target moves (327990 -> 328071), allowance unchanged.
    // 9 November 2026 (PR #834 Scene3D chunk loading, merged with main: the bounded Scene3D chunk wait and feature issue report in the runtime core, the gated-chunk failure report, the terrain/crowd fallback removal, and the WebGPU device-loss re-probe wait): measured Scene3D Safari and Firefox route (WebGL, with labels) brotli 340346; only this exhausted target moves (323681 -> 324139), allowance unchanged.
    // 10 November 2026 (Scene3D frame scans, merged with v0.60.0 main: the kept water-source scan result, the focus proxies' interactive-object list, crowd partition reuse with its touch contract, and the crowd's frustum culls in their own submit): measured Scene3D Safari and Firefox route (WebGL, with labels) brotli 340996; only this exhausted target moves (324139 -> 324758), allowance unchanged.
    // 20 November 2026 (gear on joints and per-model material values for athletes, owner-approved 19 Nov 2026): measured Scene3D Safari and Firefox route (WebGL, with labels) brotli 342847; the target rises by exactly the measured overage (326272 -> 326533), allowance unchanged.
    // Per-model joint scales for athletes (owner-approved 20 Nov 2026): measured Scene3D Safari and Firefox route (WebGL, with labels) brotli 343069; the target rises by exactly the measured overage (326533 -> 326742), allowance unchanged.
    // Per-model joint scales for athletes, review fixes (owner-approved 20 Nov 2026): measured Scene3D Safari and Firefox route (WebGL, with labels) brotli 343120; the target rises by exactly the measured overage (326742 -> 326782), allowance unchanged.
    // GPU-time quality governor and the render-pass GPU span fallback (coordinator-approved 20 Nov 2026): measured Scene3D Safari and Firefox route (WebGL, with labels) brotli 343296; the target rises by exactly the measured overage (326782 -> 326956), allowance unchanged.
    // 20 November 2026 (lag fix: skinned morph snapshots and model material revisions, after the owner's lag report): measured Scene3D Safari and Firefox route (WebGL, with labels).br brotli 343347; the target rises by exactly the measured overage (326956 -> 326999), allowance unchanged.
    // Opt-in physical light model, on top of the lag fix: measured Scene3D Safari and Firefox route (WebGL, with labels) brotli 343426; the target rises by exactly the measured overage (326999 -> 327076), allowance unchanged.
    // 20 November 2026 (skinned players cast shadows: the planner keeps their cast flag, gear never casts, a shadow-caster draw counter; needed by the fidelity lane): measured Scene3D Safari and Firefox route (WebGL, with labels).br brotli 343677; the target rises by exactly the measured overage (327076 -> 327323), allowance unchanged.
    // 20 November 2026 (gear merged into the skinned body: one mesh and one draw per player; measured overage, approved by the coordinator under decision 0019): measured Scene3D Safari and Firefox route (WebGL, with labels).br brotli 343764; the target rises by exactly the measured overage (327323 -> 327397), allowance unchanged.
    // IBL state on the mount for page checks (coordinator-approved 20 Nov 2026): measured Scene3D Safari and Firefox route (WebGL, with labels).br brotli 343775; the target rises by exactly the measured overage (327397 -> 327405), allowance unchanged.
    // 20 November 2026 (retain skinned morph meshes, a revision for every model object; measured overage, approved by the coordinator under decision 0019): measured Scene3D Safari and Firefox route (WebGL, with labels).br brotli 343844; the target rises by exactly the measured overage (327405 -> 327473), allowance unchanged.
    // 21 November 2026 (planner, material-signature and upload counters; measured overage, approved by the coordinator under decision 0019): measured Scene3D Safari and Firefox route (WebGL, with labels).br brotli 344006; the target rises by exactly the measured overage (327473 -> 327632), allowance unchanged.
    // Uchimura (GT) tone curve with the exact sRGB encode and a one-code dither on both renderers, measured overage, approved by the coordinator under decision 0019: measured Scene3D Safari and Firefox route (WebGL, with labels).br brotli 344029; the target rises by exactly the measured overage (327632 -> 327647), allowance unchanged.
    // WebGL skinned shadow casters (22 Nov 2026): skinned casters draw their animated pose into the WebGL shadow maps; measured overage, approved by the coordinator under decision 0019: measured Scene3D Safari and Firefox route (WebGL, with labels).br brotli 344383; the target rises by exactly the measured overage (327647 -> 328000), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Safari and Firefox route (WebGL, with labels).br brotli 344484; the target rises by exactly the measured overage (328000 -> 328100), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Safari and Firefox route (WebGL, with labels).br brotli 344964; the target rises by exactly the measured overage (328100 -> 328580), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Safari and Firefox route (WebGL, with labels).br brotli 345058; the target rises by exactly the measured overage (328580 -> 328674), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Safari and Firefox route (WebGL, with labels).br brotli 345097; the target rises by exactly the measured overage (328674 -> 328713), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Safari and Firefox route (WebGL, with labels).br brotli 345550; the target rises by exactly the measured overage (328752 -> 329166), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Safari and Firefox route (WebGL, with labels).br brotli 345579; the target rises by exactly the measured overage (329166 -> 329195), allowance unchanged.
    // Post effect parameter patch command (SCENE_CMD_SET_POST_EFFECT_PARAMS: the command, its validation and its counters), measured overage: measured Scene3D Safari and Firefox route (WebGL, with labels).br brotli 346074; the target rises by exactly the measured overage (329195 -> 329690), allowance unchanged.
    // Scene readiness report (FrameStats pending and failed resources, complete frames, the first-complete-frame event, and each renderer's texture readiness count), measured overage: measured Scene3D Safari and Firefox route (WebGL, with labels).br brotli 346472; the target rises by exactly the measured overage (329690 -> 330088), allowance unchanged.
    // Exact Scene3D sRGB transfers bring the route's Brotli total to 346479 bytes.
    // Wave C: Safari/Firefox WebGL route exact minimum.
    // 3 December 2026 (The Scene3D viewport gate (deferUntil: visible) adds an IntersectionObserver path to the deferred-engine mounter; limits rise by the measured bytes.): measured Scene3D Safari and Firefox route (WebGL, with labels) brotli 343051 against hard limit 343020; only this exhausted target rises by the measured 31 bytes (326685 -> 326716), allowance unchanged.
    // 4 December 2026 (pixel surface fit: whole-number scale with a fractional fallback and crisp-only pixelated rendering in the engine mount): measured Scene3D Safari and Firefox route (WebGL, with labels).br brotli 343091 against hard limit 343052; only this exhausted target rises by the measured 39 bytes (326716 -> 326755), allowance unchanged.
    // 4 December 2026 (lit 2D runtime mount: engine.LitSurface dispatch and the lit2d chunk registration): measured Scene3D Safari and Firefox route (WebGL, with labels).br brotli 343173 against hard limit 343093; only this exhausted target rises by the measured 80 bytes (326755 -> 326835), allowance unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992)): measured Scene3D Safari and Firefox route (WebGL, with labels).br brotli 343384 against hard limit 343177; only this exhausted target rises by the measured 207 bytes (326835 -> 327042), allowance unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992) merged with main): measured Scene3D Safari and Firefox route (WebGL, with labels).br brotli 343453 against hard limit 343395; only this exhausted target rises by the measured 58 bytes (327042 -> 327100), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured Scene3D Safari and Firefox route (WebGL, with labels).br brotli 344414 against hard limit 343455; only this exhausted target rises by the measured 959 bytes (327100 -> 328059), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured Scene3D Safari and Firefox route (WebGL, with labels).br brotli 344903 against hard limit 344443; only this exhausted target rises by the measured 460 bytes (328059 -> 328519), allowance unchanged.
    // 7 December 2026 (shared scene3d pacing and idle trim): measured brotli 345111 against 344903; exact passing minimum.
    // NeDO deformables (lazy deformable chunk hooks): measured Scene3D Safari and Firefox route (WebGL, with labels).br brotli 345395 against hard limit 345111; only exhausted target rises (+284), allowance unchanged.
    // Wave 10 full-stack engine overhaul (gpt-6-luna): exhausted brotli target moves 332171 -> 332257 (measured 348641), allowance unchanged.
    // Wave 12 Scene3D rendering upgrade (gpt-6-luna): exhausted brotli target moves 332257 -> 332516 (measured 348900), allowance unchanged.
    brotli: 333667,
  },
  // Volume transmission adds 12965 raw / 4142 gzip / 2712 Brotli bytes for scene capture, mip filtering and volume controls. Targets move only by this measured delta.
  // Integrated renderer changes: raw 1657700 -> 1670800 (measured 1736261); gzip 461900 -> 465500 (measured 481796); brotli 385400 -> 388000 (measured 404295). Existing allowances stay fixed.
  // Integrated renderer changes: raw 1670800 -> 1672600 (measured 1738074); gzip 465500 -> 466100 (measured 482464); brotli 388000 -> 388500 (measured 404812). Existing allowances stay fixed.
  // Integrated renderer changes: raw 1672600 -> 1672700 (measured 1738168); gzip 466100 -> 466200 (measured 482506); brotli 388500 -> 388700 (measured 404986). Existing allowances stay fixed.
  // Integrated renderer changes: raw 1672700 -> 1679200 (measured 1744727); gzip 466200 -> 468000 (measured 484358); brotli 388700 -> 390100 (measured 406452). Existing allowances stay fixed.
  // Integrated renderer changes: raw 1679200 -> 1684900 (measured 1750390); gzip 468000 -> 469800 (measured 486136); brotli 390100 -> 391600 (measured 407921). Existing allowances stay fixed.
  // Integrated performance governor and retained geometry: raw 1684900 -> 1685500 (measured 1751000); gzip 469800 -> 470000 (measured 486365); brotli 391600 -> 391900 (measured 408200). Existing allowances stay fixed.
  // 2026-12-03 shared Selena post passes: measured raw 1811674, gzip 536258, brotli 462928 bytes.
  // Only exhausted targets move to their exact minima; allowance policy is unchanged.
  // 2026-12-03 shared Selena post passes: measured raw 1811807, gzip 536314, brotli 463057 bytes.
  // Only exhausted targets move to their exact minima; allowance policy is unchanged.
  // PR #964 measured 1845560 B raw, 546738 B gzip, 471923 B brotli.
  {
    // PR #975 measured 1836046 B raw, 544089 B gzip, 469805 B brotli.
    // PR #1001 measured 1828760 B raw, 542018 B gzip, 468036 B brotli.
    // PR #1000 measured 1826949 B raw, 541336 B gzip, 467460 B brotli.
    // Merge with main preserves sampler wrapping and signed normal-map scales: raw 1687500 -> 1688600 (measured 1754061); gzip 470600 -> 471000 (measured 487381); brotli 392400 -> 392700 (measured 409002). Governed allowances stay fixed.

    // Worst case for a Chromium page: the WebGPU device dies and the fallback
    // ladder fetches the WebGL chunk on top of everything already loaded. This
    // route exists so the ladder's total download cannot creep.
    //
    // Measured 1_338_846 / 354_457 / 300_037. That is -2_862 raw / -678 gzip /
    // +1_752 brotli against what EVERY Chromium page paid before the split
    // (1_341_708 / 355_135 / 298_285), and it is the same seam cost the WebGL
    // route pays. Only a page whose GPU device actually fails reaches it, and
    // the alternative was a page that renders nothing.
    // Normal-map tiling merged with main measures 1_623_378 / 444_163 / 374_250 bytes.
    // Raise only exceeded targets in 100-byte steps; governed allowances stay fixed.
    // Sampler wrap preservation and signed/zero normal scales measure 1,624,495 / 444,629 / 374,619 raw/gzip/brotli bytes.
  // Raise only exceeded targets in 100-byte steps; governed allowances stay fixed.
  // 31 October 2026 (spectral ocean renderer, supersedes #737): measured raw 1,819,215 / gzip 510,107 / brotli 440,738 bytes; only the exhausted targets move, to their exact minima under the unchanged allowance. This is the spectral ocean renderer's plumbing in the shared Scene3D chunks, not the lazy ocean chunk: the scene normalizer, the lazy-chunk hooks, the graph hand-offs in the ocean passes and the vessel sampler.
  // 9 November 2026 (lazy post-effect chunks: TAA with the WebGL2 motion vectors, depth of field and auto exposure leave the renderer chunks and the monolith for the per-backend postfx chunks): measured raw 1879460 / gzip 531782 / brotli 458070; lock in the saving, targets drop to their exact minima (raw 1857830 -> 1813924, gzip 527234 -> 515398, brotli 451758 -> 441686), allowances unchanged.
  // 2026-12-03 TrackInstances: gzip measured 534813 bytes; target 518392 -> 518429 (overage 37); brotli measured 461665 bytes; target 445222 -> 445281 (overage 59). Allowances unchanged.
  name: "Scene3D Chromium route after a WebGPU device loss (both backends, with labels)",
    files: [
      "bootstrap-runtime.js",
      "bootstrap-feature-engines.js",
      "bootstrap-feature-scene3d.js",
      "bootstrap-feature-scene3d-webgpu.js",
      "bootstrap-feature-scene3d-webgl.js",
      "bootstrap-feature-textlayout.js",
      "bootstrap-feature-scene3d-overlay-dom.js",
    ],
    //
    // Bumped raw 1_345_000 -> 1_360_000, gzip 356_000 -> 360_000, brotli
    // 301_500 -> 305_000 for the WebGPU advanced-feature work, which this route
    // carries in full because it loads both backends. Measured 1_352_437 /
    // 358_721 / 303_558.
    //
    // Ratcheted down raw 1_360_000 -> 1_312_000, gzip 360_000 -> 349_000,
    // brotli 305_000 -> 296_500 for the same two cuts. Measured before
    // 1_352_437 / 358_721 / 303_558; after 1_307_429 / 347_461 / 294_739.
    //
    // Bumped for the audit-branch merge with main, measured across all six chunks
    // this route loads: 1_312_522 raw, 349_822 gzip, 296_096 brotli. Brotli is
    // still INSIDE its ceiling, so that number does not move. Raise only what the
    // measurement actually breaches.
    //
    // Bumped BROTLI ONLY, 296_500 -> 297_500, for the Points and Sprite ray pick
    // in 17-scene-input.ts. Measured after the change: 1_314_212 raw, 350_485
    // gzip, 296_799 brotli. Raw and gzip still fit with 788 and 1_015 bytes to
    // spare, so they do not move. This entry is the reason to measure all three
    // figures from the files: the assertions read raw first, so this brotli
    // overage sat behind a raw overage on another entry and only appeared once
    // that one was fixed.
    //
    // RATCHETED DOWN, raw 1_315_000 -> 1_288_000, gzip 351_500 -> 341_500,
    // brotli 297_500 -> 290_000. This route loads both backends, so the three
    // WebGL-only payloads that left the base chunk cost it nothing; the saving
    // is the compute and decompress chunks, which a mesh scene never fetches.
    // Measured before 1_317_588 / 351_382 / 297_597; after 1_286_429 / 340_870
    // / 288_921, so -31_159 raw, -10_512 gzip and -8_676 brotli.
    //
    // Merged with main's render-truth telemetry and per-object WebGPU
    // pipeline validation (this route loads both backends, so it carries the
    // full cost of both). Ceiling re-set from measurement of the merged
    // route: 1_302_486 / 345_955 / 293_413.
    // Final hydration/lifecycle/telemetry measurement:
    // 1_317_451 / 350_565 / 297_215.
    // Final integrated measurement: 1_359_573 / 363_164 / 307_393.
    // FINAL-FIX-19 exact measurement: 1_360_411 / 363_436 / 307_637.
    // WebGPU point-billboard viewport guards add 138 raw bytes.
    // HTML texture upload settlement plus DOM-region custom-post tracking:
    // exact measured route totals. Merging current main with declarative
    // status bindings, plus main's declarative submit-action fix, brings the
    // exact route total to:
    // 16a memoization rides in through the WebGPU chunk. Exact merged
    // route measurement: 1_388_495 / 372_093 / 314_574.
    // Scene3D first-content reveal exact measurement: 1_389_279 / 372_270 / 314_770.
    // v0.38.0: bumped raw 1_389_279 -> 1_389_406, gzip 372_270 -> 372_309 for
    // the island-VM core shared namespace init guard carried by
    // bootstrap-runtime.js. Brotli headroom unchanged. Exact measurement:
    // 1_389_406 / 372_309 / 314_766.
    //
    // Bumped raw 1_423_404 -> 1_423_418 for the O-series propagation merge.
    // gzip and brotli headroom widened. Measured: 1_423_418 / 380_601 /
    // 321_761.
    //
    // Bumped raw 1_427_755 -> 1_430_000, gzip 381_762 -> 382_700, brotli
    // 322_808 -> 323_700 for the split-GLB overlay merge, quantized
    // _POINT_SIZE decode, memoized manifest parse, and the water source memo
    // paths in both backends. Measured: 1_428_696 raw.
    //
    // Bumped raw 1_430_000 -> 1_432_000 for the WebGL loss-recovery
    // watchdog. gzip and brotli headroom held. Measured: 1_430_756 /
    // 382_685 / 323_648.
    // Bumped raw 1_432_000 -> 1_434_500, gzip 382_700 -> 384_000, brotli
    // 323_700 -> 324_800 for live-bound regions (gosx#217) carried by
    // bootstrap-runtime.js and bootstrap-feature-engines.js. Measured:
    // 1_433_075 / 383_490 / 324_305, plus rounding headroom.
    // Bumped brotli 324_800 -> 325_000 for strict-CSP script metadata in the
    // shared runtime/engines surface. Measured: 1_434_234 / 383_976 / 324_816;
    // raw and gzip remain inside their existing ceilings.
    // Bumped for the four client fixes restored after the main squash.
    // Measured: 1_435_294 / 384_033 / 324_698.
    // v0.52.0 disclosure authority is part of bootstrap-runtime.js. Measured
    // route total: 1_438_516 / 384_979 / 325_541, plus narrow headroom.
    // Indexed BufferGeometry exact measurement: 1_445_136 / 386_720 / 327_045.
    // Live glTF deformation rebuild including node-TRS playback measured
    // 1_448_792 / 387_491 / 327_437; raw and gzip raised with narrow headroom;
    // brotli still under its cap and unchanged.
    // Material IOR authored-key support measured 1_450_030 / 387_957 /
    // 327_956; caps set from measured bytes plus small headroom.
    // Authored specular color plumbing (pre-typed-copy) measured
    // 1_453_600 / 388_683 / 328_506; caps raised with narrow headroom.
    // Measured: 1455773/389325/328976.
    // Specular-intensity alpha texture slice measured 1456499/389429/329035
    // (only raw exceeded; compressed caps kept).
    // Chromium WebGPU-device-loss route measured 1459096/390209/329759;
    // all three caps raised with narrow rounding headroom.
    // Specular-color decoding measured 1459216/390266/329771; caps set to
    // the exact measured values.
    // Specular-color patch measured 1460873/390448/329817; all three caps
    // raised with narrow rounding headroom.
    // Initial shadow allocation fix measured 1461949/390894/330074; all
    // three caps raised with narrow rounding headroom.
    // Final rebuild removed dead activeShadowCount; measured 330165 brotli,
    // so the brotli cap was raised with narrow rounding headroom.
    // Orrery pause/reduced-motion and authored-index fixes measured across
    // this six-chunk route: 1_461_812 / 391_170 / 330_429 raw/gzip/brotli.
    // Raw remains within the existing ceiling; gzip 390_950 -> 391_250 and
    // brotli 330_250 -> 330_650.
    // Bumped raw 1_462_000 -> 1_464_000, gzip 391_250 -> 391_800, brotli
    // 330_650 -> 331_000 for event-mode live binds, region append/prepend,
    // and hub reconnect backoff (gosx#217 extension). Measured:
    // 1_463_242 / 391_617 / 330_847, plus narrow rounding headroom.
    // gosx#217 review follow-up: hub-identity scoping, cue mute, and the
    // region-key/-cursor validation. Measured: 1_463_526 / 391_787 /
    // 331_014; only brotli exceeded, raised with narrow rounding headroom.
    // v0.55.0 navigation reconciliation is shared by the dual-backend route.
    // Measured: 1_465_069 / 393_405 / 332_750.
    // Immutable authored-shader world-bake reuse measures
    // 1_520_168 / 410_167 / 346_528. Only gzip exceeds the existing governed
    // envelope; 393_783 keeps its exact hard limit at 410_167.
    // Typed world-mesh attribute builders measure 1_521_018 / 410_499 /
    // 346_738. Only gzip exceeds that envelope; 394_115 keeps its exact hard
    // limit at 410_499.
    // The opt-in binary instance-transform fast path (scene.InstanceStreamFrame)
    // adds a tiny forwarding method to mount.ts's handle, carried by
    // bootstrap-feature-scene3d.js on this route. Measured:
    // 1_521_189 / 410_555 / 346_843. Only gzip exceeds that envelope;
    // 394_300 keeps narrow rounding headroom.
    // The instance-stream lazy-load bridge (instance-stream-bridge.ts) adds
    // its loader IIFE to bootstrap-feature-scene3d.js, which this route also
    // carries. Measured: 1_523_490 / 411_054 / 347_173. Only gzip exceeds
    // that envelope; 395_200 keeps narrow rounding headroom.
    // Bounding the pending-frame coalescing added a small header-parsing
    // helper to the same loader IIFE. Measured: 1_524_567 / 411_507 /
    // 347_451. Gzip was within 77 bytes of the prior hard limit; 396_000
    // restores real headroom.
    // glTF material-shading parity fixes plus the WebGPU material-uniform
    // struct growth (see the bootstrap.js note above), carried in full by
    // this route since it loads both backends. Measured:
    // 1_529_592 / 412_738 / 348_560. Only gzip exceeds the prior envelope;
    // 397_500 restores headroom. Raw and brotli caps stay put.
    // Retained pose-frame mount hook adds 52 gzip bytes to this route; the
    // instance-stream forwarding method (see above) adds a few more.
    // Perspective spot shadows carry both backends' one-map slots and
    // fail-closed validation on this route. Measured: 1_528_057 / 412_845 /
    // 348_680. Gzip exceeded the prior hard limit; bumped 396_000 ->
    // 400_500. Raw and brotli headroom is unchanged.
    // Custom per-vertex float BufferAttributes carry both backends' custom
    // attribute binding on this route, combining with all of the above on
    // this merge.
    // Perspective spot shadows carry both backends' one-map slots on this
    // route, combining with all of the above on this merge. Measured:
    // 1_535_961 / 415_092 / 350_465. Raw and brotli exceeded the prior hard
    // limit; bumped raw 1_469_000 -> 1_470_500 and brotli 334_000 ->
    // 335_000 for headroom. Gzip headroom is unchanged.
    // The complete motion fix measures 1,608,681 / 438,588 / 369,624 on this
    // route. Reviewed hard-limit headroom is 8,255 / 1,096 / 1,060 bytes.
    // Scene3D node focus proxies and perspective HTML add about 7.7 KB raw to Scene3D routes; targets raised to the measured size plus about 150 bytes of headroom.
    // The focus layer is created lazily and its helpers avoid implicit-any parameters (arguments[n]); targets re-raised to the measured size plus about 150 bytes of headroom.
    // The physical daylight sky (shared GLSL/WGSL scattering and its params) adds measured bytes; targets rise by the smallest 100-byte steps that clear them.
    // The physical sky measures 1_623_811 / 443_829 / 373_776; targets rise by the
    // smallest 100-byte steps that clear the hard limits.
    // Environment.Ocean (the two ocean passes and the shared packing) measures
    // 1_647_917 / 453_183 / 380_631; targets rise by the smallest 100-byte steps.
    // Mip-chain bloom and RenderBeforeModels on top of the ocean: targets rise by the smallest 100-byte steps that clear the measured sizes.
    // Combined main runtime: 1,723,199 raw / 478,194 gzip / 401,518 Brotli bytes.
    // WebGPU detail lifecycle adds 1,086 raw, 314 gzip and 280 Brotli bytes.
    // Raise only breached targets; keep shared governed allowances fixed.
    // Camera easing adds 1,534 raw / 566 gzip / 441 Brotli bytes to this route; only exhausted minimums move;
    // allowances remain unchanged. The camera and motion-frame review fixes add 127 raw / 12 gzip / 80 Brotli bytes
    // to this route; only exhausted minimums move.
    // Ending a camera move on ControlZoom navigation and marking a hydration that threw as failed
    // change this route by +310 raw / +75 gzip / +142 Brotli bytes; only exhausted minimums move.
    // The signal batch changes add 2,779 raw / 829 gzip / 579 Brotli bytes to this route (the lazily
    // decoded store, the batch method, the export publication and the direct batch send); only
    // exhausted minimums move.
    // 2026-10-28: explicit planar-mirror participation changes this route by +671 raw / +147 gzip / +194 Brotli bytes;
    // only exhausted minimums move.
    // The merge with main's planar-mirror change measures 1,814,625 raw, 508,880 gzip and 439,367 Brotli bytes on this route;
    // The merge of main's planar-mirror change with the call mailboxes measures 1,812,069 raw, 508,122 gzip and 438,842 Brotli bytes on this route;
    // only the raw, gzip and Brotli minimums move, to the smallest values that clear them.
    // The merge of main at 0e48b8acd5 (planar-mirror change and call mailboxes) measures 1,814,850 raw, 508,942 gzip and 439,490 Brotli bytes on this route;
    // only the raw, gzip and Brotli minimums move, to the smallest values that clear them.
    // 8 November 2026: the game frame owner measures 1,832,526 raw, 515,199 gzip and 444,816 Brotli bytes on this route;
    // only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 9 November 2026 (merge train 2: the audio mixer, PR 799, merged after PR 793 on main): measures 1,837,121 raw,
    // 516,735 gzip and 446,122 Brotli bytes on this route; both PRs moved these targets, so each is set to its exact minimum.
    // 2026-11-09 Selena scene lighting: Scene3D Chromium route after a WebGPU device loss (both backends, with labels) includes the larger WebGL/WebGPU chunks (on-demand lighting loader and Selena lighting bindings); raw measures 1839582 bytes; only this exhausted target moves (1771585 -> 1774046), allowance unchanged.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1894089; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 9 November 2026 (unshadowed PBR fragment for frames without a shadow slot): measured raw 1894489, gzip 534786 and brotli 460905 on this route; only the exhausted targets move (raw 1828553 -> 1828953, gzip 518270 -> 518402, brotli 444490 -> 444521) under the unchanged allowance.
    // 2026-11-09 Selena surface materials and shared multiscatter BRDF: Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw measures 1855196 bytes; only this exhausted target moves (1774046 -> 1789660), allowance unchanged.
    // train 5 (#806 Selena surface outputs and multiscatter BRDF, merged onto train 4): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1910147; only this exhausted target moves (1828953 -> 1844611), allowance unchanged.
    // train 5 (#822 Selena data textures): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1911999; only this exhausted target moves (1844611 -> 1846463), allowance unchanged.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1916842; only this exhausted target moves (1846463 -> 1851306), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1918972; only this exhausted target moves (1851306 -> 1853436), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt, with the UV1 program choice in sceneWebGLAuthoredProgram): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1918990; only this exhausted target moves (1853436 -> 1853454), allowance unchanged.
    // 2026-11-09 shader warm-up and text atlases (base shims for their opt-in chunks, renderer hooks, WebGPU Selena indexed-draw fix): Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw measures 1896063 bytes; only this exhausted target moves (1828953 -> 1830527), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1920535; only this exhausted target moves (1853454 -> 1854999), allowance unchanged.
    // 9 November 2026 (Environment.Crowds): the crowd chunk loader and environment pass-through in the Scene3D base chunk, one draw and one dispose statement per renderer chunk, and the crowd frame dispatch in the bridge: raw measures 1841049 bytes; only this exhausted target moves (1774046 -> 1775513), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1921983; only this exhausted target moves (1854999 -> 1856447), allowance unchanged.
    // train 5 (#797 gosx export static bundle telemetry check): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1922218; only this exhausted target moves (1856447 -> 1856682), allowance unchanged.
    // train 5 (#809 projected decals and motion blur, on #802's newer renderer code): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1923366; only this exhausted target moves (1856682 -> 1857830), allowance unchanged.
    // 9 November 2026 (PR #834 Scene3D chunk loading, merged with main: the bounded Scene3D chunk wait and feature issue report in the runtime core, the gated-chunk failure report, the terrain/crowd fallback removal, and the WebGPU device-loss re-probe wait): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1880959; only this exhausted target moves (1813924 -> 1815423), allowance unchanged.
    // 10 November 2026 (Scene3D frame scans, merged with v0.60.0 main: the kept water-source scan result, the focus proxies' interactive-object list, crowd partition reuse with its touch contract, and the crowd's frustum culls in their own submit): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1883090; only this exhausted target moves (1815423 -> 1817554), allowance unchanged.
    // 20 November 2026 (gear on joints and per-model material values for athletes, owner-approved 19 Nov 2026): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1892302; the target rises by exactly the measured overage (1823903 -> 1826766), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract closure-free WebGPU helpers): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1892312; only this exhausted target moves (1826766 -> 1826776), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu water helpers into dedicated module): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1892399; only this exhausted target moves (1826776 -> 1826863), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU frame and pass timing): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1894792; only this exhausted target moves (1826863 -> 1829256), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU mesh, skinning, and morph helpers): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1898172; only this exhausted target moves (1829256 -> 1832636), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu uniform and bind group helpers): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1905172; only this exhausted target moves (1832636 -> 1839636), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU target and pipeline helpers): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1906810; only this exhausted target moves (1839636 -> 1841274), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 6b: the PBR, colour, surface, line and points pipeline getters leave the renderer closure on the pipeline state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1910947; only this exhausted target moves (1841274 -> 1845411), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 7: Selena render, compute and post pipelines and bind groups leave the renderer closure with an explicit Selena state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1911904; only this exhausted target moves (1845411 -> 1846368), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 8: water uniforms, bind groups, system lifecycle and quality profile leave the renderer closure with an explicit water state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1916334; only this exhausted target moves (1846368 -> 1850798), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 9: water Selena draw builders and the pool and surface draw passes leave the renderer closure on the water state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1917798; only this exhausted target moves (1850798 -> 1852262), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 10: the water caustics, object texture and shadow passes and updateWaterSystems leave the renderer closure on the water state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1918899; only this exhausted target moves (1852262 -> 1853363), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 11: shadow passes, the PBR draw pass, instanced culling and the instanced draw passes leave the renderer closure with an explicit draw state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1921929; only this exhausted target moves (1853363 -> 1856393), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 12: lines, surfaces, points, compute particles, board labels and the picker leave the renderer closure on the draw state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1925387; only this exhausted target moves (1856393 -> 1859851), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 13: telemetry attributes, frame statistics, error scopes and canvas configuration leave the renderer closure with an explicit telemetry state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1930966; only this exhausted target moves (1859851 -> 1865430), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14a: the closure's remaining helpers, lifecycle and post-processing toggles leave the renderer closure on the state objects): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1933541; only this exhausted target moves (1865430 -> 1868005), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14b: render, dispose, diagnostics and the device handle leave the renderer closure on the root state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1937262; only this exhausted target moves (1868005 -> 1871726), allowance unchanged.
    // Wave A: Chromium dual-backend route exact minimum.
    // Wave C: Chromium device-loss route exact minimum.
    // 3 December 2026 (shared script loader merged with the generated post shaders (#920)): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1810342 against hard limit 1805910; only this exhausted target rises by the measured 4432 bytes (1740374 -> 1744806), allowance unchanged.
    // 3 December 2026 (The Scene3D viewport gate (deferUntil: visible) adds an IntersectionObserver path to the deferred-engine mounter; limits rise by the measured bytes.): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1810449 against hard limit 1810342; only this exhausted target rises by the measured 107 bytes (1744806 -> 1744913), allowance unchanged.
    // 4 December 2026 (pixel surface fit: whole-number scale with a fractional fallback and crisp-only pixelated rendering in the engine mount): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1810624 against hard limit 1810449; only this exhausted target rises by the measured 175 bytes (1744913 -> 1745088), allowance unchanged.
    // 4 December 2026 (lit 2D runtime mount: engine.LitSurface dispatch and the lit2d chunk registration): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1810762 against hard limit 1810624; only this exhausted target rises by the measured 138 bytes (1745088 -> 1745226), allowance unchanged.
    // 6 December 2026 (WebGPU skinned-rig first-use staging (#973) merged with main): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1811658 against hard limit 1810762; only this exhausted target rises by the measured 896 bytes (1745226 -> 1746122), allowance unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992) merged with main): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1814080 against hard limit 1811658; only this exhausted target rises by the measured 2422 bytes (1746122 -> 1748544), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1817539 against hard limit 1814080; only this exhausted target rises by the measured 3459 bytes (1748544 -> 1752003), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1817584 against hard limit 1817539; only this exhausted target rises by the measured 45 bytes (1752003 -> 1752048), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1819658 against hard limit 1817584; only this exhausted target rises by the measured 2074 bytes (1752048 -> 1754122), allowance unchanged.
    // 7 December 2026 (WebGPU startup and GPU pacing): measured raw 1822400 against 1819658; exact passing minimum.
    // NeDO deformables (lazy deformable chunk hooks in mount/webgpu): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) raw 1825175 against hard limit 1822487; only exhausted target rises (+2688), allowance unchanged.
    raw: 1782303, // v0.62+ Wave 3 integrated AAA pipeline exact minimum
    // 2026-11-09 Selena scene lighting: Scene3D Chromium route after a WebGPU device loss (both backends, with labels) includes the larger WebGL/WebGPU chunks (on-demand lighting loader and Selena lighting bindings); gzip measures 517576 bytes; only this exhausted target moves (500351 -> 501192), allowance unchanged.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) gzip 534654; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 2026-11-09 Selena surface materials and shared multiscatter BRDF: Scene3D Chromium route after a WebGPU device loss (both backends, with labels) gzip measures 522257 bytes; only this exhausted target moves (501192 -> 505873), allowance unchanged.
    // train 5 (#806 Selena surface outputs and multiscatter BRDF, merged onto train 4): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) gzip 539570; only this exhausted target moves (518402 -> 523186), allowance unchanged.
    // train 5 (#822 Selena data textures): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) gzip 540417; only this exhausted target moves (523186 -> 524033), allowance unchanged.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) gzip 541695; only this exhausted target moves (524033 -> 525311), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) gzip 542305; only this exhausted target moves (525311 -> 525921), allowance unchanged.
    // 2026-11-09 shader warm-up and text atlases (base shims for their opt-in chunks, renderer hooks, WebGPU Selena indexed-draw fix): Scene3D Chromium route after a WebGPU device loss (both backends, with labels) gzip measures 535373 bytes; only this exhausted target moves (518402 -> 518989), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) gzip 542951; only this exhausted target moves (525921 -> 526567), allowance unchanged.
    // 9 November 2026 (Environment.Crowds): the crowd chunk loader and environment pass-through in the Scene3D base chunk, one draw and one dispose statement per renderer chunk, and the crowd frame dispatch in the bridge: gzip measures 517980 bytes; only this exhausted target moves (501192 -> 501596), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) gzip 543206; only this exhausted target moves (526567 -> 526822), allowance unchanged.
    // train 5 (#797 gosx export static bundle telemetry check): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) gzip 543295; only this exhausted target moves (526822 -> 526911), allowance unchanged.
    // train 5 (#809 projected decals and motion blur, on #802's newer renderer code): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) gzip 543618; only this exhausted target moves (526911 -> 527234), allowance unchanged.
    // 9 November 2026 (PR #834 Scene3D chunk loading, merged with main: the bounded Scene3D chunk wait and feature issue report in the runtime core, the gated-chunk failure report, the terrain/crowd fallback removal, and the WebGPU device-loss re-probe wait): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) gzip 532319; only this exhausted target moves (515398 -> 515935), allowance unchanged.
    // 10 November 2026 (Scene3D frame scans, merged with v0.60.0 main: the kept water-source scan result, the focus proxies' interactive-object list, crowd partition reuse with its touch contract, and the crowd's frustum culls in their own submit): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) gzip 533087; only this exhausted target moves (515935 -> 516703), allowance unchanged.
    // 19 November 2026 (per-model morph weights for athletes, owner-approved 19 Nov 2026): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) gzip 535033; the target rises by exactly the measured overage (518267 -> 518649), allowance unchanged.
    // 20 November 2026 (gear on joints and per-model material values for athletes, owner-approved 19 Nov 2026): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) gzip 536037; the target rises by exactly the measured overage (518649 -> 519653), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract closure-free WebGPU helpers): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 536487; only this exhausted target moves (519653 -> 520103), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu water helpers into dedicated module): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 536751; only this exhausted target moves (520103 -> 520367), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU frame and pass timing): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 537267; only this exhausted target moves (520367 -> 520883), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU mesh, skinning, and morph helpers): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 537876; only this exhausted target moves (520883 -> 521492), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu uniform and bind group helpers): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 538754; only this exhausted target moves (521492 -> 522370), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU target and pipeline helpers): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 538897; only this exhausted target moves (522370 -> 522513), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 6b: the PBR, colour, surface, line and points pipeline getters leave the renderer closure on the pipeline state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 539414; only this exhausted target moves (522513 -> 523030), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 7: Selena render, compute and post pipelines and bind groups leave the renderer closure with an explicit Selena state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 540032; only this exhausted target moves (523030 -> 523648), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 8: water uniforms, bind groups, system lifecycle and quality profile leave the renderer closure with an explicit water state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 540386; only this exhausted target moves (523648 -> 524002), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 8: water uniforms, bind groups, system lifecycle and quality profile leave the renderer closure with an explicit water state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 540393; only this exhausted target moves (524002 -> 524009), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 9: water Selena draw builders and the pool and surface draw passes leave the renderer closure on the water state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 540461; only this exhausted target moves (524009 -> 524077), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 10: the water caustics, object texture and shadow passes and updateWaterSystems leave the renderer closure on the water state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 540721; only this exhausted target moves (524077 -> 524337), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 11: shadow passes, the PBR draw pass, instanced culling and the instanced draw passes leave the renderer closure with an explicit draw state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 541391; only this exhausted target moves (524337 -> 525007), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 13: telemetry attributes, frame statistics, error scopes and canvas configuration leave the renderer closure with an explicit telemetry state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 541876; only this exhausted target moves (525007 -> 525492), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14a: the closure's remaining helpers, lifecycle and post-processing toggles leave the renderer closure on the state objects): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 542251; only this exhausted target moves (525492 -> 525867), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14b: render, dispose, diagnostics and the device handle leave the renderer closure on the root state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 542321; only this exhausted target moves (525867 -> 525937), allowance unchanged.
    // Render split (encodeWebGPUPostAndFrameEnd moves post-processing and the frame-end marker out of render), measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 542372; the target rises by exactly the measured overage (525937 -> 525988), allowance unchanged.
    // Uchimura (GT) tone curve with the exact sRGB encode and a one-code dither on both renderers, measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 542776; the target rises by exactly the measured overage (525988 -> 526392), allowance unchanged.
    // WebGPU frame counters (21 Nov 2026): the shadow-caster count survives the frame-stats reset, and each frame publishes the sample count and target format it drew with; measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 542919; the target rises by exactly the measured overage (526392 -> 526535), allowance unchanged.
    // WebGL skinned shadow casters (22 Nov 2026): skinned casters draw their animated pose into the WebGL shadow maps; measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 543369; the target rises by exactly the measured overage (526535 -> 526985), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 543978; the target rises by exactly the measured overage (526985 -> 527594), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 544016; the target rises by exactly the measured overage (527596 -> 527632), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 544364; the target rises by exactly the measured overage (527632 -> 527980), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 544890; the target rises by exactly the measured overage (528025 -> 528506), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 544891; the target rises by exactly the measured overage (528506 -> 528507), allowance unchanged.
    // Post effect parameter patch command (SCENE_CMD_SET_POST_EFFECT_PARAMS: the command, its validation and its counters), measured overage: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 545305; the target rises by exactly the measured overage (528507 -> 528921), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 545318 (a Selena URL texture on WebGPU gets the standard material texture sampler); the target rises by exactly the measured overage (528921 -> 528934), allowance unchanged.
    // Scene readiness report (FrameStats pending and failed resources, complete frames, the first-complete-frame event, and each renderer's texture readiness count), measured overage: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 545972; the target rises by exactly the measured overage (528934 -> 529588), allowance unchanged.
    // Wave A: Chromium dual-backend route exact minimum.
    // Wave C: Chromium device-loss route exact minimum (+1 B after 2026-11-30 ocean+clouds WGSL fix; measured 583463, allowance unchanged).
    // 3 December 2026 (shared script loader merged with the generated post shaders (#920)): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) gzip 535924 against hard limit 534432; only this exhausted target rises by the measured 1492 bytes (518048 -> 519540), allowance unchanged.
    // 3 December 2026 (The Scene3D viewport gate (deferUntil: visible) adds an IntersectionObserver path to the deferred-engine mounter; limits rise by the measured bytes.): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) gzip 535956 against hard limit 535924; only this exhausted target rises by the measured 32 bytes (519540 -> 519572), allowance unchanged.
    // 4 December 2026 (pixel surface fit: whole-number scale with a fractional fallback and crisp-only pixelated rendering in the engine mount): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 536013 against hard limit 535956; only this exhausted target rises by the measured 57 bytes (519572 -> 519629), allowance unchanged.
    // 4 December 2026 (lit 2D runtime mount: engine.LitSurface dispatch and the lit2d chunk registration): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 536062 against hard limit 536013; only this exhausted target rises by the measured 49 bytes (519629 -> 519678), allowance unchanged.
    // 6 December 2026 (WebGPU skinned-rig first-use staging (#973) merged with main): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 536302 against hard limit 536062; only this exhausted target rises by the measured 240 bytes (519678 -> 519918), allowance unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992) merged with main): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 536899 against hard limit 536302; only this exhausted target rises by the measured 597 bytes (519918 -> 520515), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 538177 against hard limit 536899; only this exhausted target rises by the measured 1278 bytes (520515 -> 521793), allowance unchanged.
    // 6 December 2026 (Scene3D overlay helpers moved next to their callers): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 538186 against hard limit 538177; only this exhausted target rises by the measured 9 bytes (521793 -> 521802), allowance unchanged.
    // 6 December 2026 (Scene3D overlay helpers moved next to their callers): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 538197 against hard limit 538186; only this exhausted target rises by the measured 11 bytes (521802 -> 521813), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 538846 against hard limit 538197; only this exhausted target rises by the measured 649 bytes (521813 -> 522462), allowance unchanged.
    // 7 December 2026 (WebGPU startup, GPU pacing, review fixes): measured gzip 540005; exact passing minimum.
    // NeDO deformables (lazy deformable chunk hooks in mount/webgpu): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 540466 against hard limit 540005; only exhausted target rises (+461), allowance unchanged.
    // NeDO deformables native Selena/PBR pass, TAA velocity hook, and backface orientation: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).gz gzip 540489 against hard limit 540471; only exhausted target rises (+18), allowance unchanged.
    // The deformable Selena owner change measures 540539 B gzip.
    // Wave B WebGPU upgrades (S3D-13, S3D-44, S3D-47, S3D-50) and Wave A/C changes: gzip 530921 -> 531349, exact passing minimum, allowance unchanged.
    // Wave 8 Scene3D overhaul (gpt-6-luna): exhausted gzip target moves 532168 -> 532790 (measured 549174), allowance unchanged.
    // Wave 9 next-gen rendering (gpt-6-luna): exhausted gzip target moves 532790 -> 533487 (measured 549871), allowance unchanged.
    // Wave 11 Scene3D beauty overhaul (gpt-6-luna): exhausted gzip target moves 534252 -> 534970 (measured 551354), allowance unchanged.
    // Wave 12 Scene3D rendering upgrade (gpt-6-luna): exhausted gzip target moves 534970 -> 535263 (measured 551647), allowance unchanged.
    gzip: 537597,
    // The PBR binding also changes the dual-backend Brotli sum: 401,686 bytes.
    // Merged dual-backend sources measure 417,218 Brotli bytes; raise only this target by 1,330 B under the unchanged allowance.
    // The combined renderer route measures 418623 Brotli bytes; allowance unchanged.
    // 2026-11-09 Selena scene lighting: Scene3D Chromium route after a WebGPU device loss (both backends, with labels) includes the larger WebGL/WebGPU chunks (on-demand lighting loader and Selena lighting bindings); brotli measures 446554 bytes; only this exhausted target moves (429738 -> 430170), allowance unchanged.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) brotli 460874; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 2026-11-09 Selena surface materials and shared multiscatter BRDF: Scene3D Chromium route after a WebGPU device loss (both backends, with labels) brotli measures 450410 bytes; only this exhausted target moves (430170 -> 434026), allowance unchanged.
    // train 5 (#806 Selena surface outputs and multiscatter BRDF, merged onto train 4): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) brotli 464657; only this exhausted target moves (444521 -> 448273), allowance unchanged.
    // train 5 (#822 Selena data textures): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) brotli 464993; only this exhausted target moves (448273 -> 448609), allowance unchanged.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) brotli 466329; only this exhausted target moves (448609 -> 449945), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) brotli 466906; only this exhausted target moves (449945 -> 450522), allowance unchanged.
    // 2026-11-09 shader warm-up and text atlases (base shims for their opt-in chunks, renderer hooks, WebGPU Selena indexed-draw fix): Scene3D Chromium route after a WebGPU device loss (both backends, with labels) brotli measures 461291 bytes; only this exhausted target moves (444521 -> 444907), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) brotli 467318; only this exhausted target moves (450522 -> 450934), allowance unchanged.
    // 9 November 2026 (Environment.Crowds): the crowd chunk loader and environment pass-through in the Scene3D base chunk, one draw and one dispose statement per renderer chunk, and the crowd frame dispatch in the bridge: brotli measures 447141 bytes; only this exhausted target moves (430170 -> 430757), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) brotli 467724; only this exhausted target moves (450934 -> 451340), allowance unchanged.
    // train 5 (#797 gosx export static bundle telemetry check): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) brotli 467901; only this exhausted target moves (451340 -> 451517), allowance unchanged.
    // train 5 (#809 projected decals and motion blur, on #802's newer renderer code): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) brotli 468142; only this exhausted target moves (451517 -> 451758), allowance unchanged.
    // 9 November 2026 (PR #834 Scene3D chunk loading, merged with main: the bounded Scene3D chunk wait and feature issue report in the runtime core, the gated-chunk failure report, the terrain/crowd fallback removal, and the WebGPU device-loss re-probe wait): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) brotli 458550; only this exhausted target moves (441686 -> 442166), allowance unchanged.
    // 10 November 2026 (Scene3D frame scans, merged with v0.60.0 main: the kept water-source scan result, the focus proxies' interactive-object list, crowd partition reuse with its touch contract, and the crowd's frustum culls in their own submit): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) brotli 459220; only this exhausted target moves (442166 -> 442836), allowance unchanged.
    // 19 November 2026 (per-model morph weights for athletes, owner-approved 19 Nov 2026): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) brotli 460910; the target rises by exactly the measured overage (444350 -> 444526), allowance unchanged.
    // 20 November 2026 (gear on joints and per-model material values for athletes, owner-approved 19 Nov 2026): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) brotli 461275; the target rises by exactly the measured overage (444526 -> 444891), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract closure-free WebGPU helpers): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 461478; only this exhausted target moves (444891 -> 445094), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU frame and pass timing): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 461597; only this exhausted target moves (445094 -> 445213), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU mesh, skinning, and morph helpers): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 461936; only this exhausted target moves (445213 -> 445552), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu uniform and bind group helpers): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 462651; only this exhausted target moves (445552 -> 446267), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU target and pipeline helpers): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 462806; only this exhausted target moves (446267 -> 446422), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 6b: the PBR, colour, surface, line and points pipeline getters leave the renderer closure on the pipeline state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 463161; only this exhausted target moves (446422 -> 446777), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 7: Selena render, compute and post pipelines and bind groups leave the renderer closure with an explicit Selena state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 463373; only this exhausted target moves (446777 -> 446989), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 8: water uniforms, bind groups, system lifecycle and quality profile leave the renderer closure with an explicit water state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 463845; only this exhausted target moves (446989 -> 447461), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 9: water Selena draw builders and the pool and surface draw passes leave the renderer closure on the water state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 464185; only this exhausted target moves (447461 -> 447801), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 10: the water caustics, object texture and shadow passes and updateWaterSystems leave the renderer closure on the water state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 464399; only this exhausted target moves (447801 -> 448015), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 11: shadow passes, the PBR draw pass, instanced culling and the instanced draw passes leave the renderer closure with an explicit draw state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 464797; only this exhausted target moves (448015 -> 448413), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 12: lines, surfaces, points, compute particles, board labels and the picker leave the renderer closure on the draw state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 465013; only this exhausted target moves (448413 -> 448629), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 13: telemetry attributes, frame statistics, error scopes and canvas configuration leave the renderer closure with an explicit telemetry state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 465522; only this exhausted target moves (448629 -> 449138), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14a: the closure's remaining helpers, lifecycle and post-processing toggles leave the renderer closure on the state objects): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 465602; only this exhausted target moves (449138 -> 449218), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14b: render, dispose, diagnostics and the device handle leave the renderer closure on the root state object): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 466169; only this exhausted target moves (449218 -> 449785), allowance unchanged.
    // whole-frame GPU timing on tile GPUs, a frame-end marker that loads the presented image (measured overage, approved by the coordinator under decision 0019): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 466316; the target rises by exactly the measured overage (449785 -> 449932), allowance unchanged.
    // Render split (encodeWebGPUPostAndFrameEnd moves post-processing and the frame-end marker out of render), measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 466614; the target rises by exactly the measured overage (449932 -> 450230), allowance unchanged.
    // Uchimura (GT) tone curve with the exact sRGB encode and a one-code dither on both renderers, measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 467040; the target rises by exactly the measured overage (450230 -> 450656), allowance unchanged.
    // WebGPU frame counters (21 Nov 2026): the shadow-caster count survives the frame-stats reset, and each frame publishes the sample count and target format it drew with; measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 467059; the target rises by exactly the measured overage (450656 -> 450675), allowance unchanged.
    // WebGL skinned shadow casters (22 Nov 2026): skinned casters draw their animated pose into the WebGL shadow maps; measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 467413; the target rises by exactly the measured overage (450675 -> 451029), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 467514; the target rises by exactly the measured overage (451029 -> 451130), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 467994; the target rises by exactly the measured overage (451130 -> 451610), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 468102; the target rises by exactly the measured overage (451655 -> 451718), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 468253; the target rises by exactly the measured overage (451718 -> 451869), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 468706; the target rises by exactly the measured overage (451908 -> 452322), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 468735; the target rises by exactly the measured overage (452322 -> 452351), allowance unchanged.
    // Post effect parameter patch command (SCENE_CMD_SET_POST_EFFECT_PARAMS: the command, its validation and its counters), measured overage: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 469230; the target rises by exactly the measured overage (452351 -> 452846), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 469266 (a Selena URL texture on WebGPU gets the standard material texture sampler); the target rises by exactly the measured overage (452846 -> 452882), allowance unchanged.
    // Scene readiness report (FrameStats pending and failed resources, complete frames, the first-complete-frame event, and each renderer's texture readiness count), measured overage: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 469568; the target rises by exactly the measured overage (452882 -> 453184), allowance unchanged.
    // Exact Scene3D sRGB transfers bring the route's Brotli total to 469688 bytes.
    // Wave A: Chromium dual-backend route exact minimum.
    // Wave C: Chromium device-loss route exact minimum.
    // 3 December 2026 (shared script loader merged with the generated post shaders (#920)): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) brotli 462805 against hard limit 461538; only this exhausted target rises by the measured 1267 bytes (445154 -> 446421), allowance unchanged.
    // 3 December 2026 (The Scene3D viewport gate (deferUntil: visible) adds an IntersectionObserver path to the deferred-engine mounter; limits rise by the measured bytes.): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels) brotli 462836 against hard limit 462805; only this exhausted target rises by the measured 31 bytes (446421 -> 446452), allowance unchanged.
    // 4 December 2026 (pixel surface fit: whole-number scale with a fractional fallback and crisp-only pixelated rendering in the engine mount): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 462876 against hard limit 462836; only this exhausted target rises by the measured 40 bytes (446452 -> 446492), allowance unchanged.
    // 4 December 2026 (lit 2D runtime mount: engine.LitSurface dispatch and the lit2d chunk registration): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 462958 against hard limit 462876; only this exhausted target rises by the measured 82 bytes (446492 -> 446574), allowance unchanged.
    // 6 December 2026 (WebGPU skinned-rig first-use staging (#973) merged with main): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 463209 against hard limit 462958; only this exhausted target rises by the measured 251 bytes (446574 -> 446825), allowance unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992) merged with main): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 463483 against hard limit 463209; only this exhausted target rises by the measured 274 bytes (446825 -> 447099), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 464719 against hard limit 463483; only this exhausted target rises by the measured 1236 bytes (447099 -> 448335), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 465382 against hard limit 464719; only this exhausted target rises by the measured 663 bytes (448335 -> 448998), allowance unchanged.
    // 7 December 2026 (WebGPU startup and GPU pacing): measured brotli 466124 against 465382; exact passing minimum.
    // NeDO deformables native Selena/PBR pass routing: measured Scene3D Chromium route after a WebGPU device loss (both backends, with labels).br brotli 466737 against hard limit 466659; only exhausted target rises (+78), allowance unchanged.
    // Wave B WebGPU upgrades (S3D-13, S3D-44, S3D-47, S3D-50) and Wave A/C changes: brotli 456055 -> 456662, exact passing minimum, allowance unchanged.
    // Wave 8 Scene3D overhaul (gpt-6-luna): exhausted brotli target moves 456915 -> 457952 (measured 474336), allowance unchanged.
    // Wave 9 next-gen rendering (gpt-6-luna): exhausted brotli target moves 457952 -> 458658 (measured 475042), allowance unchanged.
    // Wave 11 Scene3D beauty overhaul (gpt-6-luna): exhausted brotli target moves 459441 -> 459722 (measured 476106), allowance unchanged.
    // Wave 12 Scene3D rendering upgrade (gpt-6-luna): exhausted brotli target moves 459722 -> 460011 (measured 476395), allowance unchanged.
    brotli: 461940,
  },
  // Volume transmission adds 8052 raw / 2713 gzip / 1689 Brotli bytes for scene capture, mip filtering and volume controls. Targets move only by this measured delta.
  // Integrated renderer changes: raw 1220200 -> 1227800 (measured 1289171); gzip 335300 -> 337500 (measured 353851); brotli 279200 -> 280800 (measured 294775). Existing allowances stay fixed.
  // Integrated renderer changes: raw 1227800 -> 1227900 (measured 1289196). Existing allowances stay fixed.
  // Integrated renderer changes: raw 1227900 -> 1231500 (measured 1293026); gzip 337500 -> 338700 (measured 355053); brotli 280800 -> 281700 (measured 295732). Existing allowances stay fixed.
  // Integrated renderer changes: brotli 281700 -> 281800 (measured 295806). Existing allowances stay fixed.
  // Integrated performance governor and retained geometry: raw 1231500 -> 1232100 (measured 1293656); gzip 338700 -> 339000 (measured 355296); brotli 281800 -> 282000 (measured 296085). Existing allowances stay fixed.
  // 2026-12-03 shared Selena post passes: measured raw 1314416, gzip 386164, brotli 330866 bytes.
  // Only exhausted targets move to their exact minima; allowance policy is unchanged.
  // 2026-12-03 shared Selena post passes: measured raw 1314549, gzip 386220, brotli 330995 bytes.
  // Only exhausted targets move to their exact minima; allowance policy is unchanged.
  // PR #964 measured 1343212 B raw, 395056 B gzip, 338522 B brotli.
  {
    // PR #975 measured 1335105 B raw, 392830 B gzip, 336790 B brotli.
    // PR #1001 measured 1330259 B raw, 391496 B gzip, 335643 B brotli.
    // PR #1000 measured 1328448 B raw, 390814 B gzip, 335067 B brotli.
    // Merge with main preserves sampler wrapping and signed normal-map scales: raw 1234000 -> 1234700 (measured 1296357); gzip 339500 -> 339900 (measured 356214); brotli 282500 -> 282900 (measured 296946). Governed allowances stay fixed.

    // The minimal Scene3D page: a WebGPU hero or product view with no islands,
    // no realtime hub and no text labels. It fetches the runtime, the base
    // scene3d chunk and the WebGPU renderer, and nothing else. This is the
    // floor of the Scene3D product, and it was never measured before.
    //
    // Measured 1_012_865 / 264_049 / 221_597 after two cuts: the duplicate
    // copy of 10-runtime-scene-utils.ts and the dev-only strict SceneIR
    // validator. Before those cuts the same route was 1_060_126 / 275_974 /
    // 230_890.
    //
    // The base chunk still dominates this route. 16b-scene-compute.js,
    // 15b-scene-planner.ts and 17-scene-input.ts are conditional capability
    // that a hero scene never runs, and the server already computes the
    // verdict for each one. Gating them is the next cut.
    // Normal-map tiling merged with main measures 1_216_575 / 329_386 / 275_255 bytes.
    // Raise only exceeded targets in 100-byte steps; governed allowances stay fixed.
    // Sampler wrap preservation and signed/zero normal scales measure 1,217,332 / 329,751 / 275,600 raw/gzip/brotli bytes.
  // Raise only exceeded targets in 100-byte steps; governed allowances stay fixed.
    // Detail cache lifecycle adds 1,086 raw / 314 gzip / 280 Brotli WebGPU bytes.
    // Raise only breached measured targets; the size policy stays fixed.
  // 31 October 2026 (spectral ocean renderer, supersedes #737): measured raw 1,365,637 / gzip 378,415 / brotli 324,059 bytes; only the exhausted targets move, to their exact minima under the unchanged allowance. This is the spectral ocean renderer's plumbing in the shared Scene3D chunks, not the lazy ocean chunk: the scene normalizer, the lazy-chunk hooks, the graph hand-offs in the ocean passes and the vessel sampler.
    // 9 November 2026 (lazy post-effect chunks: TAA with the WebGL2 motion vectors, depth of field and auto exposure leave the renderer chunks and the monolith for the per-backend postfx chunks): measured raw 1409914 / gzip 394518 / brotli 337097; lock in the saving, targets drop to their exact minima (raw 1370684 -> 1344378, gzip 384766 -> 378134, brotli 326350 -> 321044), allowances unchanged.
    name: "Scene3D minimal route (WebGPU, no islands, no hub, no labels)",
    files: [
      "bootstrap-runtime.js",
      "bootstrap-feature-scene3d.js",
      "bootstrap-feature-scene3d-webgpu.js",
    ],
    //
    // Bumped for the audit-branch merge with main, measured across the three
    // chunks this route loads: 1_017_796 raw, 266_374 gzip, 223_003 brotli. The
    // brotli figure passed its ceiling by 3 bytes, which is why every ceiling gets
    // measured instead of inferred from whichever assertion fails first.
    //
    // RATCHETED DOWN, raw 1_019_500 -> 951_000, gzip 268_000 -> 247_500, brotli
    // 225_000 -> 208_000. This is the headline of the per-feature split, and it
    // is the route the "no free lunch" rule is really about: a hero scene with
    // one cube and one directional light.
    //
    // Four payloads left this route. Three followed the WebGL renderer it never
    // loads (the legacy vertex-colour renderer, the texture-unit table and the
    // Radiance HDR decoder); two became gated chunks it never fetches (the
    // particle systems with the GPU cull, and the quantized decoder with the
    // point generators).
    //
    // Measured before 1_022_862 / 267_934 / 224_504; after 949_348 / 246_979 /
    // 207_234. That is -73_514 raw, -20_955 gzip and -17_270 brotli, or 7.8% of
    // the gzip a minimal Scene3D page downloads. Both figures come from the same
    // bootstrap-src snapshot, so the concurrent WebGPU probe and ray-pick work
    // sits in both columns and cannot flatter the delta.
    //
    // What is left is not conditional capability. 10-runtime-scene-core.js is
    // still 26_933 gzip of this route, and an inventory of its 230 functions
    // found the largest region to be the render-bundle lowering every backend
    // runs. Splitting it further needs per-node-kind gating (water, HTML
    // overlay, sprites), and each of those is reachable from a scene command
    // after mount, so the gate must be a fetch-and-retry rather than a refusal.
    //
    // Merged with main's render-truth telemetry and per-object WebGPU
    // pipeline validation (this route carries bootstrap-feature-scene3d.js
    // and bootstrap-feature-scene3d-webgpu.js). Ceiling re-set from
    // measurement of the merged route: 961_953 / 251_033 / 210_741.
    // Final hydration/lifecycle/telemetry measurement:
    // 976_489 / 255_516 / 214_470.
    // Final integrated measurement: 1_003_741 / 263_342 / 220_781.
    // FINAL-FIX-19 exact measurement: 1_004_671 / 263_566 / 221_062.
    // WebGPU point-billboard viewport guards measure 1_004_809 / 263_568 /
    // 220_952; Brotli remains under its existing ceiling.
    // HTML texture upload settlement plus DOM-region custom-post tracking:
    // exact measured route totals. Merging current main with declarative
    // status bindings, plus main's declarative submit-action fix, brings the
    // exact route total to:
    // 16a memoization rides in through the WebGPU chunk. Exact merged
    // route measurement: 1_029_823 / 271_279 / 227_216.
    // Scene3D first-content reveal exact measurement: 1_030_607 / 271_456 / 227_412.
    // v0.38.0: bumped raw 1_030_607 -> 1_030_734, gzip 271_456 -> 271_495 for
    // the island-VM core shared namespace init guard carried by
    // bootstrap-runtime.js. Brotli headroom unchanged. Exact measurement:
    // 1_030_734 / 271_495 / 227_408.
    //
    // Bumped raw 1_057_692 -> 1_057_706, gzip 278_510 -> 278_511, brotli
    // 233_174 -> 233_266 for the O-series propagation merge (Stack 04's dual
    // navigation dispatch/guard folded in with Stack 05's mailbox work).
    // Measured: 1_057_706 / 278_511 / 233_266.
    //
    // Bumped raw 1_062_110 -> 1_064_000, gzip 279_663 -> 280_400, brotli
    // 234_301 -> 235_000 for the split-GLB overlay merge, quantized
    // _POINT_SIZE decode, and memoized manifest parse. Measured: 1_063_051
    // raw.
    //
    // Bumped raw 1_064_000 -> 1_066_000, gzip 280_400 -> 280_900, brotli
    // 235_000 -> 235_500 for the WebGL loss-recovery watchdog. Measured:
    // 1_065_111 / 280_593 / 235_162.
    // Bumped raw 1_066_000 -> 1_068_000, gzip 280_900 -> 281_800, brotli
    // 235_500 -> 236_200 for live-bound regions' data-gosx-live-* text
    // binding (gosx#217), carried by bootstrap-runtime.js — this route
    // does not load bootstrap-feature-engines.js, so it does not carry the
    // regions.ts polling addition. Measured: 1_067_430 / 281_398 / 235_819,
    // plus rounding headroom.
    // Bumped raw 1_068_000 -> 1_069_000, gzip 281_800 -> 282_000, and brotli
    // 236_200 -> 236_500 for strict-CSP script metadata and active-document
    // nonce propagation in bootstrap-runtime.js. Measured:
    // 1_068_479 / 281_845 / 236_276.
    // Bumped for the restored client fixes. Measured: 1_069_539 / 281_902 / 236_158.
    // v0.52.0 disclosure authority is part of bootstrap-runtime.js. Measured
    // route total: 1_072_761 / 282_848 / 237_001, plus narrow headroom.
    // Indexed BufferGeometry exact measurement: 1_077_339 / 284_115 / 238_211.
    // Live glTF deformation rebuild including node-TRS playback measured
    // 1_080_995 / 284_886 / 238_603; raw and gzip raised with narrow headroom;
    // brotli still under its cap and unchanged.
    // Material IOR authored-key support measured 1_081_919 / 285_218 /
    // 239_012; caps set from measured bytes plus small headroom.
    // Authored specular color plumbing (pre-typed-copy) measured
    // 1_085_489 / 285_944 / 239_562; caps raised with narrow headroom.
    // Measured: 1086596/286279/239719.
    // Specular-intensity alpha texture slice measured 1087322/286383/239778
    // (only raw exceeded; compressed caps kept).
    // Minimal WebGPU route measured 1089919/287163/240502; all three caps
    // raised with narrow rounding headroom.
    // Specular-color decoding measured 1090039/287220/240514; caps set to
    // the exact measured values.
    // Bumped raw 1_090_039 -> 1_091_500, gzip 287_220 -> 287_800, brotli
    // 240_514 -> 241_000 for event-mode live binds, region append/prepend,
    // and hub reconnect backoff (gosx#217 extension). Measured:
    // 1_090_507 / 287_567 / 240_809, plus narrow rounding headroom.
    // Group.Scale replay: merged main measured 1_090_791 / 287_737 / 240_976
    // (24 B Brotli spare). The affine renderer composition initially measured
    // 1_087_665 / 287_600 / 241_075; two semantics-preserving Selena pipeline
    // deduplications reduce that to 1_087_427 / 287_618 / 241_009. The fully
    // R0-compliant extraction (including point-parent and pipeline-signature
    // helpers) finishes at 1_087_602 / 287_646 / 241_071. Move only Brotli to
    // the next 100-byte boundary (29 B headroom); raw/gzip stay fixed. The
    // overlapping R0 base+WebGPU renderer set moves 205_089 -> 205_200 from
    // its exact-zero main margin to cover the same 205_182 composition (18 B).
    // Solid selected-mesh highlighting measures 241_200 Brotli on this route;
    // retain one 100-byte step of reviewed headroom.
    // v0.55.0 navigation reconciliation plus Scene3D command-diff reuse.
    // Measured: 1_093_330 / 289_512 / 242_867.
    // Perspective spot shadows plus custom per-vertex float BufferAttributes
    // (WebGPU side of both) combine on this merge. Measured:
    // 1_141_513 / 304_230 / 254_461. Only gzip exceeded the prior hard
    // limit; bumped 289_700 -> 290_000 for headroom.
    // glTF material-shading parity fixes (WebGPU side) combine with the
    // above on this merge. Measured: 1_143_495 / 304_706 / 254_874. Only
    // gzip exceeded the prior hard limit; bumped 290_000 -> 290_500 for
    // headroom.
    // Motion-frame dispatch and adaptive frame pacing both add code to this
    // route. The build with frame caching measures 1_148_054 / 306_276 /
    // 256_268.
    // The complete motion fix measures 1,202,669 / 324,104 / 270,997 on this
    // route. Reviewed hard-limit headroom is 2,941 / 1,081 / 1,058 bytes.
    // Scene3D node focus proxies and perspective HTML add about 7.7 KB raw to Scene3D routes; targets raised to the measured size plus about 150 bytes of headroom.
    // The focus layer is created lazily and its helpers avoid implicit-any parameters (arguments[n]); targets re-raised to the measured size plus about 150 bytes of headroom.
    // The physical daylight sky (shared GLSL/WGSL scattering and its params) adds measured bytes; targets rise by the smallest 100-byte steps that clear them.
    // The physical sky measures 1_217_282 / 329_134 / 274_908; targets rise by the
    // smallest 100-byte steps that clear the hard limits.
    // Mip-chain bloom and RenderBeforeModels on top of the ocean: targets rise by the smallest 100-byte steps that clear the measured sizes.
    // The same WebGPU chunk adds 74 gzip bytes to this route; retain its
    // other targets and the governed allowance.
    // Camera easing adds 1,534 raw / 566 gzip / 441 Brotli bytes to this route; only exhausted minimums move;
    // allowances remain unchanged. The camera and motion-frame review fixes add 127 raw / 12 gzip / 80 Brotli bytes
    // to this route; only exhausted minimums move.
    // Ending a camera move on ControlZoom navigation and marking a hydration that threw as failed
    // change this route by +310 raw / +75 gzip / +142 Brotli bytes; only exhausted minimums move.
    // The signal batch changes add 1,789 raw / 506 gzip / 330 Brotli bytes to this route (the
    // lazily decoded store, the batch method and the export publication); only exhausted minimums move.
    // 2026-10-28: explicit planar-mirror participation changes this route by +671 raw / +147 gzip / +194 Brotli bytes;
    // only exhausted minimums move.
    // 8 November 2026: the game frame owner measures 1,374,369 raw, 381,837 gzip and 326,814 Brotli bytes on this route;
    // only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 9 November 2026 (merge train 2: the audio mixer, PR 799, merged after PR 793 on main): measures 1,378,964 raw,
    // 383,373 gzip and 328,120 Brotli bytes on this route; both PRs moved these targets, so each is set to its exact minimum.
    // 2026-11-09 Selena scene lighting: Scene3D minimal route (WebGPU, no islands, no hub, no labels) includes the larger WebGL/WebGPU chunks (on-demand lighting loader and Selena lighting bindings); raw measures 1380080 bytes; only this exhausted target moves (1313428 -> 1314544), allowance unchanged.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1419010; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 9 November 2026 (unshadowed PBR fragment for frames without a shadow slot): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1419410; only this exhausted target moves (1353474 -> 1353874) under the unchanged allowance.
    // 2026-11-09 Selena surface materials and shared multiscatter BRDF: Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw measures 1387944 bytes; only this exhausted target moves (1314544 -> 1322408), allowance unchanged.
    // train 5 (#806 Selena surface outputs and multiscatter BRDF, merged onto train 4): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1427312; only this exhausted target moves (1353874 -> 1361776), allowance unchanged.
    // train 5 (#822 Selena data textures): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1428385; only this exhausted target moves (1361776 -> 1362849), allowance unchanged.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1431299; only this exhausted target moves (1362849 -> 1365763), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1432948; only this exhausted target moves (1365763 -> 1367412), allowance unchanged.
    // 2026-11-09 shader warm-up and text atlases (base shims for their opt-in chunks, renderer hooks, WebGPU Selena indexed-draw fix): Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw measures 1420680 bytes; only this exhausted target moves (1353874 -> 1355144), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1434187; only this exhausted target moves (1367412 -> 1368651), allowance unchanged.
    // 9 November 2026 (Environment.Crowds): the crowd chunk loader and environment pass-through in the Scene3D base chunk, one draw and one dispose statement per renderer chunk, and the crowd frame dispatch in the bridge: raw measures 1381000 bytes; only this exhausted target moves (1314544 -> 1315464), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1435079; only this exhausted target moves (1368651 -> 1369543), allowance unchanged.
    // train 5 (#797 gosx export static bundle telemetry check): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1435314; only this exhausted target moves (1369543 -> 1369778), allowance unchanged.
    // train 5 (#809 projected decals and motion blur, on #802's newer renderer code): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1436220; only this exhausted target moves (1369778 -> 1370684), allowance unchanged.
    // 9 November 2026 (PR #834 Scene3D chunk loading, merged with main: the bounded Scene3D chunk wait and feature issue report in the runtime core, the gated-chunk failure report, the terrain/crowd fallback removal, and the WebGPU device-loss re-probe wait): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1411413; only this exhausted target moves (1344378 -> 1345877), allowance unchanged.
    // 10 November 2026 (Scene3D frame scans, merged with v0.60.0 main: the kept water-source scan result, the focus proxies' interactive-object list, crowd partition reuse with its touch contract, and the crowd's frustum culls in their own submit): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1413544; only this exhausted target moves (1345877 -> 1348008), allowance unchanged.
    // 18 November 2026 (WebGPU skinned meshes keep their skin output, bind group, UV buffer and TAA copy on the scene object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1416270; only this exhausted target moves (1350218 -> 1350734), allowance unchanged.
    // 18 November 2026 (WebGPU draws retained Selena meshes from their own vertex buffers): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1416391; only this exhausted target moves (1350734 -> 1350855), allowance unchanged.
    // 18 November 2026 (WebGPU frees the CPU copy of the packed skin input once uploaded): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1416467; only this exhausted target moves (1350855 -> 1350931), allowance unchanged.
    // 19 November 2026 (Per-team Selena surface materials on instanced meshes (owner-approved 19 Nov 2026)): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1416832; the target rises by exactly the measured overage (1350931 -> 1351296), allowance unchanged.
    // 19 November 2026 (per-model morph weights for athletes, owner-approved 19 Nov 2026): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1418350; the target rises by exactly the measured overage (1351296 -> 1352814), allowance unchanged.
    // 20 November 2026 (gear on joints and per-model material values for athletes, owner-approved 19 Nov 2026): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1421352; the target rises by exactly the measured overage (1352814 -> 1355816), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract closure-free WebGPU helpers): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1421362; only this exhausted target moves (1355816 -> 1355826), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu water helpers into dedicated module): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1421449; only this exhausted target moves (1355826 -> 1355913), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU frame and pass timing): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1423842; only this exhausted target moves (1355913 -> 1358306), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU mesh, skinning, and morph helpers): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1427222; only this exhausted target moves (1358306 -> 1361686), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu uniform and bind group helpers): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1434222; only this exhausted target moves (1361686 -> 1368686), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU target and pipeline helpers): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1435860; only this exhausted target moves (1368686 -> 1370324), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 6b: the PBR, colour, surface, line and points pipeline getters leave the renderer closure on the pipeline state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1439997; only this exhausted target moves (1370324 -> 1374461), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 7: Selena render, compute and post pipelines and bind groups leave the renderer closure with an explicit Selena state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1440954; only this exhausted target moves (1374461 -> 1375418), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 8: water uniforms, bind groups, system lifecycle and quality profile leave the renderer closure with an explicit water state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1445384; only this exhausted target moves (1375418 -> 1379848), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 9: water Selena draw builders and the pool and surface draw passes leave the renderer closure on the water state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1446848; only this exhausted target moves (1379848 -> 1381312), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 10: the water caustics, object texture and shadow passes and updateWaterSystems leave the renderer closure on the water state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1447949; only this exhausted target moves (1381312 -> 1382413), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 11: shadow passes, the PBR draw pass, instanced culling and the instanced draw passes leave the renderer closure with an explicit draw state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1450979; only this exhausted target moves (1382413 -> 1385443), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 12: lines, surfaces, points, compute particles, board labels and the picker leave the renderer closure on the draw state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1454437; only this exhausted target moves (1385443 -> 1388901), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 13: telemetry attributes, frame statistics, error scopes and canvas configuration leave the renderer closure with an explicit telemetry state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1460016; only this exhausted target moves (1388901 -> 1394480), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14a: the closure's remaining helpers, lifecycle and post-processing toggles leave the renderer closure on the state objects): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1462591; only this exhausted target moves (1394480 -> 1397055), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14b: render, dispose, diagnostics and the device handle leave the renderer closure on the root state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1466312; only this exhausted target moves (1397055 -> 1400776), allowance unchanged.
    // Wave C: Scene3D minimal WebGPU route exact minimum.
    // 3 December 2026 (shared script loader merged with the generated post shaders (#920)): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1313084 against hard limit 1308587; only this exhausted target rises by the measured 4497 bytes (1246273 -> 1250770), allowance unchanged.
    // 6 December 2026 (WebGPU skinned-rig first-use staging (#973) merged with main): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1314079 against hard limit 1313309; only this exhausted target rises by the measured 770 bytes (1250770 -> 1251540), allowance unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992) merged with main): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1316339 against hard limit 1314117; only this exhausted target rises by the measured 2222 bytes (1251540 -> 1253762), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1319101 against hard limit 1316451; only this exhausted target rises by the measured 2650 bytes (1253762 -> 1256412), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1321157 against hard limit 1319233; only this exhausted target rises by the measured 1924 bytes (1256412 -> 1258336), allowance unchanged.
    // 7 December 2026 (WebGPU startup and GPU pacing): measured raw 1323899 against 1321253; exact passing minimum.
    // NeDO deformables (lazy deformable chunk hooks): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) raw 1326674 against hard limit 1323991; only exhausted target rises (+2556), allowance unchanged.
    // Wave B WebGPU upgrades (S3D-13, S3D-44, S3D-47, S3D-50) and Wave A/C changes: raw 1279249 -> 1280866, exact passing minimum, allowance unchanged.
    raw: 1283295, // v0.62+ Wave 3 integrated AAA pipeline exact minimum
    // 2026-11-09 Selena scene lighting: Scene3D minimal route (WebGPU, no islands, no hub, no labels) includes the larger WebGL/WebGPU chunks (on-demand lighting loader and Selena lighting bindings); gzip measures 383698 bytes; only this exhausted target moves (366989 -> 367314), allowance unchanged.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) gzip 395831; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 9 November 2026 (unshadowed PBR fragment for frames without a shadow slot): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) gzip 395963; only this exhausted target moves (379447 -> 379579) under the unchanged allowance.
    // 2026-11-09 Selena surface materials and shared multiscatter BRDF: Scene3D minimal route (WebGPU, no islands, no hub, no labels) gzip measures 386084 bytes; only this exhausted target moves (367314 -> 369700), allowance unchanged.
    // train 5 (#806 Selena surface outputs and multiscatter BRDF, merged onto train 4): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) gzip 398404; only this exhausted target moves (379579 -> 382020), allowance unchanged.
    // train 5 (#822 Selena data textures): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) gzip 398853; only this exhausted target moves (382020 -> 382469), allowance unchanged.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) gzip 399644; only this exhausted target moves (382469 -> 383260), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) gzip 400109; only this exhausted target moves (383260 -> 383725), allowance unchanged.
    // 2026-11-09 shader warm-up and text atlases (base shims for their opt-in chunks, renderer hooks, WebGPU Selena indexed-draw fix): Scene3D minimal route (WebGPU, no islands, no hub, no labels) gzip measures 396398 bytes; only this exhausted target moves (379579 -> 380014), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) gzip 400555; only this exhausted target moves (383725 -> 384171), allowance unchanged.
    // 9 November 2026 (Environment.Crowds): the crowd chunk loader and environment pass-through in the Scene3D base chunk, one draw and one dispose statement per renderer chunk, and the crowd frame dispatch in the bridge: gzip measures 384028 bytes; only this exhausted target moves (367314 -> 367644), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) gzip 400714; only this exhausted target moves (384171 -> 384330), allowance unchanged.
    // train 5 (#797 gosx export static bundle telemetry check): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) gzip 400803; only this exhausted target moves (384330 -> 384419), allowance unchanged.
    // train 5 (#809 projected decals and motion blur, on #802's newer renderer code): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) gzip 401150; only this exhausted target moves (384419 -> 384766), allowance unchanged.
    // 9 November 2026 (PR #834 Scene3D chunk loading, merged with main: the bounded Scene3D chunk wait and feature issue report in the runtime core, the gated-chunk failure report, the terrain/crowd fallback removal, and the WebGPU device-loss re-probe wait): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) gzip 395055; only this exhausted target moves (378134 -> 378671), allowance unchanged.
    // 10 November 2026 (Scene3D frame scans, merged with v0.60.0 main: the kept water-source scan result, the focus proxies' interactive-object list, crowd partition reuse with its touch contract, and the crowd's frustum culls in their own submit): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) gzip 395823; only this exhausted target moves (378671 -> 379439), allowance unchanged.
    // 18 November 2026 (WebGPU skinned meshes keep their skin output, bind group, UV buffer and TAA copy on the scene object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) gzip 396584; only this exhausted target moves (380043 -> 380200), allowance unchanged.
    // 18 November 2026 (WebGPU draws retained Selena meshes from their own vertex buffers): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) gzip 396607; only this exhausted target moves (380200 -> 380223), allowance unchanged.
    // 18 November 2026 (WebGPU frees the CPU copy of the packed skin input once uploaded): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) gzip 396662; only this exhausted target moves (380223 -> 380278), allowance unchanged.
    // 19 November 2026 (Per-team Selena surface materials on instanced meshes (owner-approved 19 Nov 2026)): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) gzip 396877; the target rises by exactly the measured overage (380278 -> 380493), allowance unchanged.
    // 19 November 2026 (per-model morph weights for athletes, owner-approved 19 Nov 2026): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) gzip 397366; the target rises by exactly the measured overage (380493 -> 380982), allowance unchanged.
    // 20 November 2026 (gear on joints and per-model material values for athletes, owner-approved 19 Nov 2026): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) gzip 398370; the target rises by exactly the measured overage (380982 -> 381986), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract closure-free WebGPU helpers): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 398820; only this exhausted target moves (381986 -> 382436), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu water helpers into dedicated module): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 399084; only this exhausted target moves (382436 -> 382700), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU frame and pass timing): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 399600; only this exhausted target moves (382700 -> 383216), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU mesh, skinning, and morph helpers): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 400209; only this exhausted target moves (383216 -> 383825), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu uniform and bind group helpers): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 401087; only this exhausted target moves (383825 -> 384703), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU target and pipeline helpers): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 401230; only this exhausted target moves (384703 -> 384846), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 6b: the PBR, colour, surface, line and points pipeline getters leave the renderer closure on the pipeline state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 401747; only this exhausted target moves (384846 -> 385363), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 7: Selena render, compute and post pipelines and bind groups leave the renderer closure with an explicit Selena state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 402365; only this exhausted target moves (385363 -> 385981), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 8: water uniforms, bind groups, system lifecycle and quality profile leave the renderer closure with an explicit water state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 402719; only this exhausted target moves (385981 -> 386335), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 8: water uniforms, bind groups, system lifecycle and quality profile leave the renderer closure with an explicit water state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 402726; only this exhausted target moves (386335 -> 386342), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 9: water Selena draw builders and the pool and surface draw passes leave the renderer closure on the water state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 402794; only this exhausted target moves (386342 -> 386410), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 10: the water caustics, object texture and shadow passes and updateWaterSystems leave the renderer closure on the water state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 403054; only this exhausted target moves (386410 -> 386670), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 11: shadow passes, the PBR draw pass, instanced culling and the instanced draw passes leave the renderer closure with an explicit draw state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 403724; only this exhausted target moves (386670 -> 387340), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 13: telemetry attributes, frame statistics, error scopes and canvas configuration leave the renderer closure with an explicit telemetry state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 404209; only this exhausted target moves (387340 -> 387825), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14a: the closure's remaining helpers, lifecycle and post-processing toggles leave the renderer closure on the state objects): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 404584; only this exhausted target moves (387825 -> 388200), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14b: render, dispose, diagnostics and the device handle leave the renderer closure on the root state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 404654; only this exhausted target moves (388200 -> 388270), allowance unchanged.
    // Uchimura (GT) tone curve with the exact sRGB encode and a one-code dither on both renderers, measured overage, approved by the coordinator under decision 0019: measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 404726; the target rises by exactly the measured overage (388270 -> 388342), allowance unchanged.
    // WebGPU frame counters (21 Nov 2026): the shadow-caster count survives the frame-stats reset, and each frame publishes the sample count and target format it drew with; measured overage, approved by the coordinator under decision 0019: measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 404869; the target rises by exactly the measured overage (388342 -> 388485), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 405478; the target rises by exactly the measured overage (388485 -> 389094), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 405531; the target rises by exactly the measured overage (389096 -> 389147), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 405603; the target rises by exactly the measured overage (389147 -> 389219), allowance unchanged.
    // Post effect parameter patch command (SCENE_CMD_SET_POST_EFFECT_PARAMS: the command, its validation and its counters), measured overage: measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 406062; the target rises by exactly the measured overage (389264 -> 389678), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 406075 (a Selena URL texture on WebGPU gets the standard material texture sampler); the target rises by exactly the measured overage (389678 -> 389691), allowance unchanged.
    // Scene readiness report (FrameStats pending and failed resources, complete frames, the first-complete-frame event, and each renderer's texture readiness count), measured overage: measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 406573; the target rises by exactly the measured overage (389691 -> 390189), allowance unchanged.
    // Wave C: Scene3D minimal WebGPU route exact minimum (+1 B after 2026-11-30 ocean+clouds WGSL fix; measured 428368, allowance unchanged).
    // 3 December 2026 (shared script loader merged with the generated post shaders (#920)): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) gzip 385830 against hard limit 384384; only this exhausted target rises by the measured 1446 bytes (368000 -> 369446), allowance unchanged.
    // 3 December 2026 (The Scene3D viewport gate (deferUntil: visible) adds an IntersectionObserver path to the deferred-engine mounter; limits rise by the measured bytes.): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) gzip 385851 against hard limit 385830; only this exhausted target rises by the measured 21 bytes (369446 -> 369467), allowance unchanged.
    // 4 December 2026 (lit 2D runtime mount: engine.LitSurface dispatch and the lit2d chunk registration): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 385855 against hard limit 385851; only this exhausted target rises by the measured 4 bytes (369467 -> 369471), allowance unchanged.
    // 6 December 2026 (WebGPU skinned-rig first-use staging (#973) merged with main): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 386095 against hard limit 385855; only this exhausted target rises by the measured 240 bytes (369471 -> 369711), allowance unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992) merged with main): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 386645 against hard limit 386095; only this exhausted target rises by the measured 550 bytes (369711 -> 370261), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 387665 against hard limit 386645; only this exhausted target rises by the measured 1020 bytes (370261 -> 371281), allowance unchanged.
    // 6 December 2026 (Scene3D overlay helpers moved next to their callers): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 387674 against hard limit 387665; only this exhausted target rises by the measured 9 bytes (371281 -> 371290), allowance unchanged.
    // 6 December 2026 (Scene3D overlay helpers moved next to their callers): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 387685 against hard limit 387674; only this exhausted target rises by the measured 11 bytes (371290 -> 371301), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 388324 against hard limit 387685; only this exhausted target rises by the measured 639 bytes (371301 -> 371940), allowance unchanged.
    // 7 December 2026 (WebGPU startup, GPU pacing, review fixes): measured gzip 389483; exact passing minimum.
    // NeDO deformables native Selena/PBR pass, TAA velocity hook, and backface orientation: measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).gz gzip 389967 against hard limit 389949; only exhausted target rises (+18), allowance unchanged.
    // The deformable Selena owner change measures 390017 B gzip.
    // Wave B WebGPU upgrades (S3D-13, S3D-44, S3D-47, S3D-50) and Wave A/C changes: gzip 379219 -> 379317, exact passing minimum, allowance unchanged.
    // Wave 8 Scene3D overhaul (gpt-6-luna): exhausted gzip target moves 380136 -> 380496 (measured 396880), allowance unchanged.
    // Wave 9 next-gen rendering (gpt-6-luna): exhausted gzip target moves 380496 -> 381596 (measured 397980), allowance unchanged.
    // Wave 11 Scene3D beauty overhaul (gpt-6-luna): exhausted gzip target moves 382074 -> 382648 (measured 399032), allowance unchanged.
    // Wave 12 Scene3D rendering upgrade (gpt-6-luna): exhausted gzip target moves 382648 -> 382678 (measured 399062), allowance unchanged.
    gzip: 384950,
    // The same 564-byte shared runtime addition exceeds this route's cap.
    // Baseline = shipped size with #474 (decision 0014 exception, owner-approved 2026-10-07); measured 299314.
    // 2026-11-09 Selena scene lighting: Scene3D minimal route (WebGPU, no islands, no hub, no labels) includes the larger WebGL/WebGPU chunks (on-demand lighting loader and Selena lighting bindings); brotli measures 328222 bytes; only this exhausted target moves (312495 -> 312592), allowance unchanged.
    // 8 November 2026 (WebGPU render upgrades: soft particles, cascaded shadows, TAA with motion vectors, auto exposure, adaptive-quality and graphics-recovery fixes): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) brotli 338470; only the exhausted targets move, to their exact minima under the unchanged allowance.
    // 2026-11-09 Selena surface materials and shared multiscatter BRDF: Scene3D minimal route (WebGPU, no islands, no hub, no labels) brotli measures 330251 bytes; only this exhausted target moves (312592 -> 314524), allowance unchanged.
    // train 5 (#806 Selena surface outputs and multiscatter BRDF, merged onto train 4): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) brotli 340306; only this exhausted target moves (322840 -> 324101), allowance unchanged.
    // train 5 (#822 Selena data textures): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) brotli 340545; only this exhausted target moves (324101 -> 324328), allowance unchanged.
    // train 5 (#804 terrain, scatter, wind and shoreline): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) brotli 341304; only this exhausted target moves (324328 -> 325051), allowance unchanged.
    // train 5 (#812 glTF TEXCOORD_1 and meshopt): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) brotli 341754; only this exhausted target moves (325051 -> 325480), allowance unchanged.
    // train 5 (merge of main with #811 Selena warm-up and text atlas chunks): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) brotli 342047; only this exhausted target moves (325480 -> 325759), allowance unchanged.
    // 9 November 2026 (Environment.Crowds): the crowd chunk loader and environment pass-through in the Scene3D base chunk, one draw and one dispose statement per renderer chunk, and the crowd frame dispatch in the bridge: brotli measures 328757 bytes; only this exhausted target moves (312592 -> 313101), allowance unchanged.
    // train 5 (#823 stadium crowd system): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) brotli 342389; only this exhausted target moves (325759 -> 326084), allowance unchanged.
    // train 5 (#797 gosx export static bundle telemetry check): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) brotli 342566; only this exhausted target moves (326084 -> 326253), allowance unchanged.
    // train 5 (#809 projected decals and motion blur, on #802's newer renderer code): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) brotli 342668; only this exhausted target moves (326253 -> 326350), allowance unchanged.
    // 9 November 2026 (PR #834 Scene3D chunk loading, merged with main: the bounded Scene3D chunk wait and feature issue report in the runtime core, the gated-chunk failure report, the terrain/crowd fallback removal, and the WebGPU device-loss re-probe wait): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) brotli 337577; only this exhausted target moves (321044 -> 321501), allowance unchanged.
    // 10 November 2026 (Scene3D frame scans, merged with v0.60.0 main: the kept water-source scan result, the focus proxies' interactive-object list, crowd partition reuse with its touch contract, and the crowd's frustum culls in their own submit): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) brotli 338247; only this exhausted target moves (321501 -> 322140), allowance unchanged.
    // 19 November 2026 (per-model morph weights for athletes, owner-approved 19 Nov 2026): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) brotli 339653; the target rises by exactly the measured overage (322884 -> 323508), allowance unchanged.
    // 20 November 2026 (gear on joints and per-model material values for athletes, owner-approved 19 Nov 2026): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) brotli 340018; the target rises by exactly the measured overage (323508 -> 323842), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract closure-free WebGPU helpers): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 340221; only this exhausted target moves (323842 -> 324020), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU frame and pass timing): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 340340; only this exhausted target moves (324020 -> 324133), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU mesh, skinning, and morph helpers): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 340679; only this exhausted target moves (324133 -> 324456), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract webgpu uniform and bind group helpers): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 341394; only this exhausted target moves (324456 -> 325137), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, rebased: refactor(scene3d): extract WebGPU target and pipeline helpers): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 341549; only this exhausted target moves (325137 -> 325284), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 6b: the PBR, colour, surface, line and points pipeline getters leave the renderer closure on the pipeline state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 341904; only this exhausted target moves (325284 -> 325622), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 7: Selena render, compute and post pipelines and bind groups leave the renderer closure with an explicit Selena state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 342116; only this exhausted target moves (325622 -> 325824), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 8: water uniforms, bind groups, system lifecycle and quality profile leave the renderer closure with an explicit water state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 342588; only this exhausted target moves (325824 -> 326274), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 9: water Selena draw builders and the pool and surface draw passes leave the renderer closure on the water state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 342928; only this exhausted target moves (326274 -> 326598), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 10: the water caustics, object texture and shadow passes and updateWaterSystems leave the renderer closure on the water state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 343142; only this exhausted target moves (326598 -> 326801), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 11: shadow passes, the PBR draw pass, instanced culling and the instanced draw passes leave the renderer closure with an explicit draw state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 343540; only this exhausted target moves (326801 -> 327181), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 12: lines, surfaces, points, compute particles, board labels and the picker leave the renderer closure on the draw state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 343756; only this exhausted target moves (327181 -> 327386), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 13: telemetry attributes, frame statistics, error scopes and canvas configuration leave the renderer closure with an explicit telemetry state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 344265; only this exhausted target moves (327386 -> 327881), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14a: the closure's remaining helpers, lifecycle and post-processing toggles leave the renderer closure on the state objects): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 344345; only this exhausted target moves (327881 -> 327961), allowance unchanged.
    // 19 November 2026 (WebGPU renderer split, step 14b: render, dispose, diagnostics and the device handle leave the renderer closure on the root state object): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 344912; only this exhausted target moves (327961 -> 328528), allowance unchanged.
    // whole-frame GPU timing on tile GPUs, a frame-end marker that loads the presented image (measured overage, approved by the coordinator under decision 0019): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 344917; the target rises by exactly the measured overage (328528 -> 328533), allowance unchanged.
    // Render split (encodeWebGPUPostAndFrameEnd moves post-processing and the frame-end marker out of render), measured overage, approved by the coordinator under decision 0019: measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 345215; the target rises by exactly the measured overage (328533 -> 328831), allowance unchanged.
    // Uchimura (GT) tone curve with the exact sRGB encode and a one-code dither on both renderers, measured overage, approved by the coordinator under decision 0019: measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 345431; the target rises by exactly the measured overage (328831 -> 329047), allowance unchanged.
    // WebGPU frame counters (21 Nov 2026): the shadow-caster count survives the frame-stats reset, and each frame publishes the sample count and target format it drew with; measured overage, approved by the coordinator under decision 0019: measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 345450; the target rises by exactly the measured overage (329047 -> 329066), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 345551; the target rises by exactly the measured overage (329066 -> 329167), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 346031; the target rises by exactly the measured overage (329167 -> 329647), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 346134; the target rises by exactly the measured overage (329692 -> 329750), allowance unchanged.
    // Post effect parameter patch command (SCENE_CMD_SET_POST_EFFECT_PARAMS: the command, its validation and its counters), measured overage: measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 346668; the target rises by exactly the measured overage (329789 -> 330284), allowance unchanged.
    // measured overage, approved by the coordinator under decision 0019: measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 346704 (a Selena URL texture on WebGPU gets the standard material texture sampler); the target rises by exactly the measured overage (330284 -> 330320), allowance unchanged.
    // Scene readiness report (FrameStats pending and failed resources, complete frames, the first-complete-frame event, and each renderer's texture readiness count), measured overage: measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 346915; the target rises by exactly the measured overage (330320 -> 330531), allowance unchanged.
    // Exact Scene3D sRGB transfers bring the route's Brotli total to 346942 bytes.
    // Wave C: Scene3D minimal WebGPU route exact minimum.
    // 3 December 2026 (shared script loader merged with the generated post shaders (#920)): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels) brotli 330743 against hard limit 329551; only this exhausted target rises by the measured 1192 bytes (313858 -> 315050), allowance unchanged.
    // 6 December 2026 (WebGPU skinned-rig first-use staging (#973) merged with main): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 331038 against hard limit 330803; only this exhausted target rises by the measured 235 bytes (315050 -> 315285), allowance unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992) merged with main): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 331243 against hard limit 331050; only this exhausted target rises by the measured 193 bytes (315285 -> 315478), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 332298 against hard limit 331252; only this exhausted target rises by the measured 1046 bytes (315478 -> 316524), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 332989 against hard limit 332351; only this exhausted target rises by the measured 638 bytes (316524 -> 317162), allowance unchanged.
    // 7 December 2026 (WebGPU startup and GPU pacing): measured brotli 333731 against 333021; exact passing minimum.
    // NeDO deformables native Selena/PBR pass routing: measured Scene3D minimal route (WebGPU, no islands, no hub, no labels).br brotli 334344 against hard limit 334267; only exhausted target rises (+73), allowance unchanged.
    // Wave B WebGPU upgrades (S3D-13, S3D-44, S3D-47, S3D-50) and Wave A/C changes: brotli 322848 -> 323283, exact passing minimum, allowance unchanged.
    // v0.65.0 lazy Scene3D splat chunk dispatch hooks: brotli 323523 -> 323882, exact +359 B over measured 340059 vs 339700, allowance unchanged.
    // Wave 8 Scene3D overhaul (gpt-6-luna): exhausted brotli target moves 323882 -> 324483 (measured 340708), allowance unchanged.
    // Wave 9 next-gen rendering (gpt-6-luna): exhausted brotli target moves 324483 -> 325385 (measured 341655), allowance unchanged.
    // Wave 11 Scene3D beauty overhaul (gpt-6-luna): exhausted brotli target moves 325873 -> 326161 (measured 342469), allowance unchanged.
    // Wave 12 Scene3D rendering upgrade (gpt-6-luna): exhausted brotli target moves 326161 -> 326168 (measured 342477), allowance unchanged.
    brotli: 327902,
  },

  // PR #964 measured 1225063 B raw, 363551 B gzip, 313526 B brotli.
  {
    // PR #975 measured 1222125 B raw, 362694 B gzip, 312956 B brotli.
    // PR #1001 measured 1217491 B raw, 361329 B gzip, 311809 B brotli.
    // PR #1000 measured 1217402 B raw, 361257 B gzip, 311717 B brotli.
  // 2026-12-03 TrackInstances: brotli measured 308766 bytes; target 294001 -> 294062 (overage 64). Allowances unchanged.
    name: "Scene3D minimal route (WebGL, no islands, no hub, no labels)",
    files: ["bootstrap-runtime.js", "bootstrap-feature-scene3d.js", "bootstrap-feature-scene3d-webgl.js"],
    // 6 December 2026 (Scene3D ribbon trail (#992)): measured Scene3D minimal route (WebGL, no islands, no hub, no labels) raw 1208544 against hard limit 1206978; only this exhausted target rises by the measured 1566 bytes (1149502 -> 1151068), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured Scene3D minimal route (WebGL, no islands, no hub, no labels) raw 1211326 against hard limit 1208622; only this exhausted target rises by the measured 2704 bytes (1151068 -> 1153772), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured Scene3D minimal route (WebGL, no islands, no hub, no labels) raw 1213122 against hard limit 1211461; only this exhausted target rises by the measured 1661 bytes (1153772 -> 1155433), allowance unchanged.
    // 7 December 2026 (shared scene3d pacing and idle trim): measured raw 1213677 against 1213205; exact passing minimum.
    // NeDO deformables (lazy deformable chunk hooks): measured Scene3D minimal route (WebGL, no islands, no hub, no labels) raw 1215202 against hard limit 1213768; only exhausted target rises (+1367), allowance unchanged.
    raw: 1166726,
    // 3 December 2026 (The Scene3D viewport gate (deferUntil: visible) adds an IntersectionObserver path to the deferred-engine mounter; limits rise by the measured bytes.): measured Scene3D minimal route (WebGL, no islands, no hub, no labels) gzip 357837 against hard limit 357836; only this exhausted target rises by the measured 1 bytes (341452 -> 341453), allowance unchanged.
    // 4 December 2026 (lit 2D runtime mount: engine.LitSurface dispatch and the lit2d chunk registration): measured Scene3D minimal route (WebGL, no islands, no hub, no labels).gz gzip 357841 against hard limit 357837; only this exhausted target rises by the measured 4 bytes (341453 -> 341457), allowance unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992)): measured Scene3D minimal route (WebGL, no islands, no hub, no labels).gz gzip 358388 against hard limit 357841; only this exhausted target rises by the measured 547 bytes (341457 -> 342004), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured Scene3D minimal route (WebGL, no islands, no hub, no labels).gz gzip 359256 against hard limit 358388; only this exhausted target rises by the measured 868 bytes (342004 -> 342872), allowance unchanged.
    // 6 December 2026 (Scene3D overlay helpers moved next to their callers): measured Scene3D minimal route (WebGL, no islands, no hub, no labels).gz gzip 359270 against hard limit 359256; only this exhausted target rises by the measured 14 bytes (342872 -> 342886), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured Scene3D minimal route (WebGL, no islands, no hub, no labels).gz gzip 359907 against hard limit 359270; only this exhausted target rises by the measured 637 bytes (342886 -> 343523), allowance unchanged.
    // 7 December 2026 (shared scene3d pacing, idle trim, review fixes): measured gzip 360144; exact passing minimum.
    // NeDO deformables (lazy deformable chunk hooks): measured Scene3D minimal route (WebGL, no islands, no hub, no labels).gz gzip 360477 against hard limit 360144; only exhausted target rises (+333), allowance unchanged.
    // Wave 9 next-gen rendering (gpt-6-luna): exhausted gzip target moves 347723 -> 347799 (measured 364183), allowance unchanged.
    // Wave 11 Scene3D beauty overhaul (gpt-6-luna): exhausted gzip target moves 347983 -> 348127 (measured 364511), allowance unchanged.
    // Wave 12 Scene3D rendering upgrade (gpt-6-luna): exhausted gzip target moves 348127 -> 348390 (measured 364774), allowance unchanged.
    gzip: 349663,
    // 3 December 2026 (The Scene3D viewport gate (deferUntil: visible) adds an IntersectionObserver path to the deferred-engine mounter; limits rise by the measured bytes.): measured Scene3D minimal route (WebGL, no islands, no hub, no labels) brotli 308744 against hard limit 308718; only this exhausted target rises by the measured 26 bytes (294017 -> 294043), allowance unchanged.
    // 4 December 2026 (lit 2D runtime mount: engine.LitSurface dispatch and the lit2d chunk registration): measured Scene3D minimal route (WebGL, no islands, no hub, no labels).br brotli 308762 against hard limit 308746; only this exhausted target rises by the measured 16 bytes (294043 -> 294059), allowance unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992)): measured Scene3D minimal route (WebGL, no islands, no hub, no labels).br brotli 308973 against hard limit 308762; only this exhausted target rises by the measured 211 bytes (294059 -> 294270), allowance unchanged.
    // 6 December 2026 (Scene3D ribbon trail (#992) merged with main): measured Scene3D minimal route (WebGL, no islands, no hub, no labels).br brotli 309042 against hard limit 308984; only this exhausted target rises by the measured 58 bytes (294270 -> 294328), allowance unchanged.
    // 6 December 2026 (Scene3D overlay phase: routing, depth state and overlay pass driver in the shared and renderer chunks, plus ribbon overlay): measured Scene3D minimal route (WebGL, no islands, no hub, no labels).br brotli 310003 against hard limit 309045; only this exhausted target rises by the measured 958 bytes (294328 -> 295286), allowance unchanged.
    // 6 December 2026 (physical sky horizon tint (#989) merged with main after #998): measured Scene3D minimal route (WebGL, no islands, no hub, no labels).br brotli 310492 against hard limit 310051; only this exhausted target rises by the measured 441 bytes (295286 -> 295727), allowance unchanged.
    // 7 December 2026 (shared scene3d pacing and idle trim): measured brotli 310700 against 310514; exact passing minimum.
    // NeDO deformables (lazy deformable chunk hooks): measured Scene3D minimal route (WebGL, no islands, no hub, no labels).br brotli 310984 against hard limit 310700; only exhausted target rises (+272), allowance unchanged.
    // Wave 9 next-gen rendering (gpt-6-luna): exhausted brotli target moves 299184 -> 299360 (measured 314328), allowance unchanged.
    // Wave 10 full-stack engine overhaul (gpt-6-luna): exhausted brotli target moves 299360 -> 299536 (measured 314512), allowance unchanged.
    // Wave 12 Scene3D rendering upgrade (gpt-6-luna): exhausted brotli target moves 299536 -> 299781 (measured 314771), allowance unchanged.
    brotli: 300878,
  },
];

function fileSize(relativePath: any) {
  const name = path.basename(relativePath);
  assert.ok(runtimeFiles[name], "missing built runtime output " + name);
  const absolute = path.join(runtimeRoot, runtimeFiles[name]);
  return fs.statSync(absolute).size;
}

// Navigation has its own raw size budget, independent of bootstrap bundles.
// Its compressed sidecars are generated and checked by buildbootstrap.
// Keep the existing raw ceiling when moving it out of HTML.
//
// gosx#217 review follow-up: hub-identity scoping, page-wide cue mute,
// and the region-key/-cursor validation. Measured: 88_076. Cap set with
// narrow rounding headroom.
// v0.55.0 keyed body reconciliation and automatic same-origin link/form
// routing. Measured: 94_820; the raw-only cap retained 180 bytes of headroom.
// gosx#250 adds the fixed-target transfer primitive (pointer/touch capture,
// keyboard destination navigation, source-specific eligibility, managed
// action state, and lifecycle cleanup). Measured after generation: 105_784;
// the reviewed target is 106_000, retaining the existing 5% governed
// regression ceiling without hiding unrelated bundle growth.
const navigationBudgets = [
  { file: "../runtime/host/navigation-runtime.min.js", raw: 95000 },
  { file: "../runtime/host/navigation-managed.js", raw: 89069 },
];

function assertGovernedSize(t: any, actual: any, target: any, metric: any, label: any, hardLimitErrors?: string[]) {
  const result = evaluateSizeBudget(actual, target, metric);
  if (result.warningExceeded && !result.hardLimitExceeded) {
    t.diagnostic(
      `${label} ${metric} size ${result.actual} is above warning limit ${result.warningLimit} ` +
      `(reviewed target ${result.target}); hard limit ${result.hardLimit}`,
    );
  }
  const hardLimitMessage: string =
    `${label} ${metric} size ${result.actual} exceeds hard limit ${result.hardLimit} ` +
      `(reviewed target ${result.target} + ${result.errorAllowance} governed allowance)`;
  if (hardLimitErrors !== undefined) {
    if (result.hardLimitExceeded) {
      hardLimitErrors.push(hardLimitMessage);
    }
  } else {
    assert.ok(!result.hardLimitExceeded, hardLimitMessage);
  }
}

test("both navigation entry points stay within their governed raw size budgets", (t: any) => {
  for (const budget of navigationBudgets) {
    assertGovernedSize(t, fileSize(budget.file), budget.raw, "raw", budget.file);
  }
});

test("generated bootstrap bundles stay within governed runtime size budgets", (t: any) => {
  const hardLimitErrors: string[] = [];
  for (const budget of budgets) {
    const raw = fileSize(budget.file);
    const gzip = fileSize(`${budget.file}.gz`);
    const brotli = fileSize(`${budget.file}.br`);

    assertGovernedSize(t, raw, budget.raw, "raw", budget.file, hardLimitErrors);
    assertGovernedSize(t, gzip, budget.gzip, "gzip", `${budget.file}.gz`, hardLimitErrors);
    assertGovernedSize(t, brotli, budget.brotli, "brotli", `${budget.file}.br`, hardLimitErrors);
    assert.ok(gzip < raw, `${budget.file}.gz should be smaller than raw JS`);
    assert.ok(brotli <= gzip, `${budget.file}.br should be no larger than gzip`);
  }
  assert.ok(hardLimitErrors.length === 0, hardLimitErrors.join("\n"));
});

test("selective runtime route surfaces stay within governed first-load budgets", (t: any) => {
  const monolithRaw = fileSize("bootstrap.js");
  const hardLimitErrors: string[] = [];
  for (const budget of routeBudgets) {
    const raw = budget.files.reduce((sum, file) => sum + fileSize(file), 0);
    const gzip = budget.files.reduce((sum, file) => sum + fileSize(`${file}.gz`), 0);
    const brotli = budget.files.reduce((sum, file) => sum + fileSize(`${file}.br`), 0);

    assertGovernedSize(t, raw, budget.raw, "raw", budget.name, hardLimitErrors);
    assertGovernedSize(t, gzip, budget.gzip, "gzip", `${budget.name}.gz`, hardLimitErrors);
    assertGovernedSize(t, brotli, budget.brotli, "brotli", `${budget.name}.br`, hardLimitErrors);
    if (typeof budget.maxMonolithFraction === "number") {
      assert.ok(
        raw < monolithRaw * budget.maxMonolithFraction,
        `${budget.name} should stay below ${budget.maxMonolithFraction * 100}% of legacy monolith raw size`,
      );
    }
  }
  assert.ok(hardLimitErrors.length === 0, hardLimitErrors.join("\n"));
});

// Regression guard for the mobile-GPU throttle bug (spore
// spore.2026-06-24.claude-opus.verify-artifact-and-all-copies): the device-
// capability predicate must stay a single source of truth (gosxLowEndHardware)
// and require BOTH low memory AND few cores. It previously lived inline in two
// files joined by OR; since mobile Chrome reports deviceMemory<=4 near-
// universally, that OR throttled capable phones to the low-power GPU.
test("device-capability gate stays DRY (gosxLowEndHardware, AND-form, no inlined OR drift)", () => {
  const srcDir = path.join(__dirname, "bootstrap-src");
  // The Scene3D consumer of gosxLowEndHardware moved from bootstrap-src to
  // client/runtime/scene3d as a typed source file, so the scan must cover
  // both directories or it undercounts the reference floor below.
  const scene3dDir = path.join(__dirname, "..", "runtime", "scene3d");
  // bootstrap-src is a mixed directory: sources that parse standalone are
  // TypeScript, while the concatenation fragments (prefix/suffix wrapper pairs)
  // must stay JavaScript because each .ts source is transpiled on its own.
  // Scan both extensions or the counts below silently undercount.
  const scanDirs = [
    { dir: srcDir, exts: [".js", ".ts"] },
    { dir: scene3dDir, exts: [".ts"] },
  ];
  let definitions = 0;
  let references = 0;
  for (const { dir, exts } of scanDirs) {
    const files = fs.readdirSync(dir).filter((f: any) => exts.some((ext) => f.endsWith(ext)));
    for (const f of files) {
      const body = fs.readFileSync(path.join(dir, f), "utf8");
      assert.ok(
        !/deviceMemory\s*<=\s*4\s*\)\s*\|\|\s*\(?\s*hardwareConcurrency/.test(body) &&
          !/hardwareConcurrency\s*<=\s*4\s*\)\s*\|\|\s*\(?\s*deviceMemory/.test(body),
        `inlined OR-form device-capability predicate found in ${f}; derive it from gosxLowEndHardware instead`,
      );
      definitions += (body.match(/function\s+gosxLowEndHardware\s*\(/g) || []).length;
      references += (body.match(/gosxLowEndHardware\s*\(/g) || []).length;
    }
  }
  assert.equal(definitions, 1, "gosxLowEndHardware must be defined exactly once (single source of truth)");
  assert.ok(references >= 3, "gosxLowEndHardware should back both lowPower and constrainedHardware");
  const env = fs.readFileSync(path.join(srcDir, "05-document-env.ts"), "utf8");
  assert.ok(
    /function\s+gosxLowEndHardware[\s\S]{0,200}<=\s*4\s*\)\s*&&\s*\(/.test(env),
    "gosxLowEndHardware must AND the memory and core checks (not OR)",
  );
});

// The closure gate. Every chunk is one script, so an identifier that no source
// file in the chunk declares throws ReferenceError the first time the chunk
// reaches it. A size gate cannot see that, and a split that leaves a symbol
// behind ships a latent crash. cmd/buildbootstrap/closure.go parses each chunk
// with a real JavaScript parser, builds real scopes, and reports the free
// identifiers, minus the browser globals and minus the names the chunk guards
// with `typeof X === "function"`.
//
// The check found four latent ReferenceErrors when it first ran:
// sceneSelenaUniformData (WebGPU custom post effects), gosxLowEndHardware (the
// Scene3D device-capability gate), and flyMode plus cancelOrbitInertia (the
// managed control-forms camera). All four are fixed.
//
// cmd/buildbootstrap/freevars.mjs is the acorn cross-check of the same
// analysis. It needs npm, so it is a tool, not the gate.
test("every generated chunk is closed over its own scope plus real globals", async () => {
  await runFile("nice", ["-n", "15", "go", "run", "-p", "4", ".", "-closure"], {
    cwd: path.join(repoRoot, "cmd", "buildbootstrap"),
    env: { ...process.env, GOWORK: "off" },
  });
});
