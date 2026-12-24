// Package strictcheck performs package-aware Go type checking for strict .gsx
// components by projecting only renderer-supported declarations to ordinary Go.
package strictcheck

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"go/build"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"

	"m31labs.dev/gosx/internal/checkpath"
	"m31labs.dev/gosx/internal/strictcomponent"
	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/transpile"
)

// Options controls the Go command environment. Empty fields preserve the
// caller's process environment; build/dev pass their dependency-resolution
// environment explicitly while interactive check/render remain workspace-aware.
type Options struct {
	Env     []string
	GOWORK  string
	GOFLAGS string

	// ExtraLints registers third-party, per-file lints that run alongside
	// strictcheck's own checks and report through the same error returned by
	// CheckFileWithOptions/CheckPackageWithOptions/CheckTreeWithOptions.
	//
	// EXPERIMENTAL (gosx#186): see the Lint doc comment for the full
	// compatibility posture. A nil or empty ExtraLints (including the zero
	// value of Options) leaves check behavior byte-for-byte unchanged.
	//
	// The returned error takes one of two shapes once ExtraLints is
	// non-empty (gosx#186 M3):
	//   - a bare *ir.DiagnosticsError when only ExtraLints findings exist
	//     (every built-in stage passed) -- errors.As(err, &diagErr) reaches
	//     it directly, same as any other strictcheck.DiagnosticsError;
	//   - errors.Join(builtinErr, extraErr) when a built-in stage also
	//     failed. builtinErr (a strict-syntax or Go-compiler error) is never
	//     itself an *ir.DiagnosticsError, so errors.As(err, &diagErr) on the
	//     joined error still succeeds -- it finds extraErr, the only
	//     DiagnosticsError present -- but that recovers only the ExtraLints
	//     findings; builtinErr's text is present in err.Error() but not
	//     reachable through that structured type. A caller that special-
	//     cases *ir.DiagnosticsError (gosx's own lsp package does, for
	//     example) must call err.Error() as a fallback rather than assume a
	//     successful errors.As means the diagnostics it got back are
	//     complete. gosx's lsp package does not feed it ExtraLints results
	//     today, so it is unaffected; this note is for a consumer that does.
	ExtraLints []Lint

	// Warnings, when non-nil, receives every warning-severity
	// (ir.SeverityWarning) diagnostic found across the run, appended in the
	// order each check produces them. A warning is never part of the
	// returned error and never fails a build -- see ir.ValidateWarnings'
	// doc comment for why that split exists. The zero value (nil) means
	// the caller does not want warnings collected; every warning-only
	// check below still runs (its findings are cheap to compute alongside
	// the error-severity work already sharing its file reads), but its
	// results are discarded rather than appended anywhere.
	Warnings *[]ir.Diagnostic
}

// addWarnings appends diags to opts.Warnings if the caller asked to collect
// them (see the Warnings field's doc comment); a nil Warnings pointer is a
// deliberate no-op, not an error.
func addWarnings(opts Options, diags []ir.Diagnostic) {
	if opts.Warnings == nil || len(diags) == 0 {
		return
	}
	*opts.Warnings = append(*opts.Warnings, diags...)
}

// CheckFile checks the complete .gsx package containing path.
func CheckFile(ctx context.Context, path string) error {
	return CheckFileWithOptions(ctx, path, Options{})
}

// CheckFileWithOptions checks the package containing path with an explicit Go
// command environment.
func CheckFileWithOptions(ctx context.Context, path string, opts Options) error {
	pkg, err := transpile.LoadParsedPackageWithBuildContext(path, schemaBuildContext(opts))
	if err != nil {
		return err
	}
	defer pkg.Release()
	return CheckParsedPackage(ctx, pkg, opts)
}

// CheckParsedPackage type-checks a loaded package using its validated syntax.
func CheckParsedPackage(ctx context.Context, pkg *transpile.ParsedPackage, opts Options) error {
	// findProjectRoot's best-effort go.mod search (gosx#201) is the only way
	// this entry point ever learns a project root: unlike CheckTreeWithOptions,
	// a single-file/package check receives no root parameter of its own.
	root := findProjectRoot(filepath.Dir(pkg.Entry().Path))
	return checkPackage(ctx, pkg, opts, root)
}

