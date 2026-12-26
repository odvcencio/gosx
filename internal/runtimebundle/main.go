// Package runtimebundle builds the client bootstrap bundles from
// client/js/bootstrap-src. It is the pure-Go replacement for the retired
// Node build script (client/js/build-bootstrap.mjs): same source
// concatenation order, same bundle set, same .gz/.br sidecars, same --check
// mode, same output paths — with no npm, no node_modules, and no JS toolchain.
//
// Minification defaults to esbuild's native Go library (esbuild is written in
// Go; the npm package was only a wrapper around it), which keeps the minified
// bundles byte-identical to what the retired Node pipeline produced and keeps
// composed source maps. Selected production bundles (Scene3D chunks and the
// core bootstrap bundles) also use tdewolff after esbuild. That pass cannot
// compose maps, so those release bundles omit them; GOSX_BUNDLE_DEBUG=1 emits
// esbuild's output and matching maps.
// A pure tdewolff/minify backend is available via
// -minifier=tdewolff for A/B comparison; as of the migration it produces
// smaller raw/brotli output on the large bundles but breaches three committed
// size gates (see docs in the repo history), so it is not the default.
//
// Usage:
//
//	go run ./cmd/buildbootstrap            # regenerate chunks.json and the bundle lock
//	go run ./cmd/buildbootstrap --check    # exit 1 if either is stale, or a bundle is committed
//	go run ./cmd/buildbootstrap --emit DIR # write every bundle, map and sidecar to DIR
//
// No bundle is committed. Every run compiles each bundle, so a broken source
// fails; client/runtime/bundle.lock.json holds the digest of each compiled
// output. The gosx CLI compiles the same bundles into its runtime cache, and
// tests read them through runtimetest. --emit serves the release packager.
//
// The build also writes client/js/bootstrap-src/chunks.json, the machine-
// readable copy of the chunk manifest below. JS tests read that file instead of
// keeping a second hand-written copy of the file lists. --check treats a stale
// chunks.json the same way it treats a stale bundle.
//
// bootstrap-src/15-scene-ir-schema-strict.ts is NOT in any bundle. It is a
// development tool: it validates a SceneIR document the server already
// produced, it publishes window.__gosx_validate_scene_ir_strict, and nothing
// in the runtime, the server, the tests or the examples reads that global. It
// cost every Scene3D page 52_389 source bytes. Load the file directly when a
// tool needs it.
//
// chunks.json is the machine-readable bundle manifest this tool writes, so a
// file that joins a bundle appears there. The claim below fails the moment the
// strict validator is bundled again, and it names this paragraph as the thing
// to correct.
//
//	gosx:claim lacks client/js/bootstrap-src/chunks.json `15-scene-ir-schema-strict`
//	gosx:claim has client/js/bootstrap-src/15-scene-ir-schema-strict.ts `__gosx_validate_scene_ir_strict`
//
// Set GOSX_BUNDLE_DEBUG=1 to append sourceMappingURL trailers to the bundles.
package runtimebundle

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/andybalholm/brotli"
	esbuild "github.com/evanw/esbuild/pkg/api"
	"github.com/foobaz/go-zopfli/zopfli"
	"github.com/tdewolff/minify/v2"
	"github.com/tdewolff/minify/v2/js"
)

// Shared source paths. Every chunk lists whole files. The build used to cut
// chunk boundaries out of one large file with literal comment banners and
// function-declaration strings as markers, so a rename or a re-indent changed
// what shipped. The former 30-tail.js is now the 30a..30k file set and the
// runtime-utils head of 10-runtime-scene-core.js is now
// 10-runtime-scene-utils.ts. Each seam is a file, so a chunk manifest names
// files only.
const (
	textLayoutEngineFile            = "bootstrap-src/01-textlayout-engine.ts"
	runtimeSceneUtilsFile           = "bootstrap-src/10-runtime-scene-utils.ts"
	runtimeSceneCoreFile            = "bootstrap-src/10-runtime-scene-core.ts"
	runtimePrimitivesFile           = "bootstrap-src/10-runtime-primitives.ts"
	tailEventDelegationFile         = "../runtime/host/events.ts"
	tailEngineMountingFile          = "bootstrap-src/30b-tail-engine-mounting.ts"
	tailHubConnectionsFile          = "../runtime/host/hubs.ts"
	tailHubFightInputFile           = "bootstrap-src/30c1-tail-hub-fight-input.ts"
	tailArcadeAudioFile             = "bootstrap-src/30c2-tail-arcade-audio.ts"
	tailIslandDisposeFile           = "../runtime/host/disposal.ts"
	tailEngineDisposeFile           = "../runtime/host/engine-disposal.ts"
	tailHubDisconnectFile           = "../runtime/host/hub-disposal.ts"
	tailPageDisposeFile             = "../runtime/host/page-disposal.ts"
	tailCapabilityProbeFile         = "bootstrap-src/30h-tail-capability-probe.ts"
	tailHydrationFile               = "../runtime/host/hydration.ts"
	tailRuntimeReadyFile            = "bootstrap-src/30j-tail-runtime-ready.ts"
	tailInitFile                    = "bootstrap-src/30k-tail-init.ts"
	videoSyncFallbackFile           = "bootstrap-src/28-video-sync-fallback.ts"
	scene3DCommandBridgeFile        = "../runtime/scene3d/command-bridge.ts"
	scene3DInstanceStreamBridgeFile = "../runtime/scene3d/instance-stream-bridge.ts"
	controllersFile                 = "../runtime/host/controllers.ts"
	hostCompatibilityFile           = "../runtime/host/compatibility.ts"
	disclosureFile                  = "../runtime/host/disclosure.ts"
	runtimeContractFile             = "../runtime/generated/runtime-abi.ts"
	runtimeABISupportFile           = "../runtime/wasm/abi.ts"
	runtimeMailboxFile              = "../runtime/wasm/mailbox.ts"
	runtimeLoaderFile               = "../runtime/wasm/loader.ts"
)

type source struct {
	rel   string // path relative to client/js, forward slashes
	label string // sourcemap label, always the path
}

func sourceFile(rel string) source {
	return source{rel: rel, label: rel}
}

type output struct {
	standalone bool
	name       string // bundle file name relative to client/js
	sources    []source
	requires   []string // managed script dependencies, in execution order
}

const hostCompatOutput = "../runtime/host/host-compat.js"
const navigationManagedOutput = "../runtime/host/navigation-managed.js"

