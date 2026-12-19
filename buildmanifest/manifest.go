package buildmanifest

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"m31labs.dev/gosx/internal/scenechunks"
)

// DevRuntimeManifestFile records digests for the stable assets staged by gosx dev.
const DevRuntimeManifestFile = "gosx-dev-runtime.json"

// Manifest describes all build outputs for deployment.
type Manifest struct {
	// PublicAssets maps root-relative public stylesheet URLs to hashed copies.
	// Copies stay beside their sources so relative CSS URLs keep working.
	PublicAssets map[string]HashedAsset `json:"publicAssets,omitempty"`

	// GoWASM holds explicitly configured standard-Go engine modules, separate
	// from the shared framework runtime. Files live in assets/go-wasm.
	GoWASM        map[string]HashedAsset `json:"goWASM,omitempty"`
	Runtime       RuntimeAssets          `json:"runtime"`
	Islands       []IslandAsset          `json:"islands"`
	CSS           []CSSAsset             `json:"css"`
	SceneAssets   *SceneAssetManifest    `json:"sceneAssets,omitempty"`
	PerfAssetUses *PerfAssetUses         `json:"perfAssetUses,omitempty"`
	// Images holds the build-time responsive/format variants gosx build's
	// imagepipe stage generated for every source image under a project's
	// public/ directory (issue #200). It is additive: a manifest written
	// before this field existed decodes with Images == nil, and every
	// method that reads it (ImageAssetBySource, ImageVariant) treats a nil
	// or empty slice as "no build-time variants recorded" rather than an
	// error.
	Images []ImageAsset `json:"images,omitempty"`

	// SourceRoot is the absolute project root `gosx build` ran from when it
	// wrote this manifest (the directory holding `dist/`, `app/`, and
	// `go.mod`). A server started later prefers this recorded path — if it
	// still exists on the host — over guessing the project root from where
	// it found build.json, since a guess breaks whenever the manifest is
	// not nested one level under a directory literally named "dist". See
	// StaleIslands.
	SourceRoot string `json:"sourceRoot,omitempty"`

	// RouteLazyChunks records the per-page lazy runtime graph discovered while
	// prerendering. Dynamic pages publish their graph in the page manifest.
	RouteLazyChunks map[string]map[string]string `json:"routeLazyChunks,omitempty"`
}

