package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime/pprof"
	"strings"
	"sync"

	"github.com/andybalholm/brotli"
	"m31labs.dev/gosx"
	"m31labs.dev/gosx/buildmanifest"
	runtimehost "m31labs.dev/gosx/client/runtime/host"
	runtimewasm "m31labs.dev/gosx/client/runtime/wasm"
	"m31labs.dev/gosx/internal/bundlepolicy"
	"m31labs.dev/gosx/internal/scenechunks"
	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/island/aot"
	"m31labs.dev/gosx/island/program"
	sceneinspect "m31labs.dev/gosx/scene/inspect"
	"m31labs.dev/gosx/strictcheck"
)

// BuildManifest describes all build outputs for deployment.
// The server reads this at startup to generate page manifests with
// correct content-hashed asset URLs.
type BuildManifest = buildmanifest.Manifest
type RuntimeAssets = buildmanifest.RuntimeAssets
type IslandAsset = buildmanifest.IslandAsset
type CSSAsset = buildmanifest.CSSAsset
type HashedAsset = buildmanifest.HashedAsset

type BuildOptions struct {
	GoWASMOnly bool
	// RuntimeChunks names cached GoSX runtime JS chunks to stage alongside
	// --go-wasm-only builds (for example bootstrap-runtime, patch, scene3d).
	RuntimeChunks []string
	// GoTags are extra Go build tags for the project's build.goWASM entries only.
	GoTags            []string
	OutputDir         string
	IslandsBackend    string
	CPUProfile        string
	Dev               bool
	Offline           bool
	MSIX              bool
	Sign              bool
	AppInstallerURI   string
	SceneBudgetPath   string
	SceneBudgetStrict bool
	// PerfAppID enables private performance asset metadata for a production
	// build. The stable app identity must be provided explicitly.
	PerfAppID string
	// StaticOnly builds the production static bundle for a host with no Go
	// server (gosx export). Pages that cannot be exported fail the build.
	StaticOnly bool
	// SkipWASMSidecars skips compressed WASM asset sidecars for faster exports.
	SkipWASMSidecars bool
	// ZipPath, when set with StaticOnly, also writes the bundle as one archive.
	ZipPath string
}

// runtimeFeatureChunks lists opt-in feature chunks that ship as
// client/js/bootstrap-feature-<name>.js and load by name at runtime
// (hydrate.Manifest.Features). Each row's role is a runtimeExcludableAssetRoles
// key. New Scene3D chunks are registered in internal/scenechunks.
// Scene3D entries come from the engine registry; the other host roles stay here.
var runtimeFeatureChunks = func() []struct{ name, role string } {
	chunks := []struct{ name, role string }{
		{"browser-services", "engines"}, {"video", "video"}, {"workbench", "workbench"},
		{"hub-document", "hubs"}, {"netplay", "hubs"}, {"arcade-audio", "hubs"},
		{"engine-worker", "engines"}, {"deferred-engines", "engines"},
		{"lit2d", "engines"},
		{"opengame", "opengame"}, {"opengame-sdk", "opengame"},
		{"motion-transport", "motion"}, {"motion-svg", "motion"},
		{"motion-scene", "motion"}, {"motion-track", "motion"}, {"audio-worklet", "hubs"},
	}
	for _, spec := range scenechunks.All() {
		if spec.FeatureAsset {
			chunks = append(chunks, struct{ name, role string }{spec.FeatureName, "scene3d"})
		}
	}
	return chunks
}()

type wasmCompiler string

const (
	wasmCompilerGo     wasmCompiler = "Go"
	wasmCompilerTinyGo wasmCompiler = "TinyGo"
)

type hashedWriteOptions struct {
	CompressedSidecars bool
}

// contentHash returns the first 16 hex chars (8 bytes) of sha256. Delegates to
// buildmanifest.ContentHash so every content hash the build writes —
// hashed asset filenames and island SourceHash entries alike — comes from
// one algorithm; a server comparing them later must never see two schemes.
func contentHash(data []byte) string {
	return buildmanifest.ContentHash(data)
}

// withRuntimeIntegrity keeps the short content hash used in asset filenames
// while recording the complete digest needed for browser SRI checks. Runtime
// assets are the only manifest entries emitted into executable script tags;
// island/CSS/image entries keep their smaller historical metadata surface.
func withRuntimeIntegrity(asset HashedAsset, data []byte) HashedAsset {
	asset.Integrity = buildmanifest.ContentIntegrity(data)
	return asset
}

// writeHashed writes data to dir/name.hash.ext and returns the asset info.
func writeHashed(dir, name, ext string, data []byte) (HashedAsset, error) {
	return writeHashedWithOptions(dir, name, ext, data, hashedWriteOptions{CompressedSidecars: true})
}

func writeHashedWithOptions(dir, name, ext string, data []byte, opts hashedWriteOptions) (HashedAsset, error) {
	hash := contentHash(data)
	filename := fmt.Sprintf("%s.%s%s", name, hash, ext)
	path := filepath.Join(dir, filename)
	if err := os.WriteFile(path, data, 0644); err != nil {
		return HashedAsset{}, err
	}
	if opts.CompressedSidecars {
		if err := writeCompressedSidecarsIfSmaller(path, data); err != nil {
			return HashedAsset{}, err
		}
	}
	asset := HashedAsset{File: filename, Hash: hash, Size: int64(len(data))}
	if opts.CompressedSidecars {
		for _, sidecar := range []struct {
			ext  string
			size *int64
		}{{".gz", &asset.GzipSize}, {".br", &asset.BrotliSize}} {
			info, err := os.Stat(path + sidecar.ext)
			if err == nil {
				*sidecar.size = info.Size()
			} else if !os.IsNotExist(err) {
				return HashedAsset{}, err
			}
		}
	}
	return asset, nil
}

func writeHashedWithoutCompressedSidecars(dir, name, ext string, data []byte) (HashedAsset, error) {
	asset, err := writeHashedWithOptions(dir, name, ext, data, hashedWriteOptions{CompressedSidecars: false})
	if err != nil {
		return HashedAsset{}, err
	}
	path := filepath.Join(dir, asset.File)
	if err := removeFileIfExists(path + ".gz"); err != nil {
		return HashedAsset{}, err
	}
	if err := removeFileIfExists(path + ".br"); err != nil {
		return HashedAsset{}, err
	}
	return HashedAsset{
		File: asset.File,
		Hash: asset.Hash,
		Size: asset.Size,
	}, nil
}

func writeGzipSidecarIfSmaller(path string, data []byte) error {
	return writeCompressedSidecarIfSmaller(path+".gz", data, func(w io.Writer) (io.WriteCloser, error) {
		zw, err := gzip.NewWriterLevel(w, gzip.BestCompression)
		if err != nil {
			return nil, err
		}
		return zw, nil
	})
}

func writeBrotliSidecarIfSmaller(path string, data []byte) error {
	return writeCompressedSidecarIfSmaller(path+".br", data, func(w io.Writer) (io.WriteCloser, error) {
		return brotli.NewWriterLevel(w, brotli.BestCompression), nil
	})
}

func writeCompressedSidecarsIfSmaller(path string, data []byte) error {
	jobs := []func() error{
		func() error { return writeGzipSidecarIfSmaller(path, data) },
		func() error { return writeBrotliSidecarIfSmaller(path, data) },
	}
	// Keep tiny assets synchronous to avoid goroutine overhead. Larger sidecars
	// share a fixed-size pool: no more than one worker per codec can run here.
	if len(data) < 32*1024 {
		for _, job := range jobs {
			if err := job(); err != nil {
				return err
			}
		}
		return nil
	}

	const workerCount = 2
	pending := make(chan int, len(jobs))
	for i := range jobs {
		pending <- i
	}
	close(pending)

	// Each worker owns one error slot. Waiting before reading the slots both
	// synchronizes those writes and lets us report errors in codec order rather
	// than whichever goroutine happens to fail first.
	errs := make([]error, len(jobs))
	var workers sync.WaitGroup
	workers.Add(workerCount)
	for range workerCount {
		go func() {
			defer workers.Done()
			for i := range pending {
				errs[i] = jobs[i]()
			}
		}()
	}
	workers.Wait()
	for _, err := range errs {
		if err != nil {
			return err
		}
	}
	return nil
}

func writeCompressedSidecarIfSmaller(path string, data []byte, newWriter func(io.Writer) (io.WriteCloser, error)) error {
	if len(data) == 0 {
		return removeFileIfExists(path)
	}
	var buf bytes.Buffer
	zw, err := newWriter(&buf)
	if err != nil {
		return err
	}
	if _, err := zw.Write(data); err != nil {
		_ = zw.Close()
		return err
	}
	if err := zw.Close(); err != nil {
		return err
	}
	if buf.Len() >= len(data) {
		return removeFileIfExists(path)
	}
	return os.WriteFile(path, buf.Bytes(), 0644)
}

