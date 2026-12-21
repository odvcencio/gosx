package selenabuild

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/selena/artifact"
	"m31labs.dev/selena/bindings"
	"m31labs.dev/selena/emit/metal"
	"m31labs.dev/selena/emit/wgsl"
	"m31labs.dev/selena/ir"
	"m31labs.dev/selena/result"
)

func TestEmitComputeOpsWGSLAndMetal(t *testing.T) {
	cases := []struct {
		name      string
		op        any
		atomics   bool
		subgroups bool
		barriers  bool
	}{
		{
			name:    "atomic-add",
			op:      ir.AtomicOp{Op: "add", Target: ir.Ref{Name: "counter"}, Value: ir.UintLit{Value: 1}},
			atomics: true,
		},
		{
			name:      "subgroup-ballot",
			op:        ir.SubgroupBallot{Predicate: ir.Ref{Name: "active"}},
			subgroups: true,
		},
		{
			name:      "subgroup-exclusive-add",
			op:        ir.SubgroupExclusiveAdd{Value: ir.UintLit{Value: 1}},
			subgroups: true,
		},
		{
			name:     "workgroup-barrier",
			op:       ir.WorkgroupBarrier{Scope: "workgroup"},
			barriers: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			wCode, wCap, err := EmitComputeOpWGSL(tc.op)
			if err != nil {
				t.Fatalf("EmitComputeOpWGSL(%s): %v", tc.name, err)
			}
			if wCode == "" {
				t.Fatalf("EmitComputeOpWGSL(%s): empty code", tc.name)
			}
			if wCap.RequiresAtomics != tc.atomics || wCap.RequiresSubgroups != tc.subgroups || wCap.RequiresBarriers != tc.barriers {
				t.Fatalf("WGSL caps = %+v; want atomics=%v subgroups=%v barriers=%v", wCap, tc.atomics, tc.subgroups, tc.barriers)
			}

			mCode, mCap, err := EmitComputeOpMetal(tc.op)
			if err != nil {
				t.Fatalf("EmitComputeOpMetal(%s): %v", tc.name, err)
			}
			if mCode == "" {
				t.Fatalf("EmitComputeOpMetal(%s): empty code", tc.name)
			}
			if mCap != wCap {
				t.Fatalf("Metal caps = %+v; want %+v", mCap, wCap)
			}
		})
	}
	if _, _, err := EmitComputeOpWGSL("unsupported"); err == nil {
		t.Fatal("expected error for unsupported WGSL compute op")
	}
	if _, _, err := EmitComputeOpMetal("unsupported"); err == nil {
		t.Fatal("expected error for unsupported Metal compute op")
	}
}

func testVisBufferSurfaceModule() ir.Module {
	body := make([]ir.Stmt, 0, len(ir.SurfaceFields))
	outputs := make([]string, 0, len(ir.SurfaceFields))
	for _, field := range ir.SurfaceFields {
		name := "out_" + field.Name
		var value ir.Expr = ir.Lit{Value: 0.5}
		if field.Type == ir.Vec3 {
			value = ir.Construct{Type: ir.Vec3, Args: []ir.Expr{
				ir.Lit{Value: 0.2}, ir.Lit{Value: 0.4}, ir.Lit{Value: 0.6},
			}}
		}
		body = append(body, ir.Stmt{Target: name, Type: field.Type, Value: value})
		outputs = append(outputs, name)
	}
	return ir.Module{Kind: ir.KindSurface, SurfaceOutputs: outputs, Fragment: ir.Stage{Body: body}}
}

func TestVisBufferTileEmittersAndNaga(t *testing.T) {
	mod := testVisBufferSurfaceModule()
	wSrc, err := VisBufferTileWGSL(mod, wgsl.VisBufferTileConfig{
		Width:      640,
		Height:     360,
		MaterialID: 1,
	})
	if err != nil {
		t.Fatalf("VisBufferTileWGSL: %v", err)
	}
	if !strings.Contains(wSrc, "@compute @workgroup_size(8, 8, 1)") {
		t.Fatalf("expected @compute @workgroup_size(8, 8, 1) in emitted VisBuffer tile WGSL:\n%s", wSrc)
	}

	mSrc, err := VisBufferTileMetal(mod, metal.VisBufferTileConfig{
		Width:      640,
		Height:     360,
		MaterialID: 1,
	})
	if err != nil {
		t.Fatalf("VisBufferTileMetal: %v", err)
	}
	if !strings.Contains(mSrc, "kernel") {
		t.Fatalf("expected kernel in emitted VisBuffer tile Metal:\n%s", mSrc)
	}

	naga := findNagaBinary()
	if naga == "" {
		t.Skip("naga not installed")
	}
	path := filepath.Join(t.TempDir(), "visbuffer_tile.wgsl")
	if err := os.WriteFile(path, []byte(wSrc), 0o600); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command(naga, path).CombinedOutput(); err != nil {
		t.Fatalf("naga rejected emitted VisBuffer tile WGSL (%v):\n%s\n%s", err, out, wSrc)
	}
}

