package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/andybalholm/brotli"
	"m31labs.dev/gosx/buildmanifest"
	runtimehost "m31labs.dev/gosx/client/runtime/host"
	"m31labs.dev/gosx/internal/assetmeasure"
	"m31labs.dev/gosx/perf/ouroboros"
)

type sizeReport struct {
	Manifest        string           `json:"manifest"`
	RuntimeDir      string           `json:"runtimeDir"`
	ColdStartBytes  int64            `json:"coldStartBytes"`
	ColdStartGzip   int64            `json:"coldStartGzipBytes"`
	ColdStartBrotli int64            `json:"coldStartBrotliBytes"`
	TotalBytes      int64            `json:"totalBytes"`
	TotalGzip       int64            `json:"totalGzipBytes"`
	TotalBrotli     int64            `json:"totalBrotliBytes"`
	Profiles        []sizeProfile    `json:"profiles,omitempty"`
	Assets          []sizeReportFile `json:"assets"`
}

type sizeProfile struct {
	Name        string   `json:"name"`
	Bytes       int64    `json:"bytes"`
	GzipBytes   int64    `json:"gzipBytes"`
	BrotliBytes int64    `json:"brotliBytes"`
	Assets      []string `json:"assets"`
}

type sizeReportFile struct {
	Name            string `json:"name"`
	File            string `json:"file"`
	Role            string `json:"role"`
	SHA256          string `json:"sha256,omitempty"`
	Bytes           int64  `json:"bytes"`
	GzipBytes       int64  `json:"gzipBytes"`
	BrotliBytes     int64  `json:"brotliBytes"`
	ColdStart       bool   `json:"coldStart"`
	GzipWireBytes   *int64 `json:"gzipWireBytes,omitempty"`
	BrotliWireBytes *int64 `json:"brotliWireBytes,omitempty"`
}

var measureSizeAsset = assetmeasure.Measure
var canonicalSizePin = assetmeasure.CompressorPin{GoVersion: "1.26.0", BrotliVersion: "v1.2.7", GzipLevel: 9, BrotliQuality: 11, BrotliWindow: 0}

func cmdSizeReport() {
	if len(os.Args) < 3 {
		sizeUsage(os.Stderr)
		os.Exit(1)
	}
	jsonOut := false
	ouroborosOut := ""
	inventoryPath := ""
	repoRoot := "."
	canonicalR10Target := ""
	target := ""
	args := os.Args[2:]
	for i := 0; i < len(args); i++ {
		arg := args[i]
		switch arg {
		case "--json":
			jsonOut = true
		case "--ouroboros-out":
			i++
			if i >= len(args) {
				fmt.Fprintln(os.Stderr, "size error: --ouroboros-out requires a directory")
				os.Exit(1)
			}
			ouroborosOut = args[i]
		case "--inventory":
			i++
			if i >= len(args) {
				fmt.Fprintln(os.Stderr, "size error: --inventory requires a file")
				os.Exit(1)
			}
			inventoryPath = args[i]
		case "--root":
			i++
			if i >= len(args) {
				fmt.Fprintln(os.Stderr, "size error: --root requires a directory")
				os.Exit(1)
			}
			repoRoot = args[i]
		case "--canonical-r10":
			i++
			if i >= len(args) {
				fmt.Fprintln(os.Stderr, "size error: --canonical-r10 requires a dist directory or build.json")
				os.Exit(1)
			}
			canonicalR10Target = args[i]
		default:
			if strings.HasPrefix(arg, "--") {
				fmt.Fprintf(os.Stderr, "size error: unknown flag %s\n", arg)
				os.Exit(1)
			}
			target = arg
		}
	}
	if target == "" {
		fmt.Fprintln(os.Stderr, "size error: missing dist directory or build.json")
		os.Exit(1)
	}
	if canonicalR10Target != "" && ouroborosOut == "" {
		fmt.Fprintln(os.Stderr, "size error: --canonical-r10 requires --ouroboros-out")
		os.Exit(1)
	}
	if ouroborosOut != "" {
		outPath := filepath.Join(ouroborosOut, "size", "route-assets.json")
		if err := ouroboros.EnsureNewJSONFilePath(outPath); err != nil {
			fmt.Fprintf(os.Stderr, "size error: %v\n", err)
			os.Exit(1)
		}
	}
	report, err := buildSizeReport(target)
	if err != nil {
		fmt.Fprintf(os.Stderr, "size error: %v\n", err)
		os.Exit(1)
	}
	if jsonOut {
		data, err := json.MarshalIndent(report, "", "  ")
		if err != nil {
			fmt.Fprintf(os.Stderr, "size error: encode report: %v\n", err)
			os.Exit(1)
		}
		fmt.Println(string(data))
	} else {
		printSizeReport(report)
	}
	if ouroborosOut != "" {
		evidence, err := buildSizeEvidence(target, canonicalR10Target, ouroborosOut, inventoryPath, repoRoot)
		if err != nil {
			fmt.Fprintf(os.Stderr, "size error: build Ouroboros evidence: %v\n", err)
			os.Exit(1)
		}
		outPath := filepath.Join(ouroborosOut, "size", "route-assets.json")
		if err := ouroboros.WriteNewCanonicalSizeEvidence(outPath, evidence); err != nil {
			fmt.Fprintf(os.Stderr, "size error: write Ouroboros evidence: %v\n", err)
			os.Exit(1)
		}
		fmt.Fprintf(os.Stderr, "Ouroboros size evidence: %s\n", outPath)
	}
}

