package assetpipe

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestBuildShaderManifestDeterministicHashingAndVariants(t *testing.T) {
	inA := ShaderManifestInput{
		Source:   "materials/rock.sel",
		Artifact: "materials/rock.sel.json",
		Backend:  "selena",
		Material: "Rock",
		Kind:     "surface",
		ABI:      "selena.surface.v3",
		Targets:  []string{"wgsl", "gles"},
		Modules:  []string{"lighting", "brdf"},
		Outputs:  []string{"sheenColor", "anisotropy"},
		TargetPayloads: map[string]string{
			"wgsl": "fn selenaSurface() -> SelenaSurface {}",
			"gles": "SelenaSurface selenaSurface() {}",
		},
		Overrides: map[string]float64{"USE_DETAIL": 1, "ROUGH_SCALE": 0.8},
		StageConstants: map[string]map[string]float64{
			"fragment": {"USE_DETAIL": 1, "ROUGH_SCALE": 0.8},
		},
		SpecularMRT: true,
		Displace:    true,
		Prewarm: &ShaderPrewarmSpec{
			Priority:  10,
			Instanced: true,
		},
	}
	inB := ShaderManifestInput{
		Source:   "compute/sim.elio",
		Artifact: "compute/sim.elio.json",
		Backend:  "elio",
		Material: "SimKernel",
		Kind:     "compute",
		Targets:  []string{"wgsl"},
		TargetPayloads: map[string]string{
			"wgsl": "@compute @workgroup_size(64) fn main() {}",
		},
		Prewarm: &ShaderPrewarmSpec{
			Priority: 50,
		},
	}

	m1, err := BuildShaderManifest([]ShaderManifestInput{inA, inB})
	if err != nil {
		t.Fatal(err)
	}
	// Reversed input order and reversed target/module slices must produce
	// byte-identical JSON and identical ManifestHash.
	inAReversed := inA
	inAReversed.Targets = []string{"gles", "wgsl", "gles"}
	inAReversed.Modules = []string{"brdf", "lighting"}
	inAReversed.Outputs = []string{"anisotropy", "sheenColor"}
	m2, err := BuildShaderManifest([]ShaderManifestInput{inB, inAReversed})
	if err != nil {
		t.Fatal(err)
	}

	b1, err := MarshalShaderManifest(m1)
	if err != nil {
		t.Fatal(err)
	}
	b2, err := MarshalShaderManifest(m2)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(b1, b2) {
		t.Fatalf("manifest JSON was not deterministic across input orderings:\n%s\n---\n%s", b1, b2)
	}
	if m1.ManifestHash == "" || m1.ManifestHash != m2.ManifestHash {
		t.Fatalf("ManifestHash mismatch: %q vs %q", m1.ManifestHash, m2.ManifestHash)
	}

	parsed, err := ParseShaderManifest(b1)
	if err != nil {
		t.Fatal(err)
	}
	if len(parsed.Prewarm) != 2 || parsed.Prewarm[0].Material != "SimKernel" || parsed.Prewarm[1].Material != "Rock" {
		t.Fatalf("prewarm priority ordering wrong: %+v", parsed.Prewarm)
	}
	if got, ok := parsed.Lookup(m1.Entries[1].VariantKey); !ok || got.Material != "Rock" || !got.Prewarm.Instanced {
		t.Fatalf("Lookup failed: ok=%v got=%+v", ok, got)
	}
	if byMat := parsed.LookupByMaterial("Rock"); len(byMat) != 1 || byMat[0].Overrides["USE_DETAIL"] != 1 {
		t.Fatalf("LookupByMaterial failed: %+v", byMat)
	}

	// Tampered entry hash must fail Verify().
	tampered := parsed
	tampered.Entries = append([]ShaderManifestEntry(nil), parsed.Entries...)
	tampered.Entries[0].Hash = strings.Repeat("0", 64)
	if err := tampered.Verify(); err == nil {
		t.Fatal("expected Verify to reject tampered manifest")
	}
}

func TestBuildShaderManifestRejectsDuplicateVariantKeys(t *testing.T) {
	in := ShaderManifestInput{
		Source:   "a.sel",
		Backend:  "selena",
		Material: "Mat",
		Kind:     "surface",
		Targets:  []string{"wgsl"},
	}
	if _, err := BuildShaderManifest([]ShaderManifestInput{in, in}); err == nil {
		t.Fatal("expected duplicate variant key error")
	}
}