func removeFileIfExists(path string) error {
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

// writeIslandManifestAssets serializes and content-hash-writes each already-
// discovered island program under islandDir, and returns the IslandAsset
// manifest entries for them — including SourceFile/SourceHash, which let a
// server started later (issue #166) detect that an island's .gsx source
// changed since this build without re-running the compiler pipeline: it
// re-hashes the file at SourceFile and compares against SourceHash. Store
// the path project-relative so it stays stable across machines and matches
// the manifest.SourceRoot / effectiveRuntimeRoot a server resolves it
// against. Best-effort: an island whose source lives outside the project
// tree (an imported package elsewhere on disk) still gets a "../"-relative
// path.
//
// RunBuildWithOptions calls this as its real island+manifest stage.
// Factored out so a test can exercise the real manifest-writing and
// SourceFile-recording code without paying for the wasm runtime compile
// RunBuildWithOptions also performs — see
// TestWarnStaleIslandsEndToEndAfterRealBuildPipeline.
func writeIslandManifestAssets(dir, islandDir string, dev bool, islandProgs []*IslandProgramSource) ([]IslandAsset, error) {
	return writeIslandManifestAssetsWithAOT(dir, islandDir, dev, islandProgs, nil)
}

func writeIslandManifestAssetsWithAOT(dir, islandDir string, dev bool, islandProgs []*IslandProgramSource, aotArtifacts map[*IslandProgramSource]aot.Artifact) ([]IslandAsset, error) {
	if err := validateUniqueIslandProgramNames(islandProgs); err != nil {
		return nil, err
	}
	fmt.Println("\n  Islands:")
	islandExt := ".gxi" // GoSX Island — binary prod format
	if dev {
		islandExt = ".json"
	}

	islands := make([]IslandAsset, 0, len(islandProgs))
	for _, prog := range islandProgs {
		sourceFile := ""
		if rel, relErr := filepath.Rel(dir, prog.SourceFile); relErr == nil {
			sourceFile = filepath.ToSlash(rel)
		}

		if artifact, ok := aotArtifacts[prog]; ok {
			asset, err := writeHashed(islandDir, prog.Name, ".wasm", artifact.Bytes)
			if err != nil {
				return nil, fmt.Errorf("write AOT island %s: %w", prog.Name, err)
			}
			serverBytes, err := program.EncodeBinary(prog.Program)
			if err != nil {
				return nil, fmt.Errorf("encode AOT server program %s: %w", prog.Name, err)
			}
			serverAsset, err := writeHashedWithOptions(islandDir, prog.Name+".ssr", ".gxi", serverBytes, hashedWriteOptions{})
			if err != nil {
				return nil, fmt.Errorf("write AOT server program %s: %w", prog.Name, err)
			}
			islands = append(islands, IslandAsset{
				Name:          prog.Name,
				ServerProgram: &serverAsset,
				Format:        "aot",
				HashedAsset:   asset,
				SourceFile:    sourceFile,
				SourceHash:    prog.SourceHash,
			})
			fmt.Printf("    %s → %s (%d bytes, %d bytes br, AOT)\n", prog.Name, asset.File, asset.Size, asset.BrotliSize)
			continue
		}

		var data []byte
		var err error
		format := "bin"
		if dev {
			data, err = program.EncodeJSON(prog.Program)
			format = "json"
		} else {
			data, err = program.EncodeBinary(prog.Program)
		}
		if err != nil {
			return nil, fmt.Errorf("serialize %s: %w", prog.Name, err)
		}

		asset, err := writeHashed(islandDir, prog.Name, islandExt, data)
		if err != nil {
			return nil, fmt.Errorf("write island %s: %w", prog.Name, err)
		}

		islands = append(islands, IslandAsset{
			Name:        prog.Name,
			Format:      format,
			HashedAsset: asset,
			SourceFile:  sourceFile,
			SourceHash:  prog.SourceHash,
		})

		fmt.Printf("    %s → %s (%d bytes)\n", prog.Name, asset.File, asset.Size)
	}
	return islands, nil
}

// RunBuild orchestrates the full GoSX build pipeline.
//
// Output structure (prod):
//
//	dist/
//	  build.json                              ← build manifest
//	  server/app                              ← Go binary (Tier 1: mutable)
//	  assets/
//	    runtime/
//	      gosx-runtime.<hash>.wasm            ← Tier 2: immutable
//	      wasm_exec.<hash>.js
//	      bootstrap.<hash>.js
//	      patch.<hash>.js
//	    islands/
//	      Counter.<hash>.gxi                  ← Tier 3: immutable
//	      Tabs.<hash>.gxi
//	    css/
//	      counter.<hash>.css
//
// Deploy: server binary rolls often. Runtime/island/CSS assets are
// content-hashed and CDN-cached with Cache-Control: immutable.
func RunBuild(dir string, dev bool) error {
	return RunBuildWithOptions(dir, BuildOptions{Dev: dev})
}

func RunBuildWithOptions(dir string, opts BuildOptions) error {
	if err := validatePerfBuildOptions(opts); err != nil {
		return err
	}
	if opts.CPUProfile != "" {
		profile, err := os.Create(opts.CPUProfile)
		if err != nil {
			return err
		}
		if err := pprof.StartCPUProfile(profile); err != nil {
			profile.Close()
			return err
		}
		defer func() { pprof.StopCPUProfile(); profile.Close() }()
	}

	absDir, err := canonicalExistingDir(dir)
	if err != nil {
		return fmt.Errorf("resolve %s: %w", dir, err)
	}
	dir = absDir
	if opts.GoWASMOnly {
		return runGoWASMOnlyBuild(dir, opts)
	}
	if opts.OutputDir != "" {
		return fmt.Errorf("--output requires --go-wasm-only")
	}
	// The initial discovery is a side-effect barrier: invalid source must fail
	// before module sync, dependency resolution, or a user hook can run.
	if _, err := collectProjectIslandDiscovery(dir); err != nil {
		return err
	}

	if opts.StaticOnly {
		// Fail before the multi-minute runtime build when a page can never be static.
		if skipped, err := staticOnlySkippedRoutes(filepath.Join(dir, "app")); err != nil {
			return err
		} else if len(skipped) > 0 {
			return staticOnlyPagesError(skipped)
		}
	}
	if err := checkVersionSkew(dir); err != nil {
		return err
	}
	if err := syncModulesPackage(dir); err != nil {
		return err
	}
	if err := ensureModuleDependencies(dir); err != nil {
		return err
	}
	cfg, err := loadProjectConfig(dir)
	if err != nil {
		return err
	}
	discovery, err := runPreBuildHooksAndRefreshIslandDiscovery(dir, cfg.Build.Hooks.Pre)
	if err != nil {
		return err
	}
	// Selena artifacts are embedded by Go packages, so write them before any
	// Go compilation.
	if err := runSelenaBuildStep(dir, cfg.Build.Selena, os.Stdout); err != nil {
		return err
	}
	// Excluded folders reach neither the binary nor the public assets.
	islandProgs, gsxFiles := withoutExcluded(dir, cfg.Build.Bundle.Exclude, discovery.Programs, discovery.GSXFiles)
	backend := opts.IslandsBackend
	if backend == "" {
		backend = cfg.Build.Islands.resolvedBackend()
	}
	aotArtifacts, err := admitAndLinkBuildIslands(islandProgs, backend, ir.LowerIslandAOT, aot.Link)
	if err != nil {
		return err
	}
	printBundlePolicyWarnings(cfg.Build.Bundle)
	if diagnostics := bundlepolicy.ValidateProject(dir, cfg.Build.Bundle); !diagnostics.Empty() {
		return errors.New(diagnostics.Error())
	}
	if err := checkStrictProject(context.Background(), dir); err != nil {
		return fmt.Errorf("check strict components: %w", err)
	}
	gosxRoot, err := resolveGoSXModuleRoot(dir)
	if err != nil {
		return err
	}
	if err := checkRuntimeSourceCompatibility(gosxRoot); err != nil {
		return err
	}
	if err := ensureWASMRuntimeDependencies(dir); err != nil {
		return err
	}
	compiler, tinygoPath, prebuiltRuntime, err := resolveWASMCompilerForProject(opts, dir, exec.LookPath)
	if err != nil {
		return err
	}
	distDir := filepath.Join(dir, "dist")
	if err := os.RemoveAll(distDir); err != nil {
		return fmt.Errorf("clean output directory: %w", err)
	}
	if err := writeOutputModuleBoundary(distDir); err != nil {
		return err
	}
	runtimeDir := filepath.Join(distDir, "assets", "runtime")
	islandDir := filepath.Join(distDir, "assets", "islands")
	cssDir := filepath.Join(distDir, "assets", "css")

	for _, d := range []string{runtimeDir, islandDir, cssDir, filepath.Join(distDir, "server")} {
		if err := os.MkdirAll(d, 0755); err != nil {
			return fmt.Errorf("create output directory %s: %w", d, err)
		}
	}

	manifest := BuildManifest{}
	// SourceRoot records this build's project root so a server started later
	// on the same host can resolve IslandAsset.SourceFile against it
	// directly, instead of guessing the project root from wherever it found
	// build.json — see buildmanifest.Manifest.SourceRoot and
	// server.resolveIslandSourceRoot (issue #166).
	manifest.SourceRoot = dir
	mode := "prod"
	if opts.Dev {
		mode = "dev"
	}

	fmt.Printf("GoSX build (%s)\n", mode)
	fmt.Println("─────────────────────────────────")
	if strings.TrimSpace(opts.SceneBudgetPath) != "" {
		strictSceneBudget := opts.SceneBudgetStrict || !opts.Dev
		results, foundScenes, err := evaluateProjectSceneBudget(dir, opts.SceneBudgetPath, strictSceneBudget)
		if err != nil {
			return err
		}
		if !foundScenes {
			fmt.Println("  Scene budget: skipped (no SceneIR JSON files found)")
		} else {
			printBuildSceneBudgetSummary(results)
			if sceneinspect.BudgetFailed(results, strictSceneBudget) {
				return errors.New("scene budget failed")
			}
		}
	}

	// ── Stage embedded grammar blob for instant cold starts ─────────────
	grammarBlob := gosx.GrammarBlob()
	if len(grammarBlob) == 0 {
		return fmt.Errorf("embedded grammar blob unavailable")
	}
	if err := os.WriteFile(filepath.Join(distDir, "gosx-grammar.blob"), grammarBlob, 0644); err != nil {
		return fmt.Errorf("write grammar blob: %w", err)
	}
	fmt.Printf("  Grammar: gosx-grammar.blob (%d bytes)\n", len(grammarBlob))

	// ── Tier 1: Compile .gsx files ──────────────────────────────────────

	fmt.Printf("  Sources: %d .gsx files\n", len(gsxFiles))

	// ── Tier 3: Island programs (content-hashed) ────────────────────────

	islandAssets, err := writeIslandManifestAssetsWithAOT(dir, islandDir, opts.Dev, islandProgs, aotArtifacts)
	if err != nil {
		return err
	}
	manifest.Islands = append(manifest.Islands, islandAssets...)

	// ── Tier 3: Sidecar CSS (content-hashed) ────────────────────────────

	for _, gsxFile := range gsxFiles {
		cssFile := strings.TrimSuffix(gsxFile, ".gsx") + ".css"
		if !isPathWithin(cssFile, dir) || excludedFromBundle(dir, cssFile, cfg.Build.Bundle.Exclude) {
			continue
		}
		data, err := os.ReadFile(cssFile)
		if err != nil {
			continue
		}

		component := strings.TrimSuffix(filepath.Base(gsxFile), ".gsx")
		relCSS, err := filepath.Rel(dir, cssFile)
		if err != nil {
			return fmt.Errorf("relative css path %s: %w", cssFile, err)
		}
		asset, err := writeHashed(cssDir, cssAssetBaseName(relCSS), ".css", data)
		if err != nil {
			return fmt.Errorf("write CSS %s: %w", component, err)
		}

		manifest.CSS = append(manifest.CSS, CSSAsset{
			Component:   component,
			Source:      filepath.ToSlash(relCSS),
			HashedAsset: asset,
		})

		fmt.Printf("    CSS: %s → %s (%d bytes)\n", component, asset.File, asset.Size)
	}

	// Explicit app modules use standard Go, independently of the compiler
	// selected below for the shared framework runtime.
	manifest.GoWASM, err = buildGoWASMAssetsForOutput(dir, distDir, cfg.Build.GoWASM, !opts.Dev, !opts.SkipWASMSidecars, opts.GoTags...)
	if err != nil {
		return err
	}

	// ── Tier 2: Shared runtime (content-hashed) ─────────────────────────

	fmt.Println("\n  Runtime:")

	// Build WASM with the best available production runtime. Development
	// always keeps the standard Go toolchain loop.
	type wasmResult struct {
		gzipSize     int64
		asset        HashedAsset
		compiler     string
		label        string
		optimization *buildmanifest.WASMOptimization
		err          error
	}

	if compiler == wasmCompilerTinyGo {
		fmt.Println("    Using TinyGo for smaller WASM binary...")
		fmt.Printf("    TinyGo toolchain: current Go\n")
	}
	if compiler == wasmCompilerPrebuilt {
		fmt.Println("    TinyGo not found; using a release-matched prebuilt runtime instead...")
	}

	// Build runtime variants with bounded workers. The islands-only runtime is a
	// route-selected Go WASM variant that drops shared engine, CRDT, syntax
	// highlighting, and text-layout exports for pages that only hydrate islands.
	optimizer := newOptionalWASMOptimizer(os.Stderr)
	coreResult := wasmResult{label: "core"}
	engineResult := wasmResult{label: "engine"}
	collabResult := wasmResult{label: "collab"}
	runtimeResult := wasmResult{label: "full"}
	islandsResult := wasmResult{label: "islands"}

	buildOneWASM := func(result *wasmResult, compiler wasmCompiler, name, outputName string, extraTags ...string) error {
		tmpPath := filepath.Join(distDir, outputName+".wasm.tmp")
		// Only staged paths own tmpPath; the non-perf prebuilt fast path
		// never creates it.
		if compiler != wasmCompilerPrebuilt || opts.PerfAppID != "" {
			defer func() { _ = os.Remove(tmpPath) }()
		}
		writeRuntimeWASM := writeHashed
		if opts.Dev || opts.SkipWASMSidecars {
			writeRuntimeWASM = writeHashedWithoutCompressedSidecars
		}
		// finish records the asset and its gzip size while data is live,
		// so callers never retain compiled bytes just for logging.
		finish := func(data []byte) error {
			asset, err := writeRuntimeWASM(runtimeDir, outputName, ".wasm", data)
			if err != nil {
				return fmt.Errorf("write wasm asset: %w", err)
			}
			result.asset = asset
			if asset.GzipSize > 0 {
				result.gzipSize = asset.GzipSize
			} else {
				result.gzipSize = int64(gzip_c_len(data))
			}
			return nil
		}

		switch compiler {
		case wasmCompilerTinyGo:
			if err := buildTinyGoWASM(dir, gosxRoot, tmpPath, tinygoPath, extraTags...); err != nil {
				return err
			}
			result.compiler = string(wasmCompilerTinyGo)
			if optimized, err := optimizeOptionalBuildWASM(optimizer, tmpPath, opts.PerfAppID == "" && wasmPostOptEnabled()); err != nil {
				return err
			} else if optimized {
				fmt.Printf("    Applied wasm-opt -Oz (%s)\n", name)
			}
		case wasmCompilerPrebuilt:
			srcPath, variant, ok := prebuiltRuntime.VariantPath(name)
			if !ok {
				return fmt.Errorf("prebuilt runtime bundle has no %q variant", name)
			}
			data, err := os.ReadFile(srcPath)
			if err != nil {
				return fmt.Errorf("read prebuilt runtime %s: %w", name, err)
			}
			if err := verifyRuntimeAssetDigest(variant.File, data, variant.SHA256, variant.Bytes); err != nil {
				return err
			}
			if err := validateWASMFraming(data); err != nil {
				return fmt.Errorf("invalid prebuilt WASM: %w", err)
			}
			if opts.PerfAppID == "" {
				// Verified framing-checked bytes go straight to the asset
				// writer: no stage-to-disk, reread, or second validation.
				result.compiler = string(wasmCompilerPrebuilt)
				return finish(data)
			}
			if err := os.WriteFile(tmpPath, data, 0o644); err != nil {
				return fmt.Errorf("stage prebuilt runtime %s: %w", name, err)
			}
			result.compiler = string(wasmCompilerPrebuilt)
		default:
			cmd := exec.Command("go", goWASMBuildArgs(tmpPath, extraTags...)...)
			cmd.Env = append(execEnvWithoutGoFlags(), "GOOS=js", "GOARCH=wasm", "GOWORK=off", "GOFLAGS="+goModuleCommandFlags)
			cmd.Dir = dir
			output, err := runValidatedWASMCompiler(cmd, tmpPath)
			if err != nil {
				return fmt.Errorf("go wasm build failed: %w\n%s", err, output)
			}
			result.compiler = string(wasmCompilerGo)
			if opts.PerfAppID == "" && standardGoWASMOptEnabled() && wasmPostOptEnabled() {
				if optimized, err := optimizer.optimize(tmpPath); err != nil {
					return err
				} else if optimized {
					fmt.Printf("    Applied wasm-opt -Oz (%s, Go)\n", name)
				}
			}
		}

		if opts.PerfAppID != "" {
			result.optimization, result.err = optimizePerfBuildWASM(tmpPath)
			if result.err != nil {
				return result.err
			}
		}
		data, err := os.ReadFile(tmpPath)
		if err != nil {
			return fmt.Errorf("read compiled WASM: %w", err)
		}
		if err := validateWASMFraming(data); err != nil {
			return fmt.Errorf("invalid WASM before hashing: %w", err)
		}
		return finish(data)
	}

	// Keep every capability-linked variant, but respect the caller's existing
	// Go concurrency limit rather than launching five compilers unconditionally.
	buildIslands := !tinyGoFullRuntimeEnabled() && needsWASMIslandsRuntime(islandProgs, backend, aotArtifacts)
	jobs := []struct {
		result       *wasmResult
		name, output string
		tags         []string
	}{
		{&coreResult, "core", "gosx-runtime-core", runtimeVariantBuildTags(runtimewasm.VariantCore)},
		{&engineResult, "engine", "gosx-runtime-engine", runtimeVariantBuildTags(runtimewasm.VariantEngine)},
		{&collabResult, "collab", "gosx-runtime-collab", runtimeVariantBuildTags(runtimewasm.VariantCollab)},
		{&runtimeResult, "full", "gosx-runtime", runtimeVariantBuildTags(runtimewasm.VariantFull)},
	}
	if buildIslands {
		jobs = append(jobs, struct {
			result       *wasmResult
			name, output string
			tags         []string
		}{&islandsResult, "islands", "gosx-runtime-islands", islandOnlyWASMTags(compiler)})
	}
	tasks := make([]func() error, len(jobs))
	for i, job := range jobs {
		tasks[i] = func() error { return buildOneWASM(job.result, compiler, job.name, job.output, job.tags...) }
	}
	for i, err := range runRuntimeBuildTasks(tasks) {
		jobs[i].result.err = err
	}

	// Process runtime result.
	if runtimeResult.err != nil {
		return fmt.Errorf("wasm runtime build with %s: %w", compiler, runtimeResult.err)
	}
	for _, result := range []*wasmResult{&coreResult, &engineResult, &collabResult} {
		if result.err != nil {
			return fmt.Errorf("wasm %s runtime build with %s: %w", result.label, compiler, result.err)
		}
	}
	manifest.Runtime.WASM = runtimeResult.asset
	manifest.Runtime.WASMVariants = publishedRuntimeVariantAssets(
		coreResult.asset,
		engineResult.asset,
		collabResult.asset,
		runtimeResult.asset,
	)
	fmt.Printf("    %s (%d bytes, %dKB gz, built with %s)\n", runtimeResult.asset.File, runtimeResult.asset.Size, runtimeResult.gzipSize/1024, runtimeResult.compiler)
	for _, result := range []*wasmResult{&coreResult, &engineResult, &collabResult} {
		fmt.Printf("    %s (%d bytes, %dKB gz, built with %s, %s)\n", result.asset.File, result.asset.Size, result.gzipSize/1024, result.compiler, result.label)
	}

	// Process islands result
	if buildIslands {
		if islandsResult.err != nil {
			return fmt.Errorf("wasm islands-only runtime build with %s: %w", compiler, islandsResult.err)
		} else {
			manifest.Runtime.WASMIslands = islandsResult.asset
			fmt.Printf("    %s (%d bytes, %dKB gz, built with %s, islands-only)\n", islandsResult.asset.File, islandsResult.asset.Size, islandsResult.gzipSize/1024, islandsResult.compiler)
		}
	}

	if opts.PerfAppID != "" {
		manifest.Runtime.WASMOptimization = make(map[string]buildmanifest.WASMOptimization)
		for _, result := range []*wasmResult{&coreResult, &engineResult, &collabResult, &runtimeResult, &islandsResult} {
			if result.optimization != nil {
				manifest.Runtime.WASMOptimization[result.label] = *result.optimization
			}
		}
	}
	// wasm_exec.js — use TinyGo's version if we built with TinyGo, or the
	// prebuilt runtime's own verified shim if we built with that instead.
	wasmExecFound := false
	if runtimeResult.compiler == string(wasmCompilerTinyGo) {
		asset, err := writeTinyGoWASMExec(tinygoPath, runtimeDir)
		if err != nil {
			return err
		}
		manifest.Runtime.WASMExec = asset
		fmt.Printf("    %s (%d bytes, TinyGo)\n", asset.File, asset.Size)
		wasmExecFound = true
	}
	if !wasmExecFound && runtimeResult.compiler == string(wasmCompilerPrebuilt) {
		asset, err := writePrebuiltWASMExec(prebuiltRuntime, runtimeDir)
		if err != nil {
			return err
		}
		manifest.Runtime.WASMExec = asset
		fmt.Printf("    %s (%d bytes, prebuilt)\n", asset.File, asset.Size)
		wasmExecFound = true
	}
	if !wasmExecFound {
		goroot := getGOROOT()
		for _, tryPath := range []string{
			filepath.Join(goroot, "lib", "wasm", "wasm_exec.js"),
			filepath.Join(goroot, "misc", "wasm", "wasm_exec.js"),
		} {
			if data, err := os.ReadFile(tryPath); err == nil {
				asset, err := writeHashed(runtimeDir, "wasm_exec", ".js", data)
				if err != nil {
					return fmt.Errorf("write wasm_exec.js: %w", err)
				}
				asset = withRuntimeIntegrity(asset, data)
				manifest.Runtime.WASMExec = asset
				fmt.Printf("    %s (%d bytes)\n", asset.File, asset.Size)
				wasmExecFound = true
				break
			}
		}
	}
	if !wasmExecFound {
		return fmt.Errorf("unable to locate wasm_exec.js")
	}

	var standardGoWASMExec []byte
	if len(cfg.Build.GoWASM) > 0 {
		standardGoWASMExec, err = readProjectStandardGoWASMExec(dir)
	} else {
		standardGoWASMExec, err = readStandardGoWASMExec()
	}
	if err != nil {
		return err
	}
	standardGoWASMExec = wrapStandardGoWASMExec(standardGoWASMExec)
	standardGoWASMExecAsset, err := writeHashed(runtimeDir, "standard-go-wasm_exec", ".js", standardGoWASMExec)
	if err != nil {
		return fmt.Errorf("write standard-Go wasm_exec.js: %w", err)
	}
	standardGoWASMExecAsset = withRuntimeIntegrity(standardGoWASMExecAsset, standardGoWASMExec)
	manifest.Runtime.StandardGoWASMExec = standardGoWASMExecAsset
	fmt.Printf("    %s (%d bytes, standard Go)\n", standardGoWASMExecAsset.File, standardGoWASMExecAsset.Size)

	// bootstrap.js, patch.js, and the lazily loaded HLS runtime. Each entry
	// carries a build.runtime.exclude role (cmd/gosx/size.go
	// runtimeExcludableAssetRoles); a blank role marks the core loader chain,
	// which build.runtime.exclude can never drop. This loop never reaches
	// WASM compilation or wasm_exec.js — those stay outside this lane.
	runtimeCache, err := compiledRuntime(gosxRoot)
	if err != nil {
		return fmt.Errorf("compile runtime JavaScript: %w", err)
	}
	manifest.Runtime.BundleLockDigest = runtimeCache.LockDigest
	if err := stageRuntimeScripts(runtimeCache.Root, runtimeDir, &manifest.Runtime); err != nil {
		return fmt.Errorf("stage runtime scripts: %w", err)
	}
	// hls.js and boytacean are pinned in vendor.lock.json, not kept in git.
	// hls.js is fetched unless the video role is excluded; boytacean only when
	// the app imports gameboy. --offline reads the cache and never downloads.
	hlsPath, err := stageBuildVendored(cfg, dir, distDir, opts.Offline)
	if err != nil {
		return err
	}
	for _, js := range cachedRuntimeJSAssetSpecs(hlsPath, runtimeCache.Root, &manifest.Runtime) {
		if cfg.Build.Runtime.excludesRole(js.role) {
			fmt.Printf("    (skipped: %s, excluded by build.runtime.exclude %q)\n", js.name, js.role)
			continue
		}
		data, err := os.ReadFile(js.path)
		if err != nil {
			return fmt.Errorf("read %s: %w", js.path, err)
		}
		data = runtimeJSAssetData(js.name, data)
		asset, err := writeCachedRuntimeAsset(runtimeDir, js.name, js.path, data)
		if err != nil {
			return fmt.Errorf("write %s: %w", js.name, err)
		}
		asset = withRuntimeIntegrity(asset, data)
		*js.dest = asset
		fmt.Printf("    %s (%d bytes)\n", asset.File, asset.Size)
		if cfg.Build.Runtime.sourceMapsEnabled() {
			if mapData, err := os.ReadFile(js.path + ".map"); err == nil {
				if err := os.WriteFile(filepath.Join(runtimeDir, js.name+".js.map"), mapData, 0644); err != nil {
					return fmt.Errorf("write %s source map: %w", js.name, err)
				}
			}
		}
	}

	// Opt-in feature chunks (see runtimeFeatureChunks) are staged like the
	// fixed entries above and recorded under manifest.Runtime.Features so the
	// document contract can publish one flat bootstrapFeature<Name>Path key
	// per chunk.
	for _, chunk := range runtimeFeatureChunks {
		if cfg.Build.Runtime.excludesRole(chunk.role) {
			fmt.Printf("    (skipped: bootstrap-feature-%s, excluded by build.runtime.exclude %q)\n", chunk.name, chunk.role)
			continue
		}
		srcPath := filepath.Join(runtimeCache.Root, "client", "js", "bootstrap-feature-"+chunk.name+".js")
		data, err := os.ReadFile(srcPath)
		if err != nil {
			return fmt.Errorf("read %s: %w", srcPath, err)
		}
		assetName := "bootstrap-feature-" + chunk.name
		data = runtimeJSAssetData(assetName, data)
		asset, err := writeCachedRuntimeAsset(runtimeDir, assetName, srcPath, data)
		if err != nil {
			return fmt.Errorf("write %s: %w", assetName, err)
		}
		asset = withRuntimeIntegrity(asset, data)
		if manifest.Runtime.Features == nil {
			manifest.Runtime.Features = map[string]HashedAsset{}
		}
		manifest.Runtime.Features[chunk.name] = asset
		fmt.Printf("    %s (%d bytes)\n", asset.File, asset.Size)
		if cfg.Build.Runtime.sourceMapsEnabled() {
			if mapData, err := os.ReadFile(srcPath + ".map"); err == nil {
				if err := os.WriteFile(filepath.Join(runtimeDir, assetName+".js.map"), mapData, 0644); err != nil {
					return fmt.Errorf("write %s source map: %w", assetName, err)
				}
			}
		}
	}

	if assetReport, err := writeBuildSceneAssetPlan(dir, distDir); err != nil {
		return fmt.Errorf("scene asset plan: %w", err)
	} else if assetReport != nil {
		manifest.SceneAssets = &buildmanifest.SceneAssetManifest{
			File:                "scene-assets.json",
			Count:               assetReport.Totals.Assets,
			Bytes:               assetReport.Totals.Bytes,
			OptimizationActions: assetReport.Totals.OptimizationActions,
			Variants:            assetReport.Totals.Variants,
		}
		fmt.Printf("    Scene assets: %d files, %d variants, %d optimization actions → %s\n",
			assetReport.Totals.Assets,
			assetReport.Totals.Variants,
			assetReport.Totals.OptimizationActions,
			filepath.Join(distDir, "scene-assets.json"),
		)
	}
	if err := runProjectBuildAssets(dir, distDir, cfg.Build.Assets, os.Stdout); err != nil {
		return fmt.Errorf("scene assets execute: %w", err)
	}

	// Automatic .gsx engine-surface discovery is preview/post-v1 and is not
	// part of the production build contract. Programmatic engine.Config is
	// the v1 engine surface and uses the runtime assets staged above.

	// Build the application binary when the target directory is a runnable app.
	serverBinaryPath := filepath.Join(distDir, "server", "app"+targetExecutableExt())
	serverOptions := cfg.Build.Server
	if cfg.Build.Pages.Compile && !opts.Dev {
		workDir, err := os.MkdirTemp("", "gosx-compiled-pages-")
		if err != nil {
			return fmt.Errorf("create compiled pages directory: %w", err)
		}
		defer os.RemoveAll(workDir)
		if serverOptions.overlay, err = prepareCompiledPages(dir, workDir, cfg.Build.Bundle, os.Stdout); err != nil {
			return fmt.Errorf("compile pages: %w", err)
		}
	}
	builtServer, err := buildServerBinaryWithOptions(dir, serverBinaryPath, serverOptions)
	if err != nil {
		return fmt.Errorf("build server binary: %w", err)
	}
	if err := stageDeploymentBundleWithPolicy(dir, distDir, &manifest, builtServer, serverBinaryPath, cfg.Build.Bundle); err != nil {
		return fmt.Errorf("stage deployment bundle: %w", err)
	}
	if serverOptions.overlay != "" && builtServer {
		root := dir
		if info, err := os.Stat(filepath.Join(distDir, "app")); err == nil && info.IsDir() {
			root = distDir
		}
		verifyCompiledPages(dir, root, serverOptions.overlay, os.Stdout)
	}
	if !opts.Dev {
		if err := writeTextSidecars(filepath.Join(distDir, "public"), cfg.Build.Bundle); err != nil {
			return fmt.Errorf("compress public assets: %w", err)
		}
	}

	// ── Build manifest ──────────────────────────────────────────────────
	//
	// Written after stageDeploymentBundle (not before, as every other tier
	// above): stageDeploymentBundle's own image variant stage populates
	// manifest.Images, and the static prerender subprocess started just
	// below reads build.json at startup to resolve real image variant URLs
	// during GOSX_STATIC_EXPORT (server/image_resolver.go, issue #200) --
	// so build.json must already carry Images by the time that subprocess
	// launches.

	if opts.PerfAppID != "" {
		if err := stagePerfBuildAssets(distDir, &manifest, opts.PerfAppID); err != nil {
			return err
		}
	}
	manifestPath, err := writeBuildManifest(distDir, &manifest)
	if err != nil {
		return err
	}

	staticPages := 0
	if opts.StaticOnly && !builtServer {
		return fmt.Errorf("gosx export requires a runnable app (package main): %s", dir)
	}
	if !opts.Dev && builtServer && (cfg.Build.Prerender.enabled() || opts.StaticOnly) {
		exportManifest, err := prerenderStaticBundle(staticExportOptions{
			StaticOnly:   opts.StaticOnly,
			AppRoot:      distDir,
			OutputDir:    filepath.Join(distDir, "static"),
			BinaryPath:   serverBinaryPath,
			BundlePolicy: cfg.Build.Bundle,
			StageAssets: func(outputDir string, exportManifest exportManifest) error {
				return stageStaticBuildAssets(distDir, &manifest, outputDir, exportManifest)
			},
		})
		if err != nil {
			return fmt.Errorf("prerender static bundle: %w", err)
		}
		manifest.RouteLazyChunks = make(map[string]map[string]string)
		for _, page := range exportManifest.Routes {
			manifest.RouteLazyChunks[page.Path] = page.LazyChunks
		}
		if _, err := writeBuildManifest(distDir, &manifest); err != nil {
			return err
		}
		staticPages = len(exportManifest.Pages)
		if err := writeExportManifest(filepath.Join(distDir, "export.json"), exportManifest); err != nil {
			return err
		}
		if err := checkStaticServerEndpoints(filepath.Join(distDir, "static"), opts.StaticOnly); err != nil {
			return err
		}
		if opts.StaticOnly && opts.ZipPath != "" {
			n, err := writeStaticZip(staticContentDir(filepath.Join(distDir, "static"), exportManifest.BasePath), opts.ZipPath)
			if err != nil {
				return err
			}
			fmt.Printf("  Static archive: %s (%d files)\n", opts.ZipPath, n)
		}
		if !opts.StaticOnly {
			if err := writeEdgeBundle(distDir, exportManifest, builtServer); err != nil {
				return fmt.Errorf("write edge bundle: %w", err)
			}
		}
	}
	if opts.Offline {
		if err := stageOfflineAssetBundleWithPolicy(distDir, cfg.Build.Bundle); err != nil {
			return fmt.Errorf("stage offline asset bundle: %w", err)
		}
	}
	releaseArtifacts := msixReleaseArtifacts{}
	if opts.MSIX || opts.Sign || strings.TrimSpace(opts.AppInstallerURI) != "" {
		artifacts, err := stageMSIXReleaseBundle(dir, distDir, builtServer, serverBinaryPath, opts)
		if err != nil {
			return fmt.Errorf("stage MSIX release bundle: %w", err)
		}
		releaseArtifacts = artifacts
	}

	// ── Summary ─────────────────────────────────────────────────────────

	fmt.Println("\n─────────────────────────────────")
	fmt.Printf("Build complete: %s\n\n", distDir)
	fmt.Printf("  Tier 1 (server):  deploy Go binary, mutable\n")
	if builtServer {
		fmt.Printf("  Server binary: %s\n", serverBinaryPath)
		fmt.Printf("  Launch script: %s\n", filepath.Join(distDir, "run.sh"))
		if !opts.Dev && staticPages > 0 {
			fmt.Printf("  Static export: %s (%d prerendered pages)\n", filepath.Join(distDir, "static"), staticPages)
		}
	} else {
		fmt.Printf("  Server binary: skipped (target is not a main package)\n")
	}
	fmt.Printf("  Tier 2 (runtime): %d assets, immutable CDN\n", countNonEmpty(
		manifest.Runtime.WASM.File,
		manifest.Runtime.WASMIslands.File,
		manifest.Runtime.WASMExec.File,
		manifest.Runtime.StandardGoWASMExec.File,
		manifest.Runtime.Bootstrap.File,
		manifest.Runtime.BootstrapLite.File,
		manifest.Runtime.BootstrapRuntime.File,
		manifest.Runtime.BootstrapFeatureIslands.File,
		manifest.Runtime.BootstrapFeatureEngines.File,
		manifest.Runtime.BootstrapFeatureHubs.File,
		manifest.Runtime.BootstrapFeatureControllers.File,
		manifest.Runtime.BootstrapControllerInput.File,
		manifest.Runtime.BootstrapFeatureTextlayout.File,
		manifest.Runtime.Patch.File,
		manifest.Runtime.VideoHLS.File,
	)+countRuntimeVariantAssets(manifest.Runtime.WASMVariants))
	fmt.Printf("  Tier 3 (islands): %d programs + %d CSS, immutable CDN\n",
		len(manifest.Islands), len(manifest.CSS))
	if len(manifest.Images) > 0 {
		fmt.Printf("  Tier 3 (images): %d sources, %d variants, immutable CDN\n",
			len(manifest.Images), countImageVariantAssets(manifest.Images))
	}
	fmt.Printf("  Manifest: %s\n", manifestPath)
	if releaseArtifacts.Package != "" {
		fmt.Printf("  MSIX: %s\n", releaseArtifacts.Package)
	}
	if releaseArtifacts.AppInstaller != "" {
		fmt.Printf("  AppInstaller: %s\n", releaseArtifacts.AppInstaller)
	}
	if opts.StaticOnly {
		fmt.Println("\nUpload the contents of dist/static (or the zip) to any static host. See docs/static-game.md.")
	} else {
		fmt.Println("\nDeploy strategy:")
		fmt.Println("  • Server binary rolls often (Tier 1)")
		fmt.Println("  • Runtime assets cached forever with content hashes (Tier 2)")
		fmt.Println("  • Island programs cached forever, invalidated by hash (Tier 3)")
		fmt.Println("  • Manifest tells the server which hashed URLs to reference")
		fmt.Println("  • dist/ includes app/, content/, and public/ for file-routed runtime deployment")
		if !opts.Dev && builtServer && cfg.Build.Prerender.enabled() {
			fmt.Println("  • dist/edge/worker.js can serve prerendered HTML at the edge and proxy dynamic requests to origin")
			fmt.Println("  • dist/platform/ contains deployment metadata and cache headers for hosted platforms")
		}

	}

	if err := runBuildHookCommands(dir, "post-build", cfg.Build.Hooks.Post); err != nil {
		return err
	}
	if diagnostics := bundlepolicy.AuditArtifact(distDir, cfg.Build.Bundle); !diagnostics.Empty() {
		return errors.New(diagnostics.Error())
	}

	return nil
}

// runPreBuildHooksAndRefreshIslandDiscovery makes the post-hook filesystem the
// sole source of truth for build artifacts. Hooks are allowed to mutate,
// generate, or delete .gsx files, so the pre-hook validation snapshot must
// never be reused for manifest rows, island programs, or sidecar CSS.
func runPreBuildHooksAndRefreshIslandDiscovery(dir string, commands []string) (*islandDiscoveryResult, error) {
	if err := runBuildHookCommands(dir, "pre-build", commands); err != nil {
		return nil, err
	}
	discovery, err := collectProjectIslandDiscovery(dir)
	if err != nil {
		return discovery, fmt.Errorf("validate island sources after pre-build hook: %w", err)
	}
	return discovery, nil
}

func checkStrictProject(ctx context.Context, dir string) error {
	// Warnings (gosx#249) are collected and printed to stderr regardless of
	// whether the build gate itself passes or fails -- a warning never
	// changes this function's return value; see Options.Warnings' doc
	// comment for why that split exists.
	var warnings []ir.Diagnostic
	err := strictcheck.CheckTreeWithOptions(ctx, dir, strictcheck.Options{
		Env:      execEnvWithoutGoFlags(),
		GOWORK:   "off",
		GOFLAGS:  goModuleCommandFlags,
		Warnings: &warnings,
	})
	printCheckWarnings(os.Stderr, warnings)
	return err
}

func countRuntimeVariantAssets(variants map[string]buildmanifest.RuntimeVariantAsset) int {
	count := 0
	for _, asset := range variants {
		if strings.TrimSpace(asset.File) != "" {
			count++
		}
	}
	return count
}

func countImageVariantAssets(images []buildmanifest.ImageAsset) int {
	count := 0
	for _, asset := range images {
		count += len(asset.Variants)
	}
	return count
}

// gzip_c_len returns the best-compression gzip transfer size.
func gzip_c_len(data []byte) int {
	return int(gzipLength(data))
}

func goWASMBuildArgs(outputPath string, extraTags ...string) []string {
	args := []string{"build", "-trimpath", "-ldflags=-s -w", "-o", outputPath}
	if tags := normalizeBuildTags(extraTags...); len(tags) > 0 {
		args = append(args, "-tags="+strings.Join(tags, " "))
	}
	return append(args, gosxModuleImportPath+"/client/wasm")
}

func runtimeVariantAsset(variant string, asset HashedAsset) buildmanifest.RuntimeVariantAsset {
	return buildmanifest.RuntimeVariantAsset{
		HashedAsset:  asset,
		Variant:      variant,
		FeatureMask:  uint32(runtimewasm.RequiredFeaturesForVariant(runtimewasm.Variant(variant))),
		ManifestHash: runtimewasm.ManifestIdentity(),
	}
}

func publishedRuntimeVariantAssets(core, engine, collab, full HashedAsset) map[string]buildmanifest.RuntimeVariantAsset {
	// GOSX_TINYGO_FULL_RUNTIME predates capability-linked profiles. Preserve
	// its original meaning for callers that use it as a compatibility escape
	// hatch: the manifest may only advertise the full runtime, so route-level
	// selection cannot silently choose a slim artifact.
	if tinyGoFullRuntimeEnabled() {
		return map[string]buildmanifest.RuntimeVariantAsset{
			string(runtimewasm.VariantFull): runtimeVariantAsset(string(runtimewasm.VariantFull), full),
		}
	}
	return map[string]buildmanifest.RuntimeVariantAsset{
		string(runtimewasm.VariantCore):   runtimeVariantAsset(string(runtimewasm.VariantCore), core),
		string(runtimewasm.VariantEngine): runtimeVariantAsset(string(runtimewasm.VariantEngine), engine),
		string(runtimewasm.VariantCollab): runtimeVariantAsset(string(runtimewasm.VariantCollab), collab),
		string(runtimewasm.VariantFull):   runtimeVariantAsset(string(runtimewasm.VariantFull), full),
	}
}

// runtimeVariantBuildTags makes each advertised profile select the same source
// family under TinyGo and standard Go. Core and engine deliberately use the
// slim implementations for collaboration, highlighting, and text layout;
// collab and full retain the corresponding full implementations.
func runtimeVariantBuildTags(variant runtimewasm.Variant) []string {
	switch variant {
	case runtimewasm.VariantCore:
		return []string{"gosx_tiny_runtime", "gosx_runtime_core"}
	case runtimewasm.VariantEngine:
		return []string{"gosx_tiny_runtime", "gosx_runtime_engine"}
	case runtimewasm.VariantCollab:
		return []string{"gosx_runtime_collab"}
	case runtimewasm.VariantFull:
		return []string{"gosx_runtime_full"}
	default:
		return nil
	}
}

// needsWASMIslandsRuntime returns true when TinyGo's islands-only WASM VM
// runtime is needed by at least one discovered island. When backend is "aot",
// or under "auto" when every island has a linked AOT artifact, the unused WASM
// island binary is skipped.
func needsWASMIslandsRuntime(programs []*IslandProgramSource, backend string, aotArtifacts map[*IslandProgramSource]aot.Artifact) bool {
	if len(programs) == 0 {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(backend)) {
	case "aot":
		return false
	case "vm", "wasm":
		return true
	}
	for _, prog := range programs {
		if prog == nil {
			continue
		}
		if _, ok := aotArtifacts[prog]; !ok {
			return true
		}
	}
	return false
}

func islandOnlyWASMTags(compiler wasmCompiler) []string {
	if compiler == wasmCompilerTinyGo {
		return []string{"gosx_tiny_islands_only"}
	}
	return []string{"gosx_tiny_runtime", "gosx_tiny_islands_only"}
}

func normalizeBuildTags(tags ...string) []string {
	normalized := make([]string, 0, len(tags))
	seen := map[string]struct{}{}
	for _, tagList := range tags {
		for _, tag := range strings.Fields(tagList) {
			if _, ok := seen[tag]; ok {
				continue
			}
			seen[tag] = struct{}{}
			normalized = append(normalized, tag)
		}
	}
	return normalized
}

func standardGoWASMOptEnabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("GOSX_GO_WASM_OPT"))) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

