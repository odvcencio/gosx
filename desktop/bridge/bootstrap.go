package bridge

import (
	_ "embed"
	"encoding/json"
	"strings"
)

// bootstrapScript is built from bootstrap.ts.
//
//go:embed bootstrap.js
var bootstrapScript string

// BootstrapScript returns the JavaScript page bootstrap for the typed
// desktop IPC bridge. Inject it once during page initialization; the
// script is idempotence-guarded and installs window.gosxDesktop.
func BootstrapScript() string {
	return BootstrapScriptWithMethods(nil, 0)
}

// BootstrapScriptWithMethods installs synchronous capability metadata. A newer
// revision wins when WebView2 replays accumulated document-start scripts.
// This metadata only describes registration; raw calls remain unrestricted.
func BootstrapScriptWithMethods(methods []string, revision uint64) string {
	if methods == nil {
		methods = []string{}
	}
	snapshot, _ := json.Marshal(struct {
		Methods  []string `json:"methods"`
		Revision uint64   `json:"revision"`
	}{methods, revision})
	return strings.Replace(bootstrapScript, "__GOSX_METHOD_CAPABILITIES__", string(snapshot), 1)
}
