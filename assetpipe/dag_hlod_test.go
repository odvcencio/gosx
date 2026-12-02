package assetpipe

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx/assetpipe/hlod"
)

func TestBuildDAGIncrementalSkippingAndInvalidation(t *testing.T) {
	cacheDir := filepath.Join(t.TempDir(), "cache")
	outDir := filepath.Join(t.TempDir(), "out")

	buildGraph := func(aKey string, runs map[string]int) *BuildDAG {
		dag := NewBuildDAG()
		_ = dag.Add(DAGNode{
			ID: "a", Kind: "step", CacheKey: aKey, OutDir: outDir,
			Run: func(c *DAGRunContext) (DAGOutput, error) {
				runs["a"]++
				_, _ = c.WriteOutput("a.txt", []byte("A:"+aKey))
				return DAGOutput{}, nil
			},
		})
		_ = dag.Add(DAGNode{
			ID: "b", Kind: "step", Deps: []string{"a"}, CacheKey: "b-v1", OutDir: outDir,
			Run: func(c *DAGRunContext) (DAGOutput, error) {
				runs["b"]++
				_, _ = c.WriteOutput("b.txt", []byte("B:"+c.DepHashes["a"]))
				return DAGOutput{}, nil
			},
		})
		_ = dag.Add(DAGNode{
			ID: "c", Kind: "step", Deps: []string{"b"}, CacheKey: "c-v1", OutDir: outDir,
			Run: func(c *DAGRunContext) (DAGOutput, error) {
				runs["c"]++
				_, _ = c.WriteOutput("c.txt", []byte("C:"+c.DepHashes["b"]))
				return DAGOutput{}, nil
			},
		})
		_ = dag.Add(DAGNode{
			ID: "d", Kind: "step", CacheKey: "d-v1", OutDir: outDir,
			Run: func(c *DAGRunContext) (DAGOutput, error) {
				runs["d"]++
				_, _ = c.WriteOutput("d.txt", []byte("D:static"))
				return DAGOutput{}, nil
			},
		})
		return dag
	}

	runs1 := map[string]int{}
	rep1, err := buildGraph("a-v1", runs1).Execute(cacheDir, false)
	if err != nil {
		t.Fatalf("Execute 1: %v", err)
	}
	if rep1.Executed != 4 || rep1.Cached != 0 {
		t.Fatalf("run 1: executed=%d cached=%d, want 4/0", rep1.Executed, rep1.Cached)
	}

	runs2 := map[string]int{}
	rep2, err := buildGraph("a-v1", runs2).Execute(cacheDir, false)
	if err != nil {
		t.Fatalf("Execute 2: %v", err)
	}
	if rep2.Executed != 0 || rep2.Cached != 4 || len(runs2) != 0 {
		t.Fatalf("run 2: executed=%d cached=%d runs=%v, want 0/4/{}", rep2.Executed, rep2.Cached, runs2)
	}

	// Mutate upstream node "a": a, b, c must re-execute, while independent "d" hits cache.
	runs3 := map[string]int{}
	rep3, err := buildGraph("a-v2", runs3).Execute(cacheDir, false)
	if err != nil {
		t.Fatalf("Execute 3: %v", err)
	}
	if rep3.Executed != 3 || rep3.Cached != 1 {
		t.Fatalf("run 3: executed=%d cached=%d, want 3/1", rep3.Executed, rep3.Cached)
	}
	if runs3["a"] != 1 || runs3["b"] != 1 || runs3["c"] != 1 || runs3["d"] != 0 {
		t.Fatalf("unexpected run counts on partial invalidation: %v", runs3)
	}

	// Verify cycle detection.
	cyc := NewBuildDAG()
	_ = cyc.Add(DAGNode{ID: "x", Deps: []string{"y"}})
	_ = cyc.Add(DAGNode{ID: "y", Deps: []string{"x"}})
	if _, err := cyc.Order(); err == nil {
		t.Fatal("expected cycle error")
	}
}

func TestCompressGLBDracoFallbackToPureGoMeshopt(t *testing.T) {
	src := t.TempDir()
	path := writeSphere(t, src, "crate.glb", sphereFixture{rings: 16, segments: 24})
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	res, err := CompressGLB(raw, CompressOptions{
		Mode:       CompressDraco,
		EncoderBin: "nonexistent-draco-encoder-cli-xyz",
	})
	if err != nil {
		t.Fatalf("CompressGLB: %v", err)
	}
	if !res.FallbackUsed || res.Backend != "meshopt-go" {
		t.Fatalf("expected pure-Go meshopt fallback, got backend=%q fallback=%v", res.Backend, res.FallbackUsed)
	}
	if !strings.Contains(res.Warning, "fallback") || res.Stats.Views == 0 {
		t.Fatalf("expected fallback warning and compressed views, got warn=%q stats=%+v", res.Warning, res.Stats)
	}
}

