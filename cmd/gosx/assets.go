package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"m31labs.dev/gosx/assetpipe"
)

func cmdAssets() {
	if err := runAssetsCommand(os.Args[2:], os.Stdout); err != nil {
		fmt.Fprintf(os.Stderr, "assets error: %v\n", err)
		os.Exit(1)
	}
}

func runAssetsCommand(args []string, stdout io.Writer) error {
	if len(args) == 0 {
		return runAssetPlanCommand(nil, stdout)
	}
	switch args[0] {
	case "plan":
		return runAssetPlanCommand(args[1:], stdout)
	case "build":
		return runAssetBuildCommand(args[1:], stdout)
	case "execute":
		return runAssetExecuteCommand(args[1:], stdout)
	case "help", "-h", "--help":
		assetsUsage(stdout)
		return nil
	default:
		return fmt.Errorf("unknown assets subcommand %q\nrun 'gosx assets help' for usage", args[0])
	}
}

func runAssetPlanCommand(args []string, stdout io.Writer) error {
	if len(args) > 0 && isHelpArg(args[0]) {
		assetPlanUsage(stdout)
		return nil
	}
	fs := flag.NewFlagSet("gosx assets plan", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	jsonOut := fs.Bool("json", false, "emit JSON")
	writePath := fs.String("write", "", "write JSON report to a file")
	maxProbeMB := fs.Int64("max-probe-mb", assetpipe.DefaultMaxProbeBytes>>20, "maximum bytes to read per probed asset, in MiB")
	quantizeBits := fs.Int("quantize-bits", 12, "KHR_mesh_quantization bit width to plan for vertex/transform streams")
	previewBits := fs.Int("preview-bits", 0, "optional preview quantization bit width")
	if err := fs.Parse(args); err != nil {
		return err
	}
	roots := fs.Args()
	if len(roots) == 0 {
		roots = []string{"."}
	}
	report, err := assetpipe.Plan(roots, assetpipe.Options{
		MaxProbeBytes:       *maxProbeMB << 20,
		QuantizeBitWidth:    *quantizeBits,
		QuantizePreviewBits: *previewBits,
	})
	if err != nil {
		return err
	}
	data, err := json.MarshalIndent(report, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal asset plan: %w", err)
	}
	if *writePath != "" {
		if dir := filepath.Dir(*writePath); dir != "." {
			if err := os.MkdirAll(dir, 0755); err != nil {
				return fmt.Errorf("create report directory: %w", err)
			}
		}
		if err := os.WriteFile(*writePath, data, 0644); err != nil {
			return fmt.Errorf("write %s: %w", *writePath, err)
		}
	}
	if *jsonOut {
		_, err = stdout.Write(append(data, '\n'))
		return err
	}
	printAssetPlan(stdout, report)
	return nil
}

func assetPlanUsage(w io.Writer) {
	fmt.Fprintf(w, `gosx assets plan - Plan Scene3D asset optimization work

Usage:
  gosx assets plan [--json] [--write <path>] [path...]

`)
}

func printAssetPlan(w io.Writer, report assetpipe.Report) {
	fmt.Fprintf(w, "Scene asset plan: %d assets, %d bytes, %d variants, %d optimization actions\n",
		report.Totals.Assets, report.Totals.Bytes, report.Totals.Variants, report.Totals.OptimizationActions)
	if report.Totals.Assets == 0 {
		return
	}
	fmt.Fprintf(w, "  glb=%d gltf=%d ktx2=%d textures=%d environments=%d audio=%d usdz=%d shaders=%d\n",
		report.Totals.GLB, report.Totals.GLTF, report.Totals.KTX2, report.Totals.Texture,
		report.Totals.Environment, report.Totals.Audio, report.Totals.USDZ, report.Totals.Shader)
	for _, asset := range report.Assets {
		fmt.Fprintf(w, "\n%s [%s, %d bytes]\n", asset.Path, asset.Kind, asset.Bytes)
		for _, warning := range asset.Warnings {
			fmt.Fprintf(w, "  warning: %s\n", warning)
		}
		for _, action := range asset.Actions {
			status := action.Status
			if status == "" {
				status = "candidate"
			}
			reason := strings.TrimSpace(action.Reason)
			if reason == "" {
				fmt.Fprintf(w, "  - %s (%s)\n", action.Name, status)
			} else {
				fmt.Fprintf(w, "  - %s (%s): %s\n", action.Name, status, reason)
			}
		}
		for _, variant := range asset.Variants {
			label := strings.TrimSpace(variant.Compression)
			if label == "" {
				label = strings.TrimSpace(variant.Kind)
			}
			if label == "" {
				label = "variant"
			}
			fmt.Fprintf(w, "    -> %s [%s]\n", variant.URI, label)
		}
	}
}

func assetsUsage(w io.Writer) {
	fmt.Fprintf(w, `gosx assets - Plan build-time optimization for Scene3D assets

Usage:
  gosx assets plan [--json] [--write report.json] [path...]
  gosx assets build [flags] [path|spec.json...]
  gosx assets execute [flags] [path...]

Run 'gosx assets build --help' or 'gosx assets execute --help' for subcommand details.

Examples:
  gosx assets plan public
  gosx assets plan --json --quantize-bits 10 public/assets

`)
}

func writeBuildSceneAssetPlan(projectDir, distDir string) (*assetpipe.Report, error) {
	publicDir := filepath.Join(projectDir, "public")
	if !isDir(publicDir) {
		return nil, nil
	}
	report, err := assetpipe.Plan([]string{publicDir}, assetpipe.Options{})
	if err != nil {
		return nil, err
	}
	if report.Totals.Assets == 0 {
		return nil, nil
	}
	data, err := json.MarshalIndent(report, "", "  ")
	if err != nil {
		return nil, fmt.Errorf("marshal scene asset plan: %w", err)
	}
	path := filepath.Join(distDir, "scene-assets.json")
	if err := os.WriteFile(path, data, 0644); err != nil {
		return nil, fmt.Errorf("write scene asset plan: %w", err)
	}
	return &report, nil
}

func runAssetExecuteCommand(args []string, stdout io.Writer) error {
	if len(args) > 0 && isHelpArg(args[0]) {
		fmt.Fprintf(stdout, `gosx assets execute - Materialize planned Scene3D asset variants

Usage:
  gosx assets execute [--out dir] [--only a,b] [--variant-manifest] [--mip-stream] [--mip-stream-split N] [--no-block-compression] [--block-quality fast|balanced|best] [--cache-dir dir] [--no-cache] [--json] [path...]

`)
		return nil
	}
	fs := flag.NewFlagSet("gosx assets execute", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	out := fs.String("out", "", "output directory for generated variants (defaults to writing alongside sources)")
	only := fs.String("only", "", "comma-separated subset of actions to execute")
	variantManifest := fs.Bool("variant-manifest", true, "write variants.manifest.json in the output directory (or first root)")
	mipStream := fs.Bool("mip-stream", false, "emit disjoint BC7 mip-stream preview/refinement pairs")
	mipStreamSplit := fs.Int("mip-stream-split", 0, "first mip level placed into mipstream-preview (default 2)")
	noBlock := fs.Bool("no-block-compression", false, "disable BC block-compressed KTX2 variants")
	blockQuality := fs.String("block-quality", "balanced", "block encoder effort: fast, balanced, or best")
	cacheDir := fs.String("cache-dir", "", "directory for the incremental asset build cache")
	noCache := fs.Bool("no-cache", false, "disable reading and writing the incremental build cache")
	jsonOut := fs.Bool("json", false, "print execution report as JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	roots := fs.Args()
	if len(roots) == 0 {
		roots = []string{"."}
	}
	var onlyList []string
	for _, part := range strings.Split(*only, ",") {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			onlyList = append(onlyList, trimmed)
		}
	}
	switch strings.ToLower(strings.TrimSpace(*blockQuality)) {
	case "", "fast", "balanced", "best":
	default:
		return fmt.Errorf("--block-quality %q must be fast, balanced, or best", *blockQuality)
	}

	plan, err := assetpipe.Plan(roots, assetpipe.Options{})
	if err != nil {
		return err
	}
	updated, execReport, err := assetpipe.Execute(plan, assetpipe.ExecuteOptions{
		OutputDir: *out,
		Only:      onlyList,
		CacheDir:  *cacheDir,
		NoCache:   *noCache,
		Texture: assetpipe.TextureOptions{
			BlockQuality:            strings.ToLower(strings.TrimSpace(*blockQuality)),
			DisableBlockCompression: *noBlock,
			MipStream:               *mipStream,
			MipStreamSplit:          *mipStreamSplit,
		},
	})
	if err != nil {
		return err
	}
	if *variantManifest {
		manifestDir := strings.TrimSpace(*out)
		if manifestDir == "" && len(updated.Roots) > 0 {
			manifestDir = updated.Roots[0]
		}
		if manifestDir != "" {
			if err := writeVariantManifestFile(updated, filepath.Join(manifestDir, "variants.manifest.json")); err != nil {
				return err
			}
		}
	}
	if *jsonOut {
		payload := struct {
			Report    assetpipe.Report          `json:"report"`
			Execution assetpipe.ExecutionReport `json:"execution"`
		}{Report: updated, Execution: execReport}
		data, err := json.MarshalIndent(payload, "", "  ")
		if err != nil {
			return fmt.Errorf("marshal execution report: %w", err)
		}
		if _, err := stdout.Write(append(data, '\n')); err != nil {
			return err
		}
	} else {
		fmt.Fprintf(stdout, "Executed %d asset action(s) (%d skipped, %d failed), %d output file(s), %d bytes\n",
			execReport.Totals.Executed, execReport.Totals.Skipped, execReport.Totals.Failed,
			execReport.Totals.OutputFiles, execReport.Totals.OutputBytes)
	}
	if execReport.Totals.Failed > 0 {
		return fmt.Errorf("%d asset execution action(s) failed", execReport.Totals.Failed)
	}
	return nil
}

func runProjectBuildAssets(projectDir, distDir string, cfg projectBuildAssets, stdout io.Writer) error {
	if !cfg.Enabled {
		return nil
	}
	roots := make([]string, 0, len(cfg.Roots))
	for _, r := range cfg.Roots {
		if trimmed := strings.TrimSpace(r); trimmed != "" {
			if filepath.IsAbs(trimmed) {
				roots = append(roots, trimmed)
			} else {
				roots = append(roots, filepath.Join(projectDir, filepath.FromSlash(trimmed)))
			}
		}
	}
	if len(roots) == 0 {
		publicDir := filepath.Join(projectDir, "public")
		if !isDir(publicDir) {
			return nil
		}
		roots = []string{publicDir}
	}
	outDir := strings.TrimSpace(cfg.Out)
	if outDir == "" {
		outDir = filepath.Join(distDir, "assets")
	} else if !filepath.IsAbs(outDir) {
		outDir = filepath.Join(projectDir, filepath.FromSlash(outDir))
	}
	plan, err := assetpipe.Plan(roots, assetpipe.Options{})
	if err != nil {
		return err
	}
	if plan.Totals.Assets == 0 {
		return nil
	}
	cacheDir := strings.TrimSpace(cfg.CacheDir)
	if cacheDir != "" && !filepath.IsAbs(cacheDir) {
		cacheDir = filepath.Join(projectDir, filepath.FromSlash(cacheDir))
	}
	updated, execReport, err := assetpipe.Execute(plan, assetpipe.ExecuteOptions{
		OutputDir: outDir,
		Only:      append([]string(nil), cfg.Only...),
		CacheDir:  cacheDir,
		NoCache:   cfg.NoCache,
		Texture: assetpipe.TextureOptions{
			DisableBlockCompression: cfg.DisableBlockCompression,
			BlockQuality:            strings.ToLower(strings.TrimSpace(cfg.BlockQuality)),
			MipStream:               cfg.MipStream,
			MipStreamSplit:          cfg.MipStreamSplit,
		},
	})
	if err != nil {
		return err
	}
	if cfg.variantManifestEnabled() {
		if err := writeVariantManifestFile(updated, filepath.Join(outDir, "variants.manifest.json")); err != nil {
			return err
		}
	}
	fmt.Fprintf(stdout, "    Scene assets execute: %d action(s) (%d skipped, %d failed), %d file(s) → %s\n",
		execReport.Totals.Executed, execReport.Totals.Skipped, execReport.Totals.Failed,
		execReport.Totals.OutputFiles, outDir)
	if execReport.Totals.Failed > 0 {
		return fmt.Errorf("%d asset execution action(s) failed", execReport.Totals.Failed)
	}
	return nil
}

func writeVariantManifestFile(report assetpipe.Report, path string) error {
	vm := assetpipe.BuildVariantManifest(report)
	data, err := json.MarshalIndent(vm, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal variant manifest: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fmt.Errorf("create variant manifest dir: %w", err)
	}
	if err := os.WriteFile(path, append(data, '\n'), 0o644); err != nil {
		return fmt.Errorf("write variant manifest: %w", err)
	}
	return nil
}
