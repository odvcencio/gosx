package pagecaps

import "testing"

// The island-only core declares its own bootstrap mode; the export reads it
// from the page like any other.
func TestInspectAcceptsTheIslandCoreBootstrapMode(t *testing.T) {
	c := Capabilities{BootstrapMode: "islands", Runtime: "shared", WASM: true, Bootstrap: true, Islands: 1}
	classes, err := Classify(c, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(classes) != 1 || classes[0] != "island" {
		t.Fatalf("classes = %v, want [island]", classes)
	}
}
