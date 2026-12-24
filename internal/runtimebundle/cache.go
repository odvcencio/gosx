package runtimebundle

import (
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime/debug"
	"slices"
	"sort"
	"strings"
	"sync/atomic"
	"time"
)

// Hash the implementation into the builder version so editing the builder
// invalidates installed caches without a manual version bump.
//
//go:embed *.go
var builderSources embed.FS

// CachedRuntime is an immutable build tree with module-relative paths.
// LockDigest identifies the selected module's committed bundle lock.
// Hit means neither esbuild nor the compressors ran.
type CachedRuntime struct {
	Root       string
	LockDigest string
	Hit        bool
}

type cacheFile struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
}

type cacheReceipt struct {
	Key        string            `json:"key"`
	LockDigest string            `json:"lockDigest"`
	Files      []cacheFile       `json:"files"`
	Inputs     map[string]string `json:"inputs,omitempty"`
}

// Read the selected module's build inventory too: a CLI installed from another
// release must not substitute its own source roster or concatenation order.
func runtimeBuildInputs(root string) ([]byte, []output, []output, error) {
	data, err := os.ReadFile(filepath.Join(root, "client/js", chunksManifestRel))
	if err != nil {
		return nil, nil, nil, err
	}
	type entry struct {
		Name     string
		Sources  []string
		Requires []string
	}
	var manifest struct{ Chunks, Embedded, Scripts []entry }
	if err := json.Unmarshal(data, &manifest); err != nil {
		return nil, nil, nil, err
	}
	seen := map[string]bool{}
	convert := func(entries []entry) ([]output, error) {
		var result []output
		for _, item := range entries {
			path := filepath.Clean(filepath.Join("client/js", item.Name))
			if !filepath.IsLocal(path) || !strings.HasSuffix(path, ".js") || seen[path] || len(item.Sources) == 0 {
				return nil, fmt.Errorf("invalid runtime output %q", item.Name)
			}
			seen[path] = true
			next := output{name: item.Name, requires: item.Requires}
			for _, source := range item.Sources {
				if !filepath.IsLocal(filepath.Clean(filepath.Join("client/js", source))) {
					return nil, fmt.Errorf("invalid runtime source %q", source)
				}
				next.sources = append(next.sources, sourceFile(source))
			}
			result = append(result, next)
		}
		return result, nil
	}
	chunks, err := convert(manifest.Chunks)
	if err != nil {
		return nil, nil, nil, err
	}
	inline, err := convert(manifest.Embedded)
	if err != nil {
		return nil, nil, nil, err
	}
	// Standalone scripts use Transform rather than the host bundle pipeline.
	// Include their sources in the cache key without changing their scope.
	scripts, err := convert(manifest.Scripts)
	if err != nil {
		return nil, nil, nil, err
	}
	for i := range scripts {
		scripts[i].standalone = true
	}
	inline = append(inline, scripts...)
	if len(chunks) == 0 {
		return nil, nil, nil, fmt.Errorf("runtime source inventory is empty")
	}
	return data, chunks, inline, nil
}