// CheckPackage checks every distinct .gsx package found directly in dir.
func CheckPackage(ctx context.Context, dir string) error {
	return CheckPackageWithOptions(ctx, dir, Options{})
}

// CheckPackageWithOptions checks a package directory with an explicit Go
// command environment.
func CheckPackageWithOptions(ctx context.Context, dir string, opts Options) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	var paths []string
	for _, entry := range entries {
		if entry.IsDir() || !strings.EqualFold(filepath.Ext(entry.Name()), ".gsx") {
			continue
		}
		paths = append(paths, filepath.Join(dir, entry.Name()))
	}
	root := findProjectRoot(dir)
	return checkSourcePackages(ctx, paths, opts, root)
}

// checkPackage runs every built-in strictcheck stage over files, then runs
// every registered extra lint (Options.ExtraLints), and joins their
// findings. The order is load-bearing (gosx#186 B1/M1): runBuiltinChecks
// runs to completion -- success or failure, through every stage that reads
// file.Program -- before runExtraLints is called at all, so a lint can never
// observe a *ir.Program that a built-in stage has not already finished
// reading. That is what makes the compatibility claim in Lint.Check's doc
// (a lint only adds diagnostics; it cannot suppress or alter a built-in
// finding) structurally true rather than merely intended: a lint that
// mutates or empties file.Program now runs strictly after every built-in
// read of it, whatever else it does.
//
// Extra lints run over every file regardless of strict syntax and regardless
// of whether a built-in stage failed: a consumer's per-file catalog
// (gosx#186) targets ordinary legacy-syntax .gsx files too, not just strict
// components, and a package that fails render-entry validation, import
// resolution, or transpilation still has a fully compiled *ir.Program for
// every file a lint can check (see LintFile.Program). Their findings join
// into every return path, including every one of those early-error paths.
func checkPackage(ctx context.Context, pkg *transpile.ParsedPackage, opts Options, root string) error {
	builtinErr := runBuiltinChecks(ctx, pkg, opts, root)
	extraErr := runExtraLints(pkg.Files(), opts.ExtraLints)
	switch {
	case builtinErr != nil && extraErr != nil:
		return errors.Join(builtinErr, extraErr)
	case builtinErr != nil:
		return builtinErr
	default:
		return extraErr
	}
}

// runBuiltinChecks runs every built-in strictcheck stage over files: strict
// render-entry validation, the check-time <Image> contract, import-name
// resolution, IR-to-Go projection, and the Go compiler pass over that
// projection. It returns the first failing stage's error, or nil once every
// stage passes (or is skipped because the package has no strict syntax). No
// extra lint (Options.ExtraLints) runs inside this function; see
// checkPackage for why that ordering matters.
func runBuiltinChecks(ctx context.Context, pkg *transpile.ParsedPackage, opts Options, root string) error {
	// A refused legacy body must not hide what the other stages find in this
	// or a neighbouring file, so its error joins theirs.
	legacyErr := validateLegacyComponentBodies(pkg.Files())
	err := runPackageChecks(ctx, pkg, opts, root)
	switch {
	case legacyErr == nil:
		return err
	case err == nil:
		return legacyErr
	default:
		return errors.Join(legacyErr, err)
	}
}

