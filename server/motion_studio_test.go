package server

import (
	"encoding/json"
	"html"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/motion"
)

func TestMotionStudioWireIsolation(t *testing.T) {
	program := motion.NewProgram("source-test")
	progress := program.ScrollProgress("progress", "", motion.AxisY)
	mapped := program.Map("mapped", progress, 0, 1, 0, 1)
	program.BindCSSVariable(mapped, "#card", "--progress", "")
	got := gosx.RenderHTML(MotionScope(program, gosx.Text("Motion scope")))
	origin := motion.StudioOrigins(program)
	const attr = ` data-gosx-motion-origins="`
	if index := strings.Index(got, attr); index >= 0 {
		if origin.Schema == 0 {
			t.Fatal("the default build emitted source origins")
		}
		payload := got[index+len(attr):]
		end := strings.IndexByte(payload, '"')
		var data motion.StudioOriginSet
		if err := json.Unmarshal([]byte(html.UnescapeString(payload[:end])), &data); err != nil {
			t.Fatal(err)
		}
		if data.Schema != 1 || data.ProgramID != "source-test" || data.Program == nil || !data.Program.Editable ||
			!data.Signals["progress"].Editable || data.Signals["progress"].SHA256 != data.Program.SHA256 {
			t.Fatalf("origin payload: %+v", data)
		}
		got = got[:index] + payload[end+1:]
	} else if origin.Schema != 0 {
		t.Fatal("the tagged build omitted source origins")
	}
	css, rest, err := motion.CompileCSS(program)
	if err != nil || css == "" {
		t.Fatalf("CSS compiler failed: %q, %v", css, err)
	}
	data, err := rest.Marshal()
	if err != nil {
		t.Fatal(err)
	}
	want := gosx.RenderHTML(gosx.El("div", gosx.Attrs(
		gosx.Attr("data-gosx-enhance", "motion"),
		gosx.Attr("data-gosx-enhance-layer", "bootstrap"),
		gosx.Attr("data-gosx-fallback", "html"),
		gosx.Attr("data-gosx-motion-scope", "source-test"),
		gosx.Attr("data-gosx-motion-program", string(data)),
	), gosx.El("style", gosx.RawHTML(css)), gosx.Text("Motion scope")))
	if got != want {
		t.Fatalf("motion fixture bytes changed\ngot:  %s\nwant: %s", got, want)
	}
}
