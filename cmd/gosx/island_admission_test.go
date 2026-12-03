package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/buildmanifest"
	"m31labs.dev/gosx/internal/islandartifact"
	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/island/aot"
)

func TestBuildIslandAdmissionOptIn(t *testing.T) {
	calls := 0
	check := func(*ir.Program, int) (aot.Unit, error) { calls++; return aot.Unit{}, nil }
	programs := []*IslandProgramSource{{Candidate: &ir.Program{}, ComponentIndex: 0}}
	for _, backend := range []string{"vm", "wasm"} {
		if err := admitBuildIslands(programs, backend, check); err != nil {
			t.Fatal(err)
		}
	}
	if calls != 0 {
		t.Fatal("explicit vm/wasm backend invoked admission")
	}
	if err := admitBuildIslands(programs, "", check); err != nil {
		t.Fatal(err)
	}
	if calls != 1 {
		t.Fatal("default empty backend did not invoke auto admission")
	}
	if err := admitBuildIslands(programs, "auto", check); err != nil {
		t.Fatal(err)
	}
	if calls != 2 {
		t.Fatal("auto build did not invoke admission")
	}
	if err := admitBuildIslands(programs, "aot", check); err != nil {
		t.Fatal(err)
	}
	if calls != 3 {
		t.Fatal("aot build did not invoke admission")
	}
	if err := admitBuildIslands(programs, "unknown", check); err == nil {
		t.Fatal("unknown backend accepted")
	}
	var defaultCfg projectBuildIslands
	if got := defaultCfg.resolvedBackend(); got != "auto" {
		t.Fatalf("resolvedBackend() default = %q, want auto", got)
	}
	if !needsWASMIslandsRuntime(programs, "vm", map[*IslandProgramSource]aot.Artifact{}) {
		t.Fatal("vm backend should require WASM islands runtime")
	}
	if !needsWASMIslandsRuntime(programs, "wasm", map[*IslandProgramSource]aot.Artifact{}) {
		t.Fatal("wasm backend should require WASM islands runtime")
	}
	if needsWASMIslandsRuntime(programs, "auto", map[*IslandProgramSource]aot.Artifact{programs[0]: {}}) {
		t.Fatal("auto backend with all islands AOT should skip WASM islands runtime")
	}
	if !needsWASMIslandsRuntime(programs, "auto", map[*IslandProgramSource]aot.Artifact{}) {
		t.Fatal("auto backend with fallback island should require WASM islands runtime")
	}
	if needsWASMIslandsRuntime(nil, "auto", nil) {
		t.Fatal("empty program list should skip WASM islands runtime")
	}
	if needsWASMIslandsRuntime(programs, "aot", nil) {
		t.Fatal("aot backend should skip WASM islands runtime")
	}
}

func TestInitStarterIslandAdmission(t *testing.T) {
	files, err := scaffoldFilesForTemplate("example.test/starter", initTemplateApp)
	if err != nil {
		t.Fatal(err)
	}
	islands := 0
	for _, file := range files {
		if !strings.HasSuffix(file.Path, ".gsx") {
			continue
		}
		p, err := gosx.Compile([]byte(file.Contents))
		if err != nil {
			t.Fatal(err)
		}
		p.Dir, p.PackagePath = t.TempDir(), "example.test/starter/app"
		for i, component := range p.Components {
			if component.IsIsland {
				islands++
				if _, err := ir.LowerIslandAOT(p, i); err != nil {
					t.Fatal(err)
				}
			}
		}
	}
	t.Logf("starter island count: %d", islands)
}

func TestDocsIslandAdmission(t *testing.T) {
	for _, directory := range []string{"islands", "signals"} {
		t.Run(directory, func(t *testing.T) {
			filename := filepath.Join("..", "..", "examples", "gosx-docs", "app", "docs", directory, "page.gsx")
			source, err := os.ReadFile(filename)
			if err != nil {
				t.Fatal(err)
			}
			p, err := gosx.Compile(source)
			if err != nil {
				t.Fatal(err)
			}
			p.Dir, p.PackagePath = filepath.Dir(filename), "example.test/docs/"+directory
			islands := 0
			for i, component := range p.Components {
				if component.IsIsland {
					islands++
					if _, err := ir.LowerIslandAOT(p, i); err != nil {
						t.Fatal(err)
					}
				}
			}
			if islands != 1 {
				t.Fatalf("want one docs island, got %d", islands)
			}
		})
	}
}

