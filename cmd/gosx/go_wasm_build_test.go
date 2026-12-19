package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/runtimetest"

	"github.com/andybalholm/brotli"
	"m31labs.dev/gosx/buildmanifest"
	runtimehost "m31labs.dev/gosx/client/runtime/host"
)

func TestGoWASMConfigValidation(t *testing.T) {
	for _, tc := range []struct{ name, pkg string }{
		{"", "./cmd/browser"}, {"../escape", "."}, {"Upper", "."}, {"bad.name", "."},
		{"ok", ""}, {"ok", "/tmp/main"}, {"ok", "../main"}, {"ok", "./../main"},
		{"ok", "./cmd/../../main"}, {"ok", "./cmd/../main"}, {"ok", "./cmd/..."},
		{"ok", "-o"}, {"ok", "./main -o /tmp/escape"}, {"ok", `./cmd\browser`},
		{"ok", "example.com/remote"}, {"ok", "./cmd/"},
	} {
		t.Run(tc.name+":"+tc.pkg, func(t *testing.T) {
			dir := t.TempDir()
			config, _ := json.Marshal(map[string]any{"build": map[string]any{"goWASM": map[string]string{tc.name: tc.pkg}}})
			mustWriteFile(t, filepath.Join(dir, "gosx.config.json"), string(config))
			if _, err := loadProjectConfig(dir); err == nil {
				t.Fatal("invalid Go WASM configuration accepted")
			}
		})
	}
	for _, config := range []string{`{}`, `{"build":{"goWASM":{"controls":"./app/cmd/controls","root_entry":"."}}}`} {
		dir := t.TempDir()
		mustWriteFile(t, filepath.Join(dir, "gosx.config.json"), config)
		if _, err := loadProjectConfig(dir); err != nil {
			t.Fatal(err)
		}
	}
}

func TestGoWASMServerStripConfigAndArgs(t *testing.T) {
	for _, strip := range []bool{false, true} {
		dir := t.TempDir()
		data, _ := json.Marshal(map[string]any{"build": map[string]any{"server": map[string]bool{"strip": strip}}})
		mustWriteFile(t, filepath.Join(dir, "gosx.config.json"), string(data))
		cfg, err := loadProjectConfig(dir)
		if err != nil || cfg.Build.Server.Strip != strip {
			t.Fatalf("strip configuration: %+v, %v", cfg.Build.Server, err)
		}
		args := goServerBuildArgsWithOptions("dist/server/app", cfg.Build.Server)
		if slices.Contains(args, "-ldflags=-s -w") != strip || args[len(args)-1] != "." {
			t.Fatalf("server arguments: %v", args)
		}
	}
	dir := t.TempDir()
	mustWriteFile(t, filepath.Join(dir, "gosx.config.json"), `{"build":{"server":{"strip":"true"}}}`)
	if _, err := loadProjectConfig(dir); err == nil {
		t.Fatal("non-boolean server strip accepted")
	}
}

