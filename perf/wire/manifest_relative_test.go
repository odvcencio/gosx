package wire

import "testing"

// A prerendered page writes island program references relative to itself; they
// are fetched all the same and belong in the measurement.
func TestManifestRefsCountRelativeIslandPrograms(t *testing.T) {
	refs := manifestRefs(`{"islands":[
		{"programRef":"../gosx/assets/islands/Counter.abc.wasm"},
		{"programRef":"./gosx/assets/islands/Other.abc.wasm"},
		{"programRef":"/gosx/assets/islands/Third.abc.wasm"},
		{"programRef":"../app/own.wasm"}
	]}`)
	if len(refs) != 3 {
		t.Fatalf("refs = %+v, want the three framework programs", refs)
	}
}
