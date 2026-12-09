// Command gosx is the GoSX compiler and development tool.
//
// Usage:
//
//	gosx build [--dev|--prod|--offline|--msix|--sign|--scene-budget file] <dir>
//	                              Build GoSX application for production (default)
//	gosx assets plan|build|execute [path...]
//	                              Plan, build, or execute Scene3D/game assets
//	gosx build-runtime [flags] [outdir]   Build TinyGo production WASM runtimes
//	gosx dev [--scene-inspector] <dir>
//	                              Start development server with hot reload
//	gosx detlint <packages>      Check //gosx:deterministic packages for cross-platform hazards
//	gosx desktop [dev] <dir>     Start development server in a native desktop host
//	gosx desktop package         Package a Windows desktop app for direct download
//	gosx export [flags] <dir>    Build a server-less static bundle
//	gosx init [dir]              Scaffold a GoSX application or docs site
//	gosx compile <file.gsx>      Compile GoSX to Go
//	gosx check <file.gsx>        Parse and validate without emitting
//	gosx render <file.gsx>       Render component HTML to stdout
//	gosx fmt <file.gsx|dir>      Format GoSX source files
//	gosx lsp                     Start the GoSX language server over stdio
//	gosx perf [--budget file] <url>
//	                              Profile browser runtime performance
//	gosx ouroboros inventory      Collect O0.2 runtime baseline inventory
//	gosx ouroboros compare        Compare O0.2 browser baseline artifacts
//	gosx perf budget <report> <budget>
//	                              Check saved perf output against budgets
//	gosx release check           Check release metadata consistency
//	gosx scene check             Check Scene3D feature support and budgets
//	gosx scene inspect           Inspect Scene3D feature use and budgets
//	gosx scene validate          Validate SceneIR JSON files
//	gosx voice render|estimate|booth|import|coverage|fragments
//	                              Build game commentary voice clips
//	gosx selena build|check      Compile .sel sources into artifacts / check them
//	gosx size [--json] <dist|build.json>
//	                              Report runtime bundle sizes
//	gosx ui list                 List source-owned UI recipes
//	gosx ui add <recipe>         Install recipe source into an app
//	gosx ui diff <recipe>        Compare installed source with a recipe
package main

import (
	"bytes"
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/format"
	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/route"
	"m31labs.dev/gosx/strictcheck"
	"m31labs.dev/gosx/transpile"
)

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(1)
	}

	cmd := os.Args[1]
	if isHelpArg(cmd) {
		if subcommandHelp(os.Args[2:], os.Stdout) {
			return
		}
		if len(os.Args) > 2 && commandUsage(os.Args[2], os.Stdout) {
			return
		}
		usage()
		return
	}
	if len(os.Args) >= 4 && isHelpArg(os.Args[3]) && subcommandHelp(os.Args[1:3], os.Stdout) {
		return
	}
	if len(os.Args) > 2 && isHelpArg(os.Args[2]) && commandUsage(cmd, os.Stdout) {
		return
	}

	switch cmd {
	case "assets":
		cmdAssets()
	case "budget":
		cmdBudget()
	case "build":
		cmdBuild()
	case "build-runtime":
		cmdBuildRuntime()
	case "dev":
		cmdDev()
	case "detlint":
		cmdDetlint()
	case "deploy":
		cmdDeploy()
	case "desktop":
		cmdDesktop()
	case "export":
		cmdExport()
	case "init":
		cmdInit()
	case "compile":
		cmdCompile()
	case "check":
		cmdCheck()
	case "render":
		cmdRender()
	case "fmt", "format":
		cmdFmt()
	case "lsp":
		cmdLSP()
	case "perf":
		cmdPerf()
	case "ouroboros":
		cmdOuroboros()
	case "size", "size-report":
		cmdSizeReport()
	case "ui":
		cmdUI()
	case "visual":
		cmdVisual()
	case "repl":
		cmdRepl()
	case "release":
		cmdRelease()
	case "scene":
		cmdScene()
	case "selena":
		cmdSelena()
	case "voice":
		cmdVoice()
	case "version":
		fmt.Printf("gosx v%s\n", gosx.Version)
	case "help", "-h", "--help":
		usage()
	default:
		fatal("unknown command: %s\nrun 'gosx help' for usage", cmd)
	}
}