func runPackageChecks(ctx context.Context, pkg *transpile.ParsedPackage, opts Options, root string) error {
	files := pkg.Files()
	if err := validateStrictRenderEntries(files); err != nil {
		return err
	}
	if err := validatePageExpressions(files); err != nil {
		return err
	}
	// validateImageContract runs beside validateStrictRenderEntries, before
	// the packageHasStrict early return below, and for the same reason
	// (gosx#201): the real consumer surface (gridiron-2000) compiles as
	// legacy syntax, so a check placed after that return would never run
	// for it. <Image> is a builtin tag available to legacy and strict
	// components alike; its contract must not depend on strict syntax being
	// present anywhere in the package.
	if err := validateImageContract(files, root); err != nil {
		return err
	}
	// The whole-application correctness checks below (gosx#249) share
	// validateImageContract's placement and reasoning exactly: every one
	// targets ordinary legacy .gsx syntax (a file-routed page's <form>, its
	// data.X reads, its data-gosx-* attributes), so none of them may sit
	// behind the packageHasStrict return either. addFileGosxWarnings is
	// error-free by construction (ir.ValidateWarnings never returns a
	// SeverityError diagnostic); the other three return an error only for
	// their own error-severity finding (gosx#249's check 1, the
	// unregistered form action) or never at all (checks 2 and 4 are
	// warning-only and report through opts.Warnings instead).
	addFileGosxWarnings(files, opts)
	if err := validateFormActionContract(files, opts); err != nil {
		return err
	}
	validateRequiredReachabilityContract(files, root, opts)
	validateDataLoaderKeysContract(files, opts)
	if !packageHasStrict(files) {
		return nil
	}
	importNames, err := resolveImportNames(ctx, files, pkg.UnaliasedImportPaths(), opts)
	if err != nil {
		return err
	}
	// resolveSharedImports loads every shared (./ or ../ prefixed) import
	// files declares — the directory walk and real Go import path
	// TranspilePackageWithImportNames's package.go doc comment describes as
	// "the intended producer" of transpile.SharedImport. A package with no
	// shared import gets nil back and nothing below changes.
	sharedImports, sharedOverlay, err := resolveSharedImports(ctx, files, opts, root)
	if err != nil {
		return err
	}
	return goCheck(ctx, pkg, importNames, sharedImports, sharedOverlay, opts)
}

// validateStrictRenderEntries refuses a strict render entry's declared props
// exactly where the file render path cannot bind them (gosx#248).
//
// A Page, index, not-found, or error entry CAN bind them: renderFilePage
// passes ctx.Data — set from this file's own Load hook before the entry
// renders — as EntryProps, and renderFileProgramHTML's strict-entry branch
// proves it through strictSpreadProps, the same boundary proof a nested
// <Component {...props}/> call re-runs. A Load hook that returns nothing, a
// map, or the wrong struct still fails, but at render time against the
// real returned value, not here: this static check has no visibility into
// a sibling *.server.go file's Load return type, and the render-time proof
// gives a strictly more accurate answer than a guess made here ever could.
//
// A Layout entry cannot: no code path calls a layout's own module's Load
// hook (see route/filelayout.go's renderFileLayout — it reads the page's
// ctx.Data for Bindings, never invokes its own module.Load), so a layout's
// EntryProps is always nil today. That refusal stays, and stays here,
// because it is the one case this check can still decide for certain
// without ever running the render path.
func validateStrictRenderEntries(files []transpile.PackageFile) error {
	for _, file := range files {
		if file.Program == nil || len(file.Program.Components) == 0 {
			continue
		}
		if !strictFileRouteName(file.Path) {
			continue
		}
		isLayout := strings.EqualFold(strings.TrimSuffix(filepath.Base(file.Path), filepath.Ext(file.Path)), "layout")
		if !isLayout {
			continue
		}
		components := file.Program.Components
		preferred := []string{"Layout", "Page"}
		entry := &components[0]
		for _, name := range preferred {
			found := false
			for i := range components {
				if components[i].Name == name {
					entry = &components[i]
					found = true
					break
				}
			}
			if found {
				break
			}
		}
		if entry.Syntax == ir.ComponentSyntaxStrict && strings.TrimSpace(entry.PropsType) != "" {
			return fmt.Errorf("%s: strict render entry %s accepts props %s, but a file-routed layout has no Load hook wired to its own root props; declare props on a Page/not-found/error entry instead, or make %s a zero-props Layout and read request data through a Page entry's Load", file.Path, entry.Name, entry.PropsType, entry.Name)
		}
	}
	return nil
}

func strictFileRouteName(path string) bool {
	name := strings.ToLower(strings.TrimSuffix(filepath.Base(path), filepath.Ext(path)))
	switch name {
	case "page", "index", "layout", "not-found", "error":
		return true
	default:
		return false
	}
}