func TestBuildIslandBackendConfig(t *testing.T) {
	dir := t.TempDir()
	for _, backend := range []string{"vm", "wasm", "auto", "aot", "unknown"} {
		if err := os.WriteFile(filepath.Join(dir, "gosx.config.json"), []byte(`{"build":{"islands":{"backend":"`+backend+`"}}}`), 0600); err != nil {
			t.Fatal(err)
		}
		cfg, err := loadProjectConfig(dir)
		if backend == "unknown" {
			if err == nil {
				t.Fatal("unknown backend accepted")
			}
			continue
		}
		if err != nil || cfg.Build.Islands.Backend != backend {
			t.Fatal(cfg, err)
		}
	}
}

func TestAutoBackendEmitsCompactAOTWASMAndBrotliWithVMFallback(t *testing.T) {
	const counterGSX = `package app

import "m31labs.dev/gosx/signal"

type CounterProps struct {
	Initial int
}

//gosx:island
component Counter(props: CounterProps) {
	count := signal.New(props.Initial)
	increment := func() { count.Set(count.Get() + 1) }
	return <button type="button" onClick={increment}>Count: {count.Get()}</button>
}
`
	counterAST, err := gosx.Compile([]byte(counterGSX))
	if err != nil {
		t.Fatal(err)
	}
	counterDir := t.TempDir()
	counterFile := filepath.Join(counterDir, "counter.gsx")
	if err := os.WriteFile(counterFile, []byte(counterGSX), 0600); err != nil {
		t.Fatal(err)
	}
	counterAST.Dir, counterAST.PackagePath = counterDir, "example.test/app"
	counterIdx := -1
	for i, component := range counterAST.Components {
		if component.IsIsland {
			counterIdx = i
			break
		}
	}
	if counterIdx < 0 {
		t.Fatal("missing Counter island")
	}
	counterProg, err := ir.LowerIsland(counterAST, counterIdx)
	if err != nil {
		t.Fatal(err)
	}

	// Shared signals require VM fallback under ScalarDOMV1, proving graceful
	// fallback alongside AOT-compiled Counter.
	const fallbackGSX = `package app

import "m31labs.dev/gosx/signal"

//gosx:island
func LiveCounter() Node {
	count := signal.NewShared("$liveCount", 0)
	inc := func() { count.Set(count.Get() + 1) }
	return <button onClick={inc}>Count: {count.Get()}</button>
}
`
	ineligibleFile := filepath.Join(counterDir, "live_counter.gsx")
	ineligibleSrc := []byte(fallbackGSX)
	if err := os.WriteFile(ineligibleFile, ineligibleSrc, 0600); err != nil {
		t.Fatal(err)
	}
	ineligibleAST, err := gosx.Compile(ineligibleSrc)
	if err != nil {
		t.Fatal(err)
	}
	ineligibleAST.Dir, ineligibleAST.PackagePath = counterDir, "example.test/app"
	ineligibleIdx := -1
	for i, component := range ineligibleAST.Components {
		if component.IsIsland {
			ineligibleIdx = i
			break
		}
	}
	if ineligibleIdx < 0 {
		t.Fatal("missing LiveCounter island")
	}
	fallbackProg, err := ir.LowerIsland(ineligibleAST, ineligibleIdx)
	if err != nil {
		t.Fatal(err)
	}

	counterSource := &IslandProgramSource{
		Program:        counterProg,
		SourceFile:     counterFile,
		SourceHash:     contentHash([]byte(counterGSX)),
		Candidate:      counterAST,
		ComponentIndex: counterIdx,
	}
	fallbackSource := &IslandProgramSource{
		Program:        fallbackProg,
		SourceFile:     ineligibleFile,
		SourceHash:     contentHash(ineligibleSrc),
		Candidate:      ineligibleAST,
		ComponentIndex: ineligibleIdx,
	}

	// Default ("vm") backend must not emit AOT artifacts.
	vmArtifacts, err := admitAndLinkBuildIslands([]*IslandProgramSource{counterSource, fallbackSource}, "vm", ir.LowerIslandAOT, aot.Link)
	if err != nil {
		t.Fatal(err)
	}
	if len(vmArtifacts) != 0 {
		t.Fatalf("vm backend unexpectedly emitted AOT artifacts: %d", len(vmArtifacts))
	}

	aotArtifacts, err := admitAndLinkBuildIslands([]*IslandProgramSource{counterSource, fallbackSource}, "auto", ir.LowerIslandAOT, aot.Link)
	if err != nil {
		t.Fatal(err)
	}
	if len(aotArtifacts) != 1 {
		t.Fatalf("want 1 AOT artifact, got %d", len(aotArtifacts))
	}
	if _, ok := aotArtifacts[counterSource]; !ok {
		t.Fatal("counter island was not compiled to AOT")
	}
	if _, ok := aotArtifacts[fallbackSource]; ok {
		t.Fatal("ineligible island should stay on VM fallback")
	}

	distDir := filepath.Join(counterDir, "dist")
	islandDir := filepath.Join(distDir, "assets", "islands")
	if err := os.MkdirAll(islandDir, 0755); err != nil {
		t.Fatal(err)
	}
	assets, err := writeIslandManifestAssetsWithAOT(counterDir, islandDir, false, []*IslandProgramSource{counterSource, fallbackSource}, aotArtifacts)
	if err != nil {
		t.Fatal(err)
	}
	if len(assets) != 2 {
		t.Fatalf("want 2 island assets, got %d", len(assets))
	}
	aotAsset := assets[0]
	if aotAsset.Name != "Counter" || aotAsset.Format != "aot" || !strings.HasSuffix(aotAsset.File, ".wasm") {
		t.Fatalf("unexpected AOT asset metadata: %+v", aotAsset)
	}
	if aotAsset.BrotliSize <= 0 || aotAsset.BrotliSize >= 5*1024 {
		t.Fatalf("want AOT .wasm.br under 5 KiB, got %d bytes", aotAsset.BrotliSize)
	}
	wasmPath := filepath.Join(islandDir, aotAsset.File)
	wasmBytes, err := os.ReadFile(wasmPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := validateWASMFraming(wasmBytes); err != nil {
		t.Fatalf("emitted AOT wasm failed framing validation: %v", err)
	}
	brBytes, err := os.ReadFile(wasmPath + ".br")
	if err != nil {
		t.Fatalf("missing .wasm.br sidecar: %v", err)
	}
	if int64(len(brBytes)) != aotAsset.BrotliSize || len(brBytes) >= 5*1024 {
		t.Fatalf("unexpected .wasm.br size: disk=%d manifest=%d", len(brBytes), aotAsset.BrotliSize)
	}

	// Production renders AOT islands from verified IR, without compiler tools.
	if aotAsset.ServerProgram == nil {
		t.Fatal("AOT asset lost its server program")
	}
	manifest := buildmanifest.Manifest{Islands: assets}
	manifestBytes, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(distDir, "build.json"), manifestBytes, 0644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GOSX_DEV", "")
	t.Setenv("GOSX_ENV", "production")
	rendered, found, err := islandartifact.Load(counterSource.SourceFile, "Counter")
	if err != nil || !found || rendered == nil || rendered.Name != "Counter" {
		t.Fatalf("AOT server program: found=%v program=%v err=%v", found, rendered, err)
	}
	if err := os.WriteFile(filepath.Join(islandDir, aotAsset.ServerProgram.File), []byte("tampered"), 0644); err != nil {
		t.Fatal(err)
	}
	if _, found, err := islandartifact.Load(counterSource.SourceFile, "Counter"); !found || err == nil || !strings.Contains(err.Error(), "hash check") {
		t.Fatalf("tampered AOT server program: found=%v err=%v", found, err)
	}

	vmAsset := assets[1]
	if vmAsset.Name != "LiveCounter" || vmAsset.Format != "bin" || !strings.HasSuffix(vmAsset.File, ".gxi") {
		t.Fatalf("unexpected VM fallback asset metadata: %+v", vmAsset)
	}

	resolved, ok := manifestRuntimeRefSourcePath(distDir, &BuildManifest{Islands: assets}, "/gosx/islands/Counter.wasm")
	if !ok || resolved != wasmPath {
		t.Fatalf("manifestRuntimeRefSourcePath(/gosx/islands/Counter.wasm) = %q, %v; want %q", resolved, ok, wasmPath)
	}
	t.Logf("Counter AOT emission: wasm=%d bytes, wasm.br=%d bytes", aotAsset.Size, aotAsset.BrotliSize)
}