func sizeUsage(w io.Writer) {
	fmt.Fprintf(w, `gosx size - Report runtime bundle sizes

Usage:
  gosx size [--json] [--ouroboros-out dir] [--inventory file] [--root repo] [--canonical-r10 dist|build.json] <dist|build.json>

  --canonical-r10 combines the external examples/gosx-docs R10 export with
  the primary Ouroboros corpus export. It is valid only with canonical evidence.

`)
}

func buildSizeEvidence(target, canonicalR10Target, artifactRoot, inventoryPath, repoRoot string) (*ouroboros.SizeEvidence, error) {
	manifestPath, distDir, err := resolveSizeReportTarget(target)
	if err != nil {
		return nil, err
	}
	r10ManifestPath := ""
	r10DistDir := ""
	if strings.TrimSpace(canonicalR10Target) != "" {
		r10ManifestPath, r10DistDir, err = resolveSizeReportTarget(canonicalR10Target)
		if err != nil {
			return nil, fmt.Errorf("resolve canonical R10 target: %w", err)
		}
	}
	return ouroboros.BuildSizeEvidenceWithOptions(ouroboros.SizeEvidenceOptions{
		ManifestPath:    manifestPath,
		DistDir:         distDir,
		GeneratedAt:     time.Now().UTC().Format(time.RFC3339),
		RepoRoot:        repoRoot,
		ArtifactRoot:    artifactRoot,
		InventoryPath:   inventoryPath,
		R10ManifestPath: r10ManifestPath,
		R10DistDir:      r10DistDir,
		Canonical:       true,
	})
}