var outputs = append([]output{
	{
		name:     "bootstrap.js",
		requires: []string{hostCompatOutput},
		sources: []source{
			sourceFile("bootstrap-src/00-textlayout.ts"),
			// The monolith keeps the text-layout engine inline. 01a/01b wrap it
			// in its own IIFE, exactly like the lazily fetched
			// bootstrap-feature-textlayout.js chunk, so one engine code path
			// serves both. The engine reads its shared helpers from
			// window.__gosx_runtime_api, which 00-textlayout.js assigns last.
			sourceFile("bootstrap-src/01a-textlayout-inline-prefix.ts"),
			sourceFile(textLayoutEngineFile),
			sourceFile("bootstrap-src/01b-textlayout-inline-suffix.ts"),
			sourceFile("bootstrap-src/04-telemetry.ts"),
			sourceFile("bootstrap-src/05-document-env.ts"),
			sourceFile("bootstrap-src/05a-audio-mixer.ts"),
			sourceFile("bootstrap-src/06-motion-core.ts"),
			sourceFile("../runtime/host/document-lifecycle.ts"),
			sourceFile(runtimeContractFile),
			sourceFile(runtimeABISupportFile),
			sourceFile(runtimeMailboxFile),
			sourceFile(runtimeLoaderFile),
			sourceFile(disclosureFile),
			sourceFile("../runtime/host/request.ts"),
			sourceFile("../runtime/host/request-guard.ts"),
			sourceFile("../runtime/host/actions.ts"),
			sourceFile("../runtime/scene3d/script-loader.ts"),
			sourceFile(scene3DCommandBridgeFile),
			sourceFile(scene3DInstanceStreamBridgeFile),
			sourceFile("../runtime/host/regions.ts"),
			sourceFile(controllersFile),
			sourceFile("../runtime/host/facade.ts"),
			sourceFile("../runtime/host/stream.ts"),
			sourceFile("../runtime/host/dom.ts"),
			sourceFile("bootstrap-src/26-runtime-blocks.ts"),
			sourceFile(runtimePrimitivesFile),
			sourceFile(runtimeSceneUtilsFile),
			sourceFile("../runtime/scene3d/instanced-data.ts"),
			sourceFile(runtimeSceneCoreFile),
			sourceFile("bootstrap-src/17c-scene-crowd-batch.ts"),
			sourceFile("bootstrap-src/11-scene-math.ts"),
			sourceFile("bootstrap-src/11-scene-base64.ts"),
			sourceFile("bootstrap-src/11a-scene-decompress.ts"),
			sourceFile("bootstrap-src/11b-scene-points-generate.ts"),
			sourceFile("bootstrap-src/12-scene-geometry.ts"),
			sourceFile("bootstrap-src/13-scene-material.ts"),
			sourceFile("bootstrap-src/14-scene-lighting.ts"),
			sourceFile("bootstrap-src/15-scene-ir-schema.ts"),
			sourceFile("bootstrap-src/15-scene-draw-plan.ts"),
			sourceFile("bootstrap-src/15b-scene-planner.ts"),
			sourceFile("bootstrap-src/15c-scene-backend-registry.ts"),
			sourceFile("bootstrap-src/15a-scene-postfx-shared.ts"),
			sourceFile("../runtime/scene3d/dom-regions.ts"),
			sourceFile("../runtime/scene3d/html-surface.ts"),
			sourceFile("bootstrap-src/15a1-scene-texture-budget.ts"),
			sourceFile("bootstrap-src/16b-scene-hdr.ts"),
			// 16c holds the backend-agnostic PBR helpers 16-scene-webgl.js used
			// to own. The monolith keeps 16-scene-webgl.js inline right after
			// it, so both files ship here and neither declares a name twice.
			sourceFile("../runtime/scene3d/ocean-waves.ts"),
			sourceFile("bootstrap-src/16c-scene-shared-pbr.ts"),
			sourceFile("bootstrap-src/16c2-scene-selena-lighting.ts"),
			sourceFile("bootstrap-src/16c3-scene-data-texture-shims.ts"),
			sourceFile("bootstrap-src/16c1-scene-detail.ts"),
			sourceFile("bootstrap-src/16d-scene-atmosphere.ts"),
			// 16e holds the legacy vertex-colour WebGL renderer that
			// 10-runtime-scene-core.js used to carry. Only a WebGL page runs it,
			// so it ships beside 16-scene-webgl.js in the WebGL chunk and here.
			sourceFile("bootstrap-src/16e-scene-webgl-legacy.ts"),
			sourceFile("../runtime/scene3d/webgl-material.ts"),
			sourceFile("../runtime/scene3d/webgl-brdf.ts"),
			sourceFile("../runtime/scene3d/webgl-area-lights.ts"),
			sourceFile("../runtime/scene3d/webgl-transmission.ts"),
			sourceFile("../runtime/scene3d/webgl-detail.ts"),
			sourceFile("../runtime/scene3d/webgl-selena-surface.ts"),
			sourceFile("../runtime/scene3d/webgl-points.ts"),
			sourceFile("../runtime/scene3d/webgl-vao-ubo.ts"),
			sourceFile("../runtime/scene3d/webgl-textures.ts"),
			sourceFile("../runtime/scene3d/webgl-views.ts"),
			sourceFile("../runtime/scene3d/webgl-frame.ts"),
			// The atlas planner, authored casters and fog ship only in the shadows
			// chunk, which the monolith loads like any other page.
			sourceFile("../runtime/scene3d/webgl-shadow-atlas.ts"),
			sourceFile("../runtime/scene3d/webgl-frame-timer.ts"),
			sourceFile("../runtime/scene3d/webgl-lit-shaders.ts"),
			sourceFile("../runtime/scene3d/webgl-shadow-pass.ts"),
			sourceFile("../runtime/scene3d/webgl-post-programs.ts"),
			sourceFile("../runtime/scene3d/webgl-water-sim.ts"),
			sourceFile("../runtime/scene3d/webgl-water.ts"),
			sourceFile("../runtime/scene3d/webgl-post-chain.ts"),
			sourceFile("../runtime/scene3d/webgl-lit-uniforms.ts"),
			sourceFile("../runtime/scene3d/webgl-selena-program.ts"),
			sourceFile("../runtime/scene3d/webgl-programs.ts"),
			sourceFile("../runtime/scene3d/webgl-lights.ts"),
			sourceFile("../runtime/scene3d/webgl-environment.ts"),
			sourceFile("../runtime/scene3d/webgl.ts"),
			sourceFile("../runtime/scene3d/webgl-context.ts"),
			sourceFile("../runtime/scene3d/webgl-instanced-custom.ts"),
			// The Environment.Ocean passes ship only in the per-backend ocean
			// chunks; the monolith keeps the stand-ins that load them.
			sourceFile("../runtime/scene3d/webgl-ocean-host.ts"),
			sourceFile("../runtime/scene3d/webgl-volumetric-fog.ts"),
			sourceFile("../runtime/scene3d/webgl-warmup.ts"),
			sourceFile("../runtime/scene3d/webgl-atmosphere.ts"),
			sourceFile("../runtime/scene3d/webgl-specular-bloom.ts"),
			sourceFile("../runtime/scene3d/webgl-bloom.ts"),
			sourceFile("../runtime/scene3d/webgl-depth-post.ts"),
			sourceFile("../runtime/scene3d/webgl-contact-shadows.ts"),
			sourceFile("../runtime/scene3d/webgl-soft-particles.ts"),
			// TAA, depth of field and auto exposure ship only in the per-backend
			// postfx chunks; the monolith keeps the stand-ins that load them.
			sourceFile("../runtime/scene3d/webgl-postfx.ts"),
			// 16z provides _externalProbe and window.__gosx_scene3d_webgpu_probe,
			// which 16a-scene-webgpu.js references at runtime. Without it the
			// legacy monolithic bootstrap.js throws ReferenceError the first
			// time the scene3d mount path touches the webgpu probe, which in
			// turn aborts GoSXScene3D engine registration and kills 38 tests
			// in the client/js runtime suite that rely on scene3d mount.
			sourceFile("bootstrap-src/16z-scene-webgpu-probe.ts"),
			// 16a1 holds the Selena uniform packer at module scope. 16a calls it
			// from wgpuCreatePostProcessor, which sits outside the renderer
			// closure, so the packer cannot live inside that closure. It ships
			// right after 16a because that placement compresses best.
			sourceFile("../runtime/scene3d/webgpu-material.ts"),
			sourceFile("../runtime/scene3d/webgpu-brdf.ts"),
			sourceFile("../runtime/scene3d/webgpu-probes.ts"),
			sourceFile("../runtime/scene3d/webgpu-clustered-lights.ts"),
			sourceFile("../runtime/scene3d/webgpu-transmission.ts"),
			sourceFile("../runtime/scene3d/webgpu-detail.ts"),
			sourceFile("../runtime/scene3d/webgpu-selena-surface.ts"),
			sourceFile("../runtime/scene3d/webgpu-material-hooks.ts"),
			sourceFile("../runtime/scene3d/webgpu-instanced-custom.ts"),
			sourceFile("../runtime/scene3d/pipeline-recovery.ts"),
			sourceFile("../runtime/scene3d/webgpu-selena-textures.ts"),
			sourceFile("../runtime/scene3d/webgpu-cutaway.ts"),
			sourceFile("../runtime/scene3d/webgpu-shadows.ts"),
			sourceFile("../runtime/scene3d/webgpu-shadow-authored.ts"),
			sourceFile("../runtime/scene3d/webgpu-vsm-forward.ts"),
			sourceFile("../runtime/scene3d/webgpu-shadow-atlas.ts"),
			sourceFile("../runtime/scene3d/webgpu-helpers.ts"),
			sourceFile("../runtime/scene3d/webgpu-present.ts"),
			sourceFile("bootstrap-src/26y-feature-scene3d-webgpu-water-prefix.ts"),
			sourceFile("bootstrap-src/scene3d-webgpu-water-shaders.ts"),
			sourceFile("../runtime/scene3d/webgpu-water-settings.ts"),
			sourceFile("../runtime/scene3d/webgpu-water-objects.ts"),
			sourceFile("../runtime/scene3d/webgpu-water-selena.ts"),
			sourceFile("../runtime/scene3d/webgpu-water-events.ts"),
			sourceFile("../runtime/scene3d/webgpu-water-bindings.ts"),
			sourceFile("../runtime/scene3d/webgpu-water-systems.ts"),
			sourceFile("../runtime/scene3d/webgpu-water-selena-draws.ts"),
			sourceFile("../runtime/scene3d/webgpu-water-surface.ts"),
			sourceFile("../runtime/scene3d/webgpu-water-object-passes.ts"),
			sourceFile("../runtime/scene3d/webgpu-water.ts"),
			sourceFile("bootstrap-src/26y-feature-scene3d-webgpu-water-suffix.ts"),
			sourceFile("../runtime/scene3d/webgpu-inspector.ts"),
			sourceFile("../runtime/scene3d/webgpu-timing.ts"),
			sourceFile("../runtime/scene3d/webgpu-mesh-buffers.ts"),
			sourceFile("../runtime/scene3d/webgpu-frame-uniforms.ts"),
			sourceFile("../runtime/scene3d/webgpu-bind-groups.ts"),
			sourceFile("../runtime/scene3d/webgpu-pipeline-cache.ts"),
			sourceFile("../runtime/scene3d/webgpu-shadow-pass.ts"),
			sourceFile("../runtime/scene3d/webgpu-draw-meshes.ts"),
			sourceFile("../runtime/scene3d/webgpu-draw-particles.ts"),
			sourceFile("../runtime/scene3d/webgpu-draw-primitives.ts"),
			sourceFile("../runtime/scene3d/webgpu-canvas-status.ts"),
			sourceFile("../runtime/scene3d/webgpu-instanced-buffers.ts"),
			sourceFile("../runtime/scene3d/webgpu-prepare.ts"),
			sourceFile("../runtime/scene3d/webgpu-lazy-feature-dispatch.ts"),
			sourceFile("../runtime/scene3d/webgpu-lazy-feature-scene.ts"),
			sourceFile("../runtime/scene3d/webgpu-selena-post.ts"),
			sourceFile("../runtime/scene3d/webgpu-post-shaders.ts"),
			sourceFile("../runtime/scene3d/webgpu-compose-present-shader.ts"),
			sourceFile("../runtime/scene3d/webgpu-bloom-bright-shader.ts"),
			sourceFile("../runtime/scene3d/webgpu-textures.ts"),
			sourceFile("../runtime/scene3d/webgpu-frame-guard.ts"),
			sourceFile("../runtime/scene3d/webgpu-shader-common.ts"),
			sourceFile("../runtime/scene3d/webgpu-optional-parts.ts"),
			sourceFile("../runtime/scene3d/webgpu-lit-shaders.ts"),
			sourceFile("../runtime/scene3d/webgpu-post-programs.ts"),
			sourceFile("../runtime/scene3d/webgpu-pipelines.ts"),
			sourceFile("../runtime/scene3d/webgpu-picking.ts"),
			sourceFile("../runtime/scene3d/webgpu-light-buffer.ts"),
			sourceFile("../runtime/scene3d/webgpu-draw-bundles.ts"),
			sourceFile("../runtime/scene3d/webgpu-surface-state.ts"),
			sourceFile("../runtime/scene3d/webgpu-sky.ts"),
			sourceFile("../runtime/scene3d/webgpu-frame-passes.ts"),
			sourceFile("../runtime/scene3d/webgpu.ts"),
			sourceFile("../runtime/scene3d/webgpu-material-frame.ts"),
			sourceFile("../runtime/scene3d/webgpu-post.ts"),
			sourceFile("bootstrap-src/16a1-scene-webgpu-selena-uniforms.ts"),
			sourceFile("../runtime/scene3d/webgpu-ocean-host.ts"),
			sourceFile("../runtime/scene3d/webgpu-atmosphere.ts"),
			sourceFile("../runtime/scene3d/webgpu-specular-bloom.ts"),
			sourceFile("../runtime/scene3d/webgpu-bloom.ts"),
			sourceFile("../runtime/scene3d/webgpu-contact-shadows.ts"),
			sourceFile("../runtime/scene3d/webgpu-points.ts"),
			sourceFile("../runtime/scene3d/webgpu-soft-particles.ts"),
			sourceFile("../runtime/scene3d/webgpu-postfx.ts"),
			sourceFile("../runtime/scene3d/webgpu-crowd.ts"),
			sourceFile("../runtime/scene3d/instanced-cull-kernel.ts"),
			sourceFile("../runtime/scene3d/compute.ts"),
			sourceFile("bootstrap-src/17-scene-input.ts"),
			sourceFile("bootstrap-src/17a-scene-pointer.ts"),
			sourceFile("bootstrap-src/17b-scene-input-interactions.ts"),
			sourceFile("bootstrap-src/18-scene-canvas.ts"),
			// 19a-scene-ktx2.ts holds the browser KTX2 reader and the block
			// uploader. It must load BEFORE 19-scene-gltf.js, which reads
			// sceneKTX2UploadPathReady before it swaps an image URI for a block
			// variant.
			sourceFile("bootstrap-src/19a-scene-ktx2.ts"),
			sourceFile("../runtime/scene3d/gltf-decode-worker.ts"),
			sourceFile("../runtime/scene3d/gltf-draco.ts"),
			sourceFile("../runtime/scene3d/gltf-basis.ts"),
			sourceFile("../runtime/scene3d/gltf-codecs.ts"),
			sourceFile("../runtime/scene3d/gltf-decoder.ts"),
			sourceFile("../runtime/scene3d/gltf-extras.ts"),
			sourceFile("../runtime/scene3d/gltf-animation.ts"),
			sourceFile("../runtime/scene3d/gltf-materials.ts"),
			sourceFile("../runtime/scene3d/gltf-scene.ts"),
			sourceFile("../runtime/scene3d/gltf-variants.ts"),
			sourceFile("../runtime/scene3d/gltf.ts"),
			sourceFile("../runtime/scene3d/asset-ext.ts"),
			sourceFile("../runtime/scene3d/asset-meshopt.ts"),
			sourceFile("../runtime/scene3d/animation.ts"),
			sourceFile("../runtime/scene3d/model-hydration.ts"),
			sourceFile("bootstrap-src/scene3d-control-forms.ts"),
			sourceFile("bootstrap-src/19b-scene-control-forms.ts"),
			// 16d publishes the base symbols the lazy WebGL chunk reads through
			// window.__gosx_scene3d_api. The monolith does not need the bridge,
			// but it costs a few hundred bytes and keeps one source order.
			sourceFile("bootstrap-src/16d-scene-webgl-bridge.ts"),
			sourceFile("../runtime/scene3d/mount-backend.ts"),
			sourceFile("../runtime/scene3d/model-pose-data.ts"),
			sourceFile("../runtime/scene3d/mount-model-live.ts"),
			sourceFile("../runtime/scene3d/skinned-mesh.ts"),
			sourceFile("../runtime/scene3d/mount-webgl.ts"),
			sourceFile("../runtime/scene3d/mount-texture-variants.ts"),
			sourceFile("../runtime/scene3d/mount-model-transforms.ts"),
			sourceFile("../runtime/scene3d/mount-chunks.ts"),
			sourceFile("../runtime/scene3d/mount-model-status.ts"),
			sourceFile("../runtime/scene3d/mount-model-hydration.ts"),
			sourceFile("../runtime/scene3d/mount-capability.ts"),
			sourceFile("../runtime/scene3d/mount-adaptive-quality.ts"),
			sourceFile("../runtime/scene3d/model-looks.ts"),
			sourceFile("../runtime/scene3d/mount-quality.ts"),
			sourceFile("../runtime/scene3d/overlays.ts"),
			sourceFile("../runtime/scene3d/mount-viewport.ts"),
			sourceFile("../runtime/scene3d/overlay-dom.ts"),
			sourceFile("../runtime/scene3d/mount-controls.ts"),
			sourceFile("../runtime/scene3d/scene-motion.ts"),
			sourceFile("../runtime/scene3d/controls-runtime.ts"),
			sourceFile("../runtime/scene3d/mount-scene-focus.ts"),
			sourceFile("../runtime/scene3d/frame-owner.ts"),
			sourceFile(sceneChunksFile),
			sourceFile("../runtime/scene3d/optional-chunks.ts"),
			sourceFile("bootstrap-src/scene3d-navigation-reuse.ts"),
			sourceFile("../runtime/scene3d/pipeline-warmup.ts"),
			sourceFile("../runtime/scene3d/text-atlas.ts"),
			sourceFile("../runtime/scene3d/mount-telemetry.ts"),
			sourceFile("../runtime/scene3d/hydrate-input.ts"),
			sourceFile("../runtime/scene3d/mount-input.ts"),
			sourceFile("../runtime/scene3d/geometry-assets.ts"),
			sourceFile("../runtime/scene3d/mount-lifecycle.ts"),
			sourceFile("../runtime/scene3d/mount-presentation.ts"),
			sourceFile("../runtime/scene3d/mount-frame-driver.ts"),
			sourceFile("../runtime/scene3d/offscreen-worker-mirror.ts"),
			sourceFile("../runtime/scene3d/mount-offscreen.ts"),
			sourceFile("../runtime/scene3d/mount-parts.ts"),
			sourceFile("../runtime/scene3d/mount-wasm-motion.ts"),
			sourceFile("../runtime/scene3d/mount-css-invalidation.ts"),
			sourceFile("../runtime/scene3d/mount-frame-pacing.ts"),
			sourceFile("../runtime/scene3d/mount-fallback.ts"),
			sourceFile("../runtime/scene3d/mount-recovery.ts"),
			sourceFile("../runtime/scene3d/mount-render-report.ts"),
			sourceFile("../runtime/scene3d/mount-interactions.ts"),
			sourceFile("../runtime/scene3d/mount-live-events.ts"),
			sourceFile("../runtime/scene3d/mount-camera.ts"),
			sourceFile("../runtime/scene3d/mount-commands.ts"),
			sourceFile("../runtime/scene3d/mount-animation-toggle.ts"),
			sourceFile("../runtime/scene3d/mount.ts"),
			// The 30a..30k set replaces the former single 30-tail.js. The
			// monolith ships every part, in the original order.
			sourceFile(tailEventDelegationFile),
			sourceFile("../runtime/host/modules.ts"),
			sourceFile("../runtime/host/deferred-engines.ts"),
			sourceFile(tailEngineMountingFile),
			sourceFile(tailHubConnectionsFile),
			sourceFile("../runtime/host/gsxr.ts"),
			sourceFile(tailHubFightInputFile),
			sourceFile(tailArcadeAudioFile),
			sourceFile(tailIslandDisposeFile),
			sourceFile(tailEngineDisposeFile),
			sourceFile(tailHubDisconnectFile),
			sourceFile(tailPageDisposeFile),
			sourceFile(tailCapabilityProbeFile),
			sourceFile(tailHydrationFile),
			sourceFile(tailRuntimeReadyFile),
			sourceFile(tailInitFile),
		},
	},
	{
		name:     "bootstrap-lite.js",
		requires: []string{hostCompatOutput},
		sources: []source{
			sourceFile("bootstrap-src/00-textlayout.ts"),
			sourceFile("bootstrap-src/04-telemetry.ts"),
			sourceFile("bootstrap-src/05-document-env.ts"),
			sourceFile("bootstrap-src/05a-audio-mixer.ts"),
			sourceFile("bootstrap-src/06-motion-core.ts"),
			sourceFile("../runtime/host/document-lifecycle.ts"),
			sourceFile(disclosureFile),
			sourceFile("../runtime/host/request.ts"),
			sourceFile("../runtime/host/actions.ts"),
			sourceFile("../runtime/host/regions.ts"),
			sourceFile("../runtime/host/facade.ts"),
			sourceFile("../runtime/host/stream.ts"),
			sourceFile("../runtime/host/dom.ts"),
			sourceFile("bootstrap-src/26-runtime-blocks.ts"),
			sourceFile("bootstrap-src/25-lite-tail.ts"),
		},
	},
	{
		name:     "bootstrap-runtime.js",
		requires: []string{hostCompatOutput},
		sources: []source{
			sourceFile("bootstrap-src/00-textlayout.ts"),
			sourceFile("bootstrap-src/04-telemetry.ts"),
			sourceFile("bootstrap-src/05-document-env.ts"),
			sourceFile("bootstrap-src/05a-audio-mixer.ts"),
			sourceFile("bootstrap-src/06-motion-core.ts"),
			sourceFile("../runtime/host/document-lifecycle.ts"),
			sourceFile(runtimeContractFile),
			sourceFile(runtimeABISupportFile),
			sourceFile(runtimeMailboxFile),
			sourceFile(runtimeLoaderFile),
			sourceFile(disclosureFile),
			sourceFile("../runtime/host/request.ts"),
			sourceFile("../runtime/host/actions.ts"),
			sourceFile("../runtime/host/regions.ts"),
			sourceFile("../runtime/host/facade.ts"),
			sourceFile("../runtime/host/stream.ts"),
			sourceFile("../runtime/host/dom.ts"),
			sourceFile("bootstrap-src/26-runtime-blocks.ts"),
			sourceFile(runtimeSceneUtilsFile),
			sourceFile(runtimePrimitivesFile),
			sourceFile("bootstrap-src/26-runtime-tail.ts"),
		},
	},
	{
		name: "bootstrap-feature-browser-services.js",
		sources: []source{
			sourceFile("bootstrap-src/26d-feature-browser-services-prefix.ts"),
			sourceFile("../runtime/host/request-guard.ts"),
			sourceFile("bootstrap-src/26d-feature-browser-services-suffix.ts"),
		},
	},
	{
		name:     "bootstrap-feature-islands.js",
		requires: []string{hostCompatOutput},
		sources: []source{
			sourceFile("bootstrap-src/26a-feature-islands-prefix.ts"),
			sourceFile(tailEventDelegationFile),
			sourceFile(tailIslandDisposeFile),
			// 30h holds entryRequiresAsyncWebGPUProbe. The hydration path calls
			// it, so both the islands chunk and the engines chunk carry it. The
			// marker-based build duplicated it silently, because the hydration
			// extract range contained the probe extract range.
			sourceFile(tailCapabilityProbeFile),
			sourceFile(tailHydrationFile),
			sourceFile("bootstrap-src/26a-feature-islands-suffix.ts"),
		},
	},
	{
		name:     "bootstrap-feature-lit2d.js",
		requires: []string{hostCompatOutput},
		sources: []source{
			sourceFile("bootstrap-src/feature-registration-prefix.ts"),
			sourceFile("../runtime/lit2d/types.ts"),
			sourceFile("../runtime/lit2d/config.ts"),
			sourceFile("../runtime/lit2d/targets.ts"),
			sourceFile("../runtime/lit2d/readback.ts"),
			sourceFile("../runtime/lit2d/screen-uniforms.ts"),
			sourceFile("../runtime/lit2d/materials.ts"),
			sourceFile("../runtime/lit2d/renderer-wgpu-bundle.ts"),
			sourceFile("../runtime/lit2d/gpu.ts"),
			sourceFile("../runtime/lit2d/webgl2.ts"),
			sourceFile("../runtime/lit2d/frame.ts"),
			sourceFile("../runtime/lit2d/unlit.ts"),
			sourceFile("../runtime/lit2d/mount.ts"),
			sourceFile("bootstrap-src/feature-registration-suffix.ts"),
		},
	},
	{
		name:     "bootstrap-feature-engines.js",
		requires: []string{hostCompatOutput},
		sources: []source{
			sourceFile("bootstrap-src/feature-registration-prefix.ts"),
			sourceFile("bootstrap-src/26b-feature-engines-prefix.ts"),
			sourceFile(tailCapabilityProbeFile),
			sourceFile("../runtime/host/modules.ts"),
			sourceFile(tailEngineMountingFile),
			sourceFile(tailEngineDisposeFile),
			sourceFile("bootstrap-src/26b-feature-engines-suffix.ts"),
		},
	},
	{
		// Engine surfaces and canvas boards. The engines chunk loads this one on a
		// page that holds a surface or a board.
		name: "bootstrap-feature-engine-surfaces.js",
		sources: []source{
			sourceFile("bootstrap-src/feature-registration-prefix.ts"),
			// 26b1 installs window.__gosx_paint_canvas_bundle — the standalone 2D
			// painter the canvas2d surface-kind render loop (26b3's
			// _startCanvasSurfaceRAF) calls each frame. Self-contained IIFE; load
			// order is immaterial since the loop resolves the global at rAF time.
			sourceFile("bootstrap-src/26b1-canvas2d-painter.ts"),
			// 26b2 installs window.__gosx_canvas_board_labels_sync — the DOM label
			// overlay that positions real HTML <span> elements over the WebGPU/canvas
			// board so text stays in the DOM (subpixel rendering, future editability).
			// Self-contained IIFE; the RAF loop calls sync each frame.
			sourceFile("bootstrap-src/26b2-canvas-board-labels.ts"),
			sourceFile("bootstrap-src/26b3-feature-engine-surfaces.ts"),
		},
	},
	{
		name: "bootstrap-feature-video.js",
		sources: []source{
			sourceFile("bootstrap-src/feature-registration-prefix.ts"),
			sourceFile(videoSyncFallbackFile),
			sourceFile("bootstrap-src/video-player.ts"),
		},
	},
	{
		name:     "bootstrap-feature-hubs.js",
		requires: []string{hostCompatOutput},
		sources: []source{
			sourceFile("bootstrap-src/26c-feature-hubs-prefix.ts"),
			sourceFile(tailHubConnectionsFile),
			// 30c1 is one application's fighting-game controller set. It ships
			// only because hydrate.HubInputConfig.Mode routes to it. Drop this
			// one path when that typed Go API retires.
			sourceFile(tailHubFightInputFile),
			sourceFile(tailArcadeAudioFile),
			sourceFile("../runtime/host/gsxr.ts"),
			sourceFile(tailHubDisconnectFile),
			sourceFile("bootstrap-src/26c-feature-hubs-suffix.ts"),
		},
	},
	{
		// The procedural arcade synth without the hub chunk. A page whose Go
		// WASM engine plays arcade cues, and that has no hub (for example one
		// that reads the local fight-input sink), requires it with
		// RequireFeature("arcade-audio"). 30c2 is the same source the hubs chunk
		// carries, so scene.AudioCue behaves identically.
		name: "bootstrap-feature-arcade-audio.js",
		sources: []source{
			sourceFile("bootstrap-src/26m-feature-arcade-audio-prefix.ts"),
			sourceFile(tailArcadeAudioFile),
			sourceFile("bootstrap-src/26m-feature-arcade-audio-suffix.ts"),
		},
	},
	{
		name:     "bootstrap-feature-controllers.js",
		requires: []string{hostCompatOutput},
		sources: []source{
			sourceFile("bootstrap-src/26h-feature-controllers-prefix.ts"),
			sourceFile(controllersFile),
			sourceFile("bootstrap-src/26h-feature-controllers-suffix.ts"),
		},
	},
	{
		name:    "bootstrap-controller-input.js",
		sources: []source{sourceFile("../runtime/host/controller-input.ts")},
	},
	{
		name:    "bootstrap-feature-workbench.js",
		sources: []source{sourceFile("../runtime/host/workbench.ts")},
	},
	{
		name:    "bootstrap-feature-hub-document.js",
		sources: []source{sourceFile("../runtime/host/hub-document.ts")},
	},
	{
		// Browser half of netplay: RTCPeerConnection and one unreliable data
		// channel per connection, polled by Go WASM (netplay/client). It loads
		// only for a page that calls RequireFeature("netplay").
		name:    "bootstrap-feature-netplay.js",
		sources: []source{sourceFile("../runtime/host/netplay.ts")},
	},
	{
		// Browser half of the OpenGame platform adapter: carries the Go game's
		// ready, pause, mute, player, fullscreen and event calls to the SDK
		// bridge. It does nothing outside an OpenGame frame, and loads only for
		// a page that calls RequireFeature("opengame"). Build-only: no
		// JavaScript is committed for it.
		name:    "bootstrap-feature-opengame.js",
		sources: []source{sourceFile("../runtime/host/opengame.ts")},
	},
	{
		// The vendored OpenGame SDK (client/js/vendor/opengame-sdk.ts,
		// @opengamehq/sdk dist/opengame-global.js, Apache-2.0). The adapter
		// fetches it only inside an OpenGame frame, so a page that opts in but
		// runs elsewhere never downloads it. Build-only.
		name: "bootstrap-feature-opengame-sdk.js",
		sources: []source{
			sourceFile("vendor/opengame-sdk.ts"),
			sourceFile("../runtime/host/opengame-sdk-register.ts"),
		},
	},
	{
		name: "bootstrap-feature-deferred-engines.js",
		sources: []source{
			sourceFile("bootstrap-src/feature-registration-prefix.ts"),
			sourceFile("../runtime/host/deferred-engines.ts"),
			sourceFile("bootstrap-src/deferred-engines-suffix.ts"),
		},
	},
	{
		// Host for engines with Thread: worker. The same file is the page
		// half (starts the Worker, relays calls and binary frames) and the
		// Worker script. It loads only for a page that has such an engine.
		name:    "bootstrap-feature-engine-worker.js",
		sources: []source{sourceFile("../runtime/host/engine-worker.ts")},
	},

	{
		// Text-layout engine chunk. bootstrap-lite.js and bootstrap-runtime.js
		// carried this engine on every page, even a page with no text block:
		// 42_738 of 131_137 minified bytes in lite (32.6%) and 42_751 of
		// 157_086 in runtime (27.2%). The selective runtime now fetches it when
		// the document holds a data-gosx-text-layout element, or when the
		// manifest mounts a Scene3D engine, which lays out labels.
		name: "bootstrap-feature-textlayout.js",
		sources: []source{
			sourceFile("bootstrap-src/26i-feature-textlayout-prefix.ts"),
			sourceFile(textLayoutEngineFile),
			sourceFile("bootstrap-src/26i-feature-textlayout-suffix.ts"),
		},
	},
	{
		name: "bootstrap-feature-scene3d.js",
		sources: []source{
			sourceFile("bootstrap-src/26d-feature-scene3d-prefix.ts"),
			sourceFile("../runtime/scene3d/script-loader.ts"),
			sourceFile(scene3DCommandBridgeFile),
			sourceFile(scene3DInstanceStreamBridgeFile),
			sourceFile(runtimePrimitivesFile),
			// 10-runtime-scene-utils.ts is NOT here any more. This chunk
			// carried a full copy of it while bootstrap-runtime.js carried
			// another, so a Chromium Scene3D page downloaded the same helpers
			// twice. 26d-feature-scene3d-prefix.js now bridges the eight names
			// this chunk reads from window.__gosx_runtime_api.
			sourceFile("../runtime/scene3d/instanced-data.ts"),
			sourceFile(runtimeSceneCoreFile),
			sourceFile("bootstrap-src/11-scene-math.ts"),
			// 11-scene-base64.ts stays eager. 20-scene-mount.js decodes a motion
			// program with it on pages that carry no compressed array at all.
			sourceFile("bootstrap-src/11-scene-base64.ts"),
			// 11a-scene-decompress.ts and 11b-scene-points-generate.ts are NOT
			// here any more — they moved to
			// bootstrap-feature-scene3d-decompress.js. A scene with plain float
			// arrays and no generator descriptor runs neither, and used to pay
			// 8_514 raw / 3_164 gzip / 2_602 brotli minified bytes for both.
			// createSceneState awaits the chunk before it decodes.
			sourceFile("bootstrap-src/12-scene-geometry.ts"),
			sourceFile("bootstrap-src/13-scene-material.ts"),
			sourceFile("bootstrap-src/14-scene-lighting.ts"),
			sourceFile("bootstrap-src/15-scene-ir-schema.ts"),
			sourceFile("bootstrap-src/15-scene-draw-plan.ts"),
			sourceFile("bootstrap-src/15b-scene-planner.ts"),
			sourceFile("bootstrap-src/15c-scene-backend-registry.ts"),
			// 15a keeps only the scalars the scene core and both renderers read.
			// The texture-unit table and the IBL budget moved to
			// 15a1-scene-texture-budget.ts, which ships in the WebGL chunk.
			// 16b-scene-hdr.ts is NOT here: it moved to its own
			// bootstrap-feature-scene3d-hdr.js chunk. sceneParseRadianceHDR is
			// fetched only for a Radiance HDR environment, through
			// window.__gosx_scene3d_hdr_api. The bootstrap.js monolith keeps
			// the decoder inline.
			sourceFile("bootstrap-src/15a-scene-postfx-shared.ts"),
			// 16b-scene-compute.js is NOT here any more — it moved to
			// bootstrap-feature-scene3d-compute.js. A scene with one cube and one
			// directional light runs no particle simulation, no CPU particle
			// fallback and no GPU instanced cull, and it used to pay 30_189 raw /
			// 8_772 gzip / 7_409 brotli minified bytes for all three. The mount
			// fetches the chunk when the scene declares compute particles or an
			// instanced mesh, and the renderers read the symbols through
			// window.__gosx_scene3d_api at call time.
			// 16-scene-webgl.js is NOT here any more — it moved to
			// bootstrap-feature-scene3d-webgl.js. A WebGPU-capable browser
			// downloaded both GPU backends and drew with one of them, so the
			// WebGL renderer cost a Chromium Scene3D page 160_835 minified
			// bytes it never executed. 20-scene-mount.js fetches the chunk
			// when the selection order puts WebGL first, and again when a
			// WebGPU device loss walks the fallback ladder down to WebGL.
			//
			// 16c keeps the backend-agnostic part eager: the camera matrices,
			// the shadow bounds, the instanced geometry generators, the light
			// and environment hashes, and the draw-pass classifiers. 15b, the
			// scene core and the WebGPU chunk all read those.
			//
			// 16b-scene-compute.js stays in this chunk because WebGL uses its
			// CPU particle-system path. This chunk is the ONLY copy of it: the
			// webgpu chunk carried a second copy until v0.35.8, which cost a
			// Chromium Scene3D page 27_651 duplicate minified bytes. 16z holds
			// the tiny stub + adapter probe.
			sourceFile("../runtime/scene3d/ocean-waves.ts"),
			sourceFile("bootstrap-src/16c-scene-shared-pbr.ts"),
			sourceFile("bootstrap-src/16c1-scene-detail.ts"),
			sourceFile("bootstrap-src/16d-scene-atmosphere.ts"),
			sourceFile("bootstrap-src/16z-scene-webgpu-probe.ts"),
			sourceFile("bootstrap-src/17-scene-input.ts"),
			sourceFile("bootstrap-src/18-scene-canvas.ts"),
			// 19-scene-gltf.js is NOT here — it moved to
			// bootstrap-feature-scene3d-gltf.js so pages that don't load .glb/
			// .gltf model assets (galaxies, particle systems, CSS-driven 3D
			// scenes — the majority of Scene3D consumers) don't pay the ~30KB
			// parse cost. 20-scene-mount.js lazy-fetches the chunk on first
			// model request via ensureGLTFFeatureLoaded().
			//
			// 19a-scene-animation.js is NOT here either — it moved to
			// bootstrap-feature-scene3d-animation.js. Pages that don't use
			// keyframe animations or skeletal clips skip ~16KB of bone math
			// and quaternion slerp. Consumers that DO need the mixer can
			// lazy-load it via window.__gosx_scene3d_animation_api.
			sourceFile("bootstrap-src/19b-scene-control-forms.ts"),
			// 16d must come after every module it reads, and before the mount
			// code that may fetch the WebGL chunk.
			sourceFile("bootstrap-src/16d-scene-webgl-bridge.ts"),
			sourceFile("../runtime/scene3d/mount-backend.ts"),
			sourceFile("../runtime/scene3d/mount-webgl.ts"),
			sourceFile("../runtime/scene3d/mount-texture-variants.ts"),
			sourceFile("../runtime/scene3d/mount-model-transforms.ts"),
			sourceFile("../runtime/scene3d/mount-chunks.ts"),
			sourceFile("../runtime/scene3d/mount-model-status.ts"),
			sourceFile("../runtime/scene3d/mount-model-hydration.ts"),
			sourceFile("../runtime/scene3d/mount-capability.ts"),
			sourceFile("../runtime/scene3d/mount-adaptive-quality.ts"),
			sourceFile("../runtime/scene3d/model-looks.ts"),
			sourceFile("../runtime/scene3d/mount-quality.ts"),
			sourceFile("../runtime/scene3d/mount-viewport.ts"),
			sourceFile("../runtime/scene3d/mount-controls.ts"),
			sourceFile("../runtime/scene3d/mount-scene-focus.ts"),
			sourceFile("../runtime/scene3d/frame-owner.ts"),
			// Shader warm-up and text atlases load from their own opt-in
			// chunks; the base keeps only these shims.
			sourceFile(sceneChunksFile),
			sourceFile("../runtime/scene3d/optional-chunks.ts"),
			sourceFile("bootstrap-src/scene3d-navigation-reuse.ts"),
			sourceFile("../runtime/scene3d/mount-telemetry.ts"),
			sourceFile("../runtime/scene3d/mount-input.ts"),
			sourceFile("../runtime/scene3d/geometry-assets.ts"),
			sourceFile("../runtime/scene3d/mount-lifecycle.ts"),
			sourceFile("../runtime/scene3d/mount-frame-driver.ts"),
			sourceFile("../runtime/scene3d/mount-parts.ts"),
			sourceFile("../runtime/scene3d/mount-wasm-motion.ts"),
			sourceFile("../runtime/scene3d/mount-css-invalidation.ts"),
			sourceFile("../runtime/scene3d/mount-frame-pacing.ts"),
			sourceFile("../runtime/scene3d/mount-fallback.ts"),
			sourceFile("../runtime/scene3d/mount-recovery.ts"),
			sourceFile("../runtime/scene3d/mount-render-report.ts"),
			sourceFile("../runtime/scene3d/mount-interactions.ts"),
			sourceFile("../runtime/scene3d/mount-live-events.ts"),
			sourceFile("../runtime/scene3d/mount-camera.ts"),
			sourceFile("../runtime/scene3d/mount-commands.ts"),
			sourceFile("../runtime/scene3d/mount-animation-toggle.ts"),
			sourceFile("../runtime/scene3d/mount.ts"),
			sourceFile("bootstrap-src/26d1-feature-scene3d-parts-bridge.ts"),
			sourceFile("bootstrap-src/26d-feature-scene3d-suffix.ts"),
		},
	},
	{
		name:    "bootstrap-feature-audio-worklet.js",
		sources: []source{sourceFile("../runtime/host/audio-worklet-bridge.ts")},
	},
	{
		name:    "bootstrap-feature-motion-transport.js",
		sources: []source{sourceFile("../runtime/motion/transport.ts")},
	},
	{
		name:    "bootstrap-feature-motion-track.js",
		sources: []source{sourceFile("../runtime/motion/track.ts")},
	},
	{
		name:    "bootstrap-feature-motion-scene.js",
		sources: []source{sourceFile("../runtime/motion/easing.ts"), sourceFile("../runtime/motion/scene.ts")},
	},
	{
		name:    "bootstrap-feature-motion-svg.js",
		sources: []source{sourceFile("../runtime/motion/easing.ts"), sourceFile("../runtime/motion/svg.ts")},
	},
	{
		// Standalone host authorities are part of the build graph now, but their
		// committed JS/map/compressed artifacts remain a deliberate Stack 07
		// cutover. Until then --check reports them stale.
		name: "patch.js",
		sources: []source{
			sourceFile(hostCompatibilityFile),
			sourceFile("../runtime/host/patch.ts"),
		},
	},
	{
		name: "relay.js",
		sources: []source{
			sourceFile(hostCompatibilityFile),
			sourceFile("../runtime/host/relay.ts"),
		},
	},
	{
		name:     "stripe-bridge.js",
		requires: []string{hostCompatOutput},
		sources: []source{
			sourceFile("../runtime/host/stripe-bridge.ts"),
		},
	},
}, sceneChunkOutputs()...)