func TestGoWASMBuildRejectsMissingNonMainAndEscapingPackages(t *testing.T) {
	dir := t.TempDir()
	mustWriteFile(t, filepath.Join(dir, "go.mod"), "module example.com/browser\n\ngo 1.24\n")
	mustWriteFile(t, filepath.Join(dir, "lib", "lib.go"), "package lib\n")
	mustWriteFile(t, filepath.Join(dir, "main.go"), "package main\nfunc main() {}\n")
	for _, pkg := range []string{"./missing", "./lib", "./main.go"} {
		if _, err := buildGoWASMAssets(dir, filepath.Join(dir, "dist"), map[string]string{"test": pkg}); err == nil {
			t.Fatalf("accepted package %q", pkg)
		}
	}
	outside := t.TempDir()
	mustWriteFile(t, filepath.Join(outside, "main.go"), "package main\nfunc main() {}\n")
	if err := os.Symlink(outside, filepath.Join(dir, "escape")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	if _, err := buildGoWASMAssets(dir, filepath.Join(dir, "dist"), map[string]string{"test": "./escape"}); err == nil || !strings.Contains(err.Error(), "outside the project") {
		t.Fatalf("outside symlink result: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "dist")); !os.IsNotExist(err) {
		t.Fatal("invalid package created output artifacts")
	}
}

func TestGoWASMBuildCompilesHashesCompressesAndReports(t *testing.T) {
	sizeTestCompressor(t)
	dir := t.TempDir()
	t.Chdir(t.TempDir()) // Project and relative output have different parents.
	mustWriteFile(t, filepath.Join(dir, "go.mod"), "module example.com/browser\n\ngo 1.24\n")
	// Only js/wasm source exists, so a host build or wrong compiler target fails.
	source := filepath.Join(dir, "cmd", "browser", "main_js.go")
	dist := "dist"
	var previous HashedAsset
	for _, message := range []string{"first build", "changed source"} {
		mustWriteFile(t, source, "//go:build js && wasm\n\npackage main\nfunc main() { println("+`"`+message+`"`+") }\n")
		assets, err := buildGoWASMAssets(dir, dist, map[string]string{"controls": "./cmd/browser"})
		if err != nil {
			t.Fatal(err)
		}
		asset := assets["controls"]
		data, err := os.ReadFile(filepath.Join(dist, "assets", "go-wasm", asset.File))
		if err != nil || !bytes.HasPrefix(data, []byte("\x00asm\x01\x00\x00\x00")) {
			t.Fatalf("not a standard Go WASM module: %v", err)
		}
		if asset.Hash != buildmanifest.ContentHash(data) || asset.Size != int64(len(data)) || asset.File == previous.File {
			t.Fatalf("hash/size/source change not reflected: %+v", asset)
		}
		previous = asset
		for _, ext := range []string{".br", ".gz"} {
			compressed, err := os.ReadFile(filepath.Join(dist, "assets", "go-wasm", asset.File) + ext)
			if err != nil || len(compressed) >= len(data) {
				t.Fatalf("missing or ineffective compressed sidecar %s: %v", ext, err)
			}
			var reader io.Reader = brotli.NewReader(bytes.NewReader(compressed))
			if ext == ".gz" {
				gz, err := gzip.NewReader(bytes.NewReader(compressed))
				if err != nil {
					t.Fatal(err)
				}
				defer gz.Close()
				reader = gz
			}
			decoded, err := io.ReadAll(reader)
			if err != nil || !bytes.Equal(decoded, data) {
				t.Fatalf("sidecar %s does not match WASM: %v", ext, err)
			}
		}
		if _, err := writeBuildManifest(dist, &BuildManifest{GoWASM: assets}); err != nil {
			t.Fatal(err)
		}
	}
	// The manifest contains no source-machine paths for module resolution.
	relocated := filepath.Join(t.TempDir(), "bundle")
	if err := os.Rename(dist, relocated); err != nil {
		t.Fatal(err)
	}
	manifest, err := buildmanifest.Load(filepath.Join(relocated, "build.json"))
	if err != nil || manifest.GoWASMURL("/gosx/assets", "controls") != "/gosx/assets/go-wasm/"+previous.File {
		t.Fatalf("relocated module resolution: %v", err)
	}
	report, err := buildSizeReport(relocated)
	if err != nil {
		t.Fatal(err)
	}
	hostBytes := checkSizeReportManagedHostAssets(t, report.Assets)
	managedCount := len(runtimehost.ManagedRuntimeAssets())
	wasmEntry := report.Assets[len(report.Assets)-1]
	if len(report.Assets) != 2+managedCount || report.Assets[0].Name != "navigation.js" || wasmEntry.Name != "go-wasm:controls" || report.TotalBytes != previous.Size+int64(len(runtimetest.ReadFile(t, "navigation-runtime.min.js")))+hostBytes || report.TotalBrotli == 0 || report.ColdStartBytes != 0 {
		t.Fatalf("application module missing or counted as unconditional runtime: %+v", report)
	}
	if info, err := os.Stat(filepath.Join(report.RuntimeDir, wasmEntry.File)); err != nil || info.Size() != previous.Size {
		t.Fatalf("reported asset path is not usable: %v", err)
	}
	entries, err := os.ReadDir(relocated)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".go-wasm-") {
			t.Fatal("temporary compiler output survived")
		}
	}
}