type RuntimeAssets struct {
	// Scripts holds standalone host scripts and worklets by compatibility name.
	Scripts map[string]HashedAsset `json:"scripts,omitempty"`
	// BundleLockDigest is the SHA-256 of the selected module's bundle.lock.json.
	BundleLockDigest string `json:"bundleLockDigest,omitempty"`
	// WASMOptimization records successful producer operations bound to their
	// exact input/output bodies. Absence means optimizer evidence is unknown.
	WASMOptimization map[string]WASMOptimization `json:"wasmOptimization,omitempty"`
	WASM             HashedAsset                 `json:"wasm"`
	WASMIslands      HashedAsset                 `json:"wasmIslands,omitempty"`
	// WASMVariants contains the capability-linked artifacts. WASM remains the
	// full-runtime compatibility field so older servers and source builds keep
	// working while new renderers select the smallest compatible entry.
	WASMVariants       map[string]RuntimeVariantAsset `json:"wasmVariants,omitempty"`
	WASMExec           HashedAsset                    `json:"wasmExec"`
	StandardGoWASMExec HashedAsset                    `json:"standardGoWasmExec,omitempty"`
	Bootstrap          HashedAsset                    `json:"bootstrap"`
	BootstrapLite      HashedAsset                    `json:"bootstrapLite,omitempty"`
	BootstrapRuntime   HashedAsset                    `json:"bootstrapRuntime,omitempty"`
	// The fields below back build.runtime.exclude roles (cmd/gosx/config.go,
	// cmd/gosx/size.go). "omitempty" cannot drop a zero HashedAsset struct —
	// encoding/json only treats false/0/nil/empty-collection values as empty
	// — so these use "omitzero" (Go 1.24+) instead: a role a project excludes
	// never appears in build.json, matching GC-3's framework-lane contract.
	BootstrapFeatureIslands                 HashedAsset `json:"bootstrapFeatureIslands,omitzero"`
	BootstrapFeatureEngines                 HashedAsset `json:"bootstrapFeatureEngines,omitzero"`
	BootstrapFeatureHubs                    HashedAsset `json:"bootstrapFeatureHubs,omitzero"`
	BootstrapFeatureControllers             HashedAsset `json:"bootstrapFeatureControllers,omitzero"`
	BootstrapControllerInput                HashedAsset `json:"bootstrapControllerInput,omitzero"`
	BootstrapFeatureTextlayout              HashedAsset `json:"bootstrapFeatureTextlayout,omitzero"`
	BootstrapFeatureScene3D                 HashedAsset `json:"bootstrapFeatureScene3d,omitzero"`
	BootstrapFeatureScene3DCommand          HashedAsset `json:"bootstrapFeatureScene3dCommand,omitzero"`
	BootstrapFeatureScene3DExperience       HashedAsset `json:"bootstrapFeatureScene3dExperience,omitzero"`
	BootstrapFeatureScene3DHydrate          HashedAsset `json:"bootstrapFeatureScene3dHydrate,omitzero"`
	BootstrapFeatureScene3DWebGPU           HashedAsset `json:"bootstrapFeatureScene3dWebgpu,omitzero"`
	BootstrapFeatureScene3DWebGL            HashedAsset `json:"bootstrapFeatureScene3dWebgl,omitzero"`
	BootstrapFeatureScene3DGLTF             HashedAsset `json:"bootstrapFeatureScene3dGltf,omitzero"`
	BootstrapFeatureScene3DAnimation        HashedAsset `json:"bootstrapFeatureScene3dAnimation,omitzero"`
	BootstrapFeatureScene3DCompute          HashedAsset `json:"bootstrapFeatureScene3dCompute,omitzero"`
	BootstrapFeatureScene3DDecompress       HashedAsset `json:"bootstrapFeatureScene3dDecompress,omitzero"`
	BootstrapFeatureScene3DWalk             HashedAsset `json:"bootstrapFeatureScene3dWalk,omitzero"`
	BootstrapFeatureScene3DModelPreparation HashedAsset `json:"bootstrapFeatureScene3dModelPreparation,omitzero"`
	BootstrapFeatureScene3DZoom             HashedAsset `json:"bootstrapFeatureScene3dZoom,omitzero"`
	BootstrapFeatureScene3DTimeline         HashedAsset `json:"bootstrapFeatureScene3dTimeline,omitzero"`
	BootstrapFeatureScene3DVessel           HashedAsset `json:"bootstrapFeatureScene3dVessel,omitzero"`
	BootstrapFeatureScene3DOceanQuery       HashedAsset `json:"bootstrapFeatureScene3dOceanQuery,omitzero"`
	BootstrapFeatureScene3DHierarchy        HashedAsset `json:"bootstrapFeatureScene3dHierarchy,omitzero"`
	BootstrapFeatureScene3DSelenaLighting   HashedAsset `json:"bootstrapFeatureScene3dSelenaLighting,omitzero"`
	BootstrapFeatureScene3DDataTexture      HashedAsset `json:"bootstrapFeatureScene3dDataTexture,omitzero"`
	BootstrapFeatureScene3DWarmup           HashedAsset `json:"bootstrapFeatureScene3dWarmup,omitzero"`
	BootstrapFeatureScene3DTextAtlas        HashedAsset `json:"bootstrapFeatureScene3dTextAtlas,omitzero"`
	BootstrapFeatureScene3DOceanFFT         HashedAsset `json:"bootstrapFeatureScene3dOceanFft,omitzero"`
	BootstrapFeatureScene3DParticleBurst    HashedAsset `json:"bootstrapFeatureScene3dParticleBurst,omitzero"`
	BootstrapFeatureScene3DDepthFX          HashedAsset `json:"bootstrapFeatureScene3dDepthfx,omitzero"`
	BootstrapFeatureScene3DPostFXWebGPU     HashedAsset `json:"bootstrapFeatureScene3dPostfxWebgpu,omitzero"`
	BootstrapFeatureScene3DPostFXWebGL      HashedAsset `json:"bootstrapFeatureScene3dPostfxWebgl,omitzero"`
	// BootstrapFeatureScene3DInstanceStream is the opt-in binary
	// instance-transform fast path (see client/runtime/scene3d/
	// instance-stream.ts and scene/instance_stream.go). It is opt-in in the
	// sense that no scene content makes a mount decide it needs the chunk
	// (unlike compute/decompress below): a page fetches it only on a
	// caller's first handle.applyInstanceStream(bytes) call. That call is
	// itself what lazy-loads the chunk (instance-stream-bridge.ts, in the
	// always-loaded base scene3d bundle), the same way command-bridge.ts
	// lazy-loads the command chunk. It still needs a manifest entry and a
	// servable, versioned URL like every other chunk, or that first call
	// 404s.
	BootstrapFeatureScene3DInstanceStream HashedAsset `json:"bootstrapFeatureScene3dInstanceStream,omitzero"`
	Patch                                 HashedAsset `json:"patch"`
	VideoHLS                              HashedAsset `json:"videoHLS,omitzero"`
	StripeBridge                          HashedAsset `json:"stripeBridge,omitzero"`
	Relay                                 HashedAsset `json:"relay,omitzero"`
	// Features holds opt-in runtime chunks keyed by feature name (for example
	// "engine-bridge" for bootstrap-feature-engine-bridge.js). The loader
	// fetches them by name; no per-chunk field is needed.
	Features map[string]HashedAsset `json:"features,omitempty"`
}