func packageHasStrict(files []transpile.PackageFile) bool {
	for _, file := range files {
		if file.Program == nil {
			continue
		}
		for _, component := range file.Program.Components {
			if component.Syntax == ir.ComponentSyntaxStrict {
				return true
			}
		}
	}
	return false
}

func resolveImportNames(ctx context.Context, files []transpile.PackageFile, imports []string, opts Options) (map[string]string, error) {
	if len(imports) == 0 || len(files) == 0 {
		return nil, nil
	}
	args := []string{"list", "-e", "-find", "-buildvcs=false", "-f={{if not .Error}}{{.ImportPath}}{{\"\\t\"}}{{.Name}}{{end}}"}
	if !hasModuleMode(opts.GOFLAGS) {
		args = append(args, "-mod=readonly")
	}
	args = append(args, imports...)
	cmd := exec.CommandContext(ctx, "go", args...)
	cmd.Dir = filepath.Dir(files[0].Path)
	cmd.Env = commandEnv(opts)
	out, err := cmd.Output()
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, ctxErr
		}
		// With -e, unresolved legacy-only imports produce empty template output
		// rather than failing. Any remaining process failure is environmental and
		// should not be hidden behind a later undefined-selector diagnostic.
		return nil, fmt.Errorf("resolve strict import names: %w", err)
	}
	names := make(map[string]string)
	for _, line := range strings.Split(string(out), "\n") {
		fields := strings.SplitN(strings.TrimSpace(line), "\t", 2)
		if len(fields) == 2 && fields[0] != "" && fields[1] != "" {
			names[fields[0]] = fields[1]
		}
	}
	return names, nil
}

