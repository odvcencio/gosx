package playground

import (
	"encoding/json"
	"os"
	"slices"
	"strings"
	"testing"
)

func TestPlaygroundEventTypeMapsTypedGestureAttributes(t *testing.T) {
	for attr, want := range map[string]string{
		"onWheel":              "wheel",
		"onDblClick":           "dblclick",
		"onContextMenu":        "contextmenu",
		"onLostPointerCapture": "lostpointercapture",
	} {
		if got := playgroundEventType(attr); got != want {
			t.Errorf("playgroundEventType(%q) = %q, want %q", attr, got, want)
		}
		if _, ok := playgroundAllowedEvents[want]; !ok {
			t.Errorf("playgroundAllowedEvents lacks %q", want)
		}
	}
}

// TestCompileSourceAcceptsTypedGestureHandlers compiles the typed attributes
// end to end and checks the preview carries the DOM-named markers.
func TestCompileSourceAcceptsTypedGestureHandlers(t *testing.T) {
	source := `package playground

import "m31labs.dev/gosx/signal"

//gosx:island
func Gestures() Node {
	n := signal.New(0)
	bump := func() { n.Set(n.Get() + 1) }
	return <div tabIndex="0" onWheel={bump} onDblClick={bump} onContextMenu={bump} onLostPointerCapture={bump}>{n.Get()}</div>
}
`
	result, err := CompileSource([]byte(source))
	if err != nil {
		t.Fatalf("CompileSource: %v", err)
	}
	if len(result.Diagnostics) != 0 {
		t.Fatalf("typed gesture handlers rejected: %v", result.Diagnostics)
	}
	if len(result.Program) == 0 {
		t.Fatal("expected a compiled program")
	}
	for _, name := range []string{"wheel", "dblclick", "contextmenu", "lostpointercapture"} {
		if !slices.Contains(result.Events, PlaygroundEvent{EventType: name}) {
			t.Errorf("compiled event list lacks %s: %v", name, result.Events)
		}
	}
	for _, marker := range []string{
		"data-gosx-on-wheel", "data-gosx-on-dblclick",
		"data-gosx-on-contextmenu", "data-gosx-on-lostpointercapture",
	} {
		if !previewHasAttr(result.Preview, marker) {
			t.Errorf("preview lacks %s: %#v", marker, result.Preview)
		}
	}
}

func TestPlaygroundEditorUsesCompiledEventSet(t *testing.T) {
	source, err := os.ReadFile("../../../public/playground-editor.js")
	if err != nil {
		t.Fatal(err)
	}
	text := string(source)
	if strings.Contains(text, "previewEventSlots()") {
		t.Fatal("playground editor still derives preview event slots from the visible DOM")
	}
	if !strings.Contains(text, "host.events.setup(preview, islandID, events)") || !strings.Contains(text, "registerPreviewEvents(data.component, data.events)") {
		t.Fatal("editor must delegate the compiled event set across replacement")
	}
}

func TestCompiledEventSetIsSelective(t *testing.T) {
	for _, tc := range []struct {
		name   string
		source string
		want   string
	}{
		{"repeated click", DefaultPreset().Source, `[{"eventType":"click"}]`},
		{"no handlers", `package playground

//gosx:island
func Greeting() Node { return <p>Hello</p> }
`, `[]`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			result, err := CompileSource([]byte(tc.source))
			if err != nil || len(result.Diagnostics) > 0 || len(result.Program) == 0 {
				t.Fatalf("compile: %v, %v", err, result.Diagnostics)
			}
			got, err := json.Marshal(result.Events)
			if err != nil || string(got) != tc.want {
				t.Fatalf("events = %s, want %s (%v)", got, tc.want, err)
			}
		})
	}
}