func isHelpArg(arg string) bool {
	switch arg {
	case "help", "-h", "--help":
		return true
	default:
		return false
	}
}

func subcommandHelp(args []string, w io.Writer) bool {
	if len(args) >= 2 && args[0] == "desktop" && args[1] == "package" {
		desktopPackageUsage(w)
		return true
	}
	return false
}

func commandUsage(cmd string, w io.Writer) bool {
	switch cmd {
	case "deploy":
		deployUsage(w)
	case "assets":
		assetsUsage(w)
	case "build":
		fmt.Fprintf(w, `gosx build - Build GoSX applications for production

Usage:
  gosx build [--dev|--prod|--go-wasm-only|--offline|--msix|--sign] [--output dir] [--appinstaller <uri>] [--scene-budget file] [--islands-backend vm|auto] [--cpu-profile file] [--perf-app ID] [--go-tags a,b] <dir>

Production is the default. Use --dev for development assets.
--prod is accepted for compatibility and has no effect.

`)
	case "build-runtime":
		fmt.Fprintf(w, `gosx build-runtime - Build TinyGo production WASM runtimes

Usage:
  gosx build-runtime [--ouroboros-out dir --inventory file --root dir] [outdir]

Flags:
  --ouroboros-out dir  Write a canonical, write-once runtime evidence receipt
  --inventory file     Bind canonical evidence to a source inventory
  --root dir           Repository root used for both compilation and evidence

`)
	case "dev":
		fmt.Fprintf(w, `gosx dev - Start development server with hot reload

Usage:
  gosx dev [--scene-inspector] [dir]

`)
	case "desktop":
		fmt.Fprintf(w, `gosx desktop - Run a GoSX app in a native desktop host

Usage:
  gosx desktop [flags] [dev [dir]]
  gosx desktop --url <url>
  gosx desktop --html <html>
  gosx desktop package --input <staged-app> --config <config.json> [flags]

`)
	case "detlint":
		detlintUsage(w)
	case "export":
		fmt.Fprintf(w, `gosx export - Build a static bundle that needs no Go server

Runs the production build (content-hashed assets and the best available WASM runtime) and keeps
dist/static. Every URL in the bundle is relative to its page, so the folder
runs from any path on any static host. Fails when a page cannot be exported.

Usage:
  gosx export [--zip[=path]] [--out=dir] [--precompressed=false]
              [--single-file[=path]] [--go-tags=a,b] [dir]

Flags:
  --zip                    also write dist/static.zip (index.html at the archive root)
  --zip=path               write the archive to path
  --out=dir                also write the static bundle to dir. The folder must be
                           missing, empty, or a previous export (it has index.html);
                           its old contents are replaced
  --precompressed=false    leave the .gz and .br copies out of the exported folder
                           (dir with --out, else dist/static). Default: true
  --single-file            also write one HTML file that runs from disk (file://)
                           or any HTTP path: dist/static.html
  --single-file=path       write that file to path
  --go-tags=a,b            build the project's build.goWASM entries with these Go build
                           tags (the runtime and server builds do not get them)

`)
	case "init":
		initUsage(w)
	case "compile":
		fmt.Fprintf(w, `gosx compile - Compile .gsx source to Go

Usage:
  gosx compile <file.gsx>

`)
	case "check":
		fmt.Fprintf(w, `gosx check - Parse and validate .gsx source

Usage:
  gosx check [--types] <file.gsx>

Flags:
  --types  Also run the go/types oracle over the package (experimental)

`)
	case "render":
		fmt.Fprintf(w, `gosx render - Render component HTML to stdout

Usage:
  gosx render <file.gsx> [component]

`)
	case "fmt", "format":
		fmtUsage(w)
	case "lsp":
		fmt.Fprintf(w, `gosx lsp - Start the GoSX language server over stdio

Usage:
  gosx lsp

`)
	case "budget":
		budgetUsage(w)
	case "perf":
		fmt.Fprintf(w, `gosx perf - Profile browser runtime performance

Usage:
  gosx perf [flags] <url>
  gosx perf compare <base.json> <next.json> [flags]
  gosx perf budget <report.json> <budget.json>

`)
	case "ouroboros":
		ouroborosUsage(w)
	case "size", "size-report":
		sizeUsage(w)
	case "ui":
		uiUsage(w)
	case "visual":
		visualUsage(w)
	case "repl":
		fmt.Fprintf(w, `gosx repl - Interactive browser runtime explorer

Usage:
  gosx repl [url]

	`)
	case "release":
		releaseUsage(w)
	case "scene":
		sceneUsage(w)
	case "selena":
		selenaUsage(w)
	case "voice":
		voiceUsage(w)
	case "version":
		fmt.Fprintf(w, `gosx version - Print version

Usage:
  gosx version

`)
	default:
		return false
	}
	return true
}