// inlineAssets are embedded in the server and exported by content hash.
var navigationSources = []source{
	sourceFile(disclosureFile),
	sourceFile("../runtime/host/navigation.ts"),
	sourceFile("../runtime/host/navigation-page-services.ts"),
}

var inlineAssets = []output{
	{name: hostCompatOutput, sources: []source{sourceFile(hostCompatibilityFile)}},
	{name: navigationManagedOutput, sources: navigationSources, requires: []string{hostCompatOutput}},
	{name: "../runtime/host/navigation-runtime.min.js",
		sources: append([]source{sourceFile(hostCompatibilityFile)}, navigationSources...)},
	{name: "../runtime/host/navigation-reorder.js",
		sources: []source{sourceFile("../runtime/host/navigation-reorder.ts")}, requires: []string{navigationManagedOutput}},
	{name: "../runtime/host/navigation-transfer.js",
		sources: []source{sourceFile("../runtime/host/navigation-transfer.ts")}, requires: []string{navigationManagedOutput}},
	{name: "../runtime/host/navigation-countdown.js",
		sources: []source{sourceFile("../runtime/host/navigation-countdown.ts")}, requires: []string{navigationManagedOutput}},
	{name: "../runtime/host/navigation-cues.js",
		sources: []source{sourceFile("../runtime/host/navigation-cues.ts")}, requires: []string{navigationManagedOutput}},
	{name: "../runtime/host/patch-managed.js",
		sources: []source{sourceFile("../runtime/host/patch.ts")}, requires: []string{hostCompatOutput}},
	{name: "../runtime/host/relay-managed.js",
		sources: []source{sourceFile("../runtime/host/relay.ts")}, requires: []string{hostCompatOutput}},
	{name: "../runtime/host/navigation-loader.js",
		sources: []source{sourceFile("../runtime/host/navigation-loader.ts")}, requires: []string{hostCompatOutput}},
	{name: "../runtime/host/islands-managed.js", sources: []source{
		sourceFile("bootstrap-src/26a-island-core-prefix.ts"),
		sourceFile("bootstrap-src/04-telemetry.ts"),
		sourceFile(tailEventDelegationFile),
		sourceFile(tailIslandDisposeFile),
		sourceFile(tailHydrationFile),
		sourceFile("../runtime/host/request.ts"),
		sourceFile("../runtime/host/island-core.ts"),
		sourceFile("bootstrap-src/26a-island-core-suffix.ts"),
	}, requires: []string{hostCompatOutput}},
}