func buildSizeReport(target string) (sizeReport, error) {
	manifestPath, distDir, err := resolveSizeReportTarget(target)
	if err != nil {
		return sizeReport{}, err
	}
	manifest, err := buildmanifest.Load(manifestPath)
	if err != nil {
		return sizeReport{}, err
	}
	runtimeDir := filepath.Join(distDir, "assets", "runtime")
	report := sizeReport{
		Manifest:   manifestPath,
		RuntimeDir: runtimeDir,
	}
	seen := make(map[string]bool)
	for _, asset := range runtimeSizeAssets(manifest) {
		if asset.file == "" {
			continue
		}
		entry, err := sizeReportEntry(runtimeDir, asset)
		if err != nil {
			return sizeReport{}, err
		}
		report.Assets = append(report.Assets, entry)
		// Capability aliases remain visible; inventory totals count one file once.
		if seen[entry.File] {
			continue
		}
		seen[entry.File] = true
		report.TotalBytes += entry.Bytes
		report.TotalGzip += entry.GzipBytes
		report.TotalBrotli += entry.BrotliBytes
		if entry.ColdStart {
			report.ColdStartBytes += entry.Bytes
			report.ColdStartGzip += entry.GzipBytes
			report.ColdStartBrotli += entry.BrotliBytes
		}
	}
	names := make([]string, 0, len(manifest.GoWASM))
	for name := range manifest.GoWASM {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		asset := manifest.GoWASM[name]
		entry, err := sizeReportEntry(filepath.Join(distDir, "assets", "go-wasm"), runtimeSizeAsset{
			name: "go-wasm:" + name, file: asset.File, role: "application Go WASM",
		})
		if err != nil {
			return sizeReport{}, err
		}
		// Read within the module asset root; only the reported path is relative
		// to RuntimeDir, preserving the reader's confinement checks.
		entry.File = "../go-wasm/" + asset.File
		report.Assets = append(report.Assets, entry)
		report.TotalBytes += entry.Bytes
		report.TotalGzip += entry.GzipBytes
		report.TotalBrotli += entry.BrotliBytes
	}
	report.Profiles = sizeProfiles(report.Assets)
	return report, nil
}

func resolveSizeReportTarget(target string) (manifestPath string, distDir string, err error) {
	info, err := os.Stat(target)
	if err != nil {
		return "", "", err
	}
	if info.IsDir() {
		return filepath.Join(target, "build.json"), target, nil
	}
	return target, filepath.Dir(target), nil
}

type runtimeSizeAsset struct {
	name                       string
	file                       string
	role                       string
	coldStart                  bool
	embedded                   []byte
	gzipSidecar, brotliSidecar []byte
	dependencies               []string
}

