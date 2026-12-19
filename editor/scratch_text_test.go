package editor

import (
	"strings"
	"testing"

	"m31labs.dev/gosx"
)

func TestScratchTextRoundTrip(t *testing.T) {
	const scratch = "ordinary note — café & <angle brackets>"
	ed := New("scratch-editor", Options{Scratch: scratch, Panels: []Panel{PanelScratch}})
	const escaped = "ordinary note — café &amp; &lt;angle brackets&gt;"
	native := gosx.RenderHTML(ed.Render())
	if !strings.Contains(native, `id="editor-scratch"`) || !strings.Contains(native, ">"+escaped+"</textarea>") {
		t.Fatal("native textarea did not preserve scratch text")
	}
	html := gosx.RenderHTML(ed.renderScratchPanel())

	if !strings.Contains(html, ">"+escaped+"</div>") {
		t.Fatalf("scratch note was not rendered as escaped text: %s", html)
	}
	if !strings.Contains(html, `id="scratch-raw"`) || !strings.Contains(html, `name="scratch"`) {
		t.Fatalf("hidden scratch textarea missing: %s", html)
	}
	if !strings.Contains(html, ">"+escaped+"</textarea>") {
		t.Fatalf("hidden textarea did not preserve scratch text: %s", html)
	}
}