func TestGoWASMBuildRetainsCompilerDiagnostic(t *testing.T) {
	dir := t.TempDir()
	mustWriteFile(t, filepath.Join(dir, "go.mod"), "module example.com/broken\n\ngo 1.24\n")
	mustWriteFile(t, filepath.Join(dir, "main_js.go"), "package main\nfunc main() { missingFunction() }\n")
	_, err := buildGoWASMAssets(dir, filepath.Join(dir, "dist"), map[string]string{"broken": "."})
	if err == nil || !strings.Contains(err.Error(), "undefined: missingFunction") || !strings.Contains(err.Error(), `build.goWASM "broken"`) {
		t.Fatalf("compiler diagnostic lost: %v", err)
	}
}

func TestGoWASMShimUsesTargetProjectToolchain(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fixture go command uses a POSIX shell")
	}
	project, toolchain, bin := t.TempDir(), t.TempDir(), t.TempDir()
	t.Chdir(t.TempDir())
	const shim = "target project toolchain wasm_exec"
	mustWriteFile(t, filepath.Join(toolchain, "lib", "wasm", "wasm_exec.js"), shim)
	goCommand := filepath.Join(bin, "go")
	mustWriteFile(t, goCommand, `#!/bin/sh
test "$PWD" = "$TEST_PROJECT" || exit 21
test "$1 $2" = "env GOROOT" || exit 22
test "$GOOS $GOARCH $GOWORK $CGO_ENABLED" = "js wasm off 0" || exit 23
printf '%s\n' "$TEST_TOOLCHAIN"
`)
	if err := os.Chmod(goCommand, 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("TEST_PROJECT", project)
	t.Setenv("TEST_TOOLCHAIN", toolchain)
	data, err := readProjectStandardGoWASMExec(project)
	if err != nil || string(data) != shim {
		t.Fatalf("wrong project/toolchain shim: %q, %v", data, err)
	}
}

func TestGoWASMAbsentConfigKeepsOutputUnchanged(t *testing.T) {
	dist := filepath.Join(t.TempDir(), "uncreated")
	assets, err := buildGoWASMAssets("missing-project", dist, nil)
	if err != nil || assets != nil {
		t.Fatalf("absent config: %v, %v", assets, err)
	}
	if _, err := os.Stat(dist); !os.IsNotExist(err) {
		t.Fatal("unconfigured build created module output")
	}
}

func TestGoWASMProductionBuildArguments(t *testing.T) {
	for _, production := range []bool{false, true} {
		args := goWASMModuleBuildArgs("module.wasm", "./cmd/browser", production)
		if !slices.Contains(args, "-trimpath") || slices.Contains(args, "-ldflags=-s -w") != production || args[len(args)-1] != "./cmd/browser" {
			t.Fatalf("production %v args %v", production, args)
		}
	}
}