// goCheck type-checks files' own projection through the real Go compiler,
// over an overlay that also carries every shared import's target directory
// (sharedOverlay, from resolveSharedImports): a virtual .go path already
// resolved to live inside the TARGET's own real directory, mapped to that
// target file's generated Go text. Placing those virtual files there — not
// beside files' own projection — is what lets `go list` resolve the
// target's real Go import path and the caller's rewritten import statement
// (transpile.emitImportDeclaration) actually resolve against real
// declarations, exactly as if the target directory had been `gosx check`ed
// on its own first.
func goCheck(ctx context.Context, pkg *transpile.ParsedPackage, importNames map[string]string, sharedImports map[string]transpile.SharedImport, sharedOverlay map[string]string, opts Options) error {
	files := pkg.Files()
	dir := filepath.Dir(files[0].Path)
	tempDir, err := os.MkdirTemp("", "gosx-strictcheck-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tempDir)

	overlay := make(map[string]string, len(files)+len(sharedOverlay))
	checkDir, commandDir, commandArg, err := checkpath.Prepare(dir, tempDir, overlay)
	if err != nil {
		return err
	}
	// Shared components can themselves be under a route segment. Move their
	// projections into the same virtual namespace and rewrite only the Go
	// projection's imports, leaving the source and runtime paths untouched.
	sharedDirs := make(map[string]string)
	for rawPath, shared := range sharedImports {
		target, err := filepath.Abs(filepath.Join(dir, rawPath))
		if err != nil {
			return err
		}
		virtual, root, arg, err := checkpath.Prepare(target, tempDir, overlay)
		if err != nil {
			return err
		}
		sharedDirs[target] = virtual
		if arg != "." {
			modulePath, err := readModulePath(root)
			if err != nil {
				return err
			}
			shared.GoImportPath = modulePath + "/" + strings.TrimPrefix(arg, "./")
			sharedImports[rawPath] = shared
		}
	}
	generated, err := pkg.Transpile(importNames, sharedImports)
	if err != nil {
		return err
	}
	if len(generated) == 0 {
		return nil
	}
	// Report colliding declarations at their original .gsx and .go positions
	// before the compiler sees the temporary projection.
	if err := validatePackageDeclCollisions(files, generated); err != nil {
		return err
	}
	cacheKey, cacheable := strictGoCheckCacheKey(files, generated, sharedOverlay, opts)
	if cacheable && ctx.Err() == nil && strictGoCheckCache.get(cacheKey) {
		return nil
	}
	sourcePaths := make([]string, 0, len(generated))
	for sourcePath := range generated {
		sourcePaths = append(sourcePaths, sourcePath)
	}
	sort.Strings(sourcePaths)
	usedVirtual := make(map[string]struct{}, len(sourcePaths)+len(sharedOverlay))
	for i, sourcePath := range sourcePaths {
		tempPath := filepath.Join(tempDir, "projection_"+strconv.Itoa(i)+".go")
		if err := os.WriteFile(tempPath, []byte(generated[sourcePath]), 0o600); err != nil {
			return err
		}
		virtual := uniqueVirtualGoPath(dir, i, usedVirtual)
		usedVirtual[virtual] = struct{}{}
		overlay[filepath.Join(checkDir, filepath.Base(virtual))] = tempPath
	}
	sharedVirtualPaths := make([]string, 0, len(sharedOverlay))
	for virtual := range sharedOverlay {
		sharedVirtualPaths = append(sharedVirtualPaths, virtual)
	}
	sort.Strings(sharedVirtualPaths)
	for i, virtual := range sharedVirtualPaths {
		tempPath := filepath.Join(tempDir, "shared_"+strconv.Itoa(i)+".go")
		if err := os.WriteFile(tempPath, []byte(sharedOverlay[virtual]), 0o600); err != nil {
			return err
		}
		if target, err := filepath.Abs(filepath.Dir(virtual)); err == nil {
			if relocated, ok := sharedDirs[target]; ok {
				virtual = filepath.Join(relocated, filepath.Base(virtual))
			}
		}
		overlay[virtual] = tempPath
	}
	overlayPath := filepath.Join(tempDir, "overlay.json")
	data, err := json.Marshal(struct {
		Replace map[string]string `json:"Replace"`
	}{Replace: overlay})
	if err != nil {
		return err
	}
	if err := os.WriteFile(overlayPath, data, 0o600); err != nil {
		return err
	}

	args := []string{"list", "-export", "-buildvcs=false", "-overlay", overlayPath}
	if !hasModuleMode(opts.GOFLAGS) {
		args = append(args, "-mod=readonly")
	}
	args = append(args, commandArg)
	cmd := exec.CommandContext(ctx, "go", args...)
	cmd.Dir = commandDir
	cmd.Env = commandEnv(opts)
	out, err := cmd.CombinedOutput()
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ctxErr
		}
		message := strings.TrimSpace(string(out))
		// Go 1.28 writes "export: " in front of each position. Editors and
		// people read the position from the start of the line.
		message = strings.ReplaceAll("\n"+message, "\nexport: ", "\n")[1:]
		if message == "" {
			message = err.Error()
		}
		return fmt.Errorf("strict Go type check: %s", message)
	}
	if err == nil && cacheable {
		strictGoCheckCache.put(cacheKey)
	}
	return err
}

// strictGoCheckCache stores only successful checks. Failures are always rerun
// so their compiler diagnostics remain authoritative and are never stale.
type strictGoCheckCacheType struct {
	mu      sync.RWMutex
	entries map[[32]byte]struct{}
	order   [][32]byte
}

var strictGoCheckCache = strictGoCheckCacheType{entries: make(map[[32]byte]struct{})}

func (c *strictGoCheckCacheType) get(key [32]byte) bool {
	c.mu.RLock()
	_, ok := c.entries[key]
	c.mu.RUnlock()
	return ok
}

func (c *strictGoCheckCacheType) put(key [32]byte) {
	const maxEntries = 128
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, exists := c.entries[key]; exists {
		return
	}
	if len(c.order) >= maxEntries {
		delete(c.entries, c.order[0])
		copy(c.order, c.order[1:])
		c.order = c.order[:len(c.order)-1]
	}
	c.entries[key] = struct{}{}
	c.order = append(c.order, key)
}

