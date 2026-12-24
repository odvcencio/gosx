// Package components holds the compiled surface components of the process.
// Package surfacebuild adds them, and package surface draws and serves them.
package components

import (
	"sync"

	"m31labs.dev/gosx/island/program"
)

// Entry is the record of one compiled surface component.
//
// Every surface lowers to shared-VM bytecode; the legacy per-component
// WASM fields (wasmURL, stale) were removed when internal/buildsurface
// was deleted.
type Entry struct {
	Hash         string
	PropsType    string
	Capabilities []string
	MountAttrs   map[string]string

	// BytecodeURL is the path the client bootstrap fetches the shared-VM
	// bytecode program from. The bootstrap hydrates through the shared
	// client WASM's surface reconciler.
	BytecodeURL  string
	BytecodePath string
	SurfaceKind  program.SurfaceKind
}

var (
	mu      sync.RWMutex
	entries = map[string]*Entry{}
)

// Register records the component, or replaces its record.
func Register(component string, entry *Entry) {
	mu.Lock()
	defer mu.Unlock()
	entries[component] = entry
}

// Lookup returns the record of the component.
func Lookup(component string) (*Entry, bool) {
	mu.RLock()
	defer mu.RUnlock()
	entry, ok := entries[component]
	return entry, ok
}