// RuntimeVariantAsset identifies one runtime artifact independently of its
// compatibility filename. FeatureMask is the ABI capability declaration the
// browser must validate after loading the artifact.
type RuntimeVariantAsset struct {
	HashedAsset
	Variant      string `json:"variant"`
	FeatureMask  uint32 `json:"featureMask"`
	ManifestHash string `json:"manifestHash"`
}

type IslandAsset struct {
	Name   string `json:"name"`
	Format string `json:"format"` // "json", "bin", or "aot"
	// ServerProgram is verified VM IR for server rendering of an AOT island.
	// The browser still receives only the compiled WASM artifact.
	ServerProgram *HashedAsset `json:"serverProgram,omitempty"`
	HashedAsset

	// SourceFile is the project-relative, slash-separated path to the .gsx
	// file that declared this island. Empty on manifests written before
	// issue #166 added source staleness detection.
	SourceFile string `json:"sourceFile,omitempty"`
	// SourceHash is ContentHash of SourceFile's raw bytes at the moment
	// `gosx build` wrote this asset. It is deliberately NOT the same value
	// as HashedAsset.Hash: Hash covers the compiled program bytes (the
	// JSON/binary IR shipped to the browser), while SourceHash covers the
	// .gsx source text the compiler read to produce that program. A server
	// started later re-hashes SourceFile and compares against SourceHash to
	// detect that source changed since the dist/ program was built, without
	// re-running the compiler pipeline. Empty when the manifest predates
	// this field, or when the build could not resolve a source file for
	// the island (for example, an island a Go-only test synthesizes).
	SourceHash string `json:"sourceHash,omitempty"`
}

type CSSAsset struct {
	Component string `json:"component"`
	Source    string `json:"source,omitempty"`
	HashedAsset
}

// ImageAsset describes the build-time responsive variants gosx build's
// imagepipe stage generated for one source image.
type ImageAsset struct {
	// Source is the root-relative, slash-separated public URL of the
	// original image gosx build probed and resized -- for example
	// "/photo.jpg" for a file at <project>/public/photo.jpg. It is the
	// same string server.AssetURL(props.Src) produces for that image, so a
	// runtime lookup by request src never needs path translation.
	Source string `json:"source"`
	// Width and Height are the source image's intrinsic pixel dimensions,
	// as image.DecodeConfig reported them before any resize.
	Width int `json:"width"`
	// Height is the source's intrinsic pixel height. It is never
	// propagated onto individual ImageVariantAsset entries below -- a
	// variant's own aspect-correct height is implied by its Width and this
	// intrinsic Width/Height ratio, not recorded as a separate srcset
	// dimension (issue #200; compare the height/aspect-ratio bug in
	// server/image.go's own srcset entries, issue #199).
	Height int `json:"height"`
	// Variants holds one entry per (width, format) rung gosx build
	// generated for this source. Every Variant.Width is <= Width above --
	// the ladder that produced these rungs (imagepipe.Ladder) never
	// upscales.
	Variants []ImageVariantAsset `json:"variants,omitempty"`
}

