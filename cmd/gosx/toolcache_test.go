package main

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync"
	"testing"
)

// reuseCompiledRuntime puts internal/toolcache on PATH. TinyGo and wasm-opt make
// the same runtime for every production build here, so the first test compiles it
// and the others get the same bytes back. All other steps run each time.
func reuseCompiledRuntime(t *testing.T) {
	t.Helper()
	bin, err := toolCacheBin()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
}

// toolCacheDir is set by toolCacheBin and removed by TestMain.
var toolCacheDir string

var toolCacheBin = sync.OnceValues(func() (string, error) {
	dir, err := os.MkdirTemp("", "gosx-cli-tools-")
	if err != nil {
		return "", err
	}
	toolCacheDir = dir
	var stderr strings.Builder
	install := exec.Command("go", "run", "m31labs.dev/gosx/internal/toolcache", "install", dir)
	install.Stderr = &stderr
	bin, err := install.Output()
	if err != nil {
		return "", fmt.Errorf("install the tool cache: %w\n%s", err, stderr.String())
	}
	return strings.TrimSpace(string(bin)), nil
})
