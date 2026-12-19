package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"sort"
	"strings"

	"m31labs.dev/gosx/buildmanifest"
)

func validateGoWASMEntries(entries map[string]string) error {
	for name, pkg := range entries {
		if !buildmanifest.ValidGoWASMName(name) {
			return fmt.Errorf("build.goWASM: invalid name %q (use a-z followed by a-z, 0-9, _ or -)", name)
		}
		rel := strings.TrimPrefix(pkg, "./")
		if pkg != "." && !strings.HasPrefix(pkg, "./") ||
			!filepath.IsLocal(rel) || path.Clean(rel) != rel ||
			strings.ContainsAny(pkg, "\\ \t\r\n\x00") || strings.Contains(pkg, "...") {
			return fmt.Errorf("build.goWASM %q: package must be one local directory, such as ./cmd/browser", name)
		}
	}
	return nil
}

// buildGoWASMAssets compiles explicit entry packages without running them.
// The current go executable/toolchain supplies both the module and the standard
// wasm_exec loader emitted by the surrounding build; TinyGo is not used here.
func buildGoWASMAssets(projectDir, distDir string, entries map[string]string) (map[string]HashedAsset, error) {
	return buildGoWASMAssetsWithOptions(projectDir, distDir, entries, false)
}

func buildGoWASMAssetsWithOptions(projectDir, distDir string, entries map[string]string, production bool, tags ...string) (map[string]HashedAsset, error) {
	return buildGoWASMAssetsForOutput(projectDir, distDir, entries, production, true, tags...)
}

func buildGoWASMAssetsForOutput(projectDir, distDir string, entries map[string]string, production, precompressed bool, tags ...string) (map[string]HashedAsset, error) {
	if err := validateGoWASMEntries(entries); err != nil {
		return nil, err
	}
	if len(entries) == 0 {
		return nil, nil
	}
	distDir, err := filepath.Abs(distDir)
	if err != nil {
		return nil, err
	}
	root, err := filepath.EvalSymlinks(projectDir)
	if err != nil {
		return nil, fmt.Errorf("Go WASM project directory: %w", err)
	}
	root, err = filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(entries))
	for name := range entries {
		names = append(names, name)
	}
	sort.Strings(names)
	env := goWASMBuildEnv(root)
	// Validate every package before emitting any module. In particular, go build
	// succeeds for a library package but emits an archive rather than WASM.
	for _, name := range names {
		pkg := entries[name]
		dir, err := filepath.EvalSymlinks(filepath.Join(root, filepath.FromSlash(pkg)))
		if err != nil {
			return nil, fmt.Errorf("build.goWASM %q package %q: %w", name, pkg, err)
		}
		if !isPathWithin(dir, root) {
			return nil, fmt.Errorf("build.goWASM %q: package resolves outside the project", name)
		}
		listArgs := []string{"list", "-json"}
		if len(tags) > 0 {
			listArgs = append(listArgs, "-tags="+strings.Join(tags, ","))
		}
		cmd := exec.Command("go", append(listArgs, pkg)...)
		cmd.Dir, cmd.Env = root, env
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		output, err := cmd.Output()
		if err != nil {
			return nil, fmt.Errorf("build.goWASM %q package %q: %w: %s", name, pkg, err, strings.TrimSpace(stderr.String()))
		}
		var info struct{ Name, Dir string }
		if err := json.Unmarshal(output, &info); err != nil {
			return nil, fmt.Errorf("build.goWASM %q package metadata: %w", name, err)
		}
		infoDir, err := filepath.EvalSymlinks(info.Dir)
		if err != nil || info.Name != "main" || filepath.Clean(infoDir) != filepath.Clean(dir) {
			return nil, fmt.Errorf("build.goWASM %q: %q must be a main package directory", name, pkg)
		}
	}
	assetDir := filepath.Join(distDir, "assets", "go-wasm")
	worktreeRevision := goWASMWorktreeRevision(root)
	if err := os.MkdirAll(assetDir, 0755); err != nil {
		return nil, err
	}
	tempDir, err := os.MkdirTemp(distDir, ".go-wasm-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tempDir)
	writeAsset := writeHashed
	if !precompressed {
		writeAsset = writeHashedWithoutCompressedSidecars
	}
	assets := make(map[string]HashedAsset, len(entries))
	for _, name := range names {
		target := filepath.Join(tempDir, name+".wasm")
		buildArgs := goWASMRevisionArgs(goWASMModuleBuildArgs(target, entries[name], production, tags...), worktreeRevision)
		cmd := exec.Command("go", buildArgs...)
		cmd.Dir, cmd.Env = root, env
		if output, err := cmd.CombinedOutput(); err != nil {
			return nil, fmt.Errorf("build.goWASM %q: %w: %s", name, err, strings.TrimSpace(string(output)))
		}
		if production && wasmPostOptEnabled() {
			if optimized, optErr := optimizeWASMWithWasmOptDiagnostics(target, os.Stderr); optErr != nil {
				fmt.Fprintf(os.Stderr, "warning: wasm-opt skipped for Go WASM %q: %v\n", name, optErr)
			} else if optimized {
				fmt.Printf("    Applied wasm-opt -Oz (go-wasm:%s)\n", name)
			}
		}
		data, err := os.ReadFile(target)
		if err != nil {
			return nil, err
		}
		if !bytes.HasPrefix(data, []byte("\x00asm\x01\x00\x00\x00")) {
			return nil, fmt.Errorf("build.goWASM %q: compiler did not emit a WASM module", name)
		}
		asset, err := writeAsset(assetDir, name, ".wasm", data)
		if err != nil {
			return nil, fmt.Errorf("build.goWASM %q assets: %w", name, err)
		}
		assets[name] = asset
		if len(tags) > 0 {
			fmt.Printf("    Go WASM: %s → %s (%d bytes, tags: %s)\n", name, asset.File, asset.Size, strings.Join(tags, ","))
		} else {
			fmt.Printf("    Go WASM: %s → %s (%d bytes)\n", name, asset.File, asset.Size)
		}
	}
	return assets, nil
}