// ImageVariantAsset is one hashed, build-time-generated output image: a
// single (width, format) rung of an ImageAsset's responsive ladder.
type ImageVariantAsset struct {
	Width int `json:"width"`
	// Format is imagepipe.Format's string value: "jpeg" or "png" for a
	// stock `gosx build` (its only built-in encoders), or any other value
	// (for example "webp") a project's own registered imagepipe.Encoder
	// produced -- gosx ships no such encoder in-tree.
	Format string `json:"format"`
	HashedAsset
}

type HashedAsset struct {
	File       string `json:"file"`
	Hash       string `json:"hash"`
	Size       int64  `json:"size"`
	GzipSize   int64  `json:"gzipSize,omitempty"`
	BrotliSize int64  `json:"brotliSize,omitempty"`
	Integrity  string `json:"integrity,omitempty"`
}

// SceneAssetManifest points at the build-time Scene3D asset optimization report.
type SceneAssetManifest struct {
	File                string `json:"file"`
	Count               int    `json:"count"`
	Bytes               int64  `json:"bytes"`
	OptimizationActions int    `json:"optimizationActions"`
	Variants            int    `json:"variants,omitempty"`
}

type RuntimePaths struct {
	WASM                                    string
	WASMIslands                             string
	WASMVariants                            map[string]string
	WASMExec                                string
	StandardGoWASMExec                      string
	Bootstrap                               string
	BootstrapLite                           string
	BootstrapRuntime                        string
	BootstrapFeatureIslands                 string
	BootstrapFeatureEngines                 string
	BootstrapFeatureHubs                    string
	BootstrapFeatureControllers             string
	BootstrapControllerInput                string
	BootstrapFeatureTextlayout              string
	BootstrapFeatureScene3D                 string
	BootstrapFeatureScene3DCommand          string
	BootstrapFeatureScene3DExperience       string
	BootstrapFeatureScene3DHydrate          string
	BootstrapFeatureScene3DWebGPU           string
	BootstrapFeatureScene3DWebGL            string
	BootstrapFeatureScene3DGLTF             string
	BootstrapFeatureScene3DAnimation        string
	BootstrapFeatureScene3DCompute          string
	BootstrapFeatureScene3DDecompress       string
	BootstrapFeatureScene3DWalk             string
	BootstrapFeatureScene3DModelPreparation string
	BootstrapFeatureScene3DZoom             string
	BootstrapFeatureScene3DHierarchy        string
	BootstrapFeatureScene3DSelenaLighting   string
	BootstrapFeatureScene3DDataTexture      string
	BootstrapFeatureScene3DWarmup           string
	BootstrapFeatureScene3DTextAtlas        string
	BootstrapFeatureScene3DParticleBurst    string
	BootstrapFeatureScene3DDepthFX          string
	BootstrapFeatureScene3DPostFXWebGPU     string
	BootstrapFeatureScene3DPostFXWebGL      string
	BootstrapFeatureScene3DTimeline         string
	BootstrapFeatureScene3DVessel           string
	BootstrapFeatureScene3DOceanQuery       string
	BootstrapFeatureScene3DOceanFFT         string
	BootstrapFeatureScene3DInstanceStream   string
	Patch                                   string
	VideoHLS                                string
	StripeBridge                            string
	Relay                                   string
	// Features maps feature name to public chunk URL.
	Features map[string]string
}

// Load reads a build manifest from disk.
func Load(path string) (*Manifest, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read build manifest %s: %w", path, err)
	}

	var manifest Manifest
	if err := json.Unmarshal(data, &manifest); err != nil {
		return nil, fmt.Errorf("decode build manifest %s: %w", path, err)
	}
	if err := manifest.ValidateIslandAssets(); err != nil {
		return nil, fmt.Errorf("validate build manifest %s: %w", path, err)
	}
	if err := manifest.ValidateGoWASMAssets(); err != nil {
		return nil, fmt.Errorf("validate build manifest %s: %w", path, err)
	}
	if err := manifest.ValidatePerfAssetUses(); err != nil {
		return nil, fmt.Errorf("validate build manifest %s: %w", path, err)
	}
	return &manifest, nil
}

