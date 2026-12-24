package main

import (
	"bytes"
	"compress/gzip"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/andybalholm/brotli"
)

// sidecarTestAsset compresses quickly but is large enough for the cache.
func sidecarTestAsset(seed string) []byte {
	return bytes.Repeat([]byte("asset "+seed+" content\n"), sidecarCacheMinimum/16)
}

func sidecarFiles(t *testing.T, path string) map[string]string {
	t.Helper()
	files := map[string]string{}
	for _, ext := range sidecarExtensions {
		body, err := os.ReadFile(path + ext)
		if err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
		if err == nil {
			files[ext] = string(body)
		}
	}
	return files
}

func TestCachedSidecarsAreTheCompressorOutput(t *testing.T) {
	random := make([]byte, sidecarCacheMinimum)
	x := uint32(1)
	for i := range random {
		x ^= x << 13
		x ^= x >> 17
		x ^= x << 5
		random[i] = byte(x)
	}
	for name, data := range map[string][]byte{"compressible": sidecarTestAsset("a"), "incompressible": random, "below the limit": []byte("small small small small")} {
		t.Run(name, func(t *testing.T) {
			cache := t.TempDir()
			t.Setenv(runtimeCacheEnv, cache)
			plain := filepath.Join(t.TempDir(), "asset")
			if err := writeCompressedSidecarsIfSmaller(plain, data); err != nil {
				t.Fatal(err)
			}
			want := sidecarFiles(t, plain)
			for run := range 2 {
				path := filepath.Join(t.TempDir(), "asset")
				// A sidecar that no longer fits must go, on a hit too.
				for _, ext := range sidecarExtensions {
					if err := os.WriteFile(path+ext, []byte("stale"), 0o644); err != nil {
						t.Fatal(err)
					}
				}
				if err := writeSidecarsIfSmaller(path, data); err != nil {
					t.Fatal(err)
				}
				if got := sidecarFiles(t, path); fmt.Sprint(got) != fmt.Sprint(want) {
					t.Fatalf("run %d: the sidecars differ from the compressor's", run)
				}
			}
			entries, _ := filepath.Glob(filepath.Join(cache, "sidecars", "*"))
			if kept := len(data) >= sidecarCacheMinimum; (len(entries) == 1) != kept {
				t.Fatalf("cache entries = %v for %d bytes", entries, len(data))
			}
		})
	}
}

func TestCachedSidecarsAreReadBackAndChecked(t *testing.T) {
	t.Setenv(runtimeCacheEnv, t.TempDir())
	data, other := sidecarTestAsset("a"), sidecarTestAsset("b")
	first := filepath.Join(t.TempDir(), "asset")
	if err := writeSidecarsIfSmaller(first, data); err != nil {
		t.Fatal(err)
	}
	want := sidecarFiles(t, first)
	cache, err := runtimeCacheRoot()
	if err != nil {
		t.Fatal(err)
	}
	entry := filepath.Join(cache, "sidecars", sidecarCacheKey(data))

	// Another valid stream of the same bytes shows that a hit does not compress.
	kept := filepath.Join(entry, "asset.br")
	if err := writeCompressedSidecarIfSmaller(kept, data, fastBrotli); err != nil {
		t.Fatal(err)
	}
	fast, err := os.ReadFile(kept)
	if err != nil {
		t.Fatal(err)
	}
	if string(fast) == want[".br"] {
		t.Fatal("the two Brotli levels wrote the same stream")
	}
	hit := filepath.Join(t.TempDir(), "asset")
	if err := writeSidecarsIfSmaller(hit, data); err != nil {
		t.Fatal(err)
	}
	if got := sidecarFiles(t, hit); got[".br"] != string(fast) || got[".gz"] != want[".gz"] {
		t.Fatal("a cached asset was compressed again")
	}

	if err := writeCompressedSidecarIfSmaller(kept, other, fastBrotli); err != nil {
		t.Fatal(err)
	}
	foreign, err := os.ReadFile(kept)
	if err != nil {
		t.Fatal(err)
	}
	for name, damage := range map[string][]byte{"truncated": fast[:len(fast)/2], "another asset": foreign, "no stream": []byte("damaged")} {
		if err := os.WriteFile(kept, damage, 0o644); err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(t.TempDir(), "asset")
		if err := writeSidecarsIfSmaller(path, data); err != nil {
			t.Fatal(err)
		}
		if fmt.Sprint(sidecarFiles(t, path)) != fmt.Sprint(want) {
			t.Errorf("%s: a damaged cache entry was shipped", name)
		}
		if repaired, _ := os.ReadFile(kept); string(repaired) != want[".br"] {
			t.Errorf("%s: the damaged entry was kept", name)
		}
	}
}

// The cache may only be trusted while its key names what the writers really use.
func TestSidecarCacheKeyNamesTheWritersSettings(t *testing.T) {
	var text strings.Builder
	for i := range 4000 {
		fmt.Fprintf(&text, "line %d of %d\n", i, i*i)
	}
	data := []byte(text.String())
	path := filepath.Join(t.TempDir(), "asset")
	if err := writeCompressedSidecarsIfSmaller(path, data); err != nil {
		t.Fatal(err)
	}
	written := sidecarFiles(t, path)
	for ext, encode := range map[string]func(io.Writer, int) io.WriteCloser{
		".gz": func(w io.Writer, level int) io.WriteCloser {
			encoder, err := gzip.NewWriterLevel(w, level)
			if err != nil {
				t.Fatal(err)
			}
			return encoder
		},
		".br": func(w io.Writer, level int) io.WriteCloser { return brotli.NewWriterLevel(w, level) },
	} {
		// Lower levels write other bytes, so the writer's level can be read off.
		var match []int
		for level := 1; level <= map[string]int{".gz": 9, ".br": 11}[ext]; level++ {
			var body bytes.Buffer
			encoder := encode(&body, level)
			if _, err := encoder.Write(data); err != nil {
				t.Fatal(err)
			}
			if err := encoder.Close(); err != nil {
				t.Fatal(err)
			}
			if body.String() == written[ext] {
				match = append(match, level)
			}
		}
		name := map[string]string{".gz": "gzip " + runtime.Version(), ".br": "brotli " + brotliModuleVersion()}[ext]
		if len(match) != 1 || !strings.Contains(sidecarEncoders(), fmt.Sprintf("%s level %d", name, match[0])) {
			t.Errorf("%s is written at level %v, but the cache key names %q", ext, match, sidecarEncoders())
		}
	}
}

func TestSidecarsWithoutAUsableCache(t *testing.T) {
	file := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(file, []byte("retain"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(runtimeCacheEnv, file)
	path := filepath.Join(t.TempDir(), "asset")
	if err := writeSidecarsIfSmaller(path, sidecarTestAsset("a")); err != nil {
		t.Fatal(err)
	}
	if got := sidecarFiles(t, path); got[".br"] == "" || got[".gz"] == "" {
		t.Fatalf("missing sidecars: %d", len(got))
	}
}

func fastBrotli(w io.Writer) (io.WriteCloser, error) {
	return brotli.NewWriterLevel(w, brotli.BestSpeed), nil
}