// goWASMBuildEnv builds application WASM with automatic VCS stamping so
// debug.ReadBuildInfo() reports the project revision; only an empty .git
// placeholder (which Go would reject) disables stamping. Workspace use is
// explicit opt-in only: when GOSX_GO_WASM_WORKSPACE is a non-empty absolute
// path, that workspace is used (with -mod=readonly) so an opt-in consumer
// export can compile its WASM against the same local GoSX as the exporter;
// ambient GOWORK is never inferred.
func goWASMBuildEnv(projectDir string) []string {
	env := execEnvWithoutGoFlags()
	goWork := "off"
	goFlags := "-mod=mod"
	if workspace := os.Getenv("GOSX_GO_WASM_WORKSPACE"); workspace != "" && filepath.IsAbs(workspace) {
		goWork = workspace
		goFlags = "-mod=readonly"
	}
	if installerBuildHasEmptyGitPlaceholder(projectDir) {
		goFlags += " -buildvcs=false"
	}
	for key, value := range map[string]string{"GOOS": "js", "GOARCH": "wasm", "CGO_ENABLED": "0", "GOWORK": goWork, "GOFLAGS": goFlags} {
		env = setEnv(env, key, value)
	}
	return env
}

func readProjectStandardGoWASMExec(projectDir string) ([]byte, error) {
	cmd := exec.Command("go", "env", "GOROOT")
	cmd.Dir, cmd.Env = projectDir, goWASMBuildEnv(projectDir)
	output, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("resolve application Go WASM toolchain: %w", err)
	}
	return readGoWASMExec(strings.TrimSpace(string(output)))
}

// goWASMModuleBuildArgs lists the go build arguments for one entry module.
// Extra tags (already validated) add one -tags flag; none leaves the list as it was.
func goWASMModuleBuildArgs(output, pkg string, production bool, tags ...string) []string {
	args := []string{"build", "-trimpath"}
	if production {
		args = append(args, "-ldflags=-s -w")
	}
	if len(tags) > 0 {
		args = append(args, "-tags="+strings.Join(tags, ","))
	}
	return append(args, "-o", output, pkg)
}