func usage() {
	fmt.Fprintf(os.Stderr, `gosx - Go-native web application platform

Usage:
  gosx <command> [arguments]

Commands:
  build [--dev|--prod|--offline|--msix|--sign] [--appinstaller <uri>] <dir>
                       Build GoSX application for production (default)
  assets plan|build|execute [path...]
                       Plan, build, or execute Scene3D/game assets
  build-runtime [--ouroboros-out dir --inventory file --root dir] [outdir]
                       Build TinyGo production WASM runtimes
  dev [--scene-inspector] <dir>
                       Start development server with hot reload
  detlint <packages>   Check //gosx:deterministic packages for cross-platform hazards
  deploy check [--json] <dist>
                       Validate a built server bundle before deployment
  desktop [dev|package] <dir>
                       Start dev server in a native desktop host or package app
  export <dir>         Pre-render static GoSX pages
  init [dir]           Scaffold a GoSX application or docs site
  compile <file>       Compile .gsx file to Go
  check <file>         Parse and validate
  render <file> [comp] Render component to HTML
  fmt <path>           Format GoSX source files
  lsp                  Start the GoSX language server
  voice <subcommand>   Record or render commentary voice clips (gosx voice help)
  budget derive        Derive performance allocations
  budget explain       Explain performance allocations
  perf [--budget file] <url>
                       Profile browser runtime performance
  ouroboros inventory  Collect O0.2 runtime baseline inventory
  ouroboros compare    Compare O0.2 browser baseline artifacts
  perf budget <report> <budget>
                       Check saved perf output against budgets
  size [--json] <dist|build.json>
                       Report runtime bundle sizes
  ui list              List the local source-owned UI recipe catalog
  ui add <recipe>      Install readable recipe source into an app
  ui diff <recipe>     Compare installed source with the catalog
  visual <url>         Pixel-level visual regression testing
  repl <url>           Interactive browser runtime explorer
  release check        Check release metadata consistency
  scene check          Check Scene3D feature support and budgets
  scene inspect        Inspect Scene3D feature use and budgets
  scene validate       Validate SceneIR JSON files
  selena build         Compile .sel sources into <file>.sel.json artifacts
  selena check         Fail when a Selena artifact is missing or stale
  version              Print version

Init templates:
  gosx init my-app
  gosx init my-docs --template docs

`)
}

func cmdBuild() {
	if len(os.Args) < 3 {
		fmt.Fprintln(os.Stderr, "Usage: gosx build [--dev|--prod|--go-wasm-only|--offline|--msix|--sign] [--output dir] [--appinstaller <uri>] [--scene-budget file] [--islands-backend vm|auto] [--cpu-profile file] [--perf-app ID] [--go-tags a,b] <dir>")
		os.Exit(1)
	}
	dir, opts, err := parseBuildArgs(os.Args[2:])
	if err == nil {
		err = RunBuildWithOptions(dir, opts)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "build error: %v\n", err)
		os.Exit(1)
	}
}

