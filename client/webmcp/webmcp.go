// Package webmcp bridges a GoSX server's W3C WebMCP manifest into the browser's
// navigator.modelContext API when present, becoming a zero-error no-op in
// browsers without WebMCP support.
package webmcp

import "context"

// Config configures the browser navigator.modelContext bridge.
type Config struct {
	ManifestURL  string                            // same-origin URL, defaults to "/api/webmcp/tools"
	CSRFSelector string                            // defaults to `input[name="csrf"]`
	BodyFlagAttr string                            // optional body attribute name set to "ready"
	OnMutate     func(toolName string, raw []byte) // called after non-readOnly tool succeeds
}

func (c *Config) applyDefaults() {
	if c.ManifestURL == "" {
		c.ManifestURL = "/api/webmcp/tools"
	}
	if c.CSRFSelector == "" {
		c.CSRFSelector = `input[name="csrf"]`
	}
}

// Handle owns a mounted WebMCP browser bridge.
type Handle struct {
	refresh func()
	dispose func()
}

// Refresh re-fetches the tool manifest and reconciles registered tools.
func (h *Handle) Refresh() {
	if h != nil && h.refresh != nil {
		h.refresh()
	}
}

// Dispose unregisters all tools and releases event listeners.
func (h *Handle) Dispose() {
	if h != nil && h.dispose != nil {
		h.dispose()
	}
}

// Mount connects navigator.modelContext to the server's WebMCP manifest.
func Mount(ctx context.Context, cfg Config) *Handle {
	cfg.applyDefaults()
	return mountPlatform(ctx, cfg)
}