const base64Chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

// normalizeNewlines converts \r\n and bare \r to \n, matching the mjs
// implementation's `String(source).replace(/\r\n?/g, "\n")`.
func normalizeNewlines(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	return strings.ReplaceAll(s, "\r", "\n")
}

type compacted struct {
	code    string
	lineMap []int
}

func compactSource(body string) compacted {
	body = normalizeNewlines(body)
	literalLines := literalSourceLines(body)
	lines := strings.Split(body, "\n")
	var out []string
	var lineMap []int
	lastBlank := false

	for index, line := range lines {
		if literalLines[index] {
			out = append(out, line)
			lineMap = append(lineMap, index)
			lastBlank = false
			continue
		}
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "//") {
			continue
		}

		normalized := strings.TrimRight(line, " \t")
		if trimmed == "" {
			if lastBlank {
				continue
			}
			lastBlank = true
			out = append(out, "")
			lineMap = append(lineMap, index)
			continue
		}

		lastBlank = false
		out = append(out, normalized)
		lineMap = append(lineMap, index)
	}

	for len(out) > 0 && out[0] == "" {
		out = out[1:]
		lineMap = lineMap[1:]
	}
	for len(out) > 0 && out[len(out)-1] == "" {
		out = out[:len(out)-1]
		lineMap = lineMap[:len(lineMap)-1]
	}
	code := ""
	if len(out) > 0 {
		code = strings.Join(out, "\n") + "\n"
	}
	return compacted{code: code, lineMap: lineMap}
}