func parseBuildArgs(args []string) (string, BuildOptions, error) {
	opts := BuildOptions{}
	dir := ""
	for i := 0; i < len(args); i++ {
		arg := args[i]
		switch arg {
		case "--dev":
			opts.Dev = true
		case "--prod":
			// Compatibility alias: production is already the default.
		case "--go-wasm-only":
			opts.GoWASMOnly = true
		case "--runtime-chunks":
			i++
			if i >= len(args) {
				return "", opts, fmt.Errorf("--runtime-chunks requires chunk names")
			}
			chunks, err := parseRuntimeChunks(args[i])
			if err != nil {
				return "", opts, err
			}
			opts.RuntimeChunks = chunks
		case "--go-tags":
			i++
			if i >= len(args) {
				return "", opts, fmt.Errorf("--go-tags requires tags")
			}
			tags, err := parseGoTags(args[i])
			if err != nil {
				return "", opts, err
			}
			opts.GoTags = tags
		case "--output":
			i++
			if i >= len(args) {
				return "", opts, fmt.Errorf("--output requires a directory")
			}
			opts.OutputDir = args[i]
		case "--offline":
			opts.Offline = true
		case "--msix":
			opts.MSIX = true
		case "--sign":
			opts.Sign = true
			opts.MSIX = true
		case "--appinstaller":
			i++
			if i >= len(args) {
				return "", opts, fmt.Errorf("--appinstaller requires a URI")
			}
			opts.AppInstallerURI = args[i]
		case "--islands-backend", "--cpu-profile":
			i++
			if i >= len(args) {
				return "", opts, fmt.Errorf("%s requires a value", arg)
			}
			if arg == "--islands-backend" {
				opts.IslandsBackend = args[i]
			} else {
				opts.CPUProfile = args[i]
			}
		case "--scene-budget":
			i++
			if i >= len(args) {
				return "", opts, fmt.Errorf("--scene-budget requires a file")
			}
			opts.SceneBudgetPath = args[i]
		case "--scene-budget-strict":
			opts.SceneBudgetStrict = true
		case "--perf-app":
			i++
			if i >= len(args) {
				return "", opts, fmt.Errorf("--perf-app requires an app ID")
			}
			opts.PerfAppID = args[i]
		default:
			if strings.HasPrefix(arg, "--output=") {
				opts.OutputDir = strings.TrimPrefix(arg, "--output=")
				continue
			}
			if strings.HasPrefix(arg, "--runtime-chunks=") {
				chunks, err := parseRuntimeChunks(strings.TrimPrefix(arg, "--runtime-chunks="))
				if err != nil {
					return "", opts, err
				}
				opts.RuntimeChunks = chunks
				continue
			}
			if strings.HasPrefix(arg, "--islands-backend=") {
				opts.IslandsBackend = strings.TrimPrefix(arg, "--islands-backend=")
				continue
			}
			if strings.HasPrefix(arg, "--cpu-profile=") {
				opts.CPUProfile = strings.TrimPrefix(arg, "--cpu-profile=")
				continue
			}
			if strings.HasPrefix(arg, "--appinstaller=") {
				opts.AppInstallerURI = strings.TrimPrefix(arg, "--appinstaller=")
				continue
			}
			if strings.HasPrefix(arg, "--go-tags=") {
				tags, err := parseGoTags(strings.TrimPrefix(arg, "--go-tags="))
				if err != nil {
					return "", opts, err
				}
				opts.GoTags = tags
				continue
			}
			if strings.HasPrefix(arg, "--scene-budget=") {
				opts.SceneBudgetPath = strings.TrimPrefix(arg, "--scene-budget=")
				continue
			}
			if strings.HasPrefix(arg, "--") {
				return "", opts, fmt.Errorf("unknown flag %s", arg)
			}
			dir = arg
		}
	}
	if dir == "" {
		return "", opts, fmt.Errorf("missing app directory")
	}
	return dir, opts, nil
}

