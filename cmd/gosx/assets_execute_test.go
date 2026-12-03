package main

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"testing"
)

func writeTinyPNG(t *testing.T, path string) {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 8, 8))
	for y := range 8 {
		for x := range 8 {
			img.Set(x, y, color.RGBA{R: 120, G: 180, B: 220, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestRunAssetsExecuteWritesVariantsAndManifest(t *testing.T) {
	srcDir := t.TempDir()
	outDir := t.TempDir()
	writeTinyPNG(t, filepath.Join(srcDir, "stone.png"))

	var out bytes.Buffer
	if err := runAssetsCommand([]string{
		"execute",
		"--out", outDir,
		"--only", "texture-transcode-ktx2",
		"--no-block-compression",
		"--mip-stream",
		"--block-quality", "fast",
		"--json",
		srcDir,
	}, &out); err != nil {
		t.Fatalf("runAssetsCommand execute failed: %v", err)
	}

	var decoded struct {
		Execution struct {
			Totals struct {
				Executed int `json:"executed"`
				Failed   int `json:"failed"`
			} `json:"totals"`
		} `json:"execution"`
	}
	if err := json.Unmarshal(out.Bytes(), &decoded); err != nil {
		t.Fatalf("decode JSON output: %v\n%s", err, out.String())
	}
	if decoded.Execution.Totals.Executed != 1 || decoded.Execution.Totals.Failed != 0 {
		t.Fatalf("unexpected execution totals: %+v", decoded.Execution.Totals)
	}
	if _, err := os.Stat(filepath.Join(outDir, "variants.manifest.json")); err != nil {
		t.Fatalf("expected variants.manifest.json: %v", err)
	}
}

func TestLoadProjectConfigAssetsValidation(t *testing.T) {
	dir := t.TempDir()
	good := `{"build":{"assets":{"enabled":true,"mipStream":true,"mipStreamSplit":2,"blockQuality":"best","variantManifest":true}}}`
	if err := os.WriteFile(filepath.Join(dir, "gosx.config.json"), []byte(good), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg, err := loadProjectConfig(dir)
	if err != nil {
		t.Fatalf("loadProjectConfig valid assets failed: %v", err)
	}
	if !cfg.Build.Assets.Enabled || !cfg.Build.Assets.MipStream || cfg.Build.Assets.MipStreamSplit != 2 {
		t.Fatalf("unexpected assets config: %+v", cfg.Build.Assets)
	}

	bad := `{"build":{"assets":{"enabled":true,"blockQuality":"ultra"}}}`
	if err := os.WriteFile(filepath.Join(dir, "gosx.config.json"), []byte(bad), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := loadProjectConfig(dir); err == nil {
		t.Fatal("expected loadProjectConfig to reject invalid blockQuality")
	}
}
