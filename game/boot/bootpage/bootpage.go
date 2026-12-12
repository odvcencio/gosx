package bootpage

import (
	"bytes"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"net/http"
	"path"
	"strings"
	"time"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/buildmanifest"
)

//go:embed watchdog.js
var watchdogJS string

func watchdogDigest() string {
	sum := sha256.Sum256([]byte(watchdogJS))
	return hex.EncodeToString(sum[:])
}

// WatchdogSource returns the watchdog script text. It is stable for a given
// build of GoSX, so a Content-Security-Policy hash of it can be computed once.
func WatchdogSource() string { return watchdogJS }

// WatchdogPath is the content-addressed path of the embedded watchdog
// script, relative to the prefix WatchdogHandler is mounted under. Mount
// the handler with http.StripPrefix so the remainder of the request path
// is exactly this path, and serve it under a strict Content-Security-Policy
// that allows no inline scripts:
//
//	http.Handle("/gosx/assets/", http.StripPrefix("/gosx/assets", bootpage.WatchdogHandler()))
//	<script src="/gosx/assets/bootpage/watchdog.<digest>.js"></script>
func WatchdogPath() string {
	return "bootpage/watchdog." + watchdogDigest()[:16] + ".js"
}

// WatchdogHandler serves only the embedded watchdog bytes at WatchdogPath.
// It matches that exact path only (after any http.StripPrefix the caller
// mounts it under); any other path, including the same file nested under
// extra segments, is a 404, so one digest cannot mint unbounded cache keys.
// The path carries the first 16 hex digits of the script's SHA-256, so it
// is immutable and safe to cache forever; GET and HEAD only.
func WatchdogHandler() http.Handler {
	digest := watchdogDigest()
	assetPath := WatchdogPath()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if cleaned := path.Clean("/" + r.URL.Path); cleaned != "/"+assetPath {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		w.Header().Set("ETag", `"`+digest+`"`)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		http.ServeContent(w, r, assetPath, time.Time{}, bytes.NewReader([]byte(watchdogJS)))
	})
}

// Watchdog returns an inline script that watches the element marked
// data-boot-root. It reads these attributes from that element:
//
//	data-boot                 "loading" at first; the Go gate sets "ready" (or the page does)
//	data-boot-status-attr     attribute the watchdog reads and writes instead of data-boot
//	data-boot-budget-ms       stall budget, default 12000
//	data-boot-recovery        "manual" waits for a retry click instead of reloading automatically
//	data-boot-ready-selector  CSS selector; a match means the page is ready
//	data-boot-error-selector  CSS selector; a match puts the page in the failed state
//	data-boot-title-selector  title element selector, default "[data-boot-title]"
//	data-boot-copy-selector   copy element selector, default "[data-boot-copy]"
//	data-boot-retry-selector  retry control selector, default "[data-boot-retry]"
//	data-boot-draft-selector  document-wide selector for draft fields (inside or outside the root); see the draft contract below
//	data-boot-draft-reset     change this value when the host saves the draft; the change clears the draft flag
//	data-boot-busy-selector   selector for operations in progress (aria-busy="true", data-busy="true"
//	                          or data-boot-busy); while busy, automatic reload is blocked
//	data-boot-blocked-selector selector for an element that blocks automatic reload while present
//	data-boot-recovering-title / -copy, data-boot-failed-title / -copy,
//	data-boot-manual-title / -copy (manual falls back to the failed labels)
//	                          localized text for the title and copy elements
//	data-boot-retry-label     localized text for the retry control
//	data-boot-retry-confirm   the retry control may carry this attribute with its own confirm text, used when a click would discard typed text
//
// All selectors are declarative: the page names them in attributes and the
// watchdog only ever reads the DOM, never inline script configuration.
//
// The retry control is never disabled. Every page that fails or waits
// for a manual retry offers an enabled control, even while an operation
// is busy or a blocked element is present (those guard only automatic
// reload, never a manual click).
//
// Draft evidence is a single sticky flag. It is set by any input,
// beforeinput or change event captured on the document whose target
// matches data-boot-draft-selector or is inside a matching element,
// wherever the field is and whether or not a root is currently
// attached. Nothing else sets it: field values are never compared, so
// typing then clearing a field, moving it, or replacing it does not
// clear the flag. The flag is cleared only when the host says it
// saved, by changing data-boot-draft-reset from the last value seen;
// that value is remembered across root replacements (a replacement
// root carrying a different value clears the flag, the first root's
// value is the starting point).
//
// Automatic reload happens only while the flag is clear (and no manual
// mode, busy operation, blocked element or error applies). While the
// flag is set the watchdog shows the failed or manual state with the
// retry control enabled. A click on retry while the flag is set does
// not reload at once: the control's text becomes its
// data-boot-retry-confirm wording (a short generic English default),
// a second click within 5 seconds reloads, and after 5 seconds the
// control returns to its normal text. While the flag is clear, one
// click reloads.
//
// When the budget runs out before the page is ready, the script reloads the
// page once (guarded by sessionStorage, shared with the Go gate) and then
// shows the failed state. The ready and error selectors are matched
// across the whole document, including after expiry. The
// [data-boot-retry] button clears the guard and reloads. The timer pauses while the tab is hidden.
//
// Watchdog inlines the whole script, so every page using it pays its bytes
// on every HTML response. A page whose Content-Security-Policy allows no
// inline scripts should instead serve WatchdogHandler at WatchdogPath
// (mounted under http.StripPrefix) and reference that external script;
// pages that need neither should simply not include either form.
func Watchdog() gosx.Node {
	return gosx.El("script", gosx.Attrs(gosx.Attr("id", "gosx-boot-watchdog")), gosx.RawHTML(watchdogJS))
}

// PreloadOptions tunes PreloadLinks.
type PreloadOptions struct {
	// Integrity adds the manifest's Subresource Integrity value to the links.
	// Use it only when the page's own script tag carries the same value, or
	// the browser will not reuse the preloaded response.
	Integrity bool
}

// PreloadLinks returns <link rel="preload"> tags for the standard Go
// wasm_exec script and the named Go WASM module, with URLs from the build
// manifest (the same URLs the framework uses). It returns an empty fragment
// when the manifest has no such module, so a development build without
// build.json renders nothing. assetBase is the asset URL prefix, normally
// "/gosx/assets".
func PreloadLinks(m *buildmanifest.Manifest, assetBase, module string, opt PreloadOptions) gosx.Node {
	if m == nil {
		return gosx.Fragment()
	}
	var nodes []gosx.Node
	if exec := m.Runtime.StandardGoWASMExec; exec.File != "" && !strings.Contains(exec.File, "/") {
		nodes = append(nodes, link(buildmanifest.AssetURL(assetBase, "runtime", exec.File), "script", "", exec.Integrity, opt))
	}
	if url := m.GoWASMURL(assetBase, module); url != "" {
		nodes = append(nodes, link(url, "fetch", "application/wasm", m.GoWASM[module].Integrity, opt))
	}
	return gosx.Fragment(nodes...)
}

func link(href, as, typ, integrity string, opt PreloadOptions) gosx.Node {
	attrs := []any{
		gosx.Attr("rel", "preload"), gosx.Attr("as", as), gosx.Attr("href", href),
		gosx.Attr("crossorigin", "anonymous"), gosx.Attr("fetchpriority", "high"),
	}
	if typ != "" {
		attrs = append(attrs, gosx.Attr("type", typ))
	}
	if opt.Integrity && integrity != "" {
		attrs = append(attrs, gosx.Attr("integrity", integrity))
	}
	return gosx.El("link", gosx.Attrs(attrs...))
}