func base64VLQEncode(value int) string {
	current := value << 1
	if value < 0 {
		current = ((-value) << 1) | 1
	}
	var encoded strings.Builder
	for {
		digit := current & 31
		current >>= 5
		if current > 0 {
			digit |= 32
		}
		encoded.WriteByte(base64Chars[digit])
		if current <= 0 {
			break
		}
	}
	return encoded.String()
}

type mappingLine struct {
	source       int
	originalLine int
	column       int
}

func encodeMappings(lines []*mappingLine) string {
	segments := make([]string, 0, len(lines))
	previousSource := 0
	previousOriginalLine := 0
	previousOriginalColumn := 0

	for _, line := range lines {
		if line == nil {
			segments = append(segments, "")
			continue
		}
		segments = append(segments,
			base64VLQEncode(0)+
				base64VLQEncode(line.source-previousSource)+
				base64VLQEncode(line.originalLine-previousOriginalLine)+
				base64VLQEncode(line.column-previousOriginalColumn))
		previousSource = line.source
		previousOriginalLine = line.originalLine
		previousOriginalColumn = line.column
	}

	return strings.Join(segments, ";")
}

type sidecar struct {
	path  string
	bytes []byte // nil when compression does not beat the raw payload
}

// Release sidecars use an iterative DEFLATE search to reduce wire bytes.
// Large compatibility bundles use a longer search; ordinary chunks retain the
// five-pass build path. Browsers use ordinary gzip decoding in either case.
func gzipCompress(raw []byte) ([]byte, error) {
	var buf bytes.Buffer
	options := zopfli.DefaultOptions()
	options.NumIterations = 5
	if len(raw) > 1<<20 {
		options.NumIterations = 8
	}
	if err := zopfli.GzipCompress(&options, raw, &buf); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func brotliCompress(raw []byte) ([]byte, error) {
	var buf bytes.Buffer
	w := brotli.NewWriterOptions(&buf, brotli.WriterOptions{Quality: brotli.BestCompression})
	if _, err := w.Write(raw); err != nil {
		return nil, err
	}
	if err := w.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func runWorkerPool(n int, fn func(i int) error) error {
	if n <= 0 {
		return nil
	}
	if n == 1 {
		return fn(0)
	}
	workers := runtime.GOMAXPROCS(0)
	if workers < 1 {
		workers = 1
	}
	if workers > n {
		workers = n
	}
	var next atomic.Int64
	errs := make([]error, n)
	var wg sync.WaitGroup
	wg.Add(workers)
	for w := 0; w < workers; w++ {
		go func() {
			defer wg.Done()
			for {
				i := int(next.Add(1) - 1)
				if i >= n {
					return
				}
				errs[i] = fn(i)
			}
		}()
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			return err
		}
	}
	return nil
}

func compressedSidecars(filePath, code string) ([]sidecar, error) {
	raw := []byte(code)
	if len(raw) == 0 {
		return nil, nil
	}
	var (
		gz, br       []byte
		gzErr, brErr error
		wg           sync.WaitGroup
	)
	wg.Add(2)
	go func() { defer wg.Done(); gz, gzErr = gzipCompress(raw) }()
	go func() { defer wg.Done(); br, brErr = brotliCompress(raw) }()
	wg.Wait()
	if gzErr != nil {
		return nil, fmt.Errorf("gzip %s: %w", filePath, gzErr)
	}
	if brErr != nil {
		return nil, fmt.Errorf("brotli %s: %w", filePath, brErr)
	}
	sidecars := []sidecar{
		{path: filePath + ".gz", bytes: gz},
		{path: filePath + ".br", bytes: br},
	}
	for i := range sidecars {
		if len(sidecars[i].bytes) >= len(raw) {
			sidecars[i].bytes = nil
		}
	}
	return sidecars, nil
}

func writeCompressedSidecars(filePath, code string) error {
	sidecars, err := compressedSidecars(filePath, code)
	if err != nil {
		return err
	}
	for _, sc := range sidecars {
		if sc.bytes != nil {
			// Keep a sidecar that already serves this bundle, so a build on
			// another CPU does not rewrite committed bytes (sidecarServes).
			if current, readErr := os.ReadFile(sc.path); readErr == nil && sidecarServes(sc.path, current, sc.bytes, []byte(code)) {
				continue
			}
			if err := os.WriteFile(sc.path, sc.bytes, 0o644); err != nil {
				return err
			}
			continue
		}
		if _, statErr := os.Stat(sc.path); statErr == nil {
			if err := os.Remove(sc.path); err != nil {
				return err
			}
		}
	}
	return nil
}

func sidecarsMatch(filePath, code string) (bool, error) {
	sidecars, err := compressedSidecars(filePath, code)
	if err != nil {
		return false, err
	}
	for _, sc := range sidecars {
		current, readErr := os.ReadFile(sc.path)
		exists := readErr == nil
		if sc.bytes == nil {
			if exists {
				return false, nil
			}
			continue
		}
		if !exists || !sidecarServes(sc.path, current, sc.bytes, []byte(code)) {
			return false, nil
		}
	}
	return true, nil
}

// sidecarServes reports whether current, the sidecar on disk, serves code as
// well as fresh, the bytes this machine's compressor just made. The same bytes
// serve. So does a sidecar that decodes to exactly code and is at most 0.1%
// plus 64 bytes larger than fresh. Brotli and zopfli choose their blocks from
// floating-point costs, and the Go compiler fuses a multiply and an add into
// one instruction on arm64 and amd64 v3 but not on amd64 v1, so one compressor
// version writes sidecars a few bytes apart on different CPUs: bootstrap.js.br
// at 380ccf0a7 is 502,861 bytes from amd64 v1 and 502,858 from arm64 or
// amd64 v3. Both are correct encoded replies. Asking for one CPU's bytes made
// --check fail on every other.
func sidecarServes(path string, current, fresh, code []byte) bool {
	if bytes.Equal(current, fresh) {
		return true
	}
	if len(current) > len(fresh)+len(fresh)/1000+64 {
		return false
	}
	decoded, err := decodeSidecar(path, current, len(code))
	return err == nil && bytes.Equal(decoded, code)
}

// decodeSidecar decompresses a .gz or .br sidecar, reading at most one byte
// more than limit, which is enough to tell a longer payload from code.
func decodeSidecar(path string, data []byte, limit int) ([]byte, error) {
	var r io.Reader
	switch {
	case strings.HasSuffix(path, ".gz"):
		zr, err := gzip.NewReader(bytes.NewReader(data))
		if err != nil {
			return nil, err
		}
		r = zr
	case strings.HasSuffix(path, ".br"):
		r = brotli.NewReader(bytes.NewReader(data))
	default:
		return nil, fmt.Errorf("decode %s: not a .gz or .br sidecar", path)
	}
	return io.ReadAll(io.LimitReader(r, int64(limit)+1))
}

type builtBundle struct {
	code string
	m    string
}

// jsQuote encodes a string exactly like JavaScript's JSON.stringify: it
// escapes `"`, `\`, and control characters (with the \b \t \n \f \r
// shorthands), and leaves everything else — including U+2028/U+2029 and
// non-ASCII — as raw UTF-8. encoding/json cannot be used here because it
// unconditionally escapes U+2028/U+2029 and encodes \b and \f as \u escapes,
// which would break byte-for-byte parity with the retired Node pipeline.
func jsQuote(s string) string {
	var b strings.Builder
	b.Grow(len(s) + 2)
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			b.WriteString(`\"`)
		case '\\':
			b.WriteString(`\\`)
		case '\b':
			b.WriteString(`\b`)
		case '\t':
			b.WriteString(`\t`)
		case '\n':
			b.WriteString(`\n`)
		case '\f':
			b.WriteString(`\f`)
		case '\r':
			b.WriteString(`\r`)
		default:
			if r < 0x20 {
				fmt.Fprintf(&b, `\u%04x`, r)
				continue
			}
			b.WriteRune(r)
		}
	}
	b.WriteByte('"')
	return b.String()
}