// RuntimeURLs returns the public URLs for the shared runtime assets.
func (m *Manifest) RuntimeURLs(assetBaseURL string) RuntimePaths {
	var features map[string]string
	if len(m.Runtime.Features) > 0 {
		features = make(map[string]string, len(m.Runtime.Features))
		for name, asset := range m.Runtime.Features {
			features[name] = AssetURL(assetBaseURL, "runtime", asset.File)
		}
	}
	variants := make(map[string]string, len(m.Runtime.WASMVariants))
	for id, asset := range m.Runtime.WASMVariants {
		variants[id] = AssetURL(assetBaseURL, "runtime", asset.File)
	}
	return RuntimePaths{
		WASM:                                    AssetURL(assetBaseURL, "runtime", m.Runtime.WASM.File),
		WASMIslands:                             AssetURL(assetBaseURL, "runtime", m.Runtime.WASMIslands.File),
		WASMVariants:                            variants,
		WASMExec:                                AssetURL(assetBaseURL, "runtime", m.Runtime.WASMExec.File),
		StandardGoWASMExec:                      AssetURL(assetBaseURL, "runtime", m.Runtime.StandardGoWASMExec.File),
		Bootstrap:                               AssetURL(assetBaseURL, "runtime", m.Runtime.Bootstrap.File),
		BootstrapLite:                           AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapLite.File),
		BootstrapRuntime:                        AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapRuntime.File),
		BootstrapFeatureIslands:                 AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureIslands.File),
		BootstrapFeatureEngines:                 AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureEngines.File),
		BootstrapFeatureHubs:                    AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureHubs.File),
		BootstrapFeatureControllers:             AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureControllers.File),
		BootstrapControllerInput:                AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapControllerInput.File),
		BootstrapFeatureTextlayout:              AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureTextlayout.File),
		BootstrapFeatureScene3D:                 AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3D.File),
		BootstrapFeatureScene3DCommand:          AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DCommand.File),
		BootstrapFeatureScene3DExperience:       AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DExperience.File),
		BootstrapFeatureScene3DHydrate:          AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DHydrate.File),
		BootstrapFeatureScene3DWebGPU:           AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DWebGPU.File),
		BootstrapFeatureScene3DWebGL:            AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DWebGL.File),
		BootstrapFeatureScene3DGLTF:             AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DGLTF.File),
		BootstrapFeatureScene3DAnimation:        AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DAnimation.File),
		BootstrapFeatureScene3DCompute:          AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DCompute.File),
		BootstrapFeatureScene3DDecompress:       AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DDecompress.File),
		BootstrapFeatureScene3DWalk:             AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DWalk.File),
		BootstrapFeatureScene3DModelPreparation: AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DModelPreparation.File),
		BootstrapFeatureScene3DZoom:             AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DZoom.File),
		BootstrapFeatureScene3DHierarchy:        AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DHierarchy.File),
		BootstrapFeatureScene3DSelenaLighting:   AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DSelenaLighting.File),
		BootstrapFeatureScene3DDataTexture:      AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DDataTexture.File),
		BootstrapFeatureScene3DWarmup:           AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DWarmup.File),
		BootstrapFeatureScene3DTextAtlas:        AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DTextAtlas.File),
		BootstrapFeatureScene3DParticleBurst:    AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DParticleBurst.File),
		BootstrapFeatureScene3DDepthFX:          AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DDepthFX.File),
		BootstrapFeatureScene3DPostFXWebGPU:     AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DPostFXWebGPU.File),
		BootstrapFeatureScene3DPostFXWebGL:      AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DPostFXWebGL.File),
		BootstrapFeatureScene3DTimeline:         AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DTimeline.File),
		BootstrapFeatureScene3DVessel:           AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DVessel.File),
		BootstrapFeatureScene3DOceanQuery:       AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DOceanQuery.File),
		BootstrapFeatureScene3DOceanFFT:         AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DOceanFFT.File),
		BootstrapFeatureScene3DInstanceStream:   AssetURL(assetBaseURL, "runtime", m.Runtime.BootstrapFeatureScene3DInstanceStream.File),
		Patch:                                   AssetURL(assetBaseURL, "runtime", m.Runtime.Patch.File),
		VideoHLS:                                AssetURL(assetBaseURL, "runtime", m.Runtime.VideoHLS.File),
		StripeBridge:                            AssetURL(assetBaseURL, "runtime", m.Runtime.StripeBridge.File),
		Relay:                                   AssetURL(assetBaseURL, "runtime", m.Runtime.Relay.File),
		Features:                                features,
	}
}

