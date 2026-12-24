package island

import (
	"encoding/json"
	"strings"
	"testing"
)

// parsedAOTOnly is aotOnlyManifest with encoding/json, as the reference.
func parsedAOTOnly(text string) bool {
	var manifest map[string]json.RawMessage
	if json.Unmarshal([]byte(text), &manifest) != nil {
		return false
	}
	var islands []struct {
		ProgramRef    string `json:"programRef"`
		ProgramFormat string `json:"programFormat"`
		Static        bool   `json:"static"`
	}
	for key, value := range manifest {
		switch key {
		case "version", "bundles", "runtime":
		case "islands":
			if json.Unmarshal(value, &islands) != nil {
				return false
			}
		default:
			switch strings.TrimSpace(string(value)) {
			case "null", "[]", "{}", `""`, "false":
			default:
				return false
			}
		}
	}
	active := 0
	for _, island := range islands {
		if island.Static {
			continue
		}
		format := strings.ToLower(island.ProgramFormat)
		if format != "aot" && format != "wasm" && !(format == "" && strings.HasSuffix(island.ProgramRef, ".wasm")) {
			return false
		}
		active++
	}
	return active > 0
}

// FuzzAOTOnlyManifest compares the scan in place, which runs on every page with
// islands, with encoding/json. The scan reads what json.Marshal writes: compact
// text with each key once.
func FuzzAOTOnlyManifest(f *testing.F) {
	for _, seed := range []string{
		`{"version":"0.2.0","islands":[{"id":"a","programRef":"/a.wasm"}]}`,
		`{"version":"0.2.0","runtime":{"path":""},"islands":[{"programFormat":"AOT","static":false},{"programRef":"/b.gxi","static":true}],"engines":[]}`,
		`{"islands":[{"programFormat":"vm","programRef":"/a.wasm"}]}`,
		`{"islands":[{"props":{"text":"a \"quoted\" ], } \\"},"programFormat":"wasm"}],"hubs":null}`,
		`{"islands":[{"programFormat":"aot"}],"engines":[{"id":"x"}]}`,
		`{"islands":[],"hubs":{}}`, `{"islands":null}`, `{}`, `[]`, ``, `{"islands":[{"programFormat":"aot"}]} x`,
	} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, text string) {
		var value map[string]any
		if json.Unmarshal([]byte(text), &value) != nil {
			aotOnlyManifest(text) // must return, whatever the text
			return
		}
		written, err := json.Marshal(value)
		if err != nil {
			t.Skip()
		}
		if got, want := aotOnlyManifest(string(written)), parsedAOTOnly(string(written)); got != want {
			t.Fatalf("scan says %v, encoding/json says %v: %s", got, want, written)
		}
	})
}