// goWASMWorktreeRevision returns the HEAD revision for a project root whose
// .git entry is a regular (non-symlink) gitfile, as used by linked worktrees.
// Go's automatic build VCS stamping skips that case, so the caller can supply
// the same revision through the linker instead. It returns "" for ordinary
// .git directories, a missing or malformed gitfile, any Git command failure,
// a root that is not the worktree top level, GIT_DIR/GIT_WORK_TREE overrides,
// or an explicit -buildvcs=false in GOFLAGS. It runs no mutating Git command
// and prints nothing.
func goWASMWorktreeRevision(root string) string {
	if root == "" || os.Getenv("GIT_DIR") != "" || os.Getenv("GIT_WORK_TREE") != "" {
		return ""
	}
	for _, field := range strings.Fields(os.Getenv("GOFLAGS")) {
		field = strings.Trim(field, "\"'")
		if strings.HasPrefix(field, "-buildvcs=false") || strings.HasPrefix(field, "--buildvcs=false") {
			return ""
		}
	}
	gitPath := filepath.Join(root, ".git")
	info, err := os.Lstat(gitPath)
	if err != nil || !info.Mode().IsRegular() {
		return ""
	}
	data, err := os.ReadFile(gitPath)
	if err != nil {
		return ""
	}
	gitdir, found := strings.CutPrefix(strings.TrimSpace(string(data)), "gitdir:")
	gitdir = strings.TrimSpace(gitdir)
	if !found || gitdir == "" || strings.ContainsAny(gitdir, "\r\n\x00") {
		return ""
	}
	canonical := func(p string) string {
		abs, err := filepath.Abs(p)
		if err != nil {
			return ""
		}
		if resolved, err := filepath.EvalSymlinks(abs); err == nil {
			return filepath.Clean(resolved)
		}
		return filepath.Clean(abs)
	}
	rootCanon := canonical(root)
	if rootCanon == "" {
		return ""
	}
	out, err := exec.Command("git", "-C", root, "rev-parse", "--show-toplevel").Output()
	if err != nil {
		return ""
	}
	toplevel := strings.TrimSpace(string(out))
	if toplevel == "" || canonical(toplevel) != rootCanon {
		return ""
	}
	out, err = exec.Command("git", "-C", root, "rev-parse", "--verify", "HEAD").Output()
	if err != nil {
		return ""
	}
	head := strings.TrimSpace(string(out))
	if len(head) != 40 && len(head) != 64 {
		return ""
	}
	for _, r := range head {
		if (r < '0' || r > '9') && (r < 'a' || r > 'f') {
			return ""
		}
	}
	out, err = exec.Command("git", "-C", root, "status", "--porcelain=v1").Output()
	if err != nil {
		return ""
	}
	if strings.TrimSpace(string(out)) != "" {
		head += "-dirty"
	}
	return head
}

// goWASMRevisionArgs adds the worktree revision to the build arguments via
// -ldflags -X, preserving any existing -ldflags value (such as production
// -s -w). With no existing -ldflags it inserts one argument before the
// package (the final argument). An empty revision leaves args unchanged.
func goWASMRevisionArgs(args []string, revision string) []string {
	if revision == "" || len(args) == 0 {
		return args
	}
	ldflags := "-X=m31labs.dev/gosx/buildinfo.worktreeRevision=" + revision
	out := make([]string, len(args))
	copy(out, args)
	for i, arg := range out {
		if arg == "-ldflags" && i+1 < len(out) {
			if strings.TrimSpace(out[i+1]) == "" {
				out[i+1] = ldflags
			} else {
				out[i+1] += " " + ldflags
			}
			return out
		}
		if value, ok := strings.CutPrefix(arg, "-ldflags="); ok {
			if strings.TrimSpace(value) == "" {
				out[i] = "-ldflags=" + ldflags
			} else {
				out[i] = arg + " " + ldflags
			}
			return out
		}
	}
	insertAt := len(out) - 1
	result := make([]string, 0, len(out)+1)
	result = append(result, out[:insertAt]...)
	result = append(result, "-ldflags="+ldflags)
	result = append(result, out[insertAt:]...)
	return result
}

