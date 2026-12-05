package worklet

import (
	"bytes"
	_ "embed"
	"encoding/base64"
)

//go:embed processor.js
var source []byte

// Path is content-addressed so a cached processor always matches the Go host.
// Its URL is generated from the runtime bundle lock without reading source.
func Path() string { return processorPath }

// Source returns an independent copy of the framework-owned processor.
//
// Deprecated: read the processor from the CLI runtime build instead.
func Source() []byte { return bytes.Clone(source) }

// DataURL returns the processor as a data: URL, for a page that has no server
// to mount Handler on: a static export (gosx export), served from any folder
// or opened from disk as its single HTML file. The URL carries the same source
// as Path. A page whose Content-Security-Policy allows no data: scripts must
// serve Handler instead.
func DataURL() string {
	return "data:text/javascript;base64," + base64.StdEncoding.EncodeToString(source)
}

func processorDigest() string { return processorSHA256 }