func TestGoWASMOnlyBuildSkipsApplicationAndPreservesFullOutput(t *testing.T) {
	sizeTestCompressor(t)
	t.Setenv("GOSX_SKIP_VERSION_CHECK", "1")
	dir := t.TempDir()
	mustWriteFile(t, filepath.Join(dir, "go.mod"), "module example.com/module-only\n\ngo 1.24\n")
	mustWriteFile(t, filepath.Join(dir, "gosx.config.json"), `{"build":{"goWASM":{"controls":"./cmd/browser"},"hooks":{"pre":["exit 72"],"post":["exit 73"]}}}`)
	mustWriteFile(t, filepath.Join(dir, "cmd", "browser", "main_js.go"), "//go:build js && wasm\n\npackage main\nfunc main() {}\n")
	// A full build would fail on both the native server and component. Neither
	// should be discovered or compiled by the explicit module build.
	mustWriteFile(t, filepath.Join(dir, "main.go"), "package main\nfunc main(){missingNativeFunction()}\n")
	mustWriteFile(t, filepath.Join(dir, "broken.gsx"), "this is not a component")
	mustWriteFile(t, filepath.Join(dir, "public", "unrelated.txt"), "do not copy")
	fullManifest := filepath.Join(dir, "dist", "build.json")
	mustWriteFile(t, fullManifest, "existing full build")
	if err := RunBuildWithOptions(dir, BuildOptions{GoWASMOnly: true}); err != nil {
		t.Fatal(err)
	}
	output := filepath.Join(dir, "dist", "go-wasm")
	manifest, err := buildmanifest.Load(filepath.Join(output, "build.json"))
	if err != nil {
		t.Fatal(err)
	}
	if len(manifest.GoWASM) != 1 || manifest.GoWASMURL("/assets", "controls") == "" || manifest.Runtime.WASM.File != "" || manifest.Runtime.StandardGoWASMExec.File == "" {
		t.Fatal("partial manifest lost explicit module or added shared runtime", manifest)
	}
	shim, err := os.ReadFile(filepath.Join(output, "assets", "runtime", manifest.Runtime.StandardGoWASMExec.File))
	if err != nil {
		t.Fatal(err)
	}
	expected, err := readProjectStandardGoWASMExec(dir)
	if err != nil || !bytes.Equal(shim, wrapStandardGoWASMExec(expected)) {
		t.Fatal("module loader differs from application compiler", err)
	}
	if full, err := os.ReadFile(fullManifest); err != nil || string(full) != "existing full build" {
		t.Fatal("module-only build destroyed full output", err)
	}
	for _, unexpected := range []string{"public", "server", "app"} {
		if _, err := os.Stat(filepath.Join(output, unexpected)); !os.IsNotExist(err) {
			t.Fatalf("module-only build copied %s", unexpected)
		}
	}
}

func TestGoWASMOnlyCustomOutputAndMissingConfig(t *testing.T) {
	t.Setenv("GOSX_SKIP_VERSION_CHECK", "1")
	dir := t.TempDir()
	mustWriteFile(t, filepath.Join(dir, "go.mod"), "module example.com/module-only\n\ngo 1.24\n")
	mustWriteFile(t, filepath.Join(dir, "gosx.config.json"), `{}`)
	if err := RunBuildWithOptions(dir, BuildOptions{GoWASMOnly: true}); err == nil {
		t.Fatal("empty module-only build succeeded")
	}
	if _, err := os.Stat(filepath.Join(dir, "dist")); !os.IsNotExist(err) {
		t.Fatal("unconfigured module-only build created output")
	}
	sizeTestCompressor(t)
	mustWriteFile(t, filepath.Join(dir, "gosx.config.json"), `{"build":{"goWASM":{"controls":"."}}}`)
	mustWriteFile(t, filepath.Join(dir, "main.go"), "package main\nfunc main(){}\n")
	output := filepath.Join(t.TempDir(), "staged-modules")
	if err := RunBuildWithOptions(dir, BuildOptions{GoWASMOnly: true, OutputDir: output}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(output, "build.json")); err != nil {
		t.Fatal("custom output ignored", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "dist")); !os.IsNotExist(err) {
		t.Fatal("custom output created default output")
	}
	for _, opts := range []BuildOptions{{GoWASMOnly: true, Offline: true}, {GoWASMOnly: true, MSIX: true}, {GoWASMOnly: true, IslandsBackend: "vm"}, {OutputDir: output}} {
		if err := RunBuildWithOptions(dir, opts); err == nil {
			t.Fatal("conflicting module-only options accepted", opts)
		}
	}
}

func TestGoTagsFlagParsing(t *testing.T) {
	_, opts, err := parseExportArgs([]string{"--go-tags=gosx_padtest,foo_1", "proj"})
	if err != nil || !slices.Equal(opts.GoTags, []string{"gosx_padtest", "foo_1"}) {
		t.Fatalf("accepted tags: %v, %v", opts.GoTags, err)
	}
	for _, bad := range []string{"--go-tags", "--go-tags=", "--go-tags=a,,b", "--go-tags=a b", "--go-tags=a-b", "--go-tags=,", "--go-tagsx=a"} {
		if _, _, err := parseExportArgs([]string{bad}); err == nil {
			t.Fatalf("%q accepted", bad)
		}
	}
	if _, opts, err := parseExportArgs(nil); err != nil || opts.GoTags != nil {
		t.Fatalf("default tags: %v, %v", opts.GoTags, err)
	}
}