// runGoWASMOnlyBuild emits configured modules and their matching standard-Go
// loader without discovering components, running hooks, copying content or
// building any server/shared runtime. Its default output is isolated from a
// full application's dist/build.json and existing deployment assets.
func runGoWASMOnlyBuild(projectDir string, opts BuildOptions) error {
	if opts.Offline || opts.MSIX || opts.Sign || opts.AppInstallerURI != "" || opts.IslandsBackend != "" || opts.SceneBudgetPath != "" || opts.SceneBudgetStrict || opts.PerfAppID != "" {
		return fmt.Errorf("--go-wasm-only cannot be combined with server, runtime or packaging options")
	}
	if err := checkVersionSkew(projectDir); err != nil {
		return err
	}
	cfg, err := loadProjectConfig(projectDir)
	if err != nil {
		return err
	}
	if len(cfg.Build.GoWASM) == 0 {
		return fmt.Errorf("--go-wasm-only requires build.goWASM entries")
	}
	if err := runSelenaBuildStep(projectDir, cfg.Build.Selena, os.Stdout); err != nil {
		return err
	}
	output := opts.OutputDir
	if output == "" {
		output = filepath.Join(projectDir, "dist", "go-wasm")
	} else if !filepath.IsAbs(output) {
		output = filepath.Join(projectDir, output)
	}
	// Resolve the loader before compiling any module. Both resolve the Go
	// toolchain from the application's directory, including its toolchain pin.
	loader, err := readProjectStandardGoWASMExec(projectDir)
	if err != nil {
		return err
	}
	assets, err := buildGoWASMAssetsWithOptions(projectDir, output, cfg.Build.GoWASM, !opts.Dev, opts.GoTags...)
	if err != nil {
		return err
	}
	runtimeDir := filepath.Join(output, "assets", "runtime")
	if err := os.MkdirAll(runtimeDir, 0755); err != nil {
		return err
	}
	shim, err := writeHashed(runtimeDir, "standard-go-wasm_exec", ".js", wrapStandardGoWASMExec(loader))
	if err != nil {
		return err
	}
	manifest := &BuildManifest{SourceRoot: projectDir, GoWASM: assets, Runtime: RuntimeAssets{StandardGoWASMExec: shim}}
	if len(opts.RuntimeChunks) > 0 {
		if err := stageGoWASMRuntimeChunks(projectDir, runtimeDir, opts.RuntimeChunks, &manifest.Runtime); err != nil {
			return err
		}
	}
	manifestPath, err := writeBuildManifest(output, manifest)
	if err != nil {
		return err
	}
	fmt.Printf("  Go WASM manifest: %s\n", manifestPath)
	return nil
}

func parseRuntimeChunks(value string) ([]string, error) {
	if strings.TrimSpace(value) == "" {
		return nil, fmt.Errorf("--runtime-chunks needs chunk names")
	}
	raw := strings.Split(value, ",")
	out := make([]string, 0, len(raw))
	seen := make(map[string]bool, len(raw))
	for _, item := range raw {
		item = strings.TrimSpace(item)
		if item == "" {
			return nil, fmt.Errorf("--runtime-chunks %q has an empty entry", value)
		}
		for _, r := range item {
			if r != '-' && r != '_' && r != '.' && (r < '0' || r > '9') && (r < 'a' || r > 'z') && (r < 'A' || r > 'Z') {
				return nil, fmt.Errorf("--runtime-chunks: invalid chunk %q", item)
			}
		}
		if !seen[item] {
			seen[item] = true
			out = append(out, item)
		}
	}
	return out, nil
}