func runtimeSizeAssets(manifest *buildmanifest.Manifest) []runtimeSizeAsset {
	if manifest == nil {
		return nil
	}
	rt := manifest.Runtime
	assets := []runtimeSizeAsset{
		{name: "runtime.wasm", file: rt.WASM.File, role: "core wasm", coldStart: true},
		{name: "runtime-islands.wasm", file: rt.WASMIslands.File, role: "islands wasm"},
		{name: "wasm_exec.js", file: rt.WASMExec.File, role: "wasm loader", coldStart: true},
		{name: "standard-go-wasm_exec.js", file: rt.StandardGoWASMExec.File, role: "standard-Go engine wasm loader"},
		{name: "bootstrap.js", file: rt.Bootstrap.File, role: "full bootstrap"},
		{name: "bootstrap-lite.js", file: rt.BootstrapLite.File, role: "lite bootstrap"},
		{name: "bootstrap-runtime.js", file: rt.BootstrapRuntime.File, role: "runtime bootstrap", coldStart: true},
		{name: "bootstrap-feature-islands.js", file: rt.BootstrapFeatureIslands.File, role: "feature chunk"},
		{name: "bootstrap-feature-engines.js", file: rt.BootstrapFeatureEngines.File, role: "feature chunk"},
		{name: "bootstrap-feature-hubs.js", file: rt.BootstrapFeatureHubs.File, role: "feature chunk"},
		{name: "bootstrap-feature-controllers.js", file: rt.BootstrapFeatureControllers.File, role: "feature chunk"},
		{name: "bootstrap-controller-input.js", file: rt.BootstrapControllerInput.File, role: "feature chunk"},
		{name: "bootstrap-feature-textlayout.js", file: rt.BootstrapFeatureTextlayout.File, role: "feature chunk"},
		{name: "bootstrap-feature-scene3d.js", file: rt.BootstrapFeatureScene3D.File, role: "scene3d chunk"},
		{name: "bootstrap-feature-scene3d-command.js", file: rt.BootstrapFeatureScene3DCommand.File, role: "scene3d command chunk"},
		{name: "bootstrap-feature-scene3d-experience.js", file: rt.BootstrapFeatureScene3DExperience.File, role: "scene3d command chunk"},
		{name: "bootstrap-feature-scene3d-hydrate.js", file: rt.BootstrapFeatureScene3DHydrate.File, role: "scene3d hydrate chunk"},
		{name: "bootstrap-feature-scene3d-webgpu.js", file: rt.BootstrapFeatureScene3DWebGPU.File, role: "scene3d webgpu chunk"},
		{name: "bootstrap-feature-scene3d-webgl.js", file: rt.BootstrapFeatureScene3DWebGL.File, role: "scene3d webgl chunk"},
		{name: "bootstrap-feature-scene3d-gltf.js", file: rt.BootstrapFeatureScene3DGLTF.File, role: "scene3d gltf chunk"},
		{name: "bootstrap-feature-scene3d-animation.js", file: rt.BootstrapFeatureScene3DAnimation.File, role: "scene3d animation chunk"},
		{name: "bootstrap-feature-scene3d-compute.js", file: rt.BootstrapFeatureScene3DCompute.File, role: "scene3d compute chunk"},
		{name: "bootstrap-feature-scene3d-decompress.js", file: rt.BootstrapFeatureScene3DDecompress.File, role: "scene3d decompress chunk"},
		{name: "bootstrap-feature-scene3d-walk.js", file: rt.BootstrapFeatureScene3DWalk.File, role: "scene3d walk chunk"},
		{name: "bootstrap-feature-scene3d-model-preparation.js", file: rt.BootstrapFeatureScene3DModelPreparation.File, role: "scene3d model preparation chunk"},
		{name: "bootstrap-feature-scene3d-zoom.js", file: rt.BootstrapFeatureScene3DZoom.File, role: "scene3d zoom chunk"},
		{name: "bootstrap-feature-scene3d-hierarchy.js", file: rt.BootstrapFeatureScene3DHierarchy.File, role: "scene3d hierarchy chunk"},
		{name: "bootstrap-feature-scene3d-selena-lighting.js", file: rt.BootstrapFeatureScene3DSelenaLighting.File, role: "scene3d Selena lighting chunk"},
		{name: "bootstrap-feature-scene3d-data-texture.js", file: rt.BootstrapFeatureScene3DDataTexture.File, role: "scene3d data texture chunk"},
		{name: "bootstrap-feature-scene3d-warmup.js", file: rt.BootstrapFeatureScene3DWarmup.File, role: "scene3d shader warm-up chunk"},
		{name: "bootstrap-feature-scene3d-text-atlas.js", file: rt.BootstrapFeatureScene3DTextAtlas.File, role: "scene3d text atlas chunk"},
		{name: "bootstrap-feature-scene3d-particle-burst.js", file: rt.BootstrapFeatureScene3DParticleBurst.File, role: "scene3d particle burst chunk"},
		{name: "bootstrap-feature-scene3d-depthfx.js", file: rt.BootstrapFeatureScene3DDepthFX.File, role: "scene3d depth-fx chunk"},
		{name: "bootstrap-feature-scene3d-postfx-webgpu.js", file: rt.BootstrapFeatureScene3DPostFXWebGPU.File, role: "scene3d WebGPU post-fx chunk"},
		{name: "bootstrap-feature-scene3d-postfx-webgl.js", file: rt.BootstrapFeatureScene3DPostFXWebGL.File, role: "scene3d WebGL post-fx chunk"},
		{name: "bootstrap-feature-scene3d-timeline.js", file: rt.BootstrapFeatureScene3DTimeline.File, role: "scene3d timeline chunk"},
		{name: "bootstrap-feature-scene3d-vessel.js", file: rt.BootstrapFeatureScene3DVessel.File, role: "scene3d vessel chunk"},
		{name: "bootstrap-feature-scene3d-ocean-query.js", file: rt.BootstrapFeatureScene3DOceanQuery.File, role: "scene3d ocean-query chunk"},
		{name: "bootstrap-feature-scene3d-ocean-fft.js", file: rt.BootstrapFeatureScene3DOceanFFT.File, role: "scene3d ocean-fft chunk"},
		{name: "bootstrap-feature-scene3d-instance-stream.js", file: rt.BootstrapFeatureScene3DInstanceStream.File, role: "scene3d instance-stream chunk"},
		{name: "patch.js", file: rt.Patch.File, role: "navigation patch"},
		{name: "hls.min.js", file: rt.VideoHLS.File, role: "video hls chunk"},
		{name: "stripe-bridge.js", file: rt.StripeBridge.File, role: "stripe bridge chunk"},
		{name: "relay.js", file: rt.Relay.File, role: "cross-frame preview relay"},
	}
	featureNames := make([]string, 0, len(rt.Features))
	for name := range rt.Features {
		featureNames = append(featureNames, name)
	}
	sort.Strings(featureNames)
	for _, name := range featureNames {
		assets = append(assets, runtimeSizeAsset{name: "bootstrap-feature-" + name + ".js", file: rt.Features[name].File, role: "feature chunk"})
	}
	assets = append(assets, runtimeSizeAsset{name: "navigation.js", file: filepath.Base(runtimehost.NavigationRuntimePath), role: "navigation runtime",
		embedded: []byte(runtimehost.NavigationRuntime), gzipSidecar: runtimehost.NavigationRuntimeGzip, brotliSidecar: runtimehost.NavigationRuntimeBrotli})
	for _, asset := range runtimehost.ManagedRuntimeAssets() {
		assets = append(assets, runtimeSizeAsset{
			name: asset.Name + ".js", file: filepath.Base(asset.Path), role: "managed host script",
			embedded: asset.Source, gzipSidecar: asset.Gzip, brotliSidecar: asset.Brotli,
			dependencies: asset.DependencyNames(),
		})
	}
	ids := make([]string, 0, len(rt.WASMVariants))
	for id := range rt.WASMVariants {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		assets = append(assets, runtimeSizeAsset{name: "runtime-variant/" + id, file: rt.WASMVariants[id].File, role: "capability wasm"})
	}
	return assets
}

