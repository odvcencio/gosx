package assetmeasure

import (
	"go/build"
	"slices"
)

// gzipCanary picks the exact gzip size to expect. compress/flate writes
// different bytes since Go 1.27, so a canary has one size for the compressor of
// Go 1.26, which the canonical pin names, and one for its successor.
func gzipCanary(go126, go127 int64) int64 {
	if slices.Contains(build.Default.ReleaseTags, "go1.27") {
		return go127
	}
	return go126
}
