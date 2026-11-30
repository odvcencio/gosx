package assetpipe

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	"m31labs.dev/gosx/render/bundle/ktx2"
)

func TestWave3BSupportedActionsUnifiedAndTextureOptionsHonored(t *testing.T) {
	actions := SupportedActions()
	for _, want := range []string{
		"prefilter-ibl-ggx",
		"generate-split-sum-lut",
		"build-lod-stack",
		"optimize-mesh",
		"texture-transcode-ktx2",
		"generate-mips",
	} {
		if !slices.Contains(actions, want) {
			t.Fatalf("SupportedActions() missing %q: %v", want, actions)
		}
	}

	srcDir := t.TempDir()
	outDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(srcDir, "albedo.png"), testPNG(t, 16), 0o644); err != nil {
		t.Fatal(err)
	}
	report, err := Plan([]string{srcDir}, Options{})
	if err != nil {
		t.Fatalf("Plan failed: %v", err)
	}

	updatedNoBlock, execReport, err := Execute(report, ExecuteOptions{
		OutputDir: outDir,
		Only:      []string{"texture-transcode-ktx2"},
		Texture: TextureOptions{
			DisableBlockCompression: true,
			MipStream:               true,
			BlockQuality:            "fast",
		},
	})
	if err != nil {
		t.Fatalf("Execute failed: %v", err)
	}
	if execReport.Totals.Executed != 1 || execReport.Totals.Failed != 0 {
		t.Fatalf("unexpected Execute totals: %+v (results=%+v)", execReport.Totals, execReport.Results)
	}

	var prevURI, refURI string
	for _, v := range updatedNoBlock.Assets[0].Variants {
		if !v.Exists() {
			continue
		}
		if v.Kind == "texture-mipstream-preview" {
			prevURI = v.URI
		}
		if v.Kind == "texture-mipstream-refinement" {
			refURI = v.URI
		}
		if v.Kind == "texture" && (v.Format == "bc7-rgba-unorm" || v.Format == "bc7-rgba-srgb") {
			t.Fatalf("DisableBlockCompression should skip BC tier variants, got %+v", v)
		}
	}
	if prevURI == "" || refURI == "" {
		t.Fatalf("expected MipStream preview & refinement variants, got %+v", updatedNoBlock.Assets[0].Variants)
	}
	prevBytes, err := os.ReadFile(filepath.Join(outDir, filepath.FromSlash(prevURI)))
	if err != nil {
		t.Fatal(err)
	}
	refBytes, err := os.ReadFile(filepath.Join(outDir, filepath.FromSlash(refURI)))
	if err != nil {
		t.Fatal(err)
	}
	kvPrev, err := ktx2.KeyValues(prevBytes)
	if err != nil {
		t.Fatal(err)
	}
	kvRef, err := ktx2.KeyValues(refBytes)
	if err != nil {
		t.Fatal(err)
	}
	if kvPrev["GoSXMipChain"] == "" || kvPrev["GoSXMipChain"] != kvRef["GoSXMipChain"] {
		t.Fatalf("expected matching GoSXMipChain KVD across preview/refinement: %q vs %q", kvPrev["GoSXMipChain"], kvRef["GoSXMipChain"])
	}
}