func jsQuoteArray(values []string) string {
	var b strings.Builder
	b.WriteByte('[')
	for i, v := range values {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(jsQuote(v))
	}
	b.WriteByte(']')
	return b.String()
}

// compactedMapJSON serializes the pre-minification source map with the same
// key order and formatting the mjs pipeline used (JSON.stringify of
// {version, file, sources, sourcesContent, names, mappings}).
func compactedMapJSON(file string, sources, sourcesContent []string, mappings string) string {
	var b strings.Builder
	b.WriteString(`{"version":3,"file":`)
	b.WriteString(jsQuote(file))
	b.WriteString(`,"sources":`)
	b.WriteString(jsQuoteArray(sources))
	b.WriteString(`,"sourcesContent":`)
	b.WriteString(jsQuoteArray(sourcesContent))
	b.WriteString(`,"names":[],"mappings":`)
	b.WriteString(jsQuote(mappings))
	b.WriteByte('}')
	return b.String()
}

func buildCompactedBundle(dir string, entry output) (builtBundle, error) {
	return buildCompactedBundleWithMap(dir, entry, true)
}

func buildCompactedBundleWithMap(dir string, entry output, needMap bool) (builtBundle, error) {
	type section struct {
		label     string
		raw       string
		compacted compacted
	}

	// An all-TypeScript chunk transpiles as ONE unit. Its sources may then be
	// FRAGMENTS — the prefix/suffix pairs that wrap a feature chunk are not
	// parseable alone, which is the only reason they stayed JavaScript — and
	// the concatenated chunk is what the parser sees. The per-source path
	// below still runs for any chunk holding a JavaScript source, so a .js
	// file is never promoted to the TypeScript parser.
	allTypeScript, err := outputIsAllTypeScript(entry)
	if err != nil {
		return builtBundle{}, err
	}
	if allTypeScript {
		return buildCompactedTypeScriptChunkWithMap(dir, entry, needMap)
	}

	sections := make([]section, 0, len(entry.sources))
	for _, src := range entry.sources {
		data, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(src.rel)))
		if err != nil {
			return builtBundle{}, err
		}

		language, err := languageForSource(src)
		if err != nil {
			return builtBundle{}, err
		}

		raw := normalizeNewlines(string(data))
		bodyForCompaction := raw
		if entry.name == "bootstrap-feature-scene3d-webgl.js" {
			bodyForCompaction = compactBrowserSource(src, raw)
		}
		var lineOrigins []int
		if language == sourceTypeScript {
			// Validate against the original file before the chunk swallows a
			// syntax error into one offset in the concatenated bundle: a
			// tree-sitter diagnostic here still names src.rel and the exact
			// line and column the author sees in the editor.
			if err := validateTypedSource(src, data); err != nil {
				return builtBundle{}, err
			}

			// Erase this source's own types with its own esbuild loader, never
			// the whole chunk's. A .js source beside a .ts source must never
			// reach the TypeScript parser: reparsing `a < b > (c)` as a
			// generic-argument call silently drops the comparison against b.
			erased, mappings, err := transpileSourceWithMap(src, bodyForCompaction, needMap)
			if err != nil {
				return builtBundle{}, err
			}
			bodyForCompaction = erased
			if needMap {
				origins, err := firstOriginalLinePerGeneratedLine(mappings)
				if err != nil {
					return builtBundle{}, fmt.Errorf("decode transpile map for %s: %w", src.rel, err)
				}
				lineOrigins = origins
			}
		}

		compactedSection := compactSource(bodyForCompaction)
		if lineOrigins != nil {
			// compactedSection.lineMap holds rows in the erased text. Type
			// erasure can remove whole lines (an erased interface, for
			// example), so translate each row through the real esbuild map
			// back to the original .ts row before the section's line map
			// joins the hand-rolled, line-only compacted map below. A row
			// esbuild names no source position for (an inserted blank line)
			// keeps the closest earlier mapped row.
			lastKnown := 0
			for i, erasedLine := range compactedSection.lineMap {
				if erasedLine >= 0 && erasedLine < len(lineOrigins) && lineOrigins[erasedLine] >= 0 {
					lastKnown = lineOrigins[erasedLine]
				}
				compactedSection.lineMap[i] = lastKnown
			}
		}

		sections = append(sections, section{
			label:     src.label,
			raw:       raw,
			compacted: compactedSection,
		})
	}

	var code strings.Builder
	var lines []*mappingLine
	for index, sec := range sections {
		if index > 0 && code.Len() != 0 {
			code.WriteByte('\n')
			if needMap {
				lines = append(lines, nil)
			}
		}
		code.WriteString(sec.compacted.code)
		if needMap {
			for _, originalLine := range sec.compacted.lineMap {
				lines = append(lines, &mappingLine{source: index, originalLine: originalLine})
			}
		}
	}

	joined := code.String()
	if !strings.HasSuffix(joined, "\n") {
		joined += "\n"
	}
	if !needMap {
		return builtBundle{code: joined}, nil
	}

	sources := make([]string, 0, len(sections))
	sourcesContent := make([]string, 0, len(sections))
	for _, sec := range sections {
		sources = append(sources, sec.label)
		sourcesContent = append(sourcesContent, sec.raw)
	}
	m := compactedMapJSON(entry.name, sources, sourcesContent, encodeMappings(lines))
	return builtBundle{code: joined, m: m}, nil
}

// buildCompactedTypeScriptChunkWithMap builds a chunk whose sources are all
// TypeScript by transpiling the CONCATENATED body once, then attributing
// every surviving line back to the source that authored it.
//
// The per-source path cannot do this: esbuild rejects an unbalanced
// fragment on its own. Concatenating first is what allows a bootstrap
// source to be a fragment and still be TypeScript.
//
// Source maps keep per-file granularity exactly as before. Each source stays
// its own sources[]/sourcesContent[] entry; a compacted row resolves through
// the chunk's erase map to a line in the joined body, and then through the
// section offsets to (source, line within that source).
//
// Without needMap it returns the code alone.
func buildCompactedTypeScriptChunkWithMap(dir string, entry output, needMap bool) (builtBundle, error) {
	if module := sceneModuleEntry(entry.name); module != "" {
		code, rawMap, err := bundleSceneModule(entry.name, module, needMap)
		if err != nil {
			return builtBundle{}, err
		}
		if !strings.HasSuffix(code, "\n") {
			code += "\n"
		}
		if !needMap {
			return builtBundle{code: code}, nil
		}
		return builtBundle{code: code, m: rawMap}, nil
	}
	labels := make([]string, 0, len(entry.sources))
	raws := make([]string, 0, len(entry.sources))
	for _, src := range entry.sources {
		data, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(src.rel)))
		if err != nil {
			return builtBundle{}, err
		}
		// No per-source parse gate here. A fragment cannot be parsed alone,
		// and the tree-sitter grammar rejects constructs esbuild accepts
		// (a computed-member assignment inside a for-of, for one), so gating
		// on it would fail the build on valid code. esbuild parses the
		// assembled chunk below and its errors are attributed back to the
		// authoring file and line by transpileChunkBodyWithMap.
		labels = append(labels, src.label)
		raws = append(raws, normalizeNewlines(string(data)))
	}

	buildSources := make([]string, len(raws))
	for i, raw := range raws {
		buildSources[i] = raw
		if entry.sources[i].rel == "../runtime/lit2d/renderer-wgpu-bundle.ts" {
			bundled, err := bundleLit2DRendererModule()
			if err != nil {
				return builtBundle{}, err
			}
			buildSources[i] = bundled
		} else if entry.name == "bootstrap-feature-scene3d-webgl.js" {
			buildSources[i] = compactBrowserSource(entry.sources[i], raw)
		} else if strings.HasSuffix(strings.ToLower(entry.sources[i].rel), ".mts") {
			buildSources[i] = stripClassicMTSExports(raw)
		}
	}
	joinedRaw, sectionStartLines := joinChunkSources(buildSources)
	erased, mappings, err := transpileChunkBodyWithMap(entry, joinedRaw, labels, sectionStartLines, needMap)
	if err != nil {
		return builtBundle{}, err
	}
	compactedChunk := compactSource(erased)
	code := compactedChunk.code
	if !strings.HasSuffix(code, "\n") {
		code += "\n"
	}
	if !needMap {
		return builtBundle{code: code}, nil
	}
	erasedToJoined, err := firstOriginalLinePerGeneratedLine(mappings)
	if err != nil {
		return builtBundle{}, fmt.Errorf("decode transpile map for chunk %s: %w", entry.name, err)
	}

	lines := make([]*mappingLine, 0, len(compactedChunk.lineMap))
	lastJoined := 0
	for _, erasedLine := range compactedChunk.lineMap {
		if erasedLine >= 0 && erasedLine < len(erasedToJoined) && erasedToJoined[erasedLine] >= 0 {
			lastJoined = erasedToJoined[erasedLine]
		}
		sectionIndex, lineWithin := sectionForJoinedLine(sectionStartLines, lastJoined)
		lines = append(lines, &mappingLine{source: sectionIndex, originalLine: lineWithin})
	}
	m := compactedMapJSON(entry.name, labels, raws, encodeMappings(lines))
	return builtBundle{code: code, m: m}, nil
}