func strictGoCheckCacheKey(files []transpile.PackageFile, generated, sharedOverlay map[string]string, opts Options) ([32]byte, bool) {
	type sourceFile struct {
		Path   string
		Source []byte
	}
	inputs := struct {
		Files        []sourceFile
		Generated    map[string]string
		Shared       map[string]string
		Environment  []string
		GOWORK       string
		GOFLAGS      string
		GoSources    map[string][]byte
		LocalSources map[string]string
	}{
		Generated:    generated,
		Shared:       sharedOverlay,
		Environment:  commandEnv(opts),
		GOWORK:       opts.GOWORK,
		GOFLAGS:      opts.GOFLAGS,
		GoSources:    make(map[string][]byte),
		LocalSources: make(map[string]string),
	}
	for _, file := range files {
		inputs.Files = append(inputs.Files, sourceFile{Path: file.Path, Source: file.Source})
	}
	if len(files) > 0 {
		dir := filepath.Dir(files[0].Path)
		for _, name := range []string{"go.mod", "go.sum"} {
			path := filepath.Join(dir, name)
			data, err := os.ReadFile(path)
			if err == nil {
				inputs.GoSources[name] = data
			} else if !os.IsNotExist(err) {
				return [32]byte{}, false
			}
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			return [32]byte{}, false
		}
		for _, entry := range entries {
			if entry.IsDir() || filepath.Ext(entry.Name()) != ".go" {
				continue
			}
			data, err := os.ReadFile(filepath.Join(dir, entry.Name()))
			if err != nil {
				return [32]byte{}, false
			}
			inputs.GoSources[entry.Name()] = data
		}
		sources, ok := localGoSourceSnapshot(dir)
		if !ok {
			return [32]byte{}, false
		}
		inputs.LocalSources = sources
	}
	data, err := json.Marshal(inputs)
	if err != nil {
		return [32]byte{}, false
	}
	return sha256.Sum256(data), true
}

// localGoSourceSnapshot fingerprints module and workspace sources, not just the
// checked directory. The cache only stores successful type checks, so a local
// package edit must invalidate a previous success even when the .gsx package is
// unchanged. It keeps digests, because a module can hold tens of megabytes.
func localGoSourceSnapshot(dir string) (map[string]string, bool) {
	findModuleRoot := func(from string) string {
		for cur := from; cur != ""; cur = filepath.Dir(cur) {
			if _, err := os.Stat(filepath.Join(cur, "go.mod")); err == nil {
				return cur
			}
			if filepath.Dir(cur) == cur {
				break
			}
		}
		return from
	}
	root := findModuleRoot(dir)
	roots := map[string]struct{}{root: {}}
	addLocalPaths := func(file, base string, workspace bool) bool {
		data, err := os.ReadFile(file)
		if err != nil {
			if os.IsNotExist(err) {
				return true
			}
			return false
		}
		inUse, inReplace := false, false
		for _, line := range strings.Split(string(data), "\n") {
			line = strings.TrimSpace(strings.SplitN(line, "//", 2)[0])
			if line == "" {
				continue
			}
			if workspace {
				if line == "use (" {
					inUse = true
					continue
				}
				if inUse && line == ")" {
					inUse = false
					continue
				}
				if strings.HasPrefix(line, "use ") {
					line = strings.TrimSpace(strings.TrimPrefix(line, "use "))
				} else if !inUse {
					continue
				}
				fields := strings.Fields(line)
				if len(fields) > 0 {
					candidate := fields[0]
					if !filepath.IsAbs(candidate) {
						candidate = filepath.Join(base, candidate)
					}
					abs, err := filepath.Abs(candidate)
					if err != nil {
						return false
					}
					roots[filepath.Clean(abs)] = struct{}{}
				}
				continue
			}
			if line == "replace (" {
				inReplace = true
				continue
			}
			if inReplace && line == ")" {
				inReplace = false
				continue
			}
			if strings.HasPrefix(line, "replace ") {
				line = strings.TrimSpace(strings.TrimPrefix(line, "replace "))
			} else if !inReplace {
				continue
			}
			fields := strings.Fields(line)
			for i, field := range fields {
				if field != "=>" || i+1 >= len(fields) {
					continue
				}
				candidate := strings.Trim(fields[i+1], "\"`")
				if filepath.IsAbs(candidate) || strings.HasPrefix(candidate, ".") {
					if !filepath.IsAbs(candidate) {
						candidate = filepath.Join(base, candidate)
					}
					abs, err := filepath.Abs(candidate)
					if err != nil {
						return false
					}
					roots[filepath.Clean(abs)] = struct{}{}
				}
				break
			}
		}
		return true
	}
	if !addLocalPaths(filepath.Join(root, "go.mod"), root, false) {
		return nil, false
	}
	for cur := root; cur != ""; cur = filepath.Dir(cur) {
		work := filepath.Join(cur, "go.work")
		if _, err := os.Stat(work); err == nil {
			if !addLocalPaths(work, cur, true) {
				return nil, false
			}
			if !addLocalPaths(work, cur, false) {
				return nil, false
			}
			break
		}
		if filepath.Dir(cur) == cur {
			break
		}
	}
	processedModules := make(map[string]bool)
	for {
		var pending []string
		for sourceRoot := range roots {
			if !processedModules[sourceRoot] {
				pending = append(pending, sourceRoot)
			}
		}
		if len(pending) == 0 {
			break
		}
		sort.Strings(pending)
		for _, sourceRoot := range pending {
			processedModules[sourceRoot] = true
			if !addLocalPaths(filepath.Join(sourceRoot, "go.mod"), sourceRoot, false) {
				return nil, false
			}
		}
	}
	sources := make(map[string]string)
	for sourceRoot := range roots {
		err := filepath.WalkDir(sourceRoot, func(path string, entry os.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if entry.IsDir() {
				if entry.Name() == ".git" || entry.Name() == "node_modules" {
					return filepath.SkipDir
				}
				return nil
			}
			name := entry.Name()
			if filepath.Ext(name) != ".go" && filepath.Ext(name) != ".gsx" && name != "go.mod" && name != "go.sum" && name != "go.work" && name != "go.work.sum" {
				return nil
			}
			data, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			sum := sha256.Sum256(data)
			sources[filepath.Clean(path)] = hex.EncodeToString(sum[:])
			return nil
		})
		if err != nil {
			return nil, false
		}
	}
	return sources, true
}