// wasmPostOptEnabled controls optional Binaryen post-link optimization for
// standard production WASM builds. TinyGo and Go still compile production
// modules when post-optimization is disabled.
func wasmPostOptEnabled() bool {
	return !strings.EqualFold(strings.TrimSpace(os.Getenv("GOSX_WASM_POSTOPT")), "off")
}

type optionalWASMOptimizer struct {
	tool        string
	diagnostics io.Writer
	missing     sync.Once
	mu          sync.Mutex
}

func newOptionalWASMOptimizer(diagnostics io.Writer) *optionalWASMOptimizer {
	return &optionalWASMOptimizer{tool: resolveWASMOpt(exec.LookPath, tinygoEnvRoot), diagnostics: diagnostics}
}

// resolveWASMOpt finds the optimizer: wasm-opt on PATH first, then the copy
// that TinyGo bundles (<TINYGOROOT>/bin/wasm-opt, or ../lib/tinygo/bin beside
// the tinygo binary). It returns "" when neither exists.
func resolveWASMOpt(lookPath func(string) (string, error), tinygoRoot func(tinygo string) string) string {
	if tool, err := lookPath("wasm-opt"); err == nil {
		return tool
	}
	tinygo, err := lookPath("tinygo")
	if err != nil {
		return ""
	}
	var candidates []string
	if root := tinygoRoot(tinygo); root != "" {
		candidates = append(candidates, filepath.Join(root, "bin", "wasm-opt"))
	}
	if real, err := filepath.EvalSymlinks(tinygo); err == nil {
		tinygo = real
	}
	candidates = append(candidates, filepath.Join(filepath.Dir(tinygo), "..", "lib", "tinygo", "bin", "wasm-opt"))
	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && info.Mode().IsRegular() && info.Mode()&0111 != 0 {
			return c
		}
	}
	return ""
}

