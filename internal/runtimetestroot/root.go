// Package runtimetestroot shares runtime test staging with the Node size gate.
// Application packages must not import it.
package runtimetestroot

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"

	"m31labs.dev/gosx/buildmanifest"
	"m31labs.dev/gosx/internal/runtimebundle"
)

var (
	mu      sync.Mutex
	root    string
	rootErr error
)

// The cache location is read when the package loads, before any test runs.
// Tests that point GOSX_RUNTIME_CACHE or the user cache directory at their
// own temporary folder must not move the shared root there: the folder is
// deleted when that test ends, while later tests still use the root.
var startCacheRoot, startCacheErr = cacheRootFromEnv()

func cacheRootFromEnv() (string, error) {
	if dir := strings.TrimSpace(os.Getenv("GOSX_RUNTIME_CACHE")); dir != "" {
		return dir, nil
	}
	base, err := os.UserCacheDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, "gosx", "runtime"), nil
}

// Root builds once per process and rebuilds if the root has been removed.
// The source location belongs to this GoSX module, including when another
// module imports runtimetest.
func Root() (string, error) {
	mu.Lock()
	defer mu.Unlock()
	if rootErr == nil && root != "" {
		if _, err := os.Stat(filepath.Join(root, "build.json")); err == nil {
			return root, nil
		}
	}
	if raceEnabled && os.Getenv(inProcessEnv) == "" {
		// The race detector slows the runtime compiler about tenfold (230 s
		// against 20 s for a cold build on an M-series Mac), enough to time
		// out test packages. Build in an uninstrumented process that shares
		// the cache, and fall back to building here if that fails.
		if built, err := buildOutOfProcess(); err == nil {
			root, rootErr = built, nil
			return root, rootErr
		}
	}
	root, rootErr = build()
	return root, rootErr
}

// inProcessEnv marks the child process so it builds in-process.
const inProcessEnv = "GOSX_RUNTIMETEST_IN_PROCESS"