func TestGoWASMModuleBuildArgsTags(t *testing.T) {
	base := goWASMModuleBuildArgs("m.wasm", "./cmd/browser", true)
	for _, a := range base {
		if strings.HasPrefix(a, "-tags") {
			t.Fatalf("tags without flag: %v", base)
		}
	}
	args := goWASMModuleBuildArgs("m.wasm", "./cmd/browser", true, "a", "b")
	count := 0
	for _, a := range args {
		if a == "-tags=a,b" {
			count++
		}
	}
	if count != 1 || len(args) != len(base)+1 {
		t.Fatalf("args %v", args)
	}
	for _, a := range base {
		if !slices.Contains(args, a) {
			t.Fatalf("lost %q in %v", a, args)
		}
	}
	if args[len(args)-1] != "./cmd/browser" {
		t.Fatalf("package not last: %v", args)
	}
}

func TestGoWASMBuildTagsSelectSource(t *testing.T) {
	dir := t.TempDir()
	mustWriteFile(t, filepath.Join(dir, "go.mod"), "module example.com/tagged\n\ngo 1.24\n")
	mustWriteFile(t, filepath.Join(dir, "cmd", "app", "on.go"), "//go:build foo\n\npackage main\n\nconst marker = \"TAGGED-MARKER-ON-7f3a\"\n")
	mustWriteFile(t, filepath.Join(dir, "cmd", "app", "off.go"), "//go:build !foo\n\npackage main\n\nconst marker = \"TAGGED-MARKER-OFF-9c1d\"\n")
	mustWriteFile(t, filepath.Join(dir, "cmd", "app", "main.go"), "package main\n\nfunc main() { println(marker) }\n")
	entries := map[string]string{"app": "./cmd/app"}
	build := func(out string, tags ...string) string {
		assets, err := buildGoWASMAssetsWithOptions(dir, filepath.Join(dir, out), entries, false, tags...)
		if err != nil {
			t.Fatal(err)
		}
		data, err := os.ReadFile(filepath.Join(dir, out, "assets", "go-wasm", assets["app"].File))
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	plain, tagged := build("plain"), build("tagged", "foo")
	if !strings.Contains(tagged, "TAGGED-MARKER-ON-7f3a") || strings.Contains(tagged, "TAGGED-MARKER-OFF-9c1d") {
		t.Fatal("tagged build did not select the foo source")
	}
	if strings.Contains(plain, "TAGGED-MARKER-ON-7f3a") || !strings.Contains(plain, "TAGGED-MARKER-OFF-9c1d") {
		t.Fatal("untagged build selected the foo source")
	}
}

func TestGoWASMBuildTagsApplyToDiscoveryAndWASMOnly(t *testing.T) {
	sizeTestCompressor(t)
	t.Setenv("GOSX_SKIP_VERSION_CHECK", "1")
	dir := t.TempDir()
	mustWriteFile(t, filepath.Join(dir, "go.mod"), "module example.com/tag-only\n\ngo 1.24\n")
	mustWriteFile(t, filepath.Join(dir, "gosx.config.json"), `{"build":{"goWASM":{"app":"./cmd/app"}}}`)
	mustWriteFile(t, filepath.Join(dir, "cmd", "app", "main.go"), "//go:build demo\n\npackage main\n\nfunc main() {}\n")
	entries := map[string]string{"app": "./cmd/app"}

	if _, err := buildGoWASMAssetsWithOptions(dir, filepath.Join(dir, "dist"), entries, false); err == nil {
		t.Fatal("tag-only package built without the tag")
	}
	if _, err := buildGoWASMAssetsWithOptions(dir, filepath.Join(dir, "dist"), entries, false, "demo"); err != nil {
		t.Fatalf("tag-only package rejected by go list even with the tag: %v", err)
	}
	if err := RunBuildWithOptions(dir, BuildOptions{GoWASMOnly: true}); err == nil {
		t.Fatal("wasm-only build succeeded without the tag")
	}
	if err := RunBuildWithOptions(dir, BuildOptions{GoWASMOnly: true, GoTags: []string{"demo"}}); err != nil {
		t.Fatalf("wasm-only build dropped GoTags: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "dist", "go-wasm", "build.json")); err != nil {
		t.Fatalf("wasm-only build produced no manifest: %v", err)
	}
}

func TestGoWASMBuildVCS(t *testing.T) {
	t.Setenv("GOFLAGS", "")
	t.Setenv("GIT_DIR", "")
	t.Setenv("GIT_WORK_TREE", "")
	envValue := func(env []string, key string) string {
		for _, kv := range env {
			if k, v, ok := strings.Cut(kv, "="); ok && k == key {
				return v
			}
		}
		return ""
	}
	check := func(dir string, wantDisabled bool) {
		t.Helper()
		env := goWASMBuildEnv(dir)
		if got := envValue(env, "GOOS"); got != "js" {
			t.Fatalf("GOOS = %q, want js", got)
		}
		if got := envValue(env, "GOARCH"); got != "wasm" {
			t.Fatalf("GOARCH = %q, want wasm", got)
		}
		flags := envValue(env, "GOFLAGS")
		if !strings.Contains(flags, "-mod=mod") {
			t.Fatalf("GOFLAGS = %q, want -mod=mod", flags)
		}
		if disabled := strings.Contains(flags, "-buildvcs=false"); disabled != wantDisabled {
			t.Fatalf("GOFLAGS = %q, -buildvcs=false present = %v, want %v", flags, disabled, wantDisabled)
		}
	}
	// Plain directory: automatic VCS stamping stays enabled.
	check(t.TempDir(), false)
	// Empty .git placeholder: stamping disabled only when git is available.
	if _, err := exec.LookPath("git"); err == nil {
		dir := t.TempDir()
		if err := os.Mkdir(filepath.Join(dir, ".git"), 0755); err != nil {
			t.Fatal(err)
		}
		check(dir, true)
	}
	// Nonempty .git metadata: automatic stamping again.
	dir := t.TempDir()
	mustWriteFile(t, filepath.Join(dir, ".git", "HEAD"), "ref: refs/heads/main\n")
	check(dir, false)
}

func TestGoWASMBuildEnvExplicitWorkspace(t *testing.T) {
	ambient := filepath.Join(t.TempDir(), "ambient", "go.work")
	t.Setenv("GOWORK", ambient)

	for _, tc := range []struct{ name, workspace string }{
		{"empty", ""},
		{"relative", "relative/go.work"},
		{"off", "off"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("GOSX_GO_WASM_WORKSPACE", tc.workspace)
			env := goWASMBuildEnv(t.TempDir())
			if got := envValue(env, "GOWORK"); got != "off" {
				t.Fatalf("GOWORK = %q, want off", got)
			}
			if flags := envValue(env, "GOFLAGS"); !strings.Contains(flags, "-mod=mod") {
				t.Fatalf("GOFLAGS = %q, want -mod=mod", flags)
			}
		})
	}

	workspace := filepath.Join(t.TempDir(), "go.work")
	t.Setenv("GOSX_GO_WASM_WORKSPACE", workspace)
	env := goWASMBuildEnv(t.TempDir())
	if got := envValue(env, "GOWORK"); got != workspace {
		t.Fatalf("GOWORK = %q, want %q", got, workspace)
	}
	flags := envValue(env, "GOFLAGS")
	if !strings.Contains(flags, "-mod=readonly") {
		t.Fatalf("GOFLAGS = %q, want -mod=readonly", flags)
	}
	if strings.Contains(flags, "-buildvcs=false") {
		t.Fatalf("GOFLAGS = %q, must not contain -buildvcs=false", flags)
	}
}