func tinygoEnvRoot(tinygo string) string {
	out, err := exec.Command(tinygo, "env", "TINYGOROOT").Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func optimizeWASMWithWasmOptDiagnostics(path string, diagnostics io.Writer) (bool, error) {
	return newOptionalWASMOptimizer(diagnostics).optimize(path)
}

// Each build shares an optimizer. Missing-tool warnings appear once, and each
// complete warning (including subprocess output) is emitted with one write.
func (optimizer *optionalWASMOptimizer) warn(message string) {
	optimizer.mu.Lock()
	defer optimizer.mu.Unlock()
	_, _ = io.WriteString(optimizer.diagnostics, message)
}

func (optimizer *optionalWASMOptimizer) optimize(path string) (bool, error) {
	if err := validateWASMFile(path); err != nil {
		return false, fmt.Errorf("invalid optimizer input %s: %w", path, err)
	}
	if optimizer.tool == "" {
		optimizer.missing.Do(func() {
			optimizer.warn(fmt.Sprintf("warning: optional wasm-opt optimization skipped for this build (%s): wasm-opt is not available on PATH (TinyGo's bundled copy was not found either); keeping compiled WASM (the runtime ships larger). Install Binaryen to shrink it: apt install binaryen, brew install binaryen, or https://github.com/WebAssembly/binaryen/releases. Match your CI toolchain for comparable production sizes.\n", filepath.Base(path)))
		})
		return false, nil
	}
	optTmp := path + ".opt"
	defer os.Remove(optTmp)
	if err := os.Remove(optTmp); err != nil && !os.IsNotExist(err) {
		return false, fmt.Errorf("clear owned optimizer output: %w", err)
	}
	optCmd := exec.Command(optimizer.tool, "-Oz", "--enable-bulk-memory", "--enable-nontrapping-float-to-int", "--enable-sign-ext", "--strip-debug", "--strip-producers", path, "-o", optTmp)
	output, err := optCmd.CombinedOutput()
	if err != nil {
		message := fmt.Sprintf("warning: optional wasm-opt optimization skipped for %s: %s failed: %v; keeping compiled WASM. Check this optimizer's version against your CI toolchain.\n", filepath.Base(path), optimizer.tool, err)
		if detail := strings.TrimSpace(string(output)); detail != "" {
			message += detail + "\n"
		}
		optimizer.warn(message)
		return false, nil
	}
	if err := validateWASMFile(optTmp); err != nil {
		message := fmt.Sprintf("warning: optional wasm-opt optimization skipped for %s: invalid optimizer output: %v; keeping compiled WASM.\n", filepath.Base(path), err)
		if detail := strings.TrimSpace(string(output)); detail != "" {
			message += detail + "\n"
		}
		optimizer.warn(message)
		return false, nil
	}
	if err := os.Rename(optTmp, path); err != nil {
		return false, fmt.Errorf("rename optimized wasm: %w", err)
	}
	return true, nil
}

// optimizeWASMUsing runs one pinned wasm-opt binary. Perf builds record that
// tool and require it to succeed; a failure warns on stderr and returns false.
func optimizeWASMUsing(path, tool string) (bool, error) {
	return (&optionalWASMOptimizer{tool: tool, diagnostics: os.Stderr}).optimize(path)
}

func countNonEmpty(strs ...string) int {
	n := 0
	for _, s := range strs {
		if s != "" {
			n++
		}
	}
	return n
}

func evaluateProjectSceneBudget(projectDir, budgetPath string, strict bool) ([]sceneinspect.BudgetResult, bool, error) {
	budget, err := readSceneBudgetFile(budgetPath)
	if err != nil {
		return nil, false, err
	}
	files, err := collectSceneJSONFiles([]string{projectDir})
	if err != nil {
		if errors.Is(err, errNoSceneJSONFiles) {
			return nil, false, nil
		}
		return nil, false, err
	}
	results := []sceneinspect.BudgetResult{}
	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			return nil, true, err
		}
		report, err := sceneinspect.InspectJSON(file, data, sceneinspect.Options{Strict: strict})
		if err != nil {
			return nil, true, err
		}
		if !report.Validation.Valid {
			return nil, true, fmt.Errorf("scene validation failed for %s", file)
		}
		results = append(results, sceneinspect.EvaluateBudget(report, budget, strict)...)
	}
	return results, true, nil
}

