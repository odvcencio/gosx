//go:build js && wasm

package webmcp

import "testing"

func TestSameOriginURL(t *testing.T) {
	const origin = "https://app.example"
	const page = origin + "/work/task"
	for _, tt := range []struct {
		input string
		want  string
	}{
		{"/mcp", origin + "/mcp"},
		{"./mcp", origin + "/work/mcp"},
		{"https://APP.example:443/mcp", origin + "/mcp"},
		{"https://other.example/mcp", ""},
		{"http://app.example/mcp", ""},
		{"https://app.example:8443/mcp", ""},
		{"https://user@app.example/mcp", ""},
		{"file:///mcp", ""},
		{"https://[", ""},
	} {
		t.Run(tt.input, func(t *testing.T) {
			u, ok := sameOriginURL(tt.input, page, origin)
			if ok != (tt.want != "") {
				t.Fatalf("accepted = %v, expected URL %q", ok, tt.want)
			}
			if ok && u.Get("href").String() != tt.want {
				t.Errorf("resolved to %q, want %q", u.Get("href").String(), tt.want)
			}
		})
	}
}
