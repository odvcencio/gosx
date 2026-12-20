package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx/assetpipe"
)

func TestRunAssetsPlanCommandJSON(t *testing.T) {
	dir := t.TempDir()
	mustWriteFile(t, filepath.Join(dir, "public", "env", "studio.hdr"), "#?RADIANCE\n")

	var out bytes.Buffer
	if err := runAssetsCommand([]string{"plan", "--json", dir}, &out); err != nil {
		t.Fatal(err)
	}
	var report assetpipe.Report
	if err := json.Unmarshal(out.Bytes(), &report); err != nil {
		t.Fatalf("decode report: %v\n%s", err, out.String())
	}
	if report.Totals.Assets != 1 || report.Totals.Environment != 1 {
		t.Fatalf("unexpected totals: %+v", report.Totals)
	}
	if got := report.Assets[0].Path; got != "public/env/studio.hdr" {
		t.Fatalf("asset path = %q", got)
	}
}

func TestRunAssetsPlanCommandHumanSummary(t *testing.T) {
	dir := t.TempDir()
	mustWriteFile(t, filepath.Join(dir, "public", "audio", "hit.ogg"), "ogg")

	var out bytes.Buffer
	if err := runAssetsCommand([]string{"plan", dir}, &out); err != nil {
		t.Fatal(err)
	}
	text := out.String()
	for _, snippet := range []string{
		"Scene asset plan: 1 assets",
		"public/audio/hit.ogg [audio",
		"positional-audio-node",
		"public/audio/hit.opus",
	} {
		if !strings.Contains(text, snippet) {
			t.Fatalf("expected %q in output:\n%s", snippet, text)
		}
	}
}

