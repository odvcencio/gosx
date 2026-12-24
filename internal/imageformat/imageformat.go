// Package imageformat knows which output formats the image optimizer of package
// server can produce. The server checks a format with it before it builds a URL,
// and strictcheck checks the same rule before anything renders.
package imageformat

import (
	"fmt"
	"slices"
	"strings"
)

// Normalize returns the canonical lower-case name of format: "jpg" becomes
// "jpeg", and an empty format stays empty.
func Normalize(format string) string {
	switch strings.ToLower(strings.TrimSpace(format)) {
	case "", "jpg", "jpeg":
		if strings.EqualFold(strings.TrimSpace(format), "") {
			return ""
		}
		return "jpeg"
	case "png":
		return "png"
	case "gif":
		return "gif"
	default:
		return strings.ToLower(strings.TrimSpace(format))
	}
}

// producible lists the output formats the optimizer handler can encode
// (encodeImageVariant in package server). Registering the WebP decoder
// (gosx#199) makes WebP a decodable SOURCE format, but it stays out of this
// list: the request-time handler only ever builds in stdlib encoders, so it can
// never be a producible OUTPUT format there. Image checks a requested format
// against this exact list before it builds a URL, so nothing renders a
// fmt= value the handler would reject at request time.
var producible = []string{"jpeg", "png", "gif"}

// Producible reports whether the optimizer can encode a normalized format.
func Producible(format string) bool { return slices.Contains(producible, format) }

// ValidateProducible implements server.ValidateProducibleImageFormat.
func ValidateProducible(format string) error {
	format = strings.TrimSpace(format)
	if format == "" {
		return nil
	}
	normalized := Normalize(format)
	if normalized == "webp" {
		// Name the real situation, not just the allowlist: gosx ships no
		// WebP encoder at all (no wasm runtime, no FFI shim), for this
		// request-time handler or for the build-time imagepipe stage
		// either — WebP encoding is a registered-Encoder extension point
		// (imagepipe.RegisterEncoder), not something either path builds
		// in by default.
		return fmt.Errorf("gosx: Image format %q is not producible: gosx ships no built-in WebP encoder (want jpeg, png, or gif); register an imagepipe.Encoder for build-time WebP variants, or omit format to use the source's own format", format)
	}
	if !Producible(normalized) {
		return fmt.Errorf("gosx: Image format %q is not a producible output format (want jpeg, png, or gif)", format)
	}
	return nil
}
