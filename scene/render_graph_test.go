package scene

import (
	"fmt"
	"runtime"
	"strings"
	"testing"
)

func TestRenderGraphTopologicalSortPruningAndAliasing(t *testing.T) {
	t.Parallel()

	// Declare passes out of execution order and include an unreachable dead pass.
	g := RenderGraph{
		Targets: []RenderTargetDesc{
			{Name: "depth", Kind: RenderTargetKindDepth, Format: RenderTargetFormatDepth32Float, Scale: 1.0},
			{Name: "hdr-a", Format: RenderTargetFormatRGBA16Float, Scale: 0.5},
			{Name: "hdr-b", Format: RenderTargetFormatRGBA16Float, Scale: 0.5},
			{Name: "hdr-c", Format: RenderTargetFormatRGBA16Float, Scale: 0.5},
			{Name: "dead-tex", Format: RenderTargetFormatRGBA16Float, Scale: 0.5},
			{Name: "backbuffer", Format: RenderTargetFormatBGRA8Unorm, Lifetime: RenderTargetLifetimeExternal, Scale: 1.0},
		},
		Passes: []RenderPassNode{
			{
				Name: "composite",
				Kind: RenderPassKindRender,
				Edges: []ResourceEdge{
					{Target: "hdr-c", Access: ResourceAccessRead},
					{Target: "backbuffer", Access: ResourceAccessWrite},
				},
			},
			{
				Name: "blur-v",
				Kind: RenderPassKindRender,
				Edges: []ResourceEdge{
					{Target: "hdr-b", Access: ResourceAccessRead},
					{Target: "hdr-c", Access: ResourceAccessWrite},
				},
			},
			{
				Name: "unused-debug",
				Kind: RenderPassKindRender,
				Edges: []ResourceEdge{
					{Target: "depth", Access: ResourceAccessRead},
					{Target: "dead-tex", Access: ResourceAccessWrite},
				},
			},
			{
				Name: "blur-h",
				Kind: RenderPassKindRender,
				Edges: []ResourceEdge{
					{Target: "hdr-a", Access: ResourceAccessRead},
					{Target: "hdr-b", Access: ResourceAccessWrite},
				},
			},
			{
				Name: "gbuffer",
				Kind: RenderPassKindRender,
				Edges: []ResourceEdge{
					{Target: "depth", Access: ResourceAccessWrite},
					{Target: "hdr-a", Access: ResourceAccessWrite},
				},
			},
		},
		Outputs: []string{"backbuffer"},
	}

	compiled, err := g.Compile(1920, 1080)
	if err != nil {
		t.Fatalf("compile failed: %v", err)
	}

	wantOrder := []string{"gbuffer", "blur-h", "blur-v", "composite"}
	if len(compiled.OrderedPasses) != len(wantOrder) {
		t.Fatalf("got %d passes, want %d: %+v", len(compiled.OrderedPasses), len(wantOrder), compiled.OrderedPasses)
	}
	for i, name := range wantOrder {
		if compiled.OrderedPasses[i].Pass.Name != name {
			t.Fatalf("pass %d = %q, want %q", i, compiled.OrderedPasses[i].Pass.Name, name)
		}
	}

	if len(compiled.PrunedPasses) != 1 || compiled.PrunedPasses[0] != "unused-debug" {
		t.Fatalf("expected [unused-debug] pruned, got %v", compiled.PrunedPasses)
	}

	// hdr-a is [0..1], hdr-b is [1..2], hdr-c is [2..3].
	// hdr-c starts at pass 2 > hdr-a.LastPass (1), so hdr-c MUST reuse hdr-a's AliasedSlot!
	slotByTarget := make(map[string]int, len(compiled.Lifetimes))
	for _, lt := range compiled.Lifetimes {
		slotByTarget[lt.Name] = lt.AliasedSlot
	}
	if slotByTarget["hdr-a"] < 0 || slotByTarget["hdr-c"] < 0 {
		t.Fatalf("expected transient slots for hdr-a and hdr-c, got %+v", slotByTarget)
	}
	if slotByTarget["hdr-a"] != slotByTarget["hdr-c"] {
		t.Fatalf("expected hdr-c to alias hdr-a slot (%d != %d)", slotByTarget["hdr-a"], slotByTarget["hdr-c"])
	}
	if slotByTarget["hdr-b"] == slotByTarget["hdr-a"] {
		t.Fatalf("hdr-b overlaps hdr-a at pass 1 and must not share slot %d", slotByTarget["hdr-a"])
	}
	if compiled.MemorySavedBytes <= 0 {
		t.Fatalf("expected positive aliased memory savings, got %d", compiled.MemorySavedBytes)
	}
}