func printBuildSceneBudgetSummary(results []sceneinspect.BudgetResult) {
	counts := map[sceneinspect.BudgetStatus]int{}
	for _, result := range results {
		counts[result.Status]++
	}
	fmt.Printf("  Scene budget: %d checks", len(results))
	for _, status := range []sceneinspect.BudgetStatus{sceneinspect.BudgetPass, sceneinspect.BudgetWarn, sceneinspect.BudgetFail, sceneinspect.BudgetUnknown} {
		if counts[status] > 0 {
			fmt.Printf(", %s=%d", status, counts[status])
		}
	}
	fmt.Println()
	for _, result := range results {
		if result.Status == sceneinspect.BudgetPass {
			continue
		}
		fmt.Printf("    %s: %s", result.Category, result.Status)
		if result.Limit > 0 {
			fmt.Printf(" actual=%.0f limit=%.0f", result.Actual, result.Limit)
		}
		if result.Message != "" {
			fmt.Printf(" (%s)", result.Message)
		}
		fmt.Println()
	}
}

func cssAssetBaseName(relPath string) string {
	relPath = filepath.ToSlash(strings.TrimSpace(relPath))
	relPath = strings.TrimSuffix(relPath, filepath.Ext(relPath))
	if relPath == "" {
		return "style"
	}
	replacer := strings.NewReplacer("/", "_", "\\", "_", " ", "_", ".", "_", "-", "_")
	name := replacer.Replace(relPath)
	name = strings.Trim(name, "_")
	if name == "" {
		return "style"
	}
	return name
}

