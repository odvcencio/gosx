package main

import (
	"bytes"
	"os"
	"testing"
)

// TestPublishedPageMatchesTheGenerator fails when text was added to the page by
// hand. The next go generate would delete it, so add the text to this command.
func TestPublishedPageMatchesTheGenerator(t *testing.T) {
	want, err := renderPage()
	if err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile("../../../../docs/scene3d-renderers.md")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Error("docs/scene3d-renderers.md differs from the generated page; put hand-written text in this command and run go generate ./scene/capability")
	}
}
