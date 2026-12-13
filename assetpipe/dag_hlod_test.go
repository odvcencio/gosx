package assetpipe

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"m31labs.dev/gosx/assetpipe/gltfedit"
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

func TestCompressGLBAutoIgnoresPathUsesBuiltinMeshopt(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell fake tools require a POSIX shell")
	}
	src := t.TempDir()
	path := writeSphere(t, src, "crate.glb", sphereFixture{rings: 16, segments: 24})
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	binDir := t.TempDir()
	markers := map[string]string{}
	for _, name := range []string{"draco_transcoder", "gltfpack"} {
		marker := filepath.Join(t.TempDir(), name+".invoked")
		markers[name] = marker
		script := "#!/bin/sh\n" +
			"printf x > '" + marker + "'\n" +
			"in=; out=\n" +
			"while [ \"$#\" -gt 0 ]; do case \"$1\" in -i) in=\"$2\";; -o) out=\"$2\";; esac; if [ \"$#\" -ge 2 ]; then shift 2; else shift; fi; done\n" +
			"/bin/cp \"$in\" \"$out\"\n"
		if err := os.WriteFile(filepath.Join(binDir, name), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", binDir)
	resetMarkers := func() {
		for _, m := range markers {
			_ = os.Remove(m)
		}
	}
	invoked := func(name string) bool {
		_, err := os.Stat(markers[name])
		return err == nil
	}

	// Auto without explicit EncoderBin: built-in meshopt regardless of PATH.
	res, err := CompressGLB(raw, CompressOptions{Mode: CompressAuto})
	if err != nil {
		t.Fatalf("CompressGLB auto: %v", err)
	}
	if res.Backend != "meshopt-go" || res.FallbackUsed {
		t.Fatalf("auto: backend=%q fallback=%v, want meshopt-go/false", res.Backend, res.FallbackUsed)
	}
	if !strings.Contains(string(res.Data), "EXT_meshopt_compression") || res.Stats.Views == 0 {
		t.Fatalf("auto: expected EXT_meshopt_compression views>0, stats=%+v", res.Stats)
	}
	if invoked("draco_transcoder") || invoked("gltfpack") {
		t.Fatal("auto: external encoder on PATH must not be invoked")
	}
	ident := compressionCacheIdentity(CompressOptions{Mode: CompressAuto})
	if strings.Contains(ident, "draco_transcoder") || strings.Contains(ident, "gltfpack") || !strings.Contains(ident, "meshopt-builtin") {
		t.Fatalf("auto cache identity = %q, want meshopt-builtin without PATH tools", ident)
	}

	// Explicit mode retained: Draco still resolves draco_transcoder from PATH.
	resetMarkers()
	res, err = CompressGLB(raw, CompressOptions{Mode: CompressDraco})
	if err != nil {
		t.Fatalf("CompressGLB draco: %v", err)
	}
	if res.Backend != "draco_transcoder" || !invoked("draco_transcoder") {
		t.Fatalf("explicit draco: backend=%q invoked=%v, want draco_transcoder/true", res.Backend, invoked("draco_transcoder"))
	}
	if id := compressionCacheIdentity(CompressOptions{Mode: CompressDraco}); !strings.Contains(id, "draco_transcoder") || id == ident {
		t.Fatalf("draco cache identity = %q, want draco_transcoder distinct from auto %q", id, ident)
	}

	// Explicit encoders retained under Auto.
	for _, tc := range []struct{ bin, backend, marker string }{
		{"gltfpack", "gltfpack-meshopt", "gltfpack"},
		{"draco_transcoder", "draco_transcoder", "draco_transcoder"},
	} {
		resetMarkers()
		res, err = CompressGLB(raw, CompressOptions{Mode: CompressAuto, EncoderBin: tc.bin})
		if err != nil {
			t.Fatalf("CompressGLB auto explicit %s: %v", tc.bin, err)
		}
		if res.Backend != tc.backend || !invoked(tc.marker) {
			t.Fatalf("auto explicit %s: backend=%q invoked=%v, want %q/true", tc.bin, res.Backend, invoked(tc.marker), tc.backend)
		}
		if id := compressionCacheIdentity(CompressOptions{Mode: CompressAuto, EncoderBin: tc.bin}); strings.Contains(id, "meshopt-builtin") || !strings.Contains(id, tc.bin) {
			t.Fatalf("auto explicit %s cache identity = %q, want explicit tool", tc.bin, id)
		}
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

func TestDAGWriteOutputSliceAliasAndVariantDigest(t *testing.T) {
	cacheDir := filepath.Join(t.TempDir(), "cache")
	out1 := filepath.Join(t.TempDir(), "out1")
	out2 := filepath.Join(t.TempDir(), "out2")

	// Caller mutates slice passed to WriteOutput; cached blob must stay pristine.
	d1 := NewBuildDAG()
	_ = d1.Add(DAGNode{
		ID: "emit", Kind: "step", CacheKey: "k1", OutDir: out1,
		Run: func(c *DAGRunContext) (DAGOutput, error) {
			buf := []byte("original-payload")
			if _, err := c.WriteOutput("a.bin", buf); err != nil {
				return DAGOutput{}, err
			}
			buf[0] = 'X'
			return DAGOutput{Outputs: []Variant{{URI: "a.bin", Kind: "mesh", Quality: "lod0"}}}, nil
		},
	})
	if _, err := d1.Execute(cacheDir, false); err != nil {
		t.Fatalf("Execute d1: %v", err)
	}
	out1Replay := filepath.Join(t.TempDir(), "out1-replay")
	d1Replay := NewBuildDAG()
	_ = d1Replay.Add(DAGNode{
		ID: "emit", Kind: "step", CacheKey: "k1", OutDir: out1Replay,
		Run: func(_ *DAGRunContext) (DAGOutput, error) {
			t.Fatal("expected cache hit on replay")
			return DAGOutput{}, nil
		},
	})
	if _, err := d1Replay.Execute(cacheDir, false); err != nil {
		t.Fatalf("Execute d1Replay: %v", err)
	}
	got, err := os.ReadFile(filepath.Join(out1Replay, "a.bin"))
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "original-payload" {
		t.Fatalf("WriteOutput aliased caller slice: got %q, want %q", got, "original-payload")
	}

	// Variant metadata difference with identical files/key must alter OutputHash.
	d2 := NewBuildDAG()
	_ = d2.Add(DAGNode{
		ID: "emit", Kind: "step", CacheKey: "k1", OutDir: out2,
		Run: func(c *DAGRunContext) (DAGOutput, error) {
			if _, err := c.WriteOutput("a.bin", []byte("original-payload")); err != nil {
				return DAGOutput{}, err
			}
			return DAGOutput{Outputs: []Variant{{URI: "a.bin", Kind: "mesh", Quality: "lod1"}}}, nil
		},
	})
	rep1, err := d1Replay.Execute(cacheDir, false)
	if err != nil {
		t.Fatal(err)
	}
	rep2, err := d2.Execute(t.TempDir(), true)
	if err != nil {
		t.Fatal(err)
	}
	if rep1.Results["emit"].OutputHash == rep2.Results["emit"].OutputHash {
		t.Fatalf("OutputHash ignored Variant metadata change: %q", rep1.Results["emit"].OutputHash)
	}
}

func TestHLODMultiPrimitiveNodeTransformsAndEncoderCacheKey(t *testing.T) {
	doc := gltfedit.New("hlod-test")
	p0, err := doc.AddAccessor([]float64{
		0, 0, 0, 2, 0, 0, 2, 2, 0, 0, 2, 0,
	}, "VEC3", gltfedit.ComponentFloat, false, gltfedit.TargetArrayBuffer)
	if err != nil {
		t.Fatal(err)
	}
	i0, err := doc.AddAccessorInts([]int32{0, 1, 2, 0, 2, 3}, "SCALAR", gltfedit.ComponentUnsignedShort, false, gltfedit.TargetElementArrayBuffer)
	if err != nil {
		t.Fatal(err)
	}
	p1, err := doc.AddAccessor([]float64{
		0, 0, 2, 2, 0, 2, 2, 2, 2, 0, 2, 2,
	}, "VEC3", gltfedit.ComponentFloat, false, gltfedit.TargetArrayBuffer)
	if err != nil {
		t.Fatal(err)
	}
	i1, err := doc.AddAccessorInts([]int32{0, 1, 2, 0, 2, 3}, "SCALAR", gltfedit.ComponentUnsignedShort, false, gltfedit.TargetElementArrayBuffer)
	if err != nil {
		t.Fatal(err)
	}
	doc.Meshes = []gltfedit.Mesh{{
		Primitives: []gltfedit.Primitive{
			{Attributes: map[string]int{"POSITION": p0}, Indices: &i0},
			{Attributes: map[string]int{"POSITION": p1}, Indices: &i1},
		},
	}}
	meshIdx := 0
	// Parent at (200,0,0), child at (10,0,0) -> world center around (211, 1, 1).
	child := doc.AddNode(gltfedit.Node{Name: "child", Mesh: &meshIdx, Translation: []float64{10, 0, 0}})
	parent := doc.AddNode(gltfedit.Node{Name: "parent", Children: []int{child}, Translation: []float64{200, 0, 0}})
	doc.Scenes = []gltfedit.Scene{{Nodes: []int{parent}}}
	doc.MarkScenesChanged()

	glb, err := doc.WriteGLB()
	if err != nil {
		t.Fatal(err)
	}

	outDir := t.TempDir()
	glbPath := filepath.Join(outDir, "multi.glb")
	if err := os.WriteFile(glbPath, glb, 0o644); err != nil {
		t.Fatal(err)
	}

	res, _, _, err := buildHLODFromBuiltModels(
		[]BuildInput{{Name: "multi", Path: glbPath}},
		outDir,
		HLODBuildOptions{Enabled: true, CellSize: 64, Levels: 1, TargetRatio: 0.5},
	)
	if err != nil {
		t.Fatalf("buildHLODFromBuiltModels: %v", err)
	}
	if len(res.Clusters) == 0 {
		t.Fatal("expected HLOD cluster from multi-primitive transformed mesh")
	}
	cl := res.Clusters[0]
	if cl.InputTriangles != 4 {
		t.Fatalf("InputTriangles = %d, want 4 across both primitives", cl.InputTriangles)
	}
	if math.Abs(cl.Center[0]-211.0) > 1.5 {
		t.Fatalf("Center[0] = %v, want ~211.0 from glTF node transform", cl.Center[0])
	}

	// Verify draco_encoder is NOT falsely invoked with GLB -i/-o args, and
	// encoder binary changes alter compressionCacheIdentity.
	toolDir := t.TempDir()
	marker := filepath.Join(toolDir, "draco_encoder.ran")
	dracoEnc := filepath.Join(toolDir, "draco_encoder")
	if err := os.WriteFile(dracoEnc, []byte("#!/bin/sh\ntouch "+marker+"\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	srcDir := t.TempDir()
	spherePath := writeSphere(t, srcDir, "s.glb", sphereFixture{rings: 8, segments: 12})
	sphereRaw, _ := os.ReadFile(spherePath)
	cres, err := CompressGLB(sphereRaw, CompressOptions{Mode: CompressDraco, EncoderBin: dracoEnc})
	if err != nil {
		t.Fatal(err)
	}
	if _, statErr := os.Stat(marker); statErr == nil {
		t.Fatal("draco_encoder should not be invoked for GLB transcoding")
	}
	if !cres.FallbackUsed || cres.Backend != "meshopt-go" {
		t.Fatalf("expected meshopt-go fallback when only draco_encoder given, got %+v", cres)
	}

	fakeTool := filepath.Join(toolDir, "draco_transcoder")
	if err := os.WriteFile(fakeTool, []byte("#!/bin/sh\ncp \"$2\" \"$4\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	idA := compressionCacheIdentity(CompressOptions{Mode: CompressDraco, EncoderBin: fakeTool})
	if err := os.WriteFile(fakeTool, []byte("#!/bin/sh\n# v2\ncp \"$2\" \"$4\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	idB := compressionCacheIdentity(CompressOptions{Mode: CompressDraco, EncoderBin: fakeTool})
	if idA == idB {
		t.Fatalf("expected encoder binary content change to invalidate cache identity: %q", idA)
	}
}

func TestExtractAllTriangleMeshesExpandsInstances(t *testing.T) {
	d := gltfedit.New("test")
	pos, err := d.AddAccessor([]float64{0, 0, 0, 1, 0, 0, 0, 1, 0}, "VEC3", gltfedit.ComponentFloat, false, gltfedit.TargetArrayBuffer)
	if err != nil {
		t.Fatal(err)
	}
	idx, err := d.AddAccessorInts([]int32{0, 1, 2}, "SCALAR", gltfedit.ComponentUnsignedByte, false, gltfedit.TargetElementArrayBuffer)
	if err != nil {
		t.Fatal(err)
	}
	trans, err := d.AddAccessor([]float64{0, 0, 0, 100, 0, 0}, "VEC3", gltfedit.ComponentFloat, false, gltfedit.TargetArrayBuffer)
	if err != nil {
		t.Fatal(err)
	}
	meshIdx := 0
	d.Meshes = []gltfedit.Mesh{{Primitives: []gltfedit.Primitive{{
		Attributes: map[string]int{"POSITION": pos},
		Indices:    &idx,
	}}}}
	node := gltfedit.Node{Mesh: &meshIdx}
	if err := gltfedit.SetInstanceAttributes(&node, map[string]int{"TRANSLATION": trans}); err != nil {
		t.Fatal(err)
	}
	d.Nodes = []gltfedit.Node{node}
	d.Scenes = []gltfedit.Scene{{Nodes: []int{0}}}
	d.DeclareExtension(gltfedit.InstancingExtension)

	sources := extractAllTriangleMeshes(d, "m")
	if len(sources) != 2 {
		t.Fatalf("sources = %d, want 2 (one per instance)", len(sources))
	}
	if sources[0].ID == sources[1].ID {
		t.Fatalf("instance source IDs collide: %q", sources[0].ID)
	}
	xs := []float64{sources[0].WorldPosition[0], sources[1].WorldPosition[0]}
	if xs[0] < 0 || xs[0] > 1 || xs[1] < 100 || xs[1] > 101 {
		t.Fatalf("instance centers x = %v, want about 0.5 and 100.5", xs)
	}
}