func uniqueVirtualGoPath(dir string, index int, used map[string]struct{}) string {
	for suffix := index; ; suffix++ {
		candidate := filepath.Join(dir, "zz_gosx_strictcheck_"+strconv.Itoa(suffix)+".go")
		_, alreadyUsed := used[candidate]
		if _, err := os.Stat(candidate); !alreadyUsed && os.IsNotExist(err) {
			return candidate
		}
	}
}

func hasModuleMode(goFlags string) bool {
	for _, field := range strings.Fields(goFlags) {
		if strings.HasPrefix(field, "-mod=") {
			return true
		}
	}
	return false
}

func commandEnv(opts Options) []string {
	base := opts.Env
	if base == nil {
		base = os.Environ()
	}
	env := append([]string(nil), base...)
	if opts.GOWORK != "" {
		env = setEnv(env, "GOWORK", opts.GOWORK)
	}
	if opts.GOFLAGS != "" {
		env = setEnv(env, "GOFLAGS", opts.GOFLAGS)
	}
	return env
}

// schemaBuildContext derives the build context companion Go schema
// discovery must use so it selects the same files the Go package check
// below selects under commandEnv(opts) (GOFLAGS tags, GOOS/GOARCH).
func schemaBuildContext(opts Options) build.Context {
	return strictcomponent.BuildContextFromEnv(commandEnv(opts))
}

func setEnv(env []string, key, value string) []string {
	prefix := key + "="
	out := env[:0]
	for _, entry := range env {
		if !strings.HasPrefix(entry, prefix) {
			out = append(out, entry)
		}
	}
	return append(out, prefix+value)
}

// CheckTree checks every package containing .gsx files below root.
func CheckTree(ctx context.Context, root string) error {
	return CheckTreeWithOptions(ctx, root, Options{})
}

