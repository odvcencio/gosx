// Command wasmexec prints what surface.RuntimeHandler serves as wasm_exec.js.
// The tests build it with -trimpath.
package main

import (
	"fmt"
	"net/http/httptest"
	"os"

	"m31labs.dev/gosx/engine/surface"
)

func main() {
	w := httptest.NewRecorder()
	surface.RuntimeHandler().ServeHTTP(w, httptest.NewRequest("GET", "/gosx/surface/wasm_exec.js", nil))
	fmt.Fprintln(os.Stderr, "status", w.Code)
	os.Stdout.Write(w.Body.Bytes())
}
