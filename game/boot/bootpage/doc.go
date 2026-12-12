// Package bootpage renders the server-side parts of the boot gate: preload
// links for the Go WASM module and its wasm_exec script, and a small
// JavaScript watchdog that runs before the framework scripts.
//
// The watchdog must not depend on the WASM module. A module that fails to
// download is the failure it exists to catch.
//
// Put the output in the page head:
//
//	bootpage.PreloadLinks(manifest, "/gosx/assets", "game", bootpage.PreloadOptions{Integrity: true})
//	bootpage.Watchdog()
//
// and mark the page root with the data attributes listed on Watchdog.
//
// The watchdog's draft contract, in short: the retry control is never
// disabled; a typed draft is a single sticky flag set by input,
// beforeinput or change events on fields matching the draft selector
// and cleared only by a data-boot-draft-reset change; automatic reload
// happens only while that flag is clear; and while it is set, a first
// retry click confirms (reloading discards typed text) and a second
// click within 5 seconds reloads.
//
// Watchdog renders the watchdog script inline, so the page pays its bytes
// on every HTML response. WatchdogPath returns the script's
// content-addressed external path and WatchdogHandler serves exactly
// those bytes for that path; use the pair instead of Watchdog when the
// page's Content-Security-Policy allows no inline scripts. Mount the
// handler under http.StripPrefix so only the exact digest path matches:
//
//	http.Handle("/gosx/assets/", http.StripPrefix("/gosx/assets", bootpage.WatchdogHandler()))
//	<script src="/gosx/assets/bootpage/watchdog.<digest>.js"></script>
package bootpage