func TestWriteBuildSceneAssetPlanWritesDistReport(t *testing.T) {
	projectDir := t.TempDir()
	distDir := filepath.Join(t.TempDir(), "dist")
	if err := os.MkdirAll(distDir, 0755); err != nil {
		t.Fatal(err)
	}
	mustWriteFile(t, filepath.Join(projectDir, "public", "textures", "albedo.png"), "png")

	report, err := writeBuildSceneAssetPlan(projectDir, distDir)
	if err != nil {
		t.Fatal(err)
	}
	if report == nil || report.Totals.Texture != 1 {
		t.Fatalf("unexpected report: %+v", report)
	}
	data := readFile(t, filepath.Join(distDir, "scene-assets.json"))
	var decoded assetpipe.Report
	if err := json.Unmarshal([]byte(data), &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.Assets[0].Path != "textures/albedo.png" {
		t.Fatalf("dist report path = %q", decoded.Assets[0].Path)
	}
}

func TestAssetCommandCacheFlagsUsage(t *testing.T) {
	for _, sub := range []string{"build", "execute"} {
		var out bytes.Buffer
		if err := runAssetsCommand([]string{sub, "--help"}, &out); err != nil {
			t.Fatalf("%s --help: %v", sub, err)
		}
		text := out.String()
		for _, flagName := range []string{"--cache-dir", "--no-cache"} {
			if !strings.Contains(text, flagName) {
				t.Fatalf("%s --help missing %q:\n%s", sub, flagName, text)
			}
		}
	}
}

func TestAssetBuildAndExecuteCacheFlags(t *testing.T) {
	src := t.TempDir()
	gridGLB(t, filepath.Join(src, "prop.glb"), 8)
	cacheDir := filepath.Join(t.TempDir(), "build-cache")
	out1, out2, out3 := t.TempDir(), t.TempDir(), t.TempDir()

	var stdout bytes.Buffer
	if err := runAssetsCommand([]string{"build", "--out", out1, "--cache-dir", cacheDir, "--no-lod", "--no-textures", "--no-optimize", "--json", src}, &stdout); err != nil {
		t.Fatalf("build cold: %v\n%s", err, stdout.String())
	}
	modelEntries, err := filepath.Glob(filepath.Join(cacheDir, "models", "*.json"))
	if err != nil || len(modelEntries) == 0 {
		t.Fatalf("expected build cache entry under %s, got %v (err=%v)", cacheDir, modelEntries, err)
	}
	stdout.Reset()
	if err := runAssetsCommand([]string{"build", "--out", out2, "--cache-dir", cacheDir, "--no-lod", "--no-textures", "--no-optimize", "--json", src}, &stdout); err != nil {
		t.Fatalf("build warm: %v\n%s", err, stdout.String())
	}
	b1, err := os.ReadFile(filepath.Join(out1, "prop.glb"))
	if err != nil {
		t.Fatal(err)
	}
	b2, err := os.ReadFile(filepath.Join(out2, "prop.glb"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(b1, b2) {
		t.Fatal("cached build output differs from cold build output")
	}

	noCacheDir := filepath.Join(t.TempDir(), "no-cache")
	stdout.Reset()
	if err := runAssetsCommand([]string{"build", "--out", out3, "--cache-dir", noCacheDir, "--no-cache", "--no-lod", "--no-textures", "--no-optimize", "--json", src}, &stdout); err != nil {
		t.Fatalf("build no-cache: %v\n%s", err, stdout.String())
	}
	if _, err := os.Stat(noCacheDir); !os.IsNotExist(err) {
		t.Fatalf("--no-cache should not create cache directory %s (err=%v)", noCacheDir, err)
	}

	texSrc := t.TempDir()
	writeTinyPNG(t, filepath.Join(texSrc, "albedo.png"))
	execOut := t.TempDir()
	execCache := filepath.Join(t.TempDir(), "exec-cache")

	runExec := func(extra ...string) assetpipe.ActionResult {
		t.Helper()
		args := append([]string{"execute", "--out", execOut, "--only", "generate-mips", "--json"}, extra...)
		args = append(args, texSrc)
		var out bytes.Buffer
		if err := runAssetsCommand(args, &out); err != nil {
			t.Fatalf("execute %v: %v\n%s", args, err, out.String())
		}
		var payload struct {
			Execution assetpipe.ExecutionReport `json:"execution"`
		}
		if err := json.Unmarshal(out.Bytes(), &payload); err != nil {
			t.Fatalf("decode execute output: %v\n%s", err, out.String())
		}
		if len(payload.Execution.Results) != 1 {
			t.Fatalf("unexpected execute results: %+v", payload.Execution.Results)
		}
		return payload.Execution.Results[0]
	}

	cold := runExec("--cache-dir", execCache)
	if cold.Status != assetpipe.StatusSkipped || cold.Metrics["cache"] != "miss" {
		t.Fatalf("execute cold result = %+v, want skipped cache miss", cold)
	}
	warm := runExec("--cache-dir", execCache)
	if warm.Status != assetpipe.StatusSkipped || warm.Metrics["cache"] != "hit" {
		t.Fatalf("execute warm result = %+v, want skipped cache hit", warm)
	}
	execNoCacheDir := filepath.Join(t.TempDir(), "exec-no-cache")
	disabled := runExec("--cache-dir", execNoCacheDir, "--no-cache")
	if disabled.Status != assetpipe.StatusSkipped || disabled.Metrics["cache"] != "" {
		t.Fatalf("execute no-cache result = %+v, want empty cache metric", disabled)
	}
	if _, err := os.Stat(execNoCacheDir); !os.IsNotExist(err) {
		t.Fatalf("execute --no-cache should not create cache directory %s (err=%v)", execNoCacheDir, err)
	}
}

func TestBuildAssetsConfigCacheFields(t *testing.T) {
	projectDir := t.TempDir()
	distDir := filepath.Join(t.TempDir(), "dist")
	writeTinyPNG(t, filepath.Join(projectDir, "public", "albedo.png"))
	mustWriteFile(t, filepath.Join(projectDir, "gosx.config.json"), `{
  "build": {
    "assets": {
      "enabled": true,
      "only": ["generate-mips"],
      "cacheDir": "rel-cache",
      "noCache": false
    }
  }
}`)
	cfg, err := loadProjectConfig(projectDir)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Build.Assets.CacheDir != "rel-cache" || cfg.Build.Assets.NoCache {
		t.Fatalf("unexpected assets config: %+v", cfg.Build.Assets)
	}
	var out bytes.Buffer
	if err := runProjectBuildAssets(projectDir, distDir, cfg.Build.Assets, &out); err != nil {
		t.Fatal(err)
	}
	entries, err := filepath.Glob(filepath.Join(projectDir, "rel-cache", "actions", "*.json"))
	if err != nil || len(entries) != 1 {
		t.Fatalf("expected 1 cached action under rel-cache, got %v (err=%v)", entries, err)
	}

	cfg.Build.Assets.CacheDir = "rel-nocache"
	cfg.Build.Assets.NoCache = true
	if err := runProjectBuildAssets(projectDir, distDir, cfg.Build.Assets, &out); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(projectDir, "rel-nocache")); !os.IsNotExist(err) {
		t.Fatalf("noCache build should not create rel-nocache (err=%v)", err)
	}
}