// buildOutOfProcess runs runtimetest/cmd/root without the race detector from
// the caller's working directory, so it resolves the same GoSX module version
// as the test, and returns the root it prints.
func buildOutOfProcess() (string, error) {
	if startCacheErr != nil {
		return "", startCacheErr
	}
	cmd := exec.Command("go", "run", "m31labs.dev/gosx/runtimetest/cmd/root")
	cmd.Env = append(os.Environ(), inProcessEnv+"=1", "GOSX_RUNTIME_CACHE="+startCacheRoot)
	var stderr strings.Builder
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("build GoSX test runtime out of process: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	built := strings.TrimSpace(string(out))
	if _, err := os.Stat(filepath.Join(built, "build.json")); err != nil {
		return "", err
	}
	return built, nil
}

func build() (string, error) {
	_, source, _, ok := runtime.Caller(0)
	if !ok {
		return "", fmt.Errorf("locate GoSX runtime sources")
	}
	moduleRoot := filepath.Dir(filepath.Dir(filepath.Dir(source)))
	if _, err := os.Stat(filepath.Join(moduleRoot, runtimebundle.LockPath)); err != nil {
		// -trimpath replaces runtime.Caller's absolute path. A source checkout
		// still works when the caller runs from any directory inside it.
		moduleRoot, err = os.Getwd()
		if err != nil {
			return "", err
		}
		for {
			if _, err := os.Stat(filepath.Join(moduleRoot, runtimebundle.LockPath)); err == nil {
				break
			}
			parent := filepath.Dir(moduleRoot)
			if parent == moduleRoot {
				return "", fmt.Errorf("locate GoSX runtime sources; -trimpath requires a GoSX checkout")
			}
			moduleRoot = parent
		}
	}
	if startCacheErr != nil {
		return "", startCacheErr
	}
	cacheRoot := startCacheRoot
	compiled, err := runtimebundle.CompileCached(moduleRoot, cacheRoot)
	if err != nil {
		return "", err
	}
	// A separate staging version lets the test layout evolve without changing
	// or invalidating the CLI's compiled JavaScript cache.
	parent := filepath.Join(cacheRoot, "test-roots", "v2")
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return "", err
	}
	staged, err := os.MkdirTemp(parent, ".staging-*")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(staged)
	files := map[string]string{}
	manifest := buildmanifest.Manifest{}
	manifest.Runtime.BundleLockDigest = compiled.LockDigest
	manifest.Runtime.Features = map[string]buildmanifest.HashedAsset{}
	write := func(name string, body []byte) error {
		path := filepath.Join(staged, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return err
		}
		return os.WriteFile(path, body, 0o644)
	}
	stage := func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() || !strings.HasSuffix(path, ".js") {
			return err
		}
		body, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		name := entry.Name()
		stem := strings.TrimSuffix(name, ".js")
		hash := buildmanifest.ContentHash(body)
		asset := buildmanifest.HashedAsset{File: stem + "." + hash + ".js", Hash: hash, Size: int64(len(body)), Integrity: buildmanifest.ContentIntegrity(body)}
		dest := filepath.Join("assets", "runtime", asset.File)
		for _, suffix := range []string{"", ".gz", ".br", ".map"} {
			data := body
			if suffix != "" {
				data, err = os.ReadFile(path + suffix)
				if os.IsNotExist(err) {
					continue
				}
				if err != nil {
					return err
				}
			}
			emitted := dest + suffix
			if suffix == ".map" {
				// gosx build keeps source-map filenames stable beside hashed JS.
				emitted = filepath.Join("assets", "runtime", name+suffix)
			}
			if err := write(emitted, data); err != nil {
				return err
			}
			files[name+suffix] = filepath.ToSlash(emitted)
			// Export compatibility URLs have the same bytes as the hashed
			// deployment assets. Browser fixtures can serve this directory.
			if err := write(filepath.Join("static", "gosx", name+suffix), data); err != nil {
				return err
			}
			if suffix == ".gz" {
				asset.GzipSize = int64(len(data))
			} else if suffix == ".br" {
				asset.BrotliSize = int64(len(data))
			}
		}
		setAsset(&manifest.Runtime, stem, asset)
		return nil
	}
	err = filepath.WalkDir(compiled.Root, stage)
	if err != nil {
		return "", err
	}
	// CompileCached currently covers bundles and host scripts. These seven
	// standalone embeds join production staging in PR 9; tests can already
	// use the very same compiler without reading their committed outputs.
	standalone, err := runtimebundle.CompileEmbeddedScripts(moduleRoot)
	if err != nil {
		return "", err
	}
	inputs, err := os.MkdirTemp(parent, ".standalone-*")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(inputs)
	for name, body := range standalone {
		path := filepath.Join(inputs, name)
		if err := os.WriteFile(path, body, 0o644); err != nil {
			return "", err
		}
		info, err := os.Stat(path)
		if err != nil {
			return "", err
		}
		if err := stage(path, fs.FileInfoToDirEntry(info), nil); err != nil {
			return "", err
		}
	}
	// Mirror cmd/gosx stageRuntimeScripts: the server serves these only through
	// build.json Runtime.Scripts, with the same hashed file names, integrity and
	// sidecars the CLI writes.
	manifest.Runtime.Scripts = map[string]buildmanifest.HashedAsset{}
	for name, rel := range runtimebundle.RuntimeScriptSources() {
		source := filepath.Join(compiled.Root, filepath.FromSlash(rel))
		body, err := os.ReadFile(source)
		if err != nil {
			return "", err
		}
		hash := buildmanifest.ContentHash(body)
		asset := buildmanifest.HashedAsset{File: name + "." + hash + ".js", Hash: hash, Size: int64(len(body)), Integrity: buildmanifest.ContentIntegrity(body)}
		dest := filepath.Join("assets", "runtime", asset.File)
		if err := write(dest, body); err != nil {
			return "", err
		}
		for _, sidecar := range []struct {
			suffix string
			size   *int64
		}{{".gz", &asset.GzipSize}, {".br", &asset.BrotliSize}} {
			data, err := os.ReadFile(source + sidecar.suffix)
			if os.IsNotExist(err) {
				continue
			}
			if err != nil {
				return "", err
			}
			if err := write(dest+sidecar.suffix, data); err != nil {
				return "", err
			}
			*sidecar.size = int64(len(data))
		}
		manifest.Runtime.Scripts[name] = asset
	}
	for name, value := range map[string]any{"build.json": manifest, "runtime-test-files.json": files} {
		data, err := json.MarshalIndent(value, "", "  ")
		if err != nil {
			return "", err
		}
		if err := write(name, data); err != nil {
			return "", err
		}
	}
	// Include staged contents in the key; each GoSX source version gets an
	// immutable tree shared by the test binaries and the Node size gate.
	h := sha256.New()
	err = filepath.WalkDir(staged, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(staged, path)
		fmt.Fprintf(h, "%s\x00%d\x00", filepath.ToSlash(rel), len(data))
		h.Write(data)
		return nil
	})
	if err != nil {
		return "", err
	}
	final := filepath.Join(parent, hex.EncodeToString(h.Sum(nil)))
	if err := os.Rename(staged, final); err != nil {
		// Another test process may have staged the same bytes. Check every
		// expected file before accepting the existing tree.
		checkErr := filepath.WalkDir(staged, func(path string, entry fs.DirEntry, walkErr error) error {
			if walkErr != nil || entry.IsDir() {
				return walkErr
			}
			rel, _ := filepath.Rel(staged, path)
			want, readErr := os.ReadFile(path)
			if readErr != nil {
				return readErr
			}
			got, readErr := os.ReadFile(filepath.Join(final, rel))
			if readErr != nil || string(got) != string(want) {
				return fmt.Errorf("damaged staged test runtime %s", final)
			}
			return nil
		})
		if checkErr != nil {
			return "", err
		}
	}
	runtimebundle.KeepCacheEntry(final)
	return final, nil
}

func setAsset(assets *buildmanifest.RuntimeAssets, name string, asset buildmanifest.HashedAsset) {
	value := reflect.ValueOf(assets).Elem()
	normalized := strings.ReplaceAll(name, "-", "")
	for i := 0; i < value.NumField(); i++ {
		field := value.Field(i)
		if field.Type() == reflect.TypeFor[buildmanifest.HashedAsset]() && strings.EqualFold(value.Type().Field(i).Name, normalized) {
			field.Set(reflect.ValueOf(asset))
			return
		}
	}
	if feature, ok := strings.CutPrefix(name, "bootstrap-feature-"); ok {
		assets.Features[feature] = asset
	}
}
