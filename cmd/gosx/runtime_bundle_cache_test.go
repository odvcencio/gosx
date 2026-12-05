package main

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/andybalholm/brotli"
	"m31labs.dev/gosx/buildmanifest"
	"m31labs.dev/gosx/internal/runtimebundle"
)

func TestRuntimeCacheMatchesEveryCommittedOutput(t *testing.T) {
	if os.Getenv("GOSX_TEST_WITHOUT_BUNDLES") != "" {
		t.Skip("compares built output with the committed bundles, which this run deleted")
	}
	t.Setenv("GOSX_BUNDLE_DEBUG", "")
	t.Setenv(runtimeCacheEnv, t.TempDir())
	oracleRoot, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	// Select a different module directory with only build inputs. No committed
	// bundles are available there for the CLI to accidentally copy.
	moduleRoot := t.TempDir()
	for _, base := range []string{"client/js/bootstrap-src", "client/runtime"} {
		if err := filepath.WalkDir(filepath.Join(oracleRoot, base), func(path string, entry os.DirEntry, err error) error {
			if err != nil || entry.IsDir() {
				return err
			}
			if !strings.HasSuffix(path, ".ts") && filepath.Base(path) != "bundle.lock.json" && filepath.Base(path) != "chunks.json" {
				return nil
			}
			rel, err := filepath.Rel(oracleRoot, path)
			if err != nil {
				return err
			}
			body, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			dest := filepath.Join(moduleRoot, rel)
			if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
				return err
			}
			return os.WriteFile(dest, body, 0o644)
		}); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(moduleRoot, "go.mod"), []byte("module m31labs.dev/gosx\n\ngo 1.26.0\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	app := t.TempDir()
	mod := "module example.test/runtime-cache\n\ngo 1.26.0\n\nrequire m31labs.dev/gosx v0.0.0\nreplace m31labs.dev/gosx => " + filepath.ToSlash(moduleRoot) + "\n"
	if err := os.WriteFile(filepath.Join(app, "go.mod"), []byte(mod), 0o644); err != nil {
		t.Fatal(err)
	}
	selected, err := resolveGoSXModuleRoot(app)
	if err != nil || selected != moduleRoot {
		t.Fatalf("selected module = %q, %v", selected, err)
	}
	start := time.Now()
	cache, err := compiledRuntime(selected)
	if err != nil {
		t.Fatal(err)
	}
	cold := time.Since(start)
	if cache.Hit {
		t.Fatal("cold cache was a hit")
	}
	lockBytes, err := os.ReadFile(filepath.Join(oracleRoot, runtimebundle.LockPath))
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(lockBytes)
	if cache.LockDigest != hex.EncodeToString(sum[:]) {
		t.Fatal("cache has wrong lock digest")
	}
	var lock runtimebundle.BundleLock
	if err := json.Unmarshal(lockBytes, &lock); err != nil {
		t.Fatal(err)
	}
	exactSidecars := 0
	for _, output := range lock.Outputs {
		got, err := os.ReadFile(filepath.Join(cache.Root, output.Path))
		if err != nil {
			t.Fatal(err)
		}
		if output.BuildOnly {
			// Nothing is committed for this output: the lock digest is the oracle.
			sum := sha256.Sum256(got)
			if hex.EncodeToString(sum[:]) != output.SHA256 || int64(len(got)) != output.Size {
				t.Errorf("%s: cache bytes differ from the bundle lock", output.Path)
			}
			if _, err := os.Stat(filepath.Join(oracleRoot, output.Path)); err == nil {
				t.Errorf("%s: build-only output is checked in", output.Path)
			}
			if strings.HasSuffix(output.Path, ".js") {
				// The CLI stages the cache's sidecars, so they must exist there.
				for _, suffix := range []string{".gz", ".br"} {
					if _, err := os.Stat(filepath.Join(cache.Root, output.Path+suffix)); err != nil {
						t.Errorf("%s%s missing from the compiled runtime: %v", output.Path, suffix, err)
					}
				}
			}
			continue
		}
		want, err := os.ReadFile(filepath.Join(oracleRoot, output.Path))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, want) {
			t.Errorf("%s cache differs from committed oracle", output.Path)
		}
		if !strings.HasSuffix(output.Path, ".js") {
			continue
		}
		staged, err := writeCachedRuntimeAsset(t.TempDir(), "oracle", filepath.Join(cache.Root, output.Path), got)
		if err != nil {
			t.Fatal(err)
		}
		staged = withRuntimeIntegrity(staged, got)
		if staged.Integrity != buildmanifest.ContentIntegrity(want) {
			t.Errorf("%s: staged SRI differs", output.Path)
		}
		for _, suffix := range []string{".gz", ".br"} {
			encodedWant, wantErr := os.ReadFile(filepath.Join(oracleRoot, output.Path+suffix))
			encodedGot, gotErr := os.ReadFile(filepath.Join(cache.Root, output.Path+suffix))
			if os.IsNotExist(wantErr) && os.IsNotExist(gotErr) {
				continue
			}
			if wantErr != nil || gotErr != nil {
				t.Fatalf("%s%s: %v, %v", output.Path, suffix, wantErr, gotErr)
			}
			if bytes.Equal(encodedGot, encodedWant) {
				exactSidecars++
				continue
			}
			// Match buildbootstrap's cross-CPU compression contract. Raw outputs
			// above must be byte-identical; floating-point compressor costs can
			// select equivalent streams a few bytes apart on another CPU.
			var reader io.Reader = brotli.NewReader(bytes.NewReader(encodedGot))
			if suffix == ".gz" {
				zr, err := gzip.NewReader(bytes.NewReader(encodedGot))
				if err != nil {
					t.Fatal(err)
				}
				defer zr.Close()
				reader = zr
			}
			decoded, err := io.ReadAll(io.LimitReader(reader, int64(len(want)+1)))
			if err != nil || !bytes.Equal(decoded, want) || len(encodedGot) > len(encodedWant)+len(encodedWant)/1000+64 {
				t.Errorf("%s%s cache does not serve the oracle within builder compression tolerance", output.Path, suffix)
			}
		}
	}
	start = time.Now()
	warm, err := compiledRuntime(selected)
	if err != nil || !warm.Hit || warm.Root != cache.Root {
		t.Fatalf("warm cache not reused: %+v, %v", warm, err)
	}
	t.Logf("%d locked outputs matched; %d sidecars byte-identical; cold=%s warm=%s; selected module has no committed JavaScript", len(lock.Outputs), exactSidecars, cold, time.Since(start))
}