func getGOROOT() string {
	if gr := os.Getenv("GOROOT"); gr != "" {
		return gr
	}
	out, err := exec.Command("go", "env", "GOROOT").Output()
	if err != nil {
		return "/usr/local/go"
	}
	return strings.TrimSpace(string(out))
}

func buildServerBinaryIfPresent(dir, outputPath string) (bool, error) {
	return buildServerBinaryWithOptions(dir, outputPath, projectBuildServer{})
}

// goServerBuildEnv opts into a workspace only when the exporter explicitly supplies one.
func goServerBuildEnv() []string {
	workspace, ok := os.LookupEnv("GOSX_GO_SERVER_WORKSPACE")
	goFlags := goModuleCommandFlags
	goWork := "off"
	if ok && filepath.IsAbs(workspace) {
		goWork = workspace
		goFlags = "-mod=readonly"
	}
	return append(execEnvWithoutGoFlags(), "GOFLAGS="+goFlags, "GOWORK="+goWork)
}

func buildServerBinaryWithOptions(dir, outputPath string, options projectBuildServer) (bool, error) {
	cmd := exec.Command("go", "list", "-f", "{{.Name}}", ".")
	cmd.Dir = dir
	cmd.Env = goServerBuildEnv()
	out, err := cmd.Output()
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			return false, nil
		}
		return false, err
	}
	if strings.TrimSpace(string(out)) != "main" {
		return false, nil
	}
	if err := os.MkdirAll(filepath.Dir(outputPath), 0755); err != nil {
		return false, err
	}

	buildCmd := exec.Command("go", goServerBuildArgsWithOptions(outputPath, options)...)
	buildCmd.Dir = dir
	buildCmd.Env = goServerBuildEnv()
	buildCmd.Stderr = os.Stderr
	if err := buildCmd.Run(); err != nil {
		return false, err
	}
	return true, nil
}

