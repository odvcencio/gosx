//go:build !js

package surface

import (
	"context"
	_ "embed"
	"go/build"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// bootstrapJS is the typed browser bootstrap served at /gosx/surface/runtime.js.
// It walks the DOM for data-gosx-engine-component placeholders, loads each
// component's WASM, instantiates it, and bridges DOM events into the canonical
// __gosx_surface_event payload shape (see runtime/runtime.go for the kind table).
//
//go:embed runtime/bootstrap.ts
var bootstrapJS []byte

// wasmExecOnce guards the lazy resolution of wasm_exec.js.
var (
	wasmExecOnce  sync.Once
	wasmExecBytes []byte
	wasmExecErr   string
)

// resolveWasmExecJS returns the bytes of wasm_exec.js, or (nil, reason) when it
// finds none. Result is cached for the process lifetime. The file has to come
// from the compiler that built the page's runtime.wasm:
//
//  1. The GOROOT variable or the SDK that built this binary. gosx dev builds
//     the runtime with standard Go.
//  2. TinyGo. A binary that gosx build made (with -trimpath) knows no SDK, and
//     gosx build prefers TinyGo for the runtime.
//  3. The Go command, which gosx build falls back to.
func resolveWasmExecJS() ([]byte, string) {
	wasmExecOnce.Do(func() {
		var reasons []string
		for _, load := range []func() ([]byte, string){
			func() ([]byte, string) { return loadWasmExecFromGoroot(build.Default.GOROOT) },
			loadWasmExecFromTinyGo,
			loadWasmExecFromGoCommand,
		} {
			data, reason := load()
			if len(data) > 0 {
				wasmExecBytes = data
				return
			}
			reasons = append(reasons, reason)
		}
		wasmExecErr = strings.Join(reasons, "; ")
	})
	return wasmExecBytes, wasmExecErr
}

// loadWasmExecFromGoCommand reads the file from the SDK of the go command on
// PATH.
func loadWasmExecFromGoCommand() ([]byte, string) {
	// A request waits for this, so it must not hang or download a toolchain.
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "go", "env", "GOROOT")
	cmd.Env = append(os.Environ(), "GOTOOLCHAIN=local")
	out, err := cmd.Output()
	if err != nil {
		return nil, "go env GOROOT failed: " + err.Error()
	}
	return loadWasmExecFromGoroot(strings.TrimSpace(string(out)))
}

// loadWasmExecFromGoroot tries to read wasm_exec.js from a Go SDK rooted at
// goroot. Returns (bytes, "") on success, (nil, reason) on failure.
func loadWasmExecFromGoroot(goroot string) ([]byte, string) {
	if goroot == "" {
		return nil, "GOROOT empty"
	}
	// Go 1.21+ moved wasm_exec.js to lib/wasm/wasm_exec.js; the older
	// misc/wasm/wasm_exec.js path remained as a symlink until Go 1.24
	// and was removed in Go 1.26. Probe both, newer first.
	candidates := []string{
		filepath.Join(goroot, "lib", "wasm", "wasm_exec.js"),
		filepath.Join(goroot, "misc", "wasm", "wasm_exec.js"),
	}
	for _, p := range candidates {
		if data, err := os.ReadFile(p); err == nil {
			return data, ""
		}
	}
	return nil, "wasm_exec.js not found under GOROOT " + goroot
}

// loadWasmExecFromTinyGo shells out to `tinygo env TINYGOROOT` and reads
// targets/wasm_exec.js from the reported root.
func loadWasmExecFromTinyGo() ([]byte, string) {
	tinygoPath, err := exec.LookPath("tinygo")
	if err != nil {
		return nil, "tinygo not on PATH"
	}
	out, err := exec.Command(tinygoPath, "env", "TINYGOROOT").Output()
	if err != nil {
		return nil, "tinygo env TINYGOROOT failed: " + err.Error()
	}
	root := strings.TrimSpace(string(out))
	if root == "" {
		return nil, "tinygo env TINYGOROOT empty"
	}
	candidates := []string{
		filepath.Join(root, "targets", "wasm_exec.js"),
		filepath.Join(root, "targets", "wasm", "wasm_exec.js"),
	}
	for _, p := range candidates {
		if data, err := os.ReadFile(p); err == nil {
			return data, ""
		}
	}
	return nil, "wasm_exec.js not found under TINYGOROOT " + root
}

// RuntimeHandler returns an http.Handler that serves the engine-surface JS
// bootstrap and the toolchain wasm_exec.js shim. Mount alongside Handler():
//
//	mux.Handle("/gosx/engines/", surface.Handler())
//	mux.Handle("/gosx/surface/", surface.RuntimeHandler())
//
// Routes served:
//   - GET /gosx/surface/runtime.js   → bootstrap (200, application/javascript)
//   - GET /gosx/surface/wasm_exec.js → Go/TinyGo toolchain shim (200 if resolvable, 503 otherwise)
//   - any other path                 → 404
func RuntimeHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/gosx/surface/runtime.js":
			w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
			w.Header().Set("Cache-Control", "public, max-age=300")
			_, _ = w.Write(bootstrapJS)
		case "/gosx/surface/wasm_exec.js":
			data, reason := resolveWasmExecJS()
			if len(data) == 0 {
				w.Header().Set("Content-Type", "text/plain; charset=utf-8")
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte("gosx/surface: cannot resolve wasm_exec.js: " + reason + "\n" +
					"hint: ensure Go is installed (GOROOT) or TinyGo is on PATH"))
				return
			}
			w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
			w.Header().Set("Cache-Control", "public, max-age=300")
			_, _ = w.Write(data)
		default:
			http.NotFound(w, r)
		}
	})
}