func digest(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// builderModules are the modules this package links. A module that only the
// calling program links cannot change the output, so it stays out of the cache
// key, and programs share one compiled runtime. The tests of library packages
// share another one (see requiredModules).
var builderModules = []string{
	"github.com/andybalholm/brotli",
	"github.com/evanw/esbuild",
	"github.com/foobaz/go-zopfli",
	"github.com/odvcencio/gotreesitter",
	"github.com/rivo/uniseg",
	"github.com/tdewolff/minify/v2",
	"github.com/tdewolff/parse/v2",
	"golang.org/x/image",
	"golang.org/x/sys",
	"m31labs.dev/elio",
	"m31labs.dev/gosx",
	"m31labs.dev/prism",
	"m31labs.dev/selena",
}

// readBuildInfo is a variable so that a test can run without recorded modules.
var readBuildInfo = debug.ReadBuildInfo

func builderVersion(moduleRoot string) string {
	if info, ok := readBuildInfo(); ok && len(info.Deps) > 0 {
		return builderVersionWith(info.Deps)
	}
	goMod, _ := os.ReadFile(filepath.Join(moduleRoot, "go.mod"))
	return builderVersionWith(requiredModules(string(goMod)))
}

// requiredModules stands in for the module list that Go before 1.28 leaves out
// of the test binary of a library package: the lines of goMod that name a builder module. A
// line is not a bare version, so such a binary never shares a key with a
// program. In a workspace the two can link different versions.
func requiredModules(goMod string) []*debug.Module {
	var modules []*debug.Module
	for line := range strings.Lines(goMod) {
		for _, field := range strings.Fields(line) {
			if slices.Contains(builderModules, field) {
				modules = append(modules, &debug.Module{Path: field, Version: strings.TrimSpace(line)})
			}
		}
	}
	return modules
}

func builderVersionWith(deps []*debug.Module) string {
	h := sha256.New()
	files, _ := fs.ReadDir(builderSources, ".")
	for _, file := range files {
		if strings.HasSuffix(file.Name(), "_test.go") {
			continue
		}
		data, _ := builderSources.ReadFile(file.Name())
		fmt.Fprintf(h, "%s\x00%d\x00", file.Name(), len(data))
		h.Write(data)
	}
	// Capture the table derived from internal/scenechunks and linked versions
	// and replacements of minifiers, parsers and compressors.
	h.Write([]byte(chunksManifestJSON()))
	for _, dep := range deps {
		if !slices.Contains(builderModules, dep.Path) {
			continue
		}
		fmt.Fprintf(h, "%s\x00%s\x00%s\x00", dep.Path, dep.Version, dep.Sum)
		if dep.Replace != nil {
			fmt.Fprintf(h, "%+v\x00", *dep.Replace)
		}
	}
	return hex.EncodeToString(h.Sum(nil))
}

func runtimeCacheKey(root, version string) (key, lockDigest string, err error) {
	return runtimeSourceDigests(root, version, nil)
}

func runtimeSourceDigests(root, version string, sources map[string]string) (key, lockDigest string, err error) {
	_, chunks, inline, err := runtimeBuildInputs(root)
	if err != nil {
		return "", "", err
	}
	h := sha256.New()
	fmt.Fprintf(h, "runtime-cache-v1\x00%s\x00debug=%t\x00", version, os.Getenv("GOSX_BUNDLE_DEBUG") == "1")
	paths := map[string]bool{LockPath: true, "client/js/" + chunksManifestRel: true}
	for _, entries := range [][]output{chunks, inline} {
		for _, entry := range entries {
			for _, source := range entry.sources {
				paths[filepath.ToSlash(filepath.Clean(filepath.Join("client/js", source.rel)))] = true
			}
		}
	}
	names := make([]string, 0, len(paths))
	for name := range paths {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		data, readErr := os.ReadFile(filepath.Join(root, name))
		if readErr != nil {
			return "", "", fmt.Errorf("read runtime build input %s: %w", name, readErr)
		}
		fmt.Fprintf(h, "%s\x00%d\x00", name, len(data))
		h.Write(data)
		if sources != nil {
			sources[name] = digest(data)
		}
		if name == LockPath {
			lockDigest = digest(data)
		}
	}
	return hex.EncodeToString(h.Sum(nil)), lockDigest, nil
}

// CompileCached compiles the selected module's sources, never sources from the
// CLI installation. It modifies no generated or committed file in moduleRoot.
// The completion receipt is published atomically with all compiled artifacts.
func CompileCached(moduleRoot, cacheRoot string) (CachedRuntime, error) {
	version := builderVersion(moduleRoot)
	sources := make(map[string]string)
	key, lockDigest, err := runtimeSourceDigests(moduleRoot, version, sources)
	if err != nil {
		return CachedRuntime{}, err
	}
	parent := filepath.Join(cacheRoot, "javascript")
	root := filepath.Join(parent, key)
	result := CachedRuntime{Root: root, LockDigest: lockDigest}
	if validRuntimeCache(root, key, lockDigest) {
		touchCacheEntry(root)
		result.Hit = true
		return result, nil
	}
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return result, err
	}
	// Parallel test packages and concurrent CLI builds all miss a cold cache
	// at once. One process compiles; the rest wait and reuse its result.
	unlock, err := lockRuntimeCache(filepath.Join(parent, key+".lock"))
	if err != nil {
		return result, err
	}
	defer unlock()
	if validRuntimeCache(root, key, lockDigest) {
		result.Hit = true
		return result, nil
	}
	cacheCompiles.Add(1)
	tmp, err := os.MkdirTemp(parent, ".runtime-*")
	if err != nil {
		return result, err
	}
	defer os.RemoveAll(tmp)
	write := func(name string, data []byte) error {
		path := filepath.Join(tmp, "client/js", name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return err
		}
		return os.WriteFile(path, data, 0o644)
	}
	manifest, chunks, inline, err := runtimeBuildInputs(moduleRoot)
	if err != nil {
		return result, err
	}
	if err := write(chunksManifestRel, manifest); err != nil {
		return result, err
	}
	sourceDir := filepath.Join(moduleRoot, "client/js")
	debugMaps := os.Getenv("GOSX_BUNDLE_DEBUG") == "1"
	previous := previousRuntimeBuild(parent)
	inputs := make(map[string]string, len(chunks)+len(inline))
	for group, entries := range [][]output{chunks, inline} {
		for _, entry := range entries {
			inputs[entry.name] = entryInputDigest(version, entry, group, debugMaps, sources)
		}
		items := make([]builtCacheItem, len(entries))
		if err := runWorkerPool(len(entries), func(i int) error {
			entry := entries[i]
			dest := filepath.Join(tmp, "client/js", entry.name)
			if reused, ok := previous.lookup(entry.name, inputs[entry.name], dest); ok {
				items[i] = reused
				return nil
			}
			var builtCode []byte
			var builtMap string
			var buildErr error
			if entry.standalone {
				builtCode, buildErr = buildEmbeddedScript(sourceDir, embeddedScript{source: entry.sources[0].rel, output: entry.name})
			} else {
				var built builtBundle
				built, buildErr = buildBundle(sourceDir, entry, "esbuild", debugMaps && group == 0)
				builtCode, builtMap = []byte(built.code), built.m
			}
			if buildErr != nil {
				return buildErr
			}
			sc, scErr := compressedSidecars(dest, string(builtCode))
			if scErr != nil {
				return scErr
			}
			items[i] = builtCacheItem{code: builtCode, m: builtMap, sidecars: sc}
			return nil
		}); err != nil {
			return result, err
		}
		for i, entry := range entries {
			item := items[i]
			if err := write(entry.name, item.code); err != nil {
				return result, err
			}
			if group == 0 && item.m != "" {
				if err := write(entry.name+".map", []byte(item.m)); err != nil {
					return result, err
				}
			}
			for _, sc := range item.sidecars {
				if sc.bytes != nil {
					if err := os.WriteFile(sc.path, sc.bytes, 0o644); err != nil {
						return result, err
					}
				}
			}
		}
	}
	if after, _, err := runtimeCacheKey(moduleRoot, version); err != nil || after != key {
		return result, fmt.Errorf("runtime sources changed during compilation; retry the build: %v", err)
	}
	receipt := cacheReceipt{Key: key, LockDigest: lockDigest, Inputs: inputs}
	if err := filepath.WalkDir(tmp, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(tmp, path)
		if err != nil {
			return err
		}
		receipt.Files = append(receipt.Files, cacheFile{Path: filepath.ToSlash(rel), SHA256: digest(data)})
		return nil
	}); err != nil {
		return result, err
	}
	data, err := json.Marshal(receipt)
	if err != nil {
		return result, err
	}
	if err := os.WriteFile(filepath.Join(tmp, "complete.json"), data, 0o644); err != nil {
		return result, err
	}
	if validRuntimeCache(root, key, lockDigest) {
		result.Hit = true
		return result, nil
	}
	if err := os.Rename(tmp, root); err != nil {
		if validRuntimeCache(root, key, lockDigest) {
			result.Hit = true
			return result, nil
		}
		// Replace only an incomplete or damaged entry. A completed entry is
		// never removed to publish a competing build of the same input key.
		if err := os.RemoveAll(root); err != nil {
			return result, err
		}
		if err := os.Rename(tmp, root); err != nil {
			return result, err
		}
	}
	rememberRuntimeBuild(parent, key, data)
	KeepCacheEntry(root)
	return result, nil
}