func goServerBuildArgs(outputPath string) []string {
	return goServerBuildArgsWithOptions(outputPath, projectBuildServer{})
}

// excludedFromBundle reports whether build.bundle.exclude names path.
func excludedFromBundle(dir, path string, exclude []string) bool {
	if len(exclude) == 0 {
		return false
	}
	if canonical, err := canonicalExistingDir(dir); err == nil && !isPathWithin(path, dir) {
		dir = canonical
	}
	relative, err := filepath.Rel(dir, path)
	return err == nil && bundlepolicy.IsExcluded(filepath.ToSlash(relative), exclude)
}

// withoutExcluded drops the islands and sources of excluded folders.
func withoutExcluded(dir string, exclude []string, programs []*IslandProgramSource, files []string) ([]*IslandProgramSource, []string) {
	var keptPrograms []*IslandProgramSource
	for _, program := range programs {
		if !excludedFromBundle(dir, program.SourceFile, exclude) {
			keptPrograms = append(keptPrograms, program)
		}
	}
	var keptFiles []string
	for _, file := range files {
		if !excludedFromBundle(dir, file, exclude) {
			keptFiles = append(keptFiles, file)
		}
	}
	return keptPrograms, keptFiles
}

func goServerBuildArgsWithOptions(outputPath string, options projectBuildServer) []string {
	args := []string{"build", "-trimpath"}
	if options.Strip {
		args = append(args, "-ldflags=-s -w")
	}
	if options.overlay != "" {
		args = append(args, "-overlay="+options.overlay)
	}
	return append(args, "-o", outputPath, ".")
}

func stageDeploymentBundleWithPolicy(projectDir, distDir string, manifest *BuildManifest, builtServer bool, serverBinaryPath string, policy bundlepolicy.Config) error {
	for _, root := range []string{"app", "public"} {
		if err := os.RemoveAll(filepath.Join(distDir, root)); err != nil {
			return fmt.Errorf("clean staged %s: %w", root, err)
		}
	}
	if err := bundlepolicy.CopyTree(filepath.Join(projectDir, "app"), filepath.Join(distDir, "app"), bundlepolicy.RootApp, policy); err != nil {
		return err
	}
	// Content collections are runtime inputs for server-rendered and
	// prerendered documentation routes. Keep the conventional project-level
	// content tree beside app/ in the deployment root so ResolveAppRoot and
	// content.Load observe the same layout in development and production.
	contentDistDir := filepath.Join(distDir, "content")
	if err := os.RemoveAll(contentDistDir); err != nil {
		return fmt.Errorf("clean staged content: %w", err)
	}
	if err := bundlepolicy.CopyTree(filepath.Join(projectDir, "content"), contentDistDir, bundlepolicy.RootContent, policy); err != nil {
		return err
	}
	if err := bundlepolicy.CopyTree(filepath.Join(projectDir, "public"), filepath.Join(distDir, "public"), bundlepolicy.RootPublic, policy); err != nil {
		return err
	}

	if manifest != nil {
		assets, err := stagePublicStylesheets(filepath.Join(distDir, "public"))
		if err != nil {
			return fmt.Errorf("stage public stylesheets: %w", err)
		}
		manifest.PublicAssets = assets
	}

	// ── Tier 3: Image variants (content-hashed) ──────────────────────────
	//
	// Beside the public copy just above: probe every raster image gosx
	// build just copied into dist/public, resize it down the
	// AutoImageWidths ladder capped at its own intrinsic width, and encode
	// each rung to WebP (plus its native format) via imagepipe. Those
	// hashed outputs are what a static export serves in place of the old
	// passthrough at server/image_resolver.go (issue #200).
	imageAssets, err := stageImageVariantsFromPublicDir(filepath.Join(distDir, "public"), distDir)
	if err != nil {
		return fmt.Errorf("stage image variants: %w", err)
	}
	if manifest != nil {
		manifest.Images = imageAssets
	}

	if err := writeBundlePolicySidecar(distDir, policy); err != nil {
		return err
	}

	if err := writeBuildReadme(filepath.Join(distDir, "README.md"), builtServer); err != nil {
		return err
	}
	if builtServer {
		if err := writeRunScript(filepath.Join(distDir, "run.sh"), serverBinaryPath); err != nil {
			return err
		}
	}
	return nil
}

func stageStaticBuildAssets(distDir string, manifest *BuildManifest, outputDir string, exportManifest exportManifest) error {
	if manifest == nil {
		return nil
	}
	return stageManifestCompatibilityRuntime(distDir, manifest, outputDir, exportManifest.AssetRefs)
}

func stageManifestCompatibilityRuntime(distDir string, manifest *BuildManifest, outputDir string, refs []string) error {
	refs, err := stageSceneChunkIndex(manifest, outputDir, refs)
	if err != nil {
		return err
	}
	for _, ref := range refs {
		src, ok := manifestRuntimeRefSourcePath(distDir, manifest, ref)
		if !ok {
			continue
		}
		dst, ok := exportRuntimeOutputPath(outputDir, ref)
		if !ok {
			continue
		}
		if err := copyFile(dst, src); err != nil {
			return err
		}
		if err := copyCompressedSidecars(dst, src); err != nil {
			return err
		}
	}
	return nil
}

func runtimeJSAssetData(name string, data []byte) []byte {
	if name != "hls.min" {
		return data
	}
	return stripSourceMappingURLTrailer(data, "hls.min.js.map")
}

func readStandardGoWASMExec() ([]byte, error) {
	return readGoWASMExec(getGOROOT())
}

func readGoWASMExec(goroot string) ([]byte, error) {
	for _, candidate := range []string{
		filepath.Join(goroot, "lib", "wasm", "wasm_exec.js"),
		filepath.Join(goroot, "misc", "wasm", "wasm_exec.js"),
	} {
		data, err := os.ReadFile(candidate)
		if err == nil {
			return data, nil
		}
	}
	return nil, fmt.Errorf("unable to locate standard-Go wasm_exec.js under %s", goroot)
}

// wrapStandardGoWASMExec isolates the standard toolchain's global Go
// constructor from the TinyGo/shared-runtime shim. The wrapper captures the
// constructor under a stable GoSX-owned name and restores the prior global in
// a finally block, including when the toolchain script throws.
func wrapStandardGoWASMExec(source []byte) []byte {
	const prefix = `(function(global){
"use strict";
var hadGo = Object.prototype.hasOwnProperty.call(global, "Go");
var previousGo = global.Go;
var standardGo;
try {
`
	const suffix = `
standardGo = global.Go;
} finally {
if (hadGo) global.Go = previousGo; else delete global.Go;
}
if (typeof standardGo !== "function") throw new Error("standard-Go wasm_exec.js did not publish Go");
Object.defineProperty(global, "__gosx_standard_go_wasm_ctor", {value: standardGo, writable: false, configurable: true});
})(globalThis);
`
	out := make([]byte, 0, len(prefix)+len(source)+len(suffix))
	out = append(out, prefix...)
	out = append(out, source...)
	out = append(out, suffix...)
	return out
}

func stripSourceMappingURLTrailer(data []byte, mapName string) []byte {
	if len(data) == 0 || strings.TrimSpace(mapName) == "" {
		return data
	}
	trailer := []byte("//# sourceMappingURL=" + strings.TrimSpace(mapName))
	trimmed := bytes.TrimRight(data, " \t\r\n")
	if !bytes.HasSuffix(trimmed, trailer) {
		return data
	}
	trimmed = bytes.TrimRight(bytes.TrimSuffix(trimmed, trailer), " \t\r\n")
	out := make([]byte, 0, len(trimmed)+1)
	out = append(out, trimmed...)
	out = append(out, '\n')
	return out
}

func copyCompressedSidecars(dst, src string) error {
	for _, ext := range []string{".gz", ".br"} {
		if isFile(src + ext) {
			if err := copyFile(dst+ext, src+ext); err != nil {
				return err
			}
		}
	}
	return nil
}