func cmdDev() {
	dir := "."
	options := DevOptions{}
	for i := 2; i < len(os.Args); i++ {
		arg := os.Args[i]
		switch arg {
		case "--scene-inspector":
			options.SceneInspector = true
		default:
			if strings.HasPrefix(arg, "-") {
				fmt.Fprintf(os.Stderr, "gosx dev: unknown flag %s\n", arg)
				os.Exit(1)
			}
			dir = arg
		}
	}
	if err := RunDevWithOptions(dir, options); err != nil {
		fmt.Fprintf(os.Stderr, "gosx dev: %v\n", err)
		os.Exit(1)
	}
}

func cmdExport() {
	dir, opts, err := parseExportArgs(os.Args[2:])
	if err != nil {
		fmt.Fprintf(os.Stderr, "gosx export: %v\n", err)
		os.Exit(1)
	}
	if err := RunExportWithOptions(dir, opts); err != nil {
		fmt.Fprintf(os.Stderr, "gosx export: %v\n", err)
		os.Exit(1)
	}
}

// parseExportArgs reads the arguments after "gosx export".
func parseExportArgs(args []string) (string, ExportOptions, error) {
	dir := "."
	opts := ExportOptions{}
	for _, arg := range args {
		switch {
		case arg == "--zip":
			opts.Zip = "auto"
		case strings.HasPrefix(arg, "--zip="):
			opts.Zip = strings.TrimPrefix(arg, "--zip=")
		case arg == "--out" || arg == "--out=":
			return "", opts, fmt.Errorf("--out needs a folder: --out=<dir>")
		case strings.HasPrefix(arg, "--out="):
			opts.Out = strings.TrimPrefix(arg, "--out=")
		case arg == "--precompressed":
			v := true
			opts.Precompressed = &v
		case strings.HasPrefix(arg, "--precompressed="):
			v, err := strconv.ParseBool(strings.TrimPrefix(arg, "--precompressed="))
			if err != nil {
				return "", opts, fmt.Errorf("--precompressed takes true or false, got %q", strings.TrimPrefix(arg, "--precompressed="))
			}
			opts.Precompressed = &v
		case arg == "--single-file":
			opts.SingleFile = "auto"
		case arg == "--single-file=":
			return "", opts, fmt.Errorf("--single-file= needs a path; use --single-file for dist/static.html")
		case strings.HasPrefix(arg, "--single-file="):
			opts.SingleFile = strings.TrimPrefix(arg, "--single-file=")
		case strings.HasPrefix(arg, "--go-tags"):
			if !strings.HasPrefix(arg, "--go-tags=") {
				return "", opts, fmt.Errorf("unknown flag %s", arg)
			}
			tags, err := parseGoTags(strings.TrimPrefix(arg, "--go-tags="))
			if err != nil {
				return "", opts, err
			}
			opts.GoTags = tags
		case strings.HasPrefix(arg, "-"):
			return "", opts, fmt.Errorf("unknown flag %s", arg)
		default:
			dir = arg
		}
	}
	return dir, opts, nil
}

func cmdCompile() {
	file := requireArg(2, "compile")
	source, err := os.ReadFile(file)
	if err != nil {
		fatal("read %s: %v", file, err)
	}

	output, err := compileGSX(source, file)
	if err != nil {
		fatal("compile: %s:%v", file, err)
	}
	fmt.Print(output)
}

const generatedGSXPrefix = "// Code generated by gosx compile from "
const generatedGSXSuffix = ". DO NOT EDIT."

func compileGSX(source []byte, file string) (string, error) {
	output, err := transpile.Transpile(source, transpile.Options{SourceFile: file})
	if err != nil {
		return "", err
	}
	path, err := filepath.Abs(file)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%s%q%s\n\n%s", generatedGSXPrefix, filepath.ToSlash(path), generatedGSXSuffix, output), nil
}