// cacheMaxAge is how long an unused cache entry stays. Each change to a runtime
// source stores a new entry, which in an active GoSX checkout adds gigabytes a
// day.
const cacheMaxAge = 48 * time.Hour

// KeepCacheEntry marks entry as used and removes the folders beside it that
// nothing has used for cacheMaxAge. A removed entry is rebuilt when next needed.
func KeepCacheEntry(entry string) {
	touchCacheEntry(entry)
	parent := filepath.Dir(entry)
	siblings, err := os.ReadDir(parent)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-cacheMaxAge)
	for _, sibling := range siblings {
		info, err := sibling.Info()
		if err != nil || !info.IsDir() || info.ModTime().After(cutoff) {
			continue
		}
		// Rename first, so no process reads a half-deleted entry.
		old := filepath.Join(parent, sibling.Name())
		if doomed := old + ".old"; os.Rename(old, doomed) == nil {
			_ = os.RemoveAll(doomed)
		}
	}
}

// touchCacheEntry records a use in the folder's modification time.
func touchCacheEntry(entry string) {
	now := time.Now()
	_ = os.Chtimes(entry, now, now)
}

// WriteCompressedSidecars uses the runtime builder's zopfli and Brotli settings.
func WriteCompressedSidecars(path string, data []byte) error {
	return writeCompressedSidecars(path, string(data))
}

func validRuntimeCache(root, key, lockDigest string) bool {
	data, err := os.ReadFile(filepath.Join(root, "complete.json"))
	if err != nil {
		return false
	}
	var receipt cacheReceipt
	if json.Unmarshal(data, &receipt) != nil || receipt.Key != key || receipt.LockDigest != lockDigest || len(receipt.Files) == 0 {
		return false
	}
	for _, file := range receipt.Files {
		if !filepath.IsLocal(file.Path) {
			return false
		}
		data, err := os.ReadFile(filepath.Join(root, file.Path))
		if err != nil || digest(data) != file.SHA256 {
			return false
		}
	}
	return true
}

// cacheCompiles counts CompileCached calls that compiled instead of reusing a
// cache entry. Tests read it.
var cacheCompiles atomic.Int64

// lockRuntimeCache holds an exclusive lock on path until the returned
// function runs. The lock file stays behind; it holds no data.
func lockRuntimeCache(path string) (func(), error) {
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o644)
	if err != nil {
		return nil, err
	}
	if err := lockFile(f); err != nil {
		f.Close()
		return nil, fmt.Errorf("lock runtime cache %s: %w", path, err)
	}
	return func() {
		unlockFile(f)
		f.Close()
	}, nil
}