func TestShaderEntryPoint(t *testing.T) {
	cases := []struct {
		name, source, stage, target, want string
	}{
		{"wgsl fragment", "@fragment fn shade() {}", "fragment", "wgsl", "shade"},
		{"wgsl skips another stage", "@vertex fn vert() {}\n@fragment fn frag() {}", "fragment", "wgsl", "frag"},
		{"msl fragment", "fragment float4 shade(float2 uv) { return 0; }", "fragment", "metal", "shade"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := shaderEntryPoint(tc.source, tc.stage, tc.target); got != tc.want {
				t.Fatalf("shaderEntryPoint() = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestPipelineManifestAndWarmupJSON(t *testing.T) {
	art1 := artifact.Artifact{
		Schema:  artifact.Schema,
		Source:  artifact.Source{Path: "pipeline.sel", SHA256: artifact.Hash([]byte("source"))},
		Default: "hero",
		Options: artifact.Options{Targets: []result.Target{result.TargetWGSL}},
		Materials: []artifact.Material{
			{
				Name:   "hero",
				Layout: bindings.Layout{Material: "hero"},
				Shaders: []artifact.Shader{
					{Target: result.TargetWGSL, Source: "@fragment fn fs() -> @location(0) vec4f { return vec4f(1.0); }"},
				},
			},
		},
	}
	m1, err := BuildPipelineManifest(art1)
	if err != nil {
		t.Fatalf("BuildPipelineManifest(art1): %v", err)
	}
	if len(m1.Entries) != 1 {
		t.Fatalf("len(m1.Entries) = %d; want 1", len(m1.Entries))
	}

	art2 := art1
	art2.Materials = []artifact.Material{
		{
			Name:   "hero",
			Layout: bindings.Layout{Material: "hero"},
			Shaders: []artifact.Shader{
				{Target: result.TargetWGSL, Source: "@fragment fn fs() -> @location(0) vec4f { return vec4f(0.5); }"},
			},
		},
	}
	m2, err := BuildPipelineManifest(art2)
	if err != nil {
		t.Fatalf("BuildPipelineManifest(art2): %v", err)
	}
	diff := DiffPipelineManifests(m1, m2)
	if !diff.Changed || len(diff.ShaderChanged) != 1 {
		t.Fatalf("expected ShaderChanged diff between manifests, got %+v", diff)
	}

	raw, err := ManifestToWarmupJSON(m2)
	if err != nil {
		t.Fatalf("ManifestToWarmupJSON: %v", err)
	}
	var got []WarmupDescriptor
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatalf("unmarshal warmup JSON: %v", err)
	}
	if len(got) != 1 || got[0].Material != "hero" || got[0].Target != string(result.TargetWGSL) {
		t.Fatalf("unexpected warmup descriptors: %+v", got)
	}

	entries, err := BuildWarmupManifest(art2, string(result.TargetWGSL))
	if err != nil {
		t.Fatalf("BuildWarmupManifest: %v", err)
	}
	if len(entries) != 1 {
		t.Fatalf("len(BuildWarmupManifest) = %d; want 1", len(entries))
	}
	entry := entries[0]
	if entry.WGSL != art2.Materials[0].Shaders[0].Source || entry.EntryPoint != "fs" {
		t.Fatalf("warmup shader source/entry point/stage = %q/%q/%q", entry.WGSL, entry.EntryPoint, entry.Stage)
	}
	if entry.Hash == "" || entry.Hash != entry.ShaderSHA256 || entry.Stage != "fragment" {
		t.Fatalf("incomplete warmup metadata: %+v", entry)
	}
	if entry.Kind != "shader-module" {
		t.Fatalf("warmup kind = %q, want cache-compatible shader-module", entry.Kind)
	}
	if filtered, err := BuildWarmupManifest(art2, "msl"); err != nil || len(filtered) != 0 {
		t.Fatalf("unmatched target filter = %v, %v; want empty result", filtered, err)
	}

	raw, err = ManifestToWarmupJSON(m2, art2)
	if err != nil {
		t.Fatalf("ManifestToWarmupJSON with source: %v", err)
	}
	var sourceEntries []WarmupEntry
	if err := json.Unmarshal(raw, &sourceEntries); err != nil {
		t.Fatalf("unmarshal source-bearing warmup JSON: %v", err)
	}
	if len(sourceEntries) != 1 || sourceEntries[0].WGSL == "" || sourceEntries[0].Descriptor.EntryPoint != "fs" {
		t.Fatalf("source-bearing warmup JSON lacks concrete shader descriptor: %+v", sourceEntries)
	}
}

func findNagaBinary() string {
	if p, err := exec.LookPath("naga"); err == nil {
		return p
	}
	if home, err := os.UserHomeDir(); err == nil {
		p := filepath.Join(home, ".cargo", "bin", "naga")
		if info, statErr := os.Stat(p); statErr == nil && !info.IsDir() {
			return p
		}
	}
	return ""
}