// runtimeExcludableAssetRoles maps each build.runtime.exclude role (also
// used to tag the runtime JS payloads cmd/gosx/build.go stages) to the
// runtimeSizeAssets() entries it covers. It is the same runtime asset
// vocabulary this size report already renders per-asset "role" text for —
// grouped here into the short, project-facing tokens gosx.config.json
// accepts. The core loader chain (bootstrap.js, bootstrap-lite.js,
// bootstrap-runtime.js, wasm_exec.js, patch.js) and every WASM artifact are
// deliberately absent: they are never excludable in this lane. A future
// build.runtime.features allow-list that also skips WASM compiles is v2,
// not this vocabulary.
var runtimeExcludableAssetRoles = map[string][]string{
	"islands":     {"bootstrap-feature-islands.js"},
	"engines":     {"bootstrap-feature-engines.js", "bootstrap-feature-engine-worker.js", "bootstrap-feature-deferred-engines.js", "bootstrap-feature-engine-surfaces.js"},
	"hubs":        {"bootstrap-feature-hubs.js", "bootstrap-feature-hub-document.js", "bootstrap-feature-netplay.js", "bootstrap-feature-arcade-audio.js"},
	"controllers": {"bootstrap-feature-controllers.js", "bootstrap-controller-input.js"},
	"workbench":   {"bootstrap-feature-workbench.js"},
	"opengame":    {"bootstrap-feature-opengame.js", "bootstrap-feature-opengame-sdk.js"},
	"motion":      {"bootstrap-feature-motion-transport.js", "bootstrap-feature-motion-svg.js", "bootstrap-feature-motion-scene.js", "bootstrap-feature-motion-track.js"},
	"textlayout":  {"bootstrap-feature-textlayout.js"},
	"scene3d": {
		"bootstrap-feature-scene3d.js",
		"bootstrap-feature-scene3d-command.js",
		"bootstrap-feature-scene3d-experience.js",
		"bootstrap-feature-scene3d-hydrate.js",
		"bootstrap-feature-scene3d-webgpu.js",
		"bootstrap-feature-scene3d-webgl.js",
		"bootstrap-feature-scene3d-gltf.js",
		"bootstrap-feature-scene3d-animation.js",
		"bootstrap-feature-scene3d-compute.js",
		"bootstrap-feature-scene3d-decompress.js",
		"bootstrap-feature-scene3d-walk.js",
		"bootstrap-feature-scene3d-model-preparation.js",
		"bootstrap-feature-scene3d-zoom.js",
		"bootstrap-feature-scene3d-hierarchy.js",
		"bootstrap-feature-scene3d-selena-lighting.js",
		"bootstrap-feature-scene3d-data-texture.js",
		"bootstrap-feature-scene3d-warmup.js",
		"bootstrap-feature-scene3d-text-atlas.js",
		"bootstrap-feature-scene3d-particle-burst.js",
		"bootstrap-feature-scene3d-depthfx.js",
		"bootstrap-feature-scene3d-postfx-webgpu.js",
		"bootstrap-feature-scene3d-postfx-webgl.js",
		"bootstrap-feature-scene3d-timeline.js",
		"bootstrap-feature-scene3d-vessel.js",
		"bootstrap-feature-scene3d-ocean-query.js",
		"bootstrap-feature-scene3d-ocean-fft.js",
		"bootstrap-feature-scene3d-instance-stream.js",
	},
	"video":    {"hls.min.js", "bootstrap-feature-video.js"},
	"payments": {"stripe-bridge.js"},
	"relay":    {"relay.js"},
	// edits and morph are filled by the milestone that adds their chunks
	// (they ship through runtimeFeatureChunks, not a fixed field).
	"edits": {},
	"morph": {},
}