// CheckTreeWithOptions checks a tree with an explicit Go command environment.
// Generated/dependency/fixture/dot/nested-Git trees are skipped. Route segment
// directories beginning with one or two underscores remain first-class.
//
// root doubles as the project root the check-time <Image> contract's local-
// source rule (gosx#201) resolves public/ against — true for every real
// caller today (cmd/gosx's checkStrictProject always passes the directory
// holding go.mod, dist/, app/, and public/; see buildmanifest.Manifest.
// SourceRoot's doc comment for the same convention). A caller that instead
// names a subdirectory simply finds no public/ there, and that one rule
// degrades to a no-op for the run — see validateImageContract — rather than
// reporting a false positive.
func CheckTreeWithOptions(ctx context.Context, root string, opts Options) error {
	abs, err := filepath.Abs(root)
	if err != nil {
		return err
	}
	var sources []string
	err = filepath.WalkDir(abs, func(path string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() {
			if shouldSkipDir(abs, path, entry.Name()) {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.EqualFold(filepath.Ext(entry.Name()), ".gsx") {
			sources = append(sources, path)
		}
		return nil
	})
	if err != nil {
		return err
	}
	// validateRouteMountContract (gosx#249, check 3) is the one whole-app
	// check that cannot run per package the way runBuiltinChecks' other
	// checks do: knowing whether a page is reached needs every AddDir call
	// in the whole tree, which only CheckTreeWithOptions has gathered.
	// CheckFileWithOptions and CheckPackageWithOptions never call it, so a
	// single-file "gosx check" cannot see an unmounted-page finding --
	// intentional; see that function's own doc comment.
	validateRouteMountContract(abs, sources, opts)
	validateLayoutDataContract(abs, sources, opts)
	return checkSourcePackages(ctx, sources, opts, abs)
}

// checkSourcePackages checks every distinct package found among paths and
// accumulates every failure rather than stopping at the first (gosx#186 B3):
// a lint finding is a package error like any other now, and CheckTree /
// CheckPackage covering several offending packages must surface all of
// them, not just whichever sorts first.
func checkSourcePackages(ctx context.Context, paths []string, opts Options, root string) error {
	sort.Strings(paths)
	seen := make(map[string]struct{})
	var errs []error
	for _, path := range paths {
		abs, err := filepath.Abs(path)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		if _, checked := seen[abs]; checked {
			continue
		}
		pkg, err := transpile.LoadParsedPackageWithBuildContext(abs, schemaBuildContext(opts))
		if err != nil {
			errs = append(errs, err)
			continue
		}
		for _, file := range pkg.Files() {
			seen[file.Path] = struct{}{}
		}
		if len(pkg.Files()) > 0 {
			err = checkPackage(ctx, pkg, opts, root)
		}
		pkg.Release()
		if err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func shouldSkipDir(root, path, name string) bool {
	if filepath.Clean(root) == filepath.Clean(path) {
		return false
	}
	rel, relErr := filepath.Rel(root, path)
	if relErr == nil && filepath.Dir(rel) == "." {
		switch name {
		case "build", "dist", "node_modules", "vendor", "testdata":
			return true
		}
	}
	switch name {
	case ".git", ".tiller", "node_modules":
		return true
	}
	if strings.HasPrefix(name, ".") {
		return true
	}
	_, err := os.Lstat(filepath.Join(path, ".git"))
	return err == nil
}

// findProjectRoot returns the nearest ancestor of dir (dir included) that
// contains a go.mod file, or "" if none is found before reaching the
// filesystem root. This is the only project-root signal CheckFileWithOptions
// and CheckPackageWithOptions have (gosx#201): unlike CheckTreeWithOptions,
// neither receives an explicit project-root parameter of its own, and
// go.mod is the standard, dependency-free marker every real gosx project
// already has at its root (see buildmanifest.Manifest.SourceRoot's doc
// comment for the same "directory holding dist/, app/, and go.mod"
// convention CheckTreeWithOptions's own root parameter follows).
//
// A "" result is not an error: validateImageContract treats an unknown root
// the same way it treats a root with no public/ directory under it -- the
// local-source-must-exist rule degrades to a no-op rather than reporting a
// false positive it cannot actually prove.
func findProjectRoot(dir string) string {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return ""
	}
	for {
		if isFileStrictcheck(filepath.Join(abs, "go.mod")) {
			return abs
		}
		parent := filepath.Dir(abs)
		if parent == abs {
			return ""
		}
		abs = parent
	}
}

func isFileStrictcheck(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}