func TestRenderGraphCycleDetection(t *testing.T) {
	t.Parallel()

	g := RenderGraph{
		Targets: []RenderTargetDesc{
			{Name: "a", Format: RenderTargetFormatRGBA16Float, Width: 128, Height: 128},
			{Name: "b", Format: RenderTargetFormatRGBA16Float, Width: 128, Height: 128},
		},
		Passes: []RenderPassNode{
			{
				Name: "pass-1",
				Kind: RenderPassKindCompute,
				Edges: []ResourceEdge{
					{Target: "b", Access: ResourceAccessRead},
					{Target: "a", Access: ResourceAccessWrite},
				},
			},
			{
				Name: "pass-2",
				Kind: RenderPassKindCompute,
				Edges: []ResourceEdge{
					{Target: "a", Access: ResourceAccessRead},
					{Target: "b", Access: ResourceAccessWrite},
				},
			},
		},
		Outputs: []string{"b"},
	}

	_, err := g.Compile(128, 128)
	if err == nil {
		t.Fatal("expected cycle detection error, got nil")
	}
	if !strings.Contains(err.Error(), "cycle") {
		t.Fatalf("expected cycle error message, got %v", err)
	}
}

func TestRenderGraphDeterminismRepeatedCompile(t *testing.T) {
	t.Parallel()

	g := RenderGraph{
		Targets: []RenderTargetDesc{
			{Name: "t1", Format: RenderTargetFormatRGBA16Float, Width: 256, Height: 256},
			{Name: "t2", Format: RenderTargetFormatRGBA16Float, Width: 256, Height: 256},
			{Name: "t3", Format: RenderTargetFormatRGBA16Float, Width: 256, Height: 256},
			{Name: "out", Format: RenderTargetFormatRGBA8Unorm, Lifetime: RenderTargetLifetimeExternal, Width: 256, Height: 256},
		},
		Passes: []RenderPassNode{
			{Name: "pA", Kind: RenderPassKindCompute, Edges: []ResourceEdge{{Target: "t1", Access: ResourceAccessWrite}}},
			{Name: "pB", Kind: RenderPassKindCompute, Edges: []ResourceEdge{{Target: "t2", Access: ResourceAccessWrite}}},
			{Name: "pC", Kind: RenderPassKindCompute, Edges: []ResourceEdge{{Target: "t1", Access: ResourceAccessRead}, {Target: "t2", Access: ResourceAccessRead}, {Target: "t3", Access: ResourceAccessWrite}}},
			{Name: "pD", Kind: RenderPassKindRender, Edges: []ResourceEdge{{Target: "t3", Access: ResourceAccessRead}, {Target: "out", Access: ResourceAccessWrite}}},
		},
	}

	first, err := g.Compile(256, 256)
	if err != nil {
		t.Fatalf("first compile failed: %v", err)
	}
	for run := 0; run < 10; run++ {
		next, err := g.Compile(256, 256)
		if err != nil {
			t.Fatalf("run %d compile failed: %v", run, err)
		}
		if len(next.OrderedPasses) != len(first.OrderedPasses) || len(next.AliasedSlots) != len(first.AliasedSlots) {
			t.Fatalf("non-deterministic compile output on run %d", run)
		}
		for i := range first.OrderedPasses {
			if next.OrderedPasses[i].Pass.Name != first.OrderedPasses[i].Pass.Name {
				t.Fatalf("non-deterministic pass order at %d: %s vs %s", i, next.OrderedPasses[i].Pass.Name, first.OrderedPasses[i].Pass.Name)
			}
		}
	}
}

// TestCompileRenderGraphIndependentPassesAllocateLinearly guards against an
// n x n dependency matrix: 8192 independent passes must compile in linear
// allocations and all prune away.
func TestCompileRenderGraphIndependentPassesAllocateLinearly(t *testing.T) {
	const count = 8192
	passes := make([]RenderPassNode, count)
	for i := range passes {
		passes[i] = RenderPassNode{Name: fmt.Sprintf("pass-%d", i)}
	}
	graph := RenderGraph{Passes: passes}

	runtime.GC()
	var before runtime.MemStats
	runtime.ReadMemStats(&before)
	compiled, err := CompileRenderGraph(graph, 64, 64)
	var after runtime.MemStats
	runtime.ReadMemStats(&after)
	if err != nil {
		t.Fatal(err)
	}
	if len(compiled.PrunedPasses) != count {
		t.Fatalf("pruned %d passes, want all %d", len(compiled.PrunedPasses), count)
	}
	allocated := after.TotalAlloc - before.TotalAlloc
	if allocated > 16<<20 {
		t.Fatalf("compiling %d independent passes allocated %d bytes, want linear (< %d)", count, allocated, 16<<20)
	}
}