func cmdCheck() {
	fs := flag.NewFlagSet("gosx check", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	// --types is opt-in (gosx#typeoracle milestone 1): a real go/types pass
	// over the package's strict projection plus its sibling .go files,
	// beside strictcheck's own go/ast-based checks rather than in place of
	// them. Opt-in until it has run clean across enough real gosx code to
	// trust as a default -- see internal/typeoracle's package doc for the
	// design, and this slice's own report for what running it over
	// examples/ found.
	withTypes := fs.Bool("types", false, "also run the go/types oracle over the package (experimental; internal/typeoracle)")
	if err := fs.Parse(os.Args[2:]); err != nil {
		fatal("check: %v", err)
	}
	if fs.NArg() < 1 {
		fatal("check requires a file argument")
	}
	file := fs.Arg(0)
	if err := runCheck(file, os.Stderr); err != nil {
		fatal("check: %v", err)
	}
	if *withTypes {
		if err := runCheckTypes(file, os.Stderr); err != nil {
			fatal("check: %v", err)
		}
	}
}

func runCheck(file string, stderr io.Writer) error {
	if err := checkVersionSkew(filepath.Dir(file)); err != nil {
		return err
	}
	source, err := os.ReadFile(file)
	if err != nil {
		return fmt.Errorf("read %s: %w", file, err)
	}

	prog, err := gosx.Compile(source)
	if err != nil {
		return fmt.Errorf("%s:%w", file, err)
	}
	prog.Dir = filepath.Dir(file)
	if len(prog.Components) == 0 {
		tree, lang, err := gosx.Parse(source)
		if err == nil {
			err = gosx.DescribeMissingComponents(tree.RootNode(), source, lang)
		}
		if err != nil {
			return fmt.Errorf("%s:%w", file, err)
		}
	}
	// Warnings (gosx#249) are collected and printed regardless of whether
	// the check itself passes or fails below -- a warning never changes
	// this command's exit code; see strictcheck.Options.Warnings' doc
	// comment for why that split exists.
	var warnings []ir.Diagnostic
	checkErr := strictcheck.CheckFileWithOptions(context.Background(), file, strictcheck.Options{Warnings: &warnings})
	printCheckWarnings(stderr, warnings)
	if checkErr != nil {
		return checkErr
	}
	for i, component := range prog.Components {
		if !component.IsIsland {
			continue
		}
		if _, err := ir.LowerIsland(prog, i); err != nil {
			return fmt.Errorf("lower island %s: %w", component.Name, err)
		}
	}
	// Advisory findings (an untyped legacy component, gosx#249's own
	// checks 1/2/4/5) already printed above by printCheckWarnings:
	// strictcheck.CheckFileWithOptions' Warnings collection runs
	// ir.ValidateWarnings per file (see strictcheck/warnings.go), so a
	// second, direct ir.ValidateWarnings(prog) call here would print every
	// one of those findings twice.
	fmt.Fprintf(stderr, "ok: %d components\n", len(prog.Components))
	for _, c := range prog.Components {
		fmt.Fprintf(stderr, "  %s", c.Name)
		if c.PropsType != "" {
			fmt.Fprintf(stderr, "(%s)", c.PropsType)
		}
		fmt.Fprintln(stderr)
	}
	return nil
}

func cmdRender() {
	file := requireArg(2, "render")
	componentName := ""
	if len(os.Args) > 3 {
		componentName = os.Args[3]
	}
	if err := runRender(file, componentName, os.Stdout); err != nil {
		fatal("render: %v", err)
	}
}

func runRender(file, componentName string, stdout io.Writer) error {
	if err := strictcheck.CheckFile(context.Background(), file); err != nil {
		return err
	}
	source, err := os.ReadFile(file)
	if err != nil {
		return fmt.Errorf("read %s: %w", file, err)
	}

	prog, err := gosx.Compile(source)
	if err != nil {
		return fmt.Errorf("compile: %w", err)
	}

	if componentName == "" && len(prog.Components) > 0 {
		componentName = prog.Components[0].Name
	}
	if componentName == "" {
		return fmt.Errorf("no components found")
	}

	// route.RenderProgramComponent is the single server-side IR renderer. The
	// old render.HTML was a second implementation of the same walk, so it was
	// removed. Output is compact instead of indented.
	html, err := route.RenderProgramComponent(prog, componentName, route.ProgramRenderEnv{})
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(stdout, html)
	return err
}

func cmdFmt() {
	if len(os.Args) < 3 {
		fmtUsage(os.Stderr)
		os.Exit(1)
	}

	args := os.Args[2:]
	check := false
	if len(args) > 0 && args[0] == "--check" {
		check = true
		args = args[1:]
	}
	if len(args) == 0 {
		fmtUsage(os.Stderr)
		os.Exit(1)
	}

	path := args[0]
	if path == "help" || path == "-h" || path == "--help" {
		fmtUsage(os.Stdout)
		return
	}

	var err error
	if check {
		_, err = RunFmtCheck(path, os.Stderr)
	} else {
		_, err = RunFmt(path, os.Stderr)
	}
	if err != nil {
		fatal("fmt: %v", err)
	}
}

func RunFmt(path string, stderr io.Writer) (int, error) {
	return runFmt(path, stderr, false)
}

func RunFmtCheck(path string, stderr io.Writer) (int, error) {
	return runFmt(path, stderr, true)
}

func runFmt(path string, stderr io.Writer, check bool) (int, error) {
	info, err := os.Stat(path)
	if err != nil {
		return 0, fmt.Errorf("stat %s: %w", path, err)
	}

	if !info.IsDir() {
		if err := formatFile(path, check); err != nil {
			return 0, err
		}
		return 1, nil
	}

	count := 0
	var firstErr error
	err = filepath.Walk(path, func(p string, fi os.FileInfo, walkErr error) error {
		if walkErr != nil {
			if firstErr == nil {
				firstErr = walkErr
			}
			fmt.Fprintf(stderr, "gosx fmt: %s: %v\n", p, walkErr)
			return nil
		}
		if fi.IsDir() {
			// A directory explicitly supplied by the caller remains eligible;
			// only recursive discovery skips other checkouts and output trees.
			if p != path {
				switch fi.Name() {
				case ".git", ".canopy", ".worktrees", "node_modules", "build", "dist", "tmp":
					return filepath.SkipDir
				}
			}
			return nil
		}
		if filepath.Ext(fi.Name()) != ".gsx" {
			return nil
		}
		if err := formatFile(p, check); err != nil {
			if firstErr == nil {
				firstErr = fmt.Errorf("%s: %w", p, err)
			}
			fmt.Fprintf(stderr, "gosx fmt: %s: %v\n", p, err)
			return nil
		}
		count++
		return nil
	})
	if err != nil {
		return count, err
	}
	if firstErr != nil {
		return count, firstErr
	}
	if check {
		fmt.Fprintf(stderr, "gosx: verified %d files\n", count)
	} else {
		fmt.Fprintf(stderr, "gosx: formatted %d files\n", count)
	}
	return count, nil
}

func formatFile(path string, check bool) error {
	source, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	formatted, err := formatFileStable(source)
	if err != nil {
		return err
	}
	if check {
		if bytes.Equal(source, formatted) {
			return nil
		}
		return fmt.Errorf("needs formatting")
	}
	return os.WriteFile(path, formatted, 0644)
}

func formatFileStable(source []byte) ([]byte, error) {
	current := append([]byte(nil), source...)
	for i := 0; i < 8; i++ {
		next, err := format.Source(current)
		if err != nil {
			return nil, err
		}
		if bytes.Equal(current, next) {
			return next, nil
		}
		current = next
	}
	return nil, fmt.Errorf("formatter did not converge")
}

func fmtUsage(w io.Writer) {
	fmt.Fprintf(w, `gosx fmt - Format GoSX source files

Usage:
  gosx fmt <file.gsx|dir>
  gosx fmt --check <file.gsx|dir>

Examples:
  gosx fmt app/layout.gsx
  gosx fmt ./app
  gosx fmt --check .

`)
}

func requireArg(idx int, cmd string) string {
	if len(os.Args) <= idx {
		fatal("%s requires a file argument", cmd)
	}
	return os.Args[idx]
}

func argOrDefault(idx int, def string) string {
	if len(os.Args) <= idx {
		return def
	}
	return os.Args[idx]
}

func fatal(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "gosx: "+format+"\n", args...)
	os.Exit(1)
}