func TestBuildModelsUnifiedDAGIncrementalAndHLODQuadric(t *testing.T) {
	src, out, cacheDir := t.TempDir(), t.TempDir(), filepath.Join(t.TempDir(), "cache")
	writeSphere(t, src, "alpha.glb", sphereFixture{rings: 16, segments: 24})
	writeSphere(t, src, "beta.glb", sphereFixture{rings: 16, segments: 24})

	opts := BuildOptions{
		Inputs:     []string{src},
		OutputDir:  out,
		CacheDir:   cacheDir,
		NoTextures: true,
		LODRatios:  []float64{0.5},
		Compress:   CompressOptions{Mode: CompressDraco, EncoderBin: "nonexistent-draco-cli"},
		HLOD: HLODBuildOptions{
			Enabled:     true,
			CellSize:    64,
			Levels:      2,
			TargetRatio: 0.35,
		},
	}

	m1, err := BuildModels(opts)
	if err != nil {
		t.Fatalf("BuildModels 1: %v", err)
	}
	if len(m1.Models) != 2 {
		t.Fatalf("models = %d, want 2", len(m1.Models))
	}
	for _, m := range m1.Models {
		if m.Meshopt == nil || m.Meshopt.Views == 0 {
			t.Fatalf("model %s expected pure-Go fallback meshopt stats", m.Name)
		}
	}
	hlodBytes, err := os.ReadFile(filepath.Join(out, HLODManifestFileName))
	if err != nil {
		t.Fatalf("missing %s: %v", HLODManifestFileName, err)
	}
	var hlodRes hlod.BuildResult
	if err := json.Unmarshal(hlodBytes, &hlodRes); err != nil {
		t.Fatalf("unmarshal hlod manifest: %v", err)
	}
	if len(hlodRes.Clusters) == 0 {
		t.Fatal("expected at least 1 HLOD cluster")
	}
	for _, cl := range hlodRes.Clusters {
		if cl.OutputTriangles <= 0 || cl.OutputTriangles > cl.InputTriangles {
			t.Fatalf("unexpected HLOD quadric triangle count: in=%d out=%d", cl.InputTriangles, cl.OutputTriangles)
		}
		if _, err := os.Stat(filepath.Join(out, "hlod", cl.ID+".ghld")); err != nil {
			t.Fatalf("missing HLOD proxy binary for %s: %v", cl.ID, err)
		}
	}

	// Remove outputs and rebuild cleanly from incremental DAG + model cache.
	if err := os.RemoveAll(out); err != nil {
		t.Fatal(err)
	}
	m2, err := BuildModels(opts)
	if err != nil {
		t.Fatalf("BuildModels 2 (cached): %v", err)
	}
	if len(m2.Models) != 2 {
		t.Fatalf("cached models = %d, want 2", len(m2.Models))
	}
	if _, err := os.Stat(filepath.Join(out, HLODManifestFileName)); err != nil {
		t.Fatalf("cached run did not rematerialize %s: %v", HLODManifestFileName, err)
	}
}

func TestExecuteUnifiedDAGOrderAndCache(t *testing.T) {
	root, out, cacheDir := t.TempDir(), t.TempDir(), filepath.Join(t.TempDir(), "cache")
	writeSphere(t, root, "prop.glb", sphereFixture{rings: 16, segments: 24})
	rep, err := Plan([]string{root}, Options{})
	if err != nil {
		t.Fatalf("Plan: %v", err)
	}
	opts := ExecuteOptions{
		Root:      root,
		OutputDir: out,
		CacheDir:  cacheDir,
		LOD:       LODOptions{Ratios: []float64{0.5}},
	}
	_, ex1, err := Execute(rep, opts)
	if err != nil {
		t.Fatalf("Execute 1: %v", err)
	}
	if ex1.DAG == nil || len(ex1.DAG.Order) == 0 {
		t.Fatalf("expected ExecutionReport.DAG to be populated: %+v", ex1)
	}
	// Verify optimize-mesh runs before build-lod-stack and meshopt-compress in DAG order.
	pos := map[string]int{}
	for i, id := range ex1.DAG.Order {
		pos[id] = i
	}
	optIdx, hasOpt := pos["prop.glb#optimize-mesh"]
	lodIdx, hasLod := pos["prop.glb#build-lod-stack"]
	mshIdx, hasMsh := pos["prop.glb#meshopt-compress"]
	if hasOpt && hasLod && optIdx > lodIdx {
		t.Fatalf("DAG order invalid: optimize-mesh (%d) ran after build-lod-stack (%d)", optIdx, lodIdx)
	}
	if hasLod && hasMsh && lodIdx > mshIdx {
		t.Fatalf("DAG order invalid: build-lod-stack (%d) ran after meshopt-compress (%d)", lodIdx, mshIdx)
	}

	_, ex2, err := Execute(rep, opts)
	if err != nil {
		t.Fatalf("Execute 2: %v", err)
	}
	if ex2.Totals.Cached == 0 {
		t.Fatalf("expected Execute 2 to hit cache, got totals %+v", ex2.Totals)
	}
}