var featureNamePattern = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)

// FeatureChunkName extracts the feature name from a runtime chunk file name of
// the form bootstrap-feature-<name>.js. It reports false when the name is not
// a valid lowercase dash-separated feature name, so callers can use it to
// resolve any chunk generically without opening a path-traversal door.
func FeatureChunkName(file string) (string, bool) {
	if spec, ok := scenechunks.Lookup(file); ok && spec.ChunkFile == file {
		return spec.FeatureName, true
	}

	name, ok := strings.CutPrefix(file, "bootstrap-feature-")
	if !ok {
		return "", false
	}
	name, ok = strings.CutSuffix(name, ".js")
	if !ok || !featureNamePattern.MatchString(name) {
		return "", false
	}
	return name, true
}

// ValidateIslandAssets rejects ambiguous unqualified runtime names. Island
// mounts, compatibility asset requests, and renderer program maps all resolve
// by this name, so accepting two rows would let different consumers select
// different programs for the same component.
func (m *Manifest) ValidateIslandAssets() error {
	if m == nil {
		return fmt.Errorf("build manifest is nil")
	}
	seen := make(map[string]IslandAsset, len(m.Islands))
	for _, asset := range m.Islands {
		if previous, ok := seen[asset.Name]; ok {
			return fmt.Errorf(
				"duplicate island asset name %q: files %q and %q would resolve the same runtime component",
				asset.Name,
				previous.File,
				asset.File,
			)
		}
		seen[asset.Name] = asset
	}
	return nil
}

// IslandAssetByName returns the unique hashed island asset for a component.
// An ambiguous in-memory manifest fails closed even if it did not come through
// Load's validation path.
func (m *Manifest) IslandAssetByName(componentName string) (IslandAsset, bool) {
	var match IslandAsset
	found := false
	for _, asset := range m.Islands {
		if asset.Name == componentName {
			if found {
				return IslandAsset{}, false
			}
			match = asset
			found = true
		}
	}
	return match, found
}

// ContentHash returns the first 16 hex characters (8 bytes) of the sha256
// digest of data. This is the one hashing scheme every build-time content
// hash in a manifest uses — asset file hashes (HashedAsset.Hash) and island
// source hashes (IslandAsset.SourceHash) alike — so a hash comparison never
// silently compares two different algorithms.
func ContentHash(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:8])
}

// ContentIntegrity returns the complete SHA-256 Subresource Integrity value
// for data. ContentHash intentionally remains the short filename/cache key;
// browser authorization needs the complete digest and therefore travels as a
// separate manifest field.
func ContentIntegrity(data []byte) string {
	sum := sha256.Sum256(data)
	return "sha256-" + base64.StdEncoding.EncodeToString(sum[:])
}

// StaleIsland names one island asset whose recorded SourceHash no longer
// matches the current bytes of its SourceFile, together with that
// SourceFile so a caller can name the changed file in a log message.
type StaleIsland struct {
	Name       string
	SourceFile string
}

