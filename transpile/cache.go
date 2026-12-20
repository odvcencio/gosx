package transpile

import (
	"crypto/sha256"
	"encoding/json"
	"go/build"
	"sync"
)

type transpileCacheOptions struct {
	SourceFile       string
	Debug            bool
	StudioOrigins    bool
	StrictProjection bool
	ImportNames      map[string]string
	SharedImports    map[string]SharedImport
}

// transpileCacheKey fingerprints source, all output-affecting options, and
// companion Go files that may contribute type schemas. Content (not mtime or
// size) is used so edits are observed even on coarse-timestamp filesystems.
func transpileCacheKey(source []byte, opts Options) ([32]byte, bool) {
	options, err := json.Marshal(transpileCacheOptions{
		SourceFile:       opts.SourceFile,
		Debug:            opts.Debug,
		StudioOrigins:    opts.StudioOrigins,
		StrictProjection: opts.strictProjection,
		ImportNames:      opts.importNames,
		SharedImports:    opts.SharedImports,
	})
	if err != nil {
		return [32]byte{}, false
	}
	var schema [32]byte
	if opts.SourceFile != "" {
		schema, err = packageSchemaFingerprint(opts.SourceFile, build.Default)
		if err != nil {
			return [32]byte{}, false
		}
	}
	h := sha256.New()
	_, _ = h.Write(source)
	_, _ = h.Write([]byte{0})
	_, _ = h.Write(options)
	_, _ = h.Write(schema[:])
	var key [32]byte
	copy(key[:], h.Sum(nil))
	return key, true
}

type transpileOutputCacheType struct {
	mu      sync.RWMutex
	outputs map[[32]byte]string
	order   [][32]byte
	bytes   int
}

var transpileOutputCache = transpileOutputCacheType{outputs: make(map[[32]byte]string)}

func (c *transpileOutputCacheType) get(key [32]byte) (string, bool) {
	c.mu.RLock()
	generated, ok := c.outputs[key]
	c.mu.RUnlock()
	return generated, ok
}

func (c *transpileOutputCacheType) put(key [32]byte, generated string) {
	const maxEntries = 128
	const maxBytes = 8 << 20
	if len(generated) > maxBytes {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, exists := c.outputs[key]; exists {
		return
	}
	for len(c.order) > 0 && (len(c.order) >= maxEntries || c.bytes+len(generated) > maxBytes) {
		oldest := c.order[0]
		c.bytes -= len(c.outputs[oldest])
		delete(c.outputs, oldest)
		copy(c.order, c.order[1:])
		c.order = c.order[:len(c.order)-1]
	}
	c.outputs[key] = generated
	c.bytes += len(generated)
	c.order = append(c.order, key)
}