func stageGoWASMRuntimeChunks(projectDir, runtimeDir string, chunks []string, runtimeAssets *RuntimeAssets) error {
	gosxRoot, err := resolveGoSXModuleRoot(projectDir)
	if err != nil {
		return err
	}
	runtimeCache, err := compiledRuntime(gosxRoot)
	if err != nil {
		return fmt.Errorf("compile runtime JavaScript: %w", err)
	}
	runtimeAssets.BundleLockDigest = runtimeCache.LockDigest

	fixedSpecs := cachedRuntimeJSAssetSpecs("", runtimeCache.Root, runtimeAssets)
	fixedByName := make(map[string]runtimeJSAssetSpec, len(fixedSpecs))
	for _, spec := range fixedSpecs {
		if spec.path != "" {
			fixedByName[spec.name] = spec
		}
	}
	featureByAsset := make(map[string]string, len(runtimeFeatureChunks))
	for _, fc := range runtimeFeatureChunks {
		featureByAsset["bootstrap-feature-"+fc.name] = fc.name
	}

	for _, name := range chunks {
		name = strings.TrimSuffix(name, ".js")
		if spec, ok := fixedByName[name]; ok {
			data, err := os.ReadFile(spec.path)
			if err != nil {
				return fmt.Errorf("read %s: %w", name, err)
			}
			data = runtimeJSAssetData(name, data)
			asset, err := writeCachedRuntimeAsset(runtimeDir, name, spec.path, data)
			if err != nil {
				return fmt.Errorf("write %s: %w", name, err)
			}
			asset = withRuntimeIntegrity(asset, data)
			*spec.dest = asset
			if featKey, ok := strings.CutPrefix(name, "bootstrap-feature-"); ok && strings.HasPrefix(featKey, "scene3d-") {
				if runtimeAssets.Features == nil {
					runtimeAssets.Features = map[string]HashedAsset{}
				}
				runtimeAssets.Features[featKey] = asset
			}
			continue
		}
		featName, isFeat := featureByAsset[name]
		if !isFeat {
			if _, ok := featureByAsset["bootstrap-feature-"+name]; ok {
				featName = name
				name = "bootstrap-feature-" + name
				isFeat = true
			}
		}
		if isFeat {
			srcPath := filepath.Join(runtimeCache.Root, "client", "js", name+".js")
			data, err := os.ReadFile(srcPath)
			if err != nil {
				return fmt.Errorf("read %s: %w", name, err)
			}
			data = runtimeJSAssetData(name, data)
			asset, err := writeCachedRuntimeAsset(runtimeDir, name, srcPath, data)
			if err != nil {
				return fmt.Errorf("write %s: %w", name, err)
			}
			asset = withRuntimeIntegrity(asset, data)
			if runtimeAssets.Features == nil {
				runtimeAssets.Features = map[string]HashedAsset{}
			}
			runtimeAssets.Features[featName] = asset
			continue
		}
		return fmt.Errorf("--runtime-chunks: unknown runtime chunk %q", name)
	}
	if runtimeAssets.Bootstrap.File == "" && runtimeAssets.BootstrapRuntime.File != "" {
		runtimeAssets.Bootstrap = runtimeAssets.BootstrapRuntime
	}
	return nil
}

// parseGoTags splits a --go-tags value and checks each tag: letters, digits
// and underscore only, no empty entries.
func parseGoTags(value string) ([]string, error) {
	if value == "" {
		return nil, fmt.Errorf("--go-tags needs tags: --go-tags=a,b")
	}
	tags := strings.Split(value, ",")
	for _, tag := range tags {
		if tag == "" {
			return nil, fmt.Errorf("--go-tags %q has an empty tag", value)
		}
		for _, r := range tag {
			if r != '_' && (r < '0' || r > '9') && (r < 'a' || r > 'z') && (r < 'A' || r > 'Z') {
				return nil, fmt.Errorf("--go-tags: tag %q may hold only letters, digits and underscore", tag)
			}
		}
	}
	return tags, nil
}