// StaleIslands returns one StaleIsland for every island asset whose recorded
// SourceHash no longer matches the current bytes of its SourceFile under
// sourceRoot. It reports nothing, and never returns an error, in any of
// these cases:
//
//   - sourceRoot is empty (no app source directory known).
//   - The island's SourceFile or SourceHash is empty — the manifest
//     predates issue #166's staleness fields, so there is nothing to
//     compare against. Reporting staleness here would be a false positive.
//   - SourceFile is not local to sourceRoot (it escapes via ".." or is
//     rooted) — a manifest should never record such a path, so this is
//     defensive, not an expected case.
//   - SourceFile cannot be read under sourceRoot — a production image may
//     ship dist/ without the app's .gsx sources, and that is not an error.
//
// Recomputing the build-time program hash would require the full compiler
// pipeline (parse, lower, encode); SourceHash is the cheap, honest
// alternative recorded once at build time expressly for this comparison.
func (m *Manifest) StaleIslands(sourceRoot string) []StaleIsland {
	if m == nil {
		return nil
	}
	sourceRoot = strings.TrimSpace(sourceRoot)
	if sourceRoot == "" {
		return nil
	}

	var stale []StaleIsland
	for _, asset := range m.Islands {
		if strings.TrimSpace(asset.SourceFile) == "" || strings.TrimSpace(asset.SourceHash) == "" {
			continue
		}
		rel := filepath.FromSlash(asset.SourceFile)
		if !filepath.IsLocal(rel) {
			continue
		}
		path := filepath.Join(sourceRoot, rel)
		data, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		if ContentHash(data) != asset.SourceHash {
			stale = append(stale, StaleIsland{Name: asset.Name, SourceFile: asset.SourceFile})
		}
	}
	return stale
}

// IslandURL returns the public URL for an island program asset.
func (m *Manifest) IslandURL(assetBaseURL string, asset IslandAsset) string {
	return AssetURL(assetBaseURL, "islands", asset.File)
}

// CSSURL returns the public URL for a CSS asset.
func (m *Manifest) CSSURL(assetBaseURL string, asset CSSAsset) string {
	return AssetURL(assetBaseURL, "css", asset.File)
}

// ImageURL returns the public URL for a build-time image variant.
func (m *Manifest) ImageURL(assetBaseURL string, asset ImageVariantAsset) string {
	return AssetURL(assetBaseURL, "images", asset.File)
}

// CSSAssetBySource returns the hashed CSS asset for a source-relative path, if any.
func (m *Manifest) CSSAssetBySource(source string) (CSSAsset, bool) {
	for _, asset := range m.CSS {
		if asset.Source == source {
			return asset, true
		}
	}
	return CSSAsset{}, false
}

// ImageAssetBySource returns the recorded image asset for a source's
// root-relative public URL, if gosx build generated variants for it. It
// returns false, always, for a manifest written before issue #200 (Images
// is nil).
func (m *Manifest) ImageAssetBySource(source string) (ImageAsset, bool) {
	if m == nil {
		return ImageAsset{}, false
	}
	for _, asset := range m.Images {
		if asset.Source == source {
			return asset, true
		}
	}
	return ImageAsset{}, false
}

// ImageVariant returns the hashed build-time output for a source image at
// the given width and, if named, format. An empty format matches the first
// variant recorded at width, in gosx build's own generation order -- by
// default that is the source's own native format (imagepipe ships no WebP
// encoder; see cmd/gosx's imagePipeNativeFormat and imagePipeExtraFormats),
// so a caller that never named an explicit format still lands on whatever
// gosx build actually produced for it. It returns false if source has no
// recorded ImageAsset, or that asset has no matching variant at exactly
// this width; gosx build never upscales, so a width above the source's
// intrinsic Width never matches.
func (m *Manifest) ImageVariant(source string, width int, format string) (ImageVariantAsset, bool) {
	format = strings.ToLower(strings.TrimSpace(format))
	asset, ok := m.ImageAssetBySource(source)
	if !ok {
		return ImageVariantAsset{}, false
	}
	for _, variant := range asset.Variants {
		if variant.Width != width {
			continue
		}
		if format == "" || variant.Format == format {
			return variant, true
		}
	}
	return ImageVariantAsset{}, false
}

// AssetURL joins the mounted public asset root with a build output file.
func AssetURL(assetBaseURL, bucket, file string) string {
	if file == "" {
		return ""
	}

	base := strings.TrimRight(assetBaseURL, "/")
	suffix := bucket + "/" + strings.TrimLeft(file, "/")
	if base == "" {
		return "/" + suffix
	}
	return base + "/" + suffix
}

// ExportFilePath returns the stable static-export file path for a route.
func ExportFilePath(routePath string) string {
	routePath = strings.TrimSpace(routePath)
	if routePath == "" || routePath == "/" {
		return "index.html"
	}
	clean := strings.Trim(routePath, "/")
	return filepath.Join(filepath.FromSlash(clean), "index.html")
}
