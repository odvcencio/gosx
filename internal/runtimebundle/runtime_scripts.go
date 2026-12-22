package runtimebundle

// RuntimeScriptSources maps each standalone script's compatibility name, the key
// of build.json Runtime.Scripts, to its path inside a compiled runtime root.
// The CLI build and the runtime test root both stage from this one table, so a
// script the server serves cannot exist in one and be missing from the other.
func RuntimeScriptSources() map[string]string {
	scripts := map[string]string{
		"navigation":                "client/runtime/host/navigation-runtime.min.js",
		"devtools-inspector":        "server/devtools_inspector.js",
		"youtube-audio":             "server/youtube_audio.js",
		"devtools-inspector-motion": "dev/devtools_inspector_motion.js",
		"wasm-processor":            "game/audio/worklet/processor.js",
		"boot-watchdog":             "game/boot/bootpage/watchdog.js",
		"kit-events":                "game/kitui/events.js",
		"gameboy-runtime":           "gameboy/assets/runtime.js",
	}
	for _, name := range []string{"host-compat", "navigation-managed", "navigation-cues", "navigation-countdown", "navigation-reorder", "navigation-transfer", "patch-managed", "relay-managed", "navigation-loader", "islands-managed"} {
		scripts[name] = "client/runtime/host/" + name + ".js"
	}
	return scripts
}