// minifyESBuild minifies with esbuild's Go library, composing the compacted
// source map into the final map exactly like the retired mjs pipeline: the
// compacted map rides in as an inline sourceMappingURL data URL, and esbuild
// emits the composed external map.
//
// built.code is already plain JavaScript: buildCompactedBundle erases every
// typed source's types on its own, before the chunk is assembled, so this
// step always reads with the JavaScript loader. It never re-promotes the
// whole chunk to the TypeScript parser, which used to reparse a neighboring
// .js source's `a < b > (c)` as a generic-argument call and silently drop
// the comparison against b.
func minifyESBuild(entry output, built builtBundle) (builtBundle, error) {
	return minifyESBuildWithMap(entry, built, true)
}

// glslPackedChunks and wgslPackedChunks name the chunks whose built-in shaders
// ship shortened. The other chunks ship shader text as authored.
var glslPackedChunks = map[string]bool{
	// bootstrap.js carries the shaders of both backends.
	"bootstrap.js":                              true,
	"bootstrap-feature-scene3d-webgl.js":        true,
	"bootstrap-feature-scene3d-postfx-webgl.js": true,
	"bootstrap-feature-scene3d-screen-fx.js":    true,
	"bootstrap-feature-scene3d-crowd.js":        true,
	"bootstrap-feature-scene3d-terrain.js":      true,
	"bootstrap-feature-scene3d-shadows.js":      true,
	"bootstrap-feature-scene3d-webgl-ocean.js":  true,
	// Its passes draw on both backends.
	"bootstrap-feature-scene3d-depthfx.js": true,
}

var wgslPackedChunks = map[string]bool{
	"bootstrap.js":                                  true,
	"bootstrap-feature-scene3d-webgpu.js":           true,
	"bootstrap-feature-scene3d-webgpu-water.js":     true,
	"bootstrap-feature-scene3d-webgpu-post.js":      true,
	"bootstrap-feature-scene3d-compute.js":          true,
	"bootstrap-feature-scene3d-gpu-driven-host.js":  true,
	"bootstrap-feature-scene3d-postfx-webgpu.js":    true,
	"bootstrap-feature-scene3d-visbuffer.js":        true,
	"bootstrap-feature-scene3d-vsm.js":              true,
	"bootstrap-feature-scene3d-webgpu-crowd.js":     true,
	"bootstrap-feature-scene3d-webgpu-ocean.js":     true,
	"bootstrap-feature-scene3d-gi.js":               true,
	"bootstrap-feature-scene3d-taau.js":             true,
	"bootstrap-feature-scene3d-hair-sss.js":         true,
	"bootstrap-feature-scene3d-ocean-fft.js":        true,
	"bootstrap-feature-scene3d-deformable.js":       true,
	"bootstrap-feature-scene3d-pathtracer.js":       true,
	"bootstrap-feature-scene3d-gpu-bvh.js":          true,
	"bootstrap-feature-scene3d-depthfx.js":          true,
	"bootstrap-feature-scene3d-smaa.js":             true,
	"bootstrap-feature-scene3d-clustered-lights.js": true,
	"bootstrap-feature-scene3d-elio-vfx.js":         true,
	"bootstrap-feature-scene3d-elio-synth.js":       true,
	"bootstrap-feature-scene3d-neural-ml.js":        true,
}

// packChunkShaders shortens the built-in shaders of one chunk. Code that
// patches a shader by its text must match the shortened text too:
// TestPackedShadersKeepPatchTargets checks that.
func packChunkShaders(chunk, code string) string {
	if glslPackedChunks[chunk] {
		code = packBuiltinGLSL(code)
	}
	if wgslPackedChunks[chunk] {
		code = packBuiltinWGSL(code)
	}
	return code
}

// iifeChunks have several sources that share top-level names. The minifier
// wraps each of these chunks in a function, so the names stay off the page.
var iifeChunks = map[string]bool{
	"bootstrap-feature-scene3d-crowd.js":      true,
	"bootstrap-feature-scene3d-deformable.js": true,
	"bootstrap-feature-scene3d-terrain.js":    true,
}

func minifyESBuildWithMap(entry output, built builtBundle, needMap bool) (builtBundle, error) {
	code := built.code
	if deadFunctionChunks[entry.name] {
		code = dropDeadFunctions(code)
	}
	code = packChunkShaders(entry.name, code)
	input := code
	sourcemap := esbuild.SourceMapNone
	if needMap {
		dataURL := "data:application/json;base64," + base64.StdEncoding.EncodeToString([]byte(built.m))
		input = code + "\n//# sourceMappingURL=" + dataURL
		sourcemap = esbuild.SourceMapExternal
	}
	options := esbuild.TransformOptions{
		Charset:           esbuild.CharsetUTF8,
		LegalComments:     esbuild.LegalCommentsNone,
		Loader:            esbuild.LoaderJS,
		MinifyWhitespace:  true,
		MinifyIdentifiers: true,
		MinifySyntax:      true,
		Sourcefile:        entry.name,
		Sourcemap:         sourcemap,
		Target:            esbuild.ES2020,
	}
	if iifeChunks[entry.name] {
		options.Format = esbuild.FormatIIFE
	}
	if entry.name == "bootstrap-feature-scene3d-webgl.js" {
		options.MangleProps = webGLPrivatePropertyPattern
		options.MangleQuoted = esbuild.MangleQuotedTrue
	} else if entry.name == "bootstrap-feature-scene3d-webgpu.js" {
		options.MangleProps = webGPUPrivatePropertyPattern
		options.MangleQuoted = esbuild.MangleQuotedTrue
	}
	result := esbuild.Transform(input, options)
	if len(result.Errors) > 0 {
		return builtBundle{}, fmt.Errorf("esbuild %s: %s", entry.name, result.Errors[0].Text)
	}
	if !needMap {
		return builtBundle{code: string(result.Code)}, nil
	}
	m, err := normalizeESBuildMap(result.Map, entry.name)
	if err != nil {
		return builtBundle{}, fmt.Errorf("normalize map for %s: %w", entry.name, err)
	}
	return builtBundle{code: string(result.Code), m: m}, nil
}

// esbuildMap mirrors the JSON shape of esbuild's external source map output.
type esbuildMap struct {
	Version        int      `json:"version"`
	Sources        []string `json:"sources"`
	SourcesContent []string `json:"sourcesContent"`
	Mappings       string   `json:"mappings"`
	Names          []string `json:"names"`
}

// normalizeESBuildMap reproduces the mjs normalizeGeneratedMap: parse
// esbuild's (pretty-printed) map, set .file, and re-serialize compactly with
// JSON.stringify semantics and esbuild's key order (version, sources,
// sourcesContent, mappings, names) plus file appended last.
func normalizeESBuildMap(raw []byte, fileName string) (string, error) {
	var parsed esbuildMap
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return "", err
	}
	var b strings.Builder
	b.WriteString(`{"version":`)
	b.WriteString(strconv.Itoa(parsed.Version))
	b.WriteString(`,"sources":`)
	b.WriteString(jsQuoteArray(parsed.Sources))
	b.WriteString(`,"sourcesContent":`)
	b.WriteString(jsQuoteArray(parsed.SourcesContent))
	b.WriteString(`,"mappings":`)
	b.WriteString(jsQuote(parsed.Mappings))
	b.WriteString(`,"names":`)
	b.WriteString(jsQuoteArray(parsed.Names))
	b.WriteString(`,"file":`)
	b.WriteString(jsQuote(fileName))
	b.WriteByte('}')
	return b.String(), nil
}

// minifyTdewolff minifies with the pure-Go tdewolff/minify JS minifier. It
// cannot compose source maps, so callers keep the compacted (pre-minify) map.
func minifyTdewolff(code string) (string, error) {
	minifier := &js.Minifier{Version: 2020}
	var out bytes.Buffer
	if err := minifier.Minify(minify.New(), &out, strings.NewReader(code), nil); err != nil {
		return "", err
	}
	return out.String(), nil
}

func normalizeGeneratedCode(code, mapName string, debugSourcemaps bool) string {
	next := normalizeNewlines(code)
	if !strings.HasSuffix(next, "\n") {
		next += "\n"
	}
	// Type erasure and minification remove comments. Append the required notice
	// after those passes, without shifting source-map positions.
	if mapName == "bootstrap-feature-lit2d.js.map" {
		next += lit2DNotice
	}
	if debugSourcemaps {
		next += "//# sourceMappingURL=" + mapName + "\n"
	}
	return next
}

func compactSceneRelease(name string) bool {
	switch name {
	case "bootstrap-feature-scene3d-compute.js",
		"bootstrap-feature-scene3d-hydrate.js",
		"bootstrap-feature-scene3d-decompress.js",
		"bootstrap-feature-scene3d-instance-stream.js":
		return false
	}
	if name == "bootstrap-feature-scene3d.js" || strings.HasPrefix(name, "bootstrap-feature-scene3d-") {
		return true
	}
	switch name {
	case "bootstrap.js", "bootstrap-runtime.js", "bootstrap-lite.js",
		"bootstrap-feature-engines.js", "bootstrap-feature-engine-surfaces.js", "bootstrap-feature-hubs.js":
		return true
	}
	return false
}