func manifestRuntimeRefSourcePath(distDir string, manifest *BuildManifest, ref string) (string, bool) {
	ref = path.Clean("/" + strings.TrimLeft(strings.TrimSpace(ref), "/"))
	// Prerender fetches the embedded navigation asset from the app binary;
	// it has no source file in the manifest runtime directory.
	if _, ok := runtimehost.LookupRuntimeAsset(ref); ok {
		return "", false
	}
	if rel, ok := strings.CutPrefix(ref, "/gosx/assets/"); ok && rel != "" {
		return filepath.Join(distDir, "assets", filepath.FromSlash(rel)), true
	}
	if manifest == nil {
		return "", false
	}
	runtimeDir := filepath.Join(distDir, "assets", "runtime")
	if name, ok := buildmanifest.FeatureChunkName(strings.TrimPrefix(ref, "/gosx/")); ok && strings.HasPrefix(ref, "/gosx/") {
		if asset, found := manifest.Runtime.Features[name]; found {
			return manifestRuntimeFilePath(runtimeDir, asset.File)
		}
	}
	switch ref {
	case "/gosx/runtime.wasm":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.WASM.File)
	case "/gosx/runtime-islands.wasm":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.WASMIslands.File)
	case "/gosx/runtime-core.wasm":
		return manifestRuntimeVariantFilePath(runtimeDir, manifest, "core")
	case "/gosx/runtime-engine.wasm":
		return manifestRuntimeVariantFilePath(runtimeDir, manifest, "engine")
	case "/gosx/runtime-collab.wasm":
		return manifestRuntimeVariantFilePath(runtimeDir, manifest, "collab")
	case "/gosx/wasm_exec.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.WASMExec.File)
	case "/gosx/standard-go-wasm_exec.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.StandardGoWASMExec.File)
	case "/gosx/bootstrap.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.Bootstrap.File)
	case "/gosx/bootstrap-lite.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapLite.File)
	case "/gosx/bootstrap-runtime.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapRuntime.File)
	case "/gosx/bootstrap-feature-islands.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureIslands.File)
	case "/gosx/bootstrap-feature-engines.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureEngines.File)
	case "/gosx/bootstrap-feature-hubs.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureHubs.File)
	case "/gosx/bootstrap-feature-controllers.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureControllers.File)
	case "/gosx/bootstrap-controller-input.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapControllerInput.File)
	case "/gosx/bootstrap-feature-textlayout.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureTextlayout.File)
	case "/gosx/bootstrap-feature-scene3d.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3D.File)
	case "/gosx/bootstrap-feature-scene3d-command.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DCommand.File)
	case "/gosx/bootstrap-feature-scene3d-experience.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DExperience.File)
	case "/gosx/bootstrap-feature-scene3d-hydrate.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DHydrate.File)
	case "/gosx/bootstrap-feature-scene3d-webgpu.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DWebGPU.File)
	case "/gosx/bootstrap-feature-scene3d-webgl.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DWebGL.File)
	case "/gosx/bootstrap-feature-scene3d-gltf.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DGLTF.File)
	case "/gosx/bootstrap-feature-scene3d-animation.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DAnimation.File)
	case "/gosx/bootstrap-feature-scene3d-compute.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DCompute.File)
	case "/gosx/bootstrap-feature-scene3d-walk.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DWalk.File)
	case "/gosx/bootstrap-feature-scene3d-model-preparation.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DModelPreparation.File)
	case "/gosx/bootstrap-feature-scene3d-hierarchy.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DHierarchy.File)
	case "/gosx/bootstrap-feature-scene3d-selena-lighting.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DSelenaLighting.File)
	case "/gosx/bootstrap-feature-scene3d-data-texture.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DDataTexture.File)
	case "/gosx/bootstrap-feature-scene3d-warmup.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DWarmup.File)
	case "/gosx/bootstrap-feature-scene3d-text-atlas.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DTextAtlas.File)
	case "/gosx/bootstrap-feature-scene3d-particle-burst.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DParticleBurst.File)
	case "/gosx/bootstrap-feature-scene3d-depthfx.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DDepthFX.File)
	case "/gosx/bootstrap-feature-scene3d-postfx-webgpu.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DPostFXWebGPU.File)
	case "/gosx/bootstrap-feature-scene3d-postfx-webgl.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DPostFXWebGL.File)
	case "/gosx/bootstrap-feature-scene3d-zoom.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DZoom.File)
	case "/gosx/bootstrap-feature-scene3d-timeline.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DTimeline.File)
	case "/gosx/bootstrap-feature-scene3d-vessel.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DVessel.File)
	case "/gosx/bootstrap-feature-scene3d-ocean-query.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DOceanQuery.File)
	case "/gosx/bootstrap-feature-scene3d-ocean-fft.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DOceanFFT.File)
	case "/gosx/bootstrap-feature-scene3d-decompress.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DDecompress.File)
	case "/gosx/bootstrap-feature-scene3d-instance-stream.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.BootstrapFeatureScene3DInstanceStream.File)
	case "/gosx/patch.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.Patch.File)
	case "/gosx/hls.min.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.VideoHLS.File)
	case "/gosx/stripe-bridge.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.StripeBridge.File)
	case "/gosx/relay.js":
		return manifestRuntimeFilePath(runtimeDir, manifest.Runtime.Relay.File)
	}
	if rel, ok := strings.CutPrefix(ref, "/gosx/islands/"); ok && rel != "" {
		name := filepath.Base(rel)
		for _, asset := range manifest.Islands {
			ext := ".gxi"
			if asset.Format == "json" {
				ext = ".json"
			} else if asset.Format == "aot" {
				ext = ".wasm"
			}
			if asset.Name+ext == name {
				return filepath.Join(distDir, "assets", "islands", asset.File), true
			}
		}
	}
	if rel, ok := strings.CutPrefix(ref, "/gosx/css/"); ok && rel != "" {
		name := filepath.Base(rel)
		for _, asset := range manifest.CSS {
			if cssCompatFilename(asset) == name {
				return filepath.Join(distDir, "assets", "css", asset.File), true
			}
		}
	}
	return "", false
}

func manifestRuntimeFilePath(runtimeDir, file string) (string, bool) {
	if strings.TrimSpace(file) == "" {
		return "", false
	}
	return filepath.Join(runtimeDir, file), true
}

func manifestRuntimeVariantFilePath(runtimeDir string, manifest *BuildManifest, variant string) (string, bool) {
	if manifest == nil {
		return "", false
	}
	asset, ok := manifest.Runtime.WASMVariants[strings.TrimSpace(variant)]
	if !ok {
		return "", false
	}
	return manifestRuntimeFilePath(runtimeDir, asset.File)
}

func cssCompatFilename(asset CSSAsset) string {
	if source := strings.TrimSpace(asset.Source); source != "" {
		return filepath.Base(source)
	}
	name := strings.TrimSpace(asset.Component)
	if name == "" {
		return ""
	}
	return name + ".css"
}

func copyDirIfPresent(src, dst string) error {
	info, err := os.Stat(src)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	if !info.IsDir() {
		return nil
	}
	return filepath.Walk(src, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, rel)
		if info.IsDir() {
			return os.MkdirAll(target, 0755)
		}
		// Go test files are never runtime inputs; shipping them in a bundle
		// makes `go test ./...` descend into dist/ and fail on repo-relative
		// fixture paths.
		if strings.HasSuffix(info.Name(), "_test.go") {
			return nil
		}
		return copyFile(target, path)
	})
}

func copyFileIfPresent(src, dst string) error {
	info, err := os.Stat(src)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	if info.IsDir() {
		return nil
	}
	return copyFile(dst, src)
}

func writeRunScript(path string, serverBinaryPath string) error {
	relBinary, err := filepath.Rel(filepath.Dir(path), serverBinaryPath)
	if err != nil {
		return err
	}
	script := `#!/usr/bin/env sh
set -eu

DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
export GOSX_APP_ROOT="${GOSX_APP_ROOT:-$DIR}"
export GOSX_ENV="${GOSX_ENV-production}"
exec "$DIR/` + filepath.ToSlash(relBinary) + `" "$@"
`
	if err := os.WriteFile(path, []byte(script), 0755); err != nil {
		return err
	}
	return nil
}

func writeBuildReadme(path string, builtServer bool) error {
	lines := []string{
		"# GoSX Build Output",
		"",
		"This directory is a deployable GoSX bundle.",
		"",
		"Contents:",
		"- `assets/` contains immutable hashed runtime, island, and CSS assets.",
		"- `app/` contains runtime file-routed page sources used by `route.AddDir(...)`.",
		"- `content/` contains collection documents loaded by server-rendered and prerendered routes.",
		"- `public/` contains root-served static assets when present.",
		"- `build.json` maps hashed asset names for runtime/island loading.",
		"- When prerendering is enabled, `edge/worker.js` serves static routes and proxies misses/actions to origin.",
		"- When prerendering is enabled, `platform/` contains metadata for hosted/static-edge setups.",
	}
	if builtServer {
		lines = append(lines,
			"- `server/app` is the compiled Go server binary.",
			"- `run.sh` defaults `GOSX_ENV` to `production` and points `GOSX_APP_ROOT` at this directory; caller overrides are preserved.",
			"",
			"Validate this bundle before uploading it:",
			"```sh",
			"gosx deploy check .",
			"```",
			"This checks artifact integrity only. Supply runtime secrets through the host environment and verify destination health before routing traffic.",
			"",
			"Run locally:",
			"```sh",
			"./run.sh",
			"```",
			"",
			"Direct binary run:",
			"```sh",
			"GOSX_ENV=production GOSX_APP_ROOT=$(pwd) ./server/app",
			"```",
		)
	}
	lines = append(lines,
		"",
		"Deployment notes:",
		"- Keep `assets/` on immutable caching because filenames are content-hashed.",
		"- Roll the server binary independently from hashed assets.",
		"- Provide runtime env vars externally; root .env.example files are never copied into a bundle.",
	)
	return os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0644)
}
func stageDeploymentBundle(projectDir, distDir string, manifest *BuildManifest, builtServer bool, serverBinaryPath string) error {
	return stageDeploymentBundleWithPolicy(projectDir, distDir, manifest, builtServer, serverBinaryPath, bundlepolicy.Config{})
}