// runtimeAssetRoles returns the sorted, valid build.runtime.exclude role
// names — the runtime asset role vocabulary cmd/gosx/config.go validates
// gosx.config.json against.
func runtimeAssetRoles() []string {
	names := make([]string, 0, len(runtimeExcludableAssetRoles))
	for name := range runtimeExcludableAssetRoles {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// runtimeAssetRoleSet is runtimeAssetRoles() as a lookup set.
func runtimeAssetRoleSet() map[string]struct{} {
	set := make(map[string]struct{}, len(runtimeExcludableAssetRoles))
	for name := range runtimeExcludableAssetRoles {
		set[name] = struct{}{}
	}
	return set
}

func sizeReportEntry(runtimeDir string, asset runtimeSizeAsset) (sizeReportFile, error) {
	data := asset.embedded
	gz, br := asset.gzipSidecar, asset.brotliSidecar
	if data == nil {
		if filepath.Base(asset.file) != asset.file || filepath.IsAbs(asset.file) || strings.Contains(asset.file, "\\") {
			return sizeReportFile{}, fmt.Errorf("invalid runtime asset file")
		}
		root, err := os.OpenRoot(runtimeDir)
		if err != nil {
			return sizeReportFile{}, err
		}
		defer root.Close()
		read := func(name string) ([]byte, error) {
			f, err := root.Open(name)
			if err != nil {
				return nil, err
			}
			defer f.Close()
			return io.ReadAll(f)
		}
		data, err = read(asset.file)
		if err != nil {
			return sizeReportFile{}, err
		}
		gz, err = read(asset.file + ".gz")
		if err != nil && !os.IsNotExist(err) {
			return sizeReportFile{}, err
		}
		br, err = read(asset.file + ".br")
		if err != nil && !os.IsNotExist(err) {
			return sizeReportFile{}, err
		}
	}
	sizes, err := measureSizeAsset(data, canonicalSizePin)
	if err != nil {
		return sizeReportFile{}, err
	}
	entry := sizeReportFile{
		Name:        asset.name,
		File:        asset.file,
		Role:        asset.role,
		SHA256:      sizes.SHA256,
		Bytes:       sizes.Raw,
		GzipBytes:   sizes.Gzip,
		BrotliBytes: sizes.Brotli,
		ColdStart:   asset.coldStart,
	}
	for _, sidecar := range []struct {
		encoding string
		data     []byte
		out      **int64
	}{{"gzip", gz, &entry.GzipWireBytes}, {"br", br, &entry.BrotliWireBytes}} {
		if sidecar.data == nil {
			continue
		}
		if err := assetmeasure.VerifySidecar(data, sidecar.data, sidecar.encoding); err != nil {
			return sizeReportFile{}, err
		}
		n := int64(len(sidecar.data))
		*sidecar.out = &n
	}
	return entry, nil
}

func gzipLength(data []byte) int64 {
	var buf bytes.Buffer
	zw, _ := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	_, _ = zw.Write(data)
	_ = zw.Close()
	return int64(buf.Len())
}

func brotliLength(data []byte) int64 {
	var buf bytes.Buffer
	zw := brotli.NewWriterLevel(&buf, brotli.BestCompression)
	_, _ = zw.Write(data)
	_ = zw.Close()
	return int64(buf.Len())
}

func sizeProfiles(assets []sizeReportFile) []sizeProfile {
	byName := make(map[string]sizeReportFile, len(assets))
	for _, asset := range assets {
		byName[asset.Name] = asset
	}
	candidates := []struct {
		name  string
		names []string
	}{
		{name: "full-runtime", names: []string{"runtime.wasm", "wasm_exec.js", "bootstrap-runtime.js"}},
		{name: "islands-runtime", names: []string{"runtime-islands.wasm", "wasm_exec.js", "bootstrap-runtime.js", "bootstrap-feature-islands.js"}},
		{name: "go-wasm-engine", names: []string{"standard-go-wasm_exec.js", "bootstrap-runtime.js", "bootstrap-feature-engines.js"}},
		{name: "navigation", names: []string{"navigation.js"}},
	}
	for _, asset := range assets {
		if id, ok := strings.CutPrefix(asset.Name, "runtime-variant/"); ok {
			candidates = append(candidates, struct {
				name  string
				names []string
			}{name: "capability-" + id, names: []string{asset.Name, "wasm_exec.js", "bootstrap-runtime.js"}})
		}
	}
	profiles := make([]sizeProfile, 0, len(candidates))
	for _, candidate := range candidates {
		profile := sizeProfile{Name: candidate.name}
		for _, name := range candidate.names {
			asset, ok := byName[name]
			if !ok {
				profile = sizeProfile{}
				break
			}
			profile.Assets = append(profile.Assets, asset.File)
			profile.Bytes += asset.Bytes
			profile.GzipBytes += asset.GzipBytes
			profile.BrotliBytes += asset.BrotliBytes
		}
		if profile.Name != "" {
			profiles = append(profiles, profile)
		}
	}
	return profiles
}

func printSizeReport(report sizeReport) {
	fmt.Printf("GoSX runtime size report\n")
	fmt.Printf("  Manifest: %s\n", report.Manifest)
	fmt.Printf("  Cold start: %s raw, %s gzip, %s brotli\n", humanBytes(report.ColdStartBytes), humanBytes(report.ColdStartGzip), humanBytes(report.ColdStartBrotli))
	for _, profile := range report.Profiles {
		fmt.Printf("  Profile %-16s %8s raw %8s gzip %8s brotli\n", profile.Name+":", humanBytes(profile.Bytes), humanBytes(profile.GzipBytes), humanBytes(profile.BrotliBytes))
	}
	fmt.Printf("  Runtime total: %s raw, %s gzip, %s brotli\n", humanBytes(report.TotalBytes), humanBytes(report.TotalGzip), humanBytes(report.TotalBrotli))
	for _, asset := range report.Assets {
		marker := " "
		if asset.ColdStart {
			marker = "*"
		}
		fmt.Printf("  %s %-42s %8s raw %8s gzip %8s brotli  %s\n", marker, asset.File, humanBytes(asset.Bytes), humanBytes(asset.GzipBytes), humanBytes(asset.BrotliBytes), asset.Role)
	}
}

func humanBytes(value int64) string {
	const unit = 1024
	if value < unit {
		return fmt.Sprintf("%dB", value)
	}
	kb := float64(value) / unit
	if kb < unit {
		return fmt.Sprintf("%.1fKB", kb)
	}
	return fmt.Sprintf("%.2fMB", kb/unit)
}