// Never leave an earlier source map beside code produced by a pass that cannot
// update its mappings. Debug builds still write the composed esbuild map.
func writeBundleMap(path, sourceMap string) error {
	if sourceMap == "" {
		err := os.Remove(path)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	return os.WriteFile(path, []byte(sourceMap), 0o644)
}

func buildBundle(dir string, entry output, minifier string, debugSourcemaps bool) (builtBundle, error) {
	needMap := debugSourcemaps || minifier != "esbuild" || !compactSceneRelease(entry.name)
	built, err := buildCompactedBundleWithMap(dir, entry, needMap)
	if err != nil {
		return builtBundle{}, err
	}
	switch minifier {
	case "esbuild":
		minified, err := minifyESBuildWithMap(entry, built, needMap)
		if err != nil {
			return builtBundle{}, err
		}
		if compactSceneRelease(entry.name) && !debugSourcemaps {
			// A second minification pass reduces these bundles on the wire.
			// Keep accurate maps available through GOSX_BUNDLE_DEBUG=1.
			minified.code, err = minifyTdewolff(minified.code)
			if err != nil {
				return builtBundle{}, fmt.Errorf("compact %s release: %w", entry.name, err)
			}
			minified.m = ""
		}
		return builtBundle{
			code: normalizeGeneratedCode(minified.code, entry.name+".map", debugSourcemaps),
			m:    minified.m,
		}, nil
	case "tdewolff":
		// built.code is already plain JavaScript: buildCompactedBundle erases
		// every typed source's types on its own before it assembles the
		// chunk, so tdewolff never needs a second, whole-chunk erasure pass.
		minified, err := minifyTdewolff(built.code)
		if err != nil {
			return builtBundle{}, fmt.Errorf("minify %s: %w", entry.name, err)
		}
		return builtBundle{
			code: normalizeGeneratedCode(minified, entry.name+".map", debugSourcemaps),
			// tdewolff cannot compose source maps, so the shipped map still
			// stops before minification: it is the pre-minify compacted map,
			// which now accounts for type erasure (buildCompactedBundle
			// erases each typed source before it builds this map), but not
			// for tdewolff's own line and column shifts. The esbuild path
			// remains the release default for that reason.
			m: built.m,
		}, nil
	default:
		return builtBundle{}, fmt.Errorf("unknown minifier %q (want esbuild or tdewolff)", minifier)
	}
}

// buildInlineAsset builds an embedded standalone runtime without a source
// map trailer. Its URL and compressed representations are owned by the server.
func buildInlineAsset(dir string, entry output, minifier string) (string, error) {
	built, err := buildBundle(dir, entry, minifier, false)
	if err != nil {
		return "", err
	}
	return built.code, nil
}

// findClientJS resolves the client/js directory: an explicit -dir wins,
// otherwise walk up from the working directory looking for
// client/js/bootstrap-src (so the tool works from the repo root or any
// subdirectory).
func findClientJS(explicit string) (string, error) {
	if explicit != "" {
		if _, err := os.Stat(filepath.Join(explicit, "bootstrap-src")); err != nil {
			return "", fmt.Errorf("-dir %q does not contain bootstrap-src: %w", explicit, err)
		}
		return explicit, nil
	}
	cwd, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for probe := cwd; ; probe = filepath.Dir(probe) {
		candidate := filepath.Join(probe, "client", "js")
		if _, err := os.Stat(filepath.Join(candidate, "bootstrap-src")); err == nil {
			return candidate, nil
		}
		if filepath.Dir(probe) == probe {
			return "", errors.New("could not locate client/js/bootstrap-src; run from the gosx repo or pass -dir")
		}
	}
}

// emitBundles compiles every bundle and writes it, its source map and its
// compressed sidecars to out. Nothing is written to client/js. The release
// packager reads this directory, because the archive carries the bundles that
// the repository does not.
func emitBundles(dir, out, minifier string, debugSourcemaps bool) error {
	if err := os.MkdirAll(out, 0o755); err != nil {
		return err
	}
	return runWorkerPool(len(outputs), func(i int) error {
		entry := outputs[i]
		built, err := buildBundle(dir, entry, minifier, debugSourcemaps)
		if err != nil {
			return err
		}
		bundlePath := filepath.Join(out, entry.name)
		if err := os.WriteFile(bundlePath, []byte(built.code), 0o644); err != nil {
			return err
		}
		if err := writeBundleMap(bundlePath+".map", built.m); err != nil {
			return err
		}
		return writeCompressedSidecars(bundlePath, built.code)
	})
}

// checkedInFiles lists the files of a bundle path that someone committed or
// left behind. No bundle, source map or compressed sidecar belongs in
// client/js: the CLI compiles them into its runtime cache, and the bundle lock
// records each digest.
func checkedInFiles(bundlePath string) []string {
	var present []string
	for _, suffix := range []string{"", ".map", ".gz", ".br"} {
		if _, err := os.Lstat(bundlePath + suffix); err == nil {
			present = append(present, bundlePath+suffix)
		}
	}
	return present
}

// chunksManifestRel is the machine-readable copy of the outputs table. JS
// tests and the free-variable closure check read it, so nothing keeps a second
// hand-written copy of a chunk file list.
const chunksManifestRel = "bootstrap-src/chunks.json"

// chunksManifestJSON renders the outputs table as stable, indented JSON. The
// key order follows the outputs table, so a manifest edit shows a small diff.
func chunksManifestJSON() string {
	var b strings.Builder
	b.WriteString("{\n")
	b.WriteString("  \"comment\": \"Generated by cmd/buildbootstrap. Do not edit by hand.\",\n")
	b.WriteString("  \"chunks\": [\n")
	for i, entry := range outputs {
		b.WriteString("    {\n      \"name\": ")
		b.WriteString(jsQuote(entry.name))
		writeOutputDependencies(&b, entry)
		if compactSceneRelease(entry.name) {
			b.WriteString(",\n      \"sourceMap\": \"debug-only\"")
		}
		b.WriteString(",\n      \"sources\": [\n")
		for j, src := range entry.sources {
			b.WriteString("        ")
			b.WriteString(jsQuote(src.rel))
			if j < len(entry.sources)-1 {
				b.WriteByte(',')
			}
			b.WriteByte('\n')
		}
		b.WriteString("      ]\n    }")
		if i < len(outputs)-1 {
			b.WriteByte(',')
		}
		b.WriteByte('\n')
	}
	b.WriteString("  ],\n  \"embedded\": [\n")
	for i, entry := range inlineAssets {
		b.WriteString("    {\n      \"name\": ")
		b.WriteString(jsQuote(entry.name))
		writeOutputDependencies(&b, entry)
		b.WriteString(",\n      \"sources\": [")
		for j, src := range entry.sources {
			if j > 0 {
				b.WriteString(", ")
			}
			b.WriteString(jsQuote(src.rel))
		}
		b.WriteString("]\n    }")
		if i < len(inlineAssets)-1 {
			b.WriteByte(',')
		}
		b.WriteByte('\n')
	}
	b.WriteString("  ],\n  \"scripts\": [\n")
	for i, entry := range embeddedScripts {
		if i > 0 {
			b.WriteString(",\n")
		}
		fmt.Fprintf(&b, "    {\"name\": %s, \"sources\": [%s]}", jsQuote(entry.output), jsQuote(entry.source))
	}
	b.WriteString("\n  ]\n}\n")
	return b.String()
}

func writeOutputDependencies(b *strings.Builder, entry output) {
	if len(entry.requires) == 0 {
		return
	}
	b.WriteString(",\n      \"requires\": [")
	for i, dependency := range entry.requires {
		if i > 0 {
			b.WriteString(", ")
		}
		b.WriteString(jsQuote(dependency))
	}
	b.WriteByte(']')
}

// compileOutputs keeps the worker pool independent of map iteration. Each
// worker owns its slot, and the caller gets a complete set or the first
// error in declaration order.
func compileOutputs(compile func(output) (builtBundle, error)) (map[string]builtBundle, error) {
	built := make([]builtBundle, len(outputs))
	if err := runWorkerPool(len(outputs), func(i int) error {
		var err error
		built[i], err = compile(outputs[i])
		return err
	}); err != nil {
		return nil, err
	}
	result := make(map[string]builtBundle, len(built))
	for i, entry := range outputs {
		result[entry.name] = built[i]
	}
	return result, nil
}

// Run builds or checks runtime bundles using the buildbootstrap command flags.
// Each call parses its own flags so callers can invoke it more than once.
func Run(args []string) error {
	flags := flag.NewFlagSet("buildbootstrap", flag.ContinueOnError)
	dirFlag := flags.String("dir", "", "path to client/js (default: auto-detect from working directory)")
	check := flags.Bool("check", false, "verify committed bundles are up to date; exit 1 when stale")
	closureOnly := flags.Bool("closure", false, "run only the chunk closure check and exit")
	emit := flags.String("emit", "", "write every compiled bundle, source map and compressed sidecar to this directory, for release packaging, and exit")
	perfGraphOut := flags.String("perf-graph", "", "write a private whole-asset performance graph")
	minifier := flags.String("minifier", "esbuild", "JS minifier backend: esbuild (default, byte-stable) or tdewolff (A/B comparison)")
	if err := flags.Parse(args); err != nil {
		return err
	}

	dir, err := findClientJS(*dirFlag)
	if err != nil {
		return err
	}
	if err := generateRuntimeContract(dir, *check); err != nil {
		return err
	}
	if err := generateSceneChunks(dir, *check); err != nil {
		return err
	}
	if err := generateCloudLibrary(dir, *check); err != nil {
		return err
	}
	if err := generateElioKernels(dir, *check); err != nil {
		return err
	}

	if err := generateSelenaPostShaders(dir, *check); err != nil {
		return err
	}
	if err := generateLit2DMaterials(dir, *check); err != nil {
		return err
	}
	if err := generateLitShaders(dir, *check); err != nil {
		return err
	}

	// Prove every chunk is closed before doing anything else. A chunk that
	// reads an identifier nothing declares throws ReferenceError in the
	// browser, and no size gate can see that.
	if err := verifyChunkClosure(dir); err != nil {
		return err
	}
	if *closureOnly {
		if *perfGraphOut != "" {
			return perfGraphError("invalid-input")
		}
		return nil
	}
	debugSourcemaps := os.Getenv("GOSX_BUNDLE_DEBUG") == "1"
	if *emit != "" {
		return emitBundles(dir, *emit, *minifier, debugSourcemaps)
	}

	manifestPath := filepath.Join(dir, filepath.FromSlash(chunksManifestRel))
	manifest := chunksManifestJSON()

	compiled, err := compileOutputs(func(entry output) (builtBundle, error) {
		return buildBundle(dir, entry, *minifier, debugSourcemaps)
	})
	if err != nil {
		return err
	}
	if *check {
		var stale []string
		recordStale := func(name string) {
			stale = append(stale, name)
		}
		if current, _ := os.ReadFile(manifestPath); string(current) != manifest {
			recordStale(chunksManifestRel)
		}
		for _, entry := range outputs {
			if present := checkedInFiles(filepath.Join(dir, entry.name)); len(present) > 0 {
				recordStale(entry.name + " (not committed: remove " + strings.Join(present, ", ") + ")")
			}
		}
		for _, entry := range inlineAssets {
			next, err := buildInlineAsset(dir, entry, *minifier)
			if err != nil {
				return err
			}
			assetPath := filepath.Join(dir, entry.name)
			current, _ := os.ReadFile(assetPath)
			match, err := sidecarsMatch(assetPath, next)
			if err != nil {
				return err
			}
			if string(current) != next || !match {
				recordStale(entry.name)
			}
		}
		if len(stale) > 0 {
			return fmt.Errorf("bootstrap runtime assets are out of date (%s). Run `go run ./cmd/buildbootstrap`", strings.Join(stale, ", "))
		}
		if err := generateEmbeddedScripts(dir, *check); err != nil {
			return err
		}
		if err := updateBundleLockWith(dir, true, *minifier, debugSourcemaps, compiled); err != nil {
			return err
		}
		return writePerfGraph(dir, *perfGraphOut, compiled)
	}

	if err := os.WriteFile(manifestPath, []byte(manifest), 0o644); err != nil {
		return err
	}
	for _, entry := range outputs {
		// Remove files an older build wrote. Bundles are compiled, not committed.
		for _, stale := range checkedInFiles(filepath.Join(dir, entry.name)) {
			if err := os.Remove(stale); err != nil {
				return err
			}
		}
	}
	for _, entry := range inlineAssets {
		code, err := buildInlineAsset(dir, entry, *minifier)
		if err != nil {
			return err
		}
		assetPath := filepath.Join(dir, entry.name)
		if err := os.WriteFile(assetPath, []byte(code), 0o644); err != nil {
			return err
		}
		if err := writeCompressedSidecars(assetPath, code); err != nil {
			return err
		}
	}
	if err := generateEmbeddedScripts(dir, *check); err != nil {
		return err
	}
	if err := updateBundleLockWith(dir, false, *minifier, debugSourcemaps, compiled); err != nil {
		return err
	}
	return writePerfGraph(dir, *perfGraphOut, compiled)
}
