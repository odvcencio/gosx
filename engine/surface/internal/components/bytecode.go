//go:build !js

package components

import (
	"net/http"
	"sync"
)

var (
	bytecodeMu   sync.Mutex
	bytecodeURLs = map[string]bool{}
	bytecodeMux  = http.NewServeMux()
)

// ServeBytecode makes BytecodeHandler serve the program file at url. The URL
// holds a hash of the content, so a URL that is served already keeps its file.
func ServeBytecode(url, path string) {
	bytecodeMu.Lock()
	defer bytecodeMu.Unlock()
	if bytecodeURLs[url] {
		return
	}
	bytecodeURLs[url] = true
	bytecodeMux.HandleFunc(url, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		http.ServeFile(w, r, path)
	})
}

// BytecodeHandler serves the files that ServeBytecode has added, also those
// added after this call.
func BytecodeHandler() http.Handler { return bytecodeMux }