func TestBuildShaderManifestFromDirScansSelenaAndElioArtifacts(t *testing.T) {
	dir := t.TempDir()
	selJSON, err := os.ReadFile(filepath.Join("..", "scene", "testdata", "selena", "glow.sel.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "shaders"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "shaders", "glow.sel.json"), selJSON, 0o644); err != nil {
		t.Fatal(err)
	}
	elioJSON := `{"version":1,"name":"ocean","sha256":"abc123","kernels":{"step":{"entry":"main","wgsl":"@compute fn main(){}"}},"graphs":{"webgpu/high":{"version":1,"backend":"webgpu"},"webgl2/high":{"version":1,"backend":"webgl2"}}}`
	if err := os.WriteFile(filepath.Join(dir, "shaders", "ocean.elio.json"), []byte(elioJSON), 0o644); err != nil {
		t.Fatal(err)
	}

	m, err := BuildShaderManifestFromDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(m.Entries) != 3 {
		t.Fatalf("got %d entries, want 3: %+v", len(m.Entries), m.Entries)
	}
	if m.Entries[0].Backend != "selena" || m.Entries[0].Material != "Glow" || !m.Entries[0].SpecularMRT {
		t.Fatalf("unexpected selena entry[0]: %+v", m.Entries[0])
	}
	if m.Entries[1].Backend != "selena" || m.Entries[1].Material != "GlowTinted" || !m.Entries[1].SpecularMRT {
		t.Fatalf("unexpected selena entry[1]: %+v", m.Entries[1])
	}
	if m.Entries[2].Backend != "elio" || m.Entries[2].Material != "ocean" || len(m.Entries[2].Targets) != 2 {
		t.Fatalf("unexpected elio entry[2]: %+v", m.Entries[2])
	}
}

func TestShaderManifestVerifyRejectsTamperedStageConstantAndPrewarmFlag(t *testing.T) {
	m, err := BuildShaderManifest([]ShaderManifestInput{{
		Source:   "materials/rock.sel",
		Artifact: "materials/rock.sel.json",
		Backend:  "selena",
		Material: "Rock",
		Kind:     "surface",
		Targets:  []string{"wgsl"},
		TargetPayloads: map[string]string{
			"wgsl": "fn selenaSurface() -> SelenaSurface {}",
		},
		StageConstants: map[string]map[string]float64{
			"fragment": {"USE_DETAIL": 1},
		},
		Prewarm: &ShaderPrewarmSpec{
			Priority:  10,
			Instanced: true,
		},
	}})
	if err != nil {
		t.Fatal(err)
	}
	data, err := MarshalShaderManifest(m)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := ParseShaderManifest(data)
	if err != nil {
		t.Fatal(err)
	}
	if len(parsed.Entries) != 1 || len(parsed.Prewarm) != 1 {
		t.Fatalf("got %d entries and %d prewarm records, want 1 each", len(parsed.Entries), len(parsed.Prewarm))
	}

	// Change one serialized stage constant, leaving the recorded hashes
	// alone: verification must reject it.
	tamperedStage := parsed
	tamperedStage.Entries = append([]ShaderManifestEntry(nil), parsed.Entries...)
	tamperedStage.Entries[0].StageConstants = map[string]map[string]float64{
		"fragment": {"USE_DETAIL": 2},
	}
	if err := tamperedStage.Verify(); err == nil {
		t.Fatal("expected Verify to reject tampered stage constant")
	}
	tamperedData, err := MarshalShaderManifest(tamperedStage)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ParseShaderManifest(tamperedData); err == nil {
		t.Fatal("expected ParseShaderManifest to reject tampered stage constant")
	}

	// Change one prewarm flag, leaving the recorded hashes alone:
	// verification must reject it.
	tamperedPrewarm := parsed
	tamperedPrewarm.Prewarm = append([]ShaderPrewarmEntry(nil), parsed.Prewarm...)
	tamperedPrewarm.Prewarm[0].Instanced = false
	if err := tamperedPrewarm.Verify(); err == nil {
		t.Fatal("expected Verify to reject tampered prewarm flag")
	}
	tamperedData, err = MarshalShaderManifest(tamperedPrewarm)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ParseShaderManifest(tamperedData); err == nil {
		t.Fatal("expected ParseShaderManifest to reject tampered prewarm flag")
	}
}
