package main

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"sync"

	"github.com/andybalholm/brotli"
	"m31labs.dev/gosx/internal/runtimebundle"
)

// sidecarCacheMinimum is the smallest asset whose sidecars are kept. Brotli 11
// takes about three seconds for a megabyte, so a smaller asset gains nothing.
const sidecarCacheMinimum = 256 << 10

// writeSidecarsIfSmaller writes the files that writeCompressedSidecarsIfSmaller
// writes. For a large asset it takes them from the runtime cache when an
// earlier build compressed the same bytes, for example the unchanged Go WASM
// module that every start of gosx dev stages again. An unusable cache only
// costs the time to compress.
func writeSidecarsIfSmaller(path string, data []byte) error {
	if len(data) < sidecarCacheMinimum {
		return writeCompressedSidecarsIfSmaller(path, data)
	}
	cacheRoot, err := runtimeCacheRoot()
	if err != nil || brotliModuleVersion() == "" {
		return writeCompressedSidecarsIfSmaller(path, data)
	}
	entry := filepath.Join(cacheRoot, "sidecars", sidecarCacheKey(data))
	if sidecars, ok := readCachedSidecars(entry, data); ok {
		for _, ext := range sidecarExtensions {
			if sidecars[ext] == nil {
				err = removeFileIfExists(path + ext)
			} else {
				err = os.WriteFile(path+ext, sidecars[ext], 0644)
			}
			if err != nil {
				return err
			}
		}
		runtimebundle.KeepCacheEntry(entry)
		return nil
	}
	if err := writeCompressedSidecarsIfSmaller(path, data); err != nil {
		return err
	}
	storeCachedSidecars(entry, path)
	return nil
}

var sidecarExtensions = []string{".gz", ".br"}

// sidecarCacheKey names the content and the encoders.
func sidecarCacheKey(data []byte) string {
	h := sha256.New()
	fmt.Fprintf(h, "sidecars-v1\x00%s\x00", sidecarEncoders())
	h.Write(data)
	return hex.EncodeToString(h.Sum(nil))
}

// sidecarEncoders names all that decides the bytes of a sidecar besides its
// content: the encoders, with the Go release for gzip, and their levels.
func sidecarEncoders() string {
	return fmt.Sprintf("gzip %s level %d, brotli %s level %d", runtime.Version(), sidecarGzipLevel, brotliModuleVersion(), sidecarBrotliLevel)
}

var brotliModuleVersion = sync.OnceValue(func() string {
	info, ok := debug.ReadBuildInfo()
	if !ok {
		return ""
	}
	for _, dep := range info.Deps {
		if dep.Path == "github.com/andybalholm/brotli" {
			if dep.Replace != nil {
				dep = dep.Replace
			}
			return dep.Path + " " + dep.Version + " " + dep.Sum
		}
	}
	return ""
})

// readCachedSidecars returns the kept sidecars of data, nil for one that would
// not be smaller than data. Each must decode to data, so a damaged entry is
// compressed again and never shipped.
func readCachedSidecars(entry string, data []byte) (map[string][]byte, bool) {
	sidecars := map[string][]byte{}
	for _, ext := range sidecarExtensions {
		body, err := os.ReadFile(filepath.Join(entry, "asset"+ext))
		if err != nil {
			return nil, false
		}
		if len(body) == 0 { // no sidecar: it was not smaller
			continue
		}
		var decoded io.Reader = brotli.NewReader(bytes.NewReader(body))
		if ext == ".gz" {
			if decoded, err = gzip.NewReader(bytes.NewReader(body)); err != nil {
				return nil, false
			}
		}
		// One byte past data is enough to see that the stream is another one.
		got, err := io.ReadAll(io.LimitReader(decoded, int64(len(data))+1))
		if err != nil || !bytes.Equal(got, data) {
			return nil, false
		}
		sidecars[ext] = body
	}
	return sidecars, true
}

// storeCachedSidecars keeps the sidecars beside path under entry.
func storeCachedSidecars(entry, path string) {
	parent := filepath.Dir(entry)
	if os.MkdirAll(parent, 0o755) != nil {
		return
	}
	staged, err := os.MkdirTemp(parent, ".staging-*")
	if err != nil {
		return
	}
	defer os.RemoveAll(staged)
	for _, ext := range sidecarExtensions {
		body, err := os.ReadFile(path + ext)
		if err != nil && !os.IsNotExist(err) {
			return
		}
		if os.WriteFile(filepath.Join(staged, "asset"+ext), body, 0o644) != nil {
			return
		}
	}
	if os.Rename(staged, entry) != nil {
		// Another build stored the entry first, or it is damaged.
		if os.RemoveAll(entry) != nil || os.Rename(staged, entry) != nil {
			return
		}
	}
	runtimebundle.KeepCacheEntry(entry)
}
