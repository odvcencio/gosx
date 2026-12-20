package assetpipe

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"m31labs.dev/gosx/assetpipe/splatstream"
)

func TestFrontierDAGActionsRegistered(t *testing.T) {
	got := SupportedActions()
	if !sort.StringsAreSorted(got) {
		t.Fatalf("SupportedActions not sorted: %v", got)
	}
	if len(got) == 0 || !strings.Contains(got[0], "build") {
		t.Fatalf("SupportedActions[0] = %q, want prefix/substring containing build", got)
	}
	present := map[string]bool{}
	for _, name := range got {
		present[name] = true
	}
	for _, want := range []string{DAGActionBuildMeshlets, DAGActionBuildSplatstream, DAGActionBuildAudiobake} {
		if !present[want] {
			t.Fatalf("SupportedActions missing %q: %v", want, got)
		}
	}
}

func TestFrontierDAGMeshletsAndCache(t *testing.T) {
	root := t.TempDir()
	outDir := t.TempDir()
	cacheDir := t.TempDir()

	glb := buildGridGLB(t, 2)
	srcPath := filepath.Join(root, "grid.glb")
	if err := os.WriteFile(srcPath, glb, 0o600); err != nil {
		t.Fatal(err)
	}

	report := Report{
		Roots: []string{root},
		Assets: []Asset{{
			Path:    "grid.glb",
			Kind:    "glb",
			Actions: []Action{{Name: DAGActionBuildMeshlets, Status: StatusPlanned}},
		}},
	}
	opts := ExecuteOptions{Root: root, OutputDir: outDir, CacheDir: cacheDir}

	updated1, exec1, err := Execute(report, opts)
	if err != nil {
		t.Fatalf("first Execute: %v", err)
	}
	if exec1.Totals.Executed != 1 || exec1.Totals.Failed != 0 {
		t.Fatalf("first Totals = %+v, want Executed=1 Failed=0", exec1.Totals)
	}
	if len(updated1.Assets[0].Variants) != 1 {
		t.Fatalf("Variants = %+v, want 1 built variant", updated1.Assets[0].Variants)
	}
	outPath := filepath.Join(outDir, updated1.Assets[0].Variants[0].URI)
	firstBytes, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.HasPrefix(firstBytes, []byte("MSH1")) {
		t.Fatalf("meshlet output missing MSH1 header")
	}

	// Second run with the same input/options must hit the content-addressed cache.
	outDir2 := t.TempDir()
	opts2 := ExecuteOptions{Root: root, OutputDir: outDir2, CacheDir: cacheDir}
	updated2, exec2, err := Execute(report, opts2)
	if err != nil {
		t.Fatalf("second Execute: %v", err)
	}
	if exec2.Totals.Cached != 1 || exec2.Totals.Failed != 0 {
		t.Fatalf("second Totals = %+v, want Cached=1 Failed=0", exec2.Totals)
	}
	secondBytes, err := os.ReadFile(filepath.Join(outDir2, updated2.Assets[0].Variants[0].URI))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(firstBytes, secondBytes) {
		t.Fatalf("cached meshlet output mismatch")
	}
}

func TestFrontierDAGSplatstreamCacheAndInvalidation(t *testing.T) {
	root := t.TempDir()
	outDir := t.TempDir()
	cacheDir := t.TempDir()

	writePoints := func(scale float32) {
		pts := []splatstream.Point{
			{Position: [3]float32{0, 0, 0}, Scale: [3]float32{scale, scale, scale}, Rotation: [4]float32{0, 0, 0, 1}, RGBA: [4]uint8{255, 128, 64, 255}},
			{Position: [3]float32{1, 0, 0}, Scale: [3]float32{scale, scale, scale}, Rotation: [4]float32{0, 0, 0, 1}, RGBA: [4]uint8{64, 128, 255, 255}},
		}
		data, err := json.Marshal(pts)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, "cloud.json"), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writePoints(0.5)

	report := Report{
		Roots: []string{root},
		Assets: []Asset{{
			Path:    "cloud.json",
			Kind:    "splat",
			Actions: []Action{{Name: DAGActionBuildSplatstream, Status: StatusPlanned}},
		}},
	}
	opts := ExecuteOptions{Root: root, OutputDir: outDir, CacheDir: cacheDir}

	updated1, exec1, err := Execute(report, opts)
	if err != nil {
		t.Fatalf("first Execute: %v", err)
	}
	if exec1.Totals.Executed != 1 || exec1.Totals.Failed != 0 || len(updated1.Assets[0].Variants) != 2 {
		t.Fatalf("first run unexpected: totals=%+v variants=%+v", exec1.Totals, updated1.Assets[0].Variants)
	}

	// Repeat run hits cache.
	_, exec2, err := Execute(report, opts)
	if err != nil {
		t.Fatalf("cached Execute: %v", err)
	}
	if exec2.Totals.Cached != 1 || exec2.Totals.Failed != 0 {
		t.Fatalf("cached Totals = %+v, want Cached=1 Failed=0", exec2.Totals)
	}

	// Changing input invalidates the cache key and re-executes.
	writePoints(1.0)
	_, exec3, err := Execute(report, opts)
	if err != nil {
		t.Fatalf("invalidated Execute: %v", err)
	}
	if exec3.Totals.Cached != 0 || exec3.Totals.Executed != 1 || exec3.Totals.Failed != 0 {
		t.Fatalf("invalidated Totals = %+v, want Executed=1 Cached=0 Failed=0", exec3.Totals)
	}
}

func TestFrontierDAGInvalidKindFailsCleanly(t *testing.T) {
	root := t.TempDir()
	outDir := t.TempDir()
	report := Report{
		Roots: []string{root},
		Assets: []Asset{{
			Path:    "albedo.png",
			Kind:    "texture",
			Actions: []Action{{Name: DAGActionBuildAudiobake, Status: StatusPlanned}},
		}},
	}
	updated, execReport, err := Execute(report, ExecuteOptions{Root: root, OutputDir: outDir, NoCache: true})
	if err != nil {
		t.Fatalf("Execute returned unexpected top-level error: %v", err)
	}
	if execReport.Totals.Failed != 1 {
		t.Fatalf("Totals.Failed = %d, want 1 (%+v)", execReport.Totals.Failed, execReport.Totals)
	}
	if updated.Assets[0].Actions[0].Status != StatusFailed {
		t.Fatalf("action status = %q, want %q", updated.Assets[0].Actions[0].Status, StatusFailed)
	}
	if !strings.Contains(updated.Assets[0].Actions[0].Reason, "does not support asset kind") {
		t.Fatalf("action reason = %q, want kind mismatch message", updated.Assets[0].Actions[0].Reason)
	}
}
