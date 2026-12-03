package server

import (
	_ "embed"
	"net/http"
)

// DevtoolsInspectorPath is the runtime asset path that serves the dev
// inspector overlay. Apps opt in by including a script tag for this
// path — for example only when devtools are enabled or a debug query param
// is present. The script is read-only: it consumes the Scene3D debug
// registry that already ships in the runtime bundle.
const DevtoolsInspectorPath = "/gosx/devtools-inspector.js"

//go:embed devtools_inspector.js
var devtoolsInspectorJS []byte

// DevtoolsInspectorScriptTag returns the HTML script tag that loads the
// dev inspector. Include it before the Scene3D feature chunk so the
// inspector's cull readback gate exists before the scene mounts.
func DevtoolsInspectorScriptTag() string {
	return `<script defer src="` + DevtoolsInspectorPath + `"></script>`
}

// ServeDevtoolsInspector writes the embedded Inspector Scene3D inspector script.
func ServeDevtoolsInspector(w http.ResponseWriter, r *http.Request) {
	serveDevtoolsInspector(w, r)
}

func serveDevtoolsInspector(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	MarkObservedRequest(r, "runtime", DevtoolsInspectorPath)
	w.Write(devtoolsInspectorJS)
}
