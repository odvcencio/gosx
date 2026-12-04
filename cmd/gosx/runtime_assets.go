package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	"m31labs.dev/gosx/buildmanifest"
	"m31labs.dev/gosx/internal/runtimebundle"
)

type runtimeJSAssetSpec struct {
	name string
	path string
	dest *HashedAsset
	role string
}

// runtimeJSAssetSpecs is the shared inventory for production and dev staging.
func runtimeJSAssetSpecs(gosxRoot string, assets *RuntimeAssets) []runtimeJSAssetSpec {
	return []runtimeJSAssetSpec{
		{"bootstrap", filepath.Join(gosxRoot, "client", "js", "bootstrap.js"), &assets.Bootstrap, ""},
		{"bootstrap-lite", filepath.Join(gosxRoot, "client", "js", "bootstrap-lite.js"), &assets.BootstrapLite, ""},
		{"bootstrap-runtime", filepath.Join(gosxRoot, "client", "js", "bootstrap-runtime.js"), &assets.BootstrapRuntime, ""},
		{"bootstrap-feature-islands", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-islands.js"), &assets.BootstrapFeatureIslands, "islands"},
		{"bootstrap-feature-engines", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-engines.js"), &assets.BootstrapFeatureEngines, "engines"},
		{"bootstrap-feature-hubs", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-hubs.js"), &assets.BootstrapFeatureHubs, "hubs"},
		{"bootstrap-feature-controllers", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-controllers.js"), &assets.BootstrapFeatureControllers, "controllers"},
		{"bootstrap-controller-input", filepath.Join(gosxRoot, "client", "js", "bootstrap-controller-input.js"), &assets.BootstrapControllerInput, "controllers"},
		{"bootstrap-feature-textlayout", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-textlayout.js"), &assets.BootstrapFeatureTextlayout, "textlayout"},
		{"bootstrap-feature-scene3d", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d.js"), &assets.BootstrapFeatureScene3D, "scene3d"},
		{"bootstrap-feature-scene3d-command", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-command.js"), &assets.BootstrapFeatureScene3DCommand, "scene3d"},
		{"bootstrap-feature-scene3d-experience", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-experience.js"), &assets.BootstrapFeatureScene3DExperience, "scene3d"},
		{"bootstrap-feature-scene3d-hydrate", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-hydrate.js"), &assets.BootstrapFeatureScene3DHydrate, "scene3d"},
		{"bootstrap-feature-scene3d-webgpu", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-webgpu.js"), &assets.BootstrapFeatureScene3DWebGPU, "scene3d"},
		{"bootstrap-feature-scene3d-webgl", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-webgl.js"), &assets.BootstrapFeatureScene3DWebGL, "scene3d"},
		{"bootstrap-feature-scene3d-gltf", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-gltf.js"), &assets.BootstrapFeatureScene3DGLTF, "scene3d"},
		{"bootstrap-feature-scene3d-animation", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-animation.js"), &assets.BootstrapFeatureScene3DAnimation, "scene3d"},
		{"bootstrap-feature-scene3d-compute", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-compute.js"), &assets.BootstrapFeatureScene3DCompute, "scene3d"},
		{"bootstrap-feature-scene3d-decompress", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-decompress.js"), &assets.BootstrapFeatureScene3DDecompress, "scene3d"},
		{"bootstrap-feature-scene3d-walk", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-walk.js"), &assets.BootstrapFeatureScene3DWalk, "scene3d"},
		{"bootstrap-feature-scene3d-model-preparation", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-model-preparation.js"), &assets.BootstrapFeatureScene3DModelPreparation, "scene3d"},
		{"bootstrap-feature-scene3d-hierarchy", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-hierarchy.js"), &assets.BootstrapFeatureScene3DHierarchy, "scene3d"},
		{"bootstrap-feature-scene3d-selena-lighting", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-selena-lighting.js"), &assets.BootstrapFeatureScene3DSelenaLighting, "scene3d"},
		{"bootstrap-feature-scene3d-data-texture", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-data-texture.js"), &assets.BootstrapFeatureScene3DDataTexture, "scene3d"},
		{"bootstrap-feature-scene3d-warmup", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-warmup.js"), &assets.BootstrapFeatureScene3DWarmup, "scene3d"},
		{"bootstrap-feature-scene3d-text-atlas", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-text-atlas.js"), &assets.BootstrapFeatureScene3DTextAtlas, "scene3d"},
		{"bootstrap-feature-scene3d-particle-burst", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-particle-burst.js"), &assets.BootstrapFeatureScene3DParticleBurst, "scene3d"},
		{"bootstrap-feature-scene3d-depthfx", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-depthfx.js"), &assets.BootstrapFeatureScene3DDepthFX, "scene3d"},
		{"bootstrap-feature-scene3d-postfx-webgpu", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-postfx-webgpu.js"), &assets.BootstrapFeatureScene3DPostFXWebGPU, "scene3d"},
		{"bootstrap-feature-scene3d-postfx-webgl", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-postfx-webgl.js"), &assets.BootstrapFeatureScene3DPostFXWebGL, "scene3d"},
		{"bootstrap-feature-scene3d-zoom", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-zoom.js"), &assets.BootstrapFeatureScene3DZoom, "scene3d"},
		{"bootstrap-feature-scene3d-timeline", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-timeline.js"), &assets.BootstrapFeatureScene3DTimeline, "scene3d"},
		{"bootstrap-feature-scene3d-vessel", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-vessel.js"), &assets.BootstrapFeatureScene3DVessel, "scene3d"},
		{"bootstrap-feature-scene3d-ocean-query", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-ocean-query.js"), &assets.BootstrapFeatureScene3DOceanQuery, "scene3d"},
		{"bootstrap-feature-scene3d-ocean-fft", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-ocean-fft.js"), &assets.BootstrapFeatureScene3DOceanFFT, "scene3d"},
		{"bootstrap-feature-scene3d-instance-stream", filepath.Join(gosxRoot, "client", "js", "bootstrap-feature-scene3d-instance-stream.js"), &assets.BootstrapFeatureScene3DInstanceStream, "scene3d"},
		{"patch", filepath.Join(gosxRoot, "client", "js", "patch.js"), &assets.Patch, ""},
		{"hls.min", filepath.Join(gosxRoot, "client", "js", "vendor", "hls.min.js"), &assets.VideoHLS, "video"},
		{"stripe-bridge", filepath.Join(gosxRoot, "client", "js", "stripe-bridge.js"), &assets.StripeBridge, "payments"},
		{"relay", filepath.Join(gosxRoot, "client", "js", "relay.js"), &assets.Relay, "relay"},
	}
}

func compiledRuntime(gosxRoot string) (runtimebundle.CachedRuntime, error) {
	cacheRoot, err := runtimeCacheRoot()
	if err != nil {
		return runtimebundle.CachedRuntime{}, err
	}
	return runtimebundle.CompileCached(gosxRoot, cacheRoot)
}

// Stage the cache's wire representations directly. A warm build does not run
// the runtime minifiers or recompress their output.
func writeCachedRuntimeAsset(dir, name, source string, data []byte) (HashedAsset, error) {
	asset, err := writeHashedWithOptions(dir, name, ".js", data, hashedWriteOptions{})
	if err != nil {
		return asset, err
	}
	dest := filepath.Join(dir, asset.File)
	if name == "hls.min" {
		// HLS is still vendored in this PR; cache its normalized wire bytes too.
		cacheRoot, err := runtimeCacheRoot()
		if err != nil {
			return asset, err
		}
		path := filepath.Join(cacheRoot, "vendor-encodings", contentHash(data), "hls.min.js")
		current, _ := os.ReadFile(path)
		if !bytes.Equal(current, data) {
			if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
				return asset, err
			}
			if err := runtimebundle.WriteCompressedSidecars(path, data); err != nil {
				return asset, err
			}
			if err := os.WriteFile(path, data, 0o644); err != nil {
				return asset, err
			}
		}
		source = path
	}
	for _, sc := range []struct {
		suffix string
		size   *int64
	}{
		{".gz", &asset.GzipSize}, {".br", &asset.BrotliSize},
	} {
		body, err := os.ReadFile(source + sc.suffix)
		if os.IsNotExist(err) {
			if err := removeFileIfExists(dest + sc.suffix); err != nil {
				return asset, err
			}
			continue
		}
		if err != nil {
			return asset, err
		}
		if err := os.WriteFile(dest+sc.suffix, body, 0o644); err != nil {
			return asset, err
		}
		*sc.size = int64(len(body))
	}
	return asset, nil
}

// Vendored HLS stays in the module until the pinned-download change lands.
func cachedRuntimeJSAssetSpecs(gosxRoot, cacheRoot string, assets *RuntimeAssets) []runtimeJSAssetSpec {
	specs := runtimeJSAssetSpecs(cacheRoot, assets)
	for i := range specs {
		if specs[i].name == "hls.min" {
			specs[i].path = filepath.Join(gosxRoot, "client/js/vendor/hls.min.js")
		}
	}
	return specs
}

func devRuntimeAsset(data []byte) HashedAsset {
	sum := sha256.Sum256(data)
	return HashedAsset{Hash: hex.EncodeToString(sum[:]), Size: int64(len(data)), Integrity: "sha256-" + base64.StdEncoding.EncodeToString(sum[:])}
}

func stageDevRuntimeJavaScript(gosxRoot, buildDir string, assets *RuntimeAssets) error {
	cache, err := compiledRuntime(gosxRoot)
	if err != nil {
		return err
	}
	assets.BundleLockDigest = cache.LockDigest
	if err := stageRuntimeScripts(cache.Root, buildDir, assets); err != nil {
		return err
	}
	for _, js := range cachedRuntimeJSAssetSpecs(gosxRoot, cache.Root, assets) {
		data, err := os.ReadFile(js.path)
		if err != nil {
			return fmt.Errorf("read %s: %w", js.name, err)
		}
		data = runtimeJSAssetData(js.name, data)
		if err := os.WriteFile(filepath.Join(buildDir, js.name+".js"), data, 0644); err != nil {
			return fmt.Errorf("stage %s: %w", js.name, err)
		}
		*js.dest = devRuntimeAsset(data)
	}
	assets.Features = make(map[string]HashedAsset, len(runtimeFeatureChunks))
	for _, chunk := range runtimeFeatureChunks {
		name := "bootstrap-feature-" + chunk.name
		data, err := os.ReadFile(filepath.Join(cache.Root, "client", "js", name+".js"))
		if err != nil {
			return fmt.Errorf("read %s: %w", name, err)
		}
		data = runtimeJSAssetData(name, data)
		if err := os.WriteFile(filepath.Join(buildDir, name+".js"), data, 0644); err != nil {
			return fmt.Errorf("stage %s: %w", name, err)
		}
		assets.Features[chunk.name] = devRuntimeAsset(data)
	}
	return nil
}

// Standalone script names are the stable compatibility names used by the server.
func runtimeScriptSources() map[string]string {
	scripts := map[string]string{
		"navigation":                "client/runtime/host/navigation-runtime.min.js",
		"devtools-inspector":        "server/devtools_inspector.js",
		"youtube-audio":             "server/youtube_audio.js",
		"devtools-inspector-motion": "dev/devtools_inspector_motion.js",
		"wasm-processor":            "game/audio/worklet/processor.js",
		"boot-watchdog":             "game/boot/bootpage/watchdog.js",
		"kit-events":                "game/kitui/events.js",
		"gameboy-runtime":           "gameboy/assets/runtime.js",
	}
	for _, name := range []string{"host-compat", "navigation-managed", "navigation-cues", "navigation-countdown", "navigation-reorder", "navigation-transfer", "patch-managed", "relay-managed"} {
		scripts[name] = "client/runtime/host/" + name + ".js"
	}
	return scripts
}

func stageRuntimeScripts(cacheRoot, dest string, assets *RuntimeAssets) error {
	assets.Scripts = make(map[string]HashedAsset)
	for name, rel := range runtimeScriptSources() {
		source := filepath.Join(cacheRoot, rel)
		data, err := os.ReadFile(source)
		if err != nil {
			return err
		}
		asset, err := writeCachedRuntimeAsset(dest, name, source, data)
		if err != nil {
			return err
		}
		assets.Scripts[name] = withRuntimeIntegrity(asset, data)
	}
	return nil
}

// Publish digests only after every staged asset and island program is complete.
// Empty filenames describe stable compatibility URLs rather than deployment assets.
func writeDevRuntimeManifest(buildDir string, assets RuntimeAssets) error {
	for _, entry := range []struct {
		name   string
		target *HashedAsset
	}{
		{"gosx-runtime.wasm", &assets.WASM},
		{"wasm_exec.js", &assets.WASMExec},
		{"standard-go-wasm_exec.js", &assets.StandardGoWASMExec},
	} {
		data, err := os.ReadFile(filepath.Join(buildDir, entry.name))
		if err != nil {
			return fmt.Errorf("read staged %s: %w", entry.name, err)
		}
		*entry.target = devRuntimeAsset(data)
	}
	data, err := json.MarshalIndent(BuildManifest{Runtime: assets}, "", "  ")
	if err != nil {
		return fmt.Errorf("encode dev runtime manifest: %w", err)
	}
	file, err := os.CreateTemp(buildDir, ".gosx-dev-runtime-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if err := file.Chmod(0644); err != nil {
		return err
	}
	if _, err := file.Write(data); err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Rename(file.Name(), filepath.Join(buildDir, buildmanifest.DevRuntimeManifestFile))
}
