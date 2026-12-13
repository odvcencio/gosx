package ir_test

import (
	"os"
	"strings"
	"testing"

	"m31labs.dev/gosx/ir"
)

// TestIslandEventsDocExamplesCompile extracts every ```gsx block from
// docs/island-events.md and lowers each one, so every documented island
// example keeps compiling.
func TestIslandEventsDocExampleCompiles(t *testing.T) {
	doc, err := os.ReadFile("../docs/island-events.md")
	if err != nil {
		t.Fatal(err)
	}
	wantHandlers := map[string]int{"ViewPicker": 3, "Fader": 4}
	for i, part := range strings.Split(string(doc), "```gsx\n")[1:] {
		src, _, ok := strings.Cut(part, "```")
		if !ok {
			t.Fatalf("gsx block %d: unterminated example", i+1)
		}
		prog, err := parse(t, []byte(src))
		if err != nil {
			t.Fatalf("gsx block %d: parse: %v", i+1, err)
		}
		if len(prog.Components) != 1 {
			t.Fatalf("gsx block %d: components = %d, want 1", i+1, len(prog.Components))
		}
		name := prog.Components[0].Name
		want, ok := wantHandlers[name]
		if !ok {
			t.Fatalf("gsx block %d: unexpected island example %q", i+1, name)
		}
		if got := ir.Validate(prog); len(got) != 0 {
			t.Fatalf("gsx block %d (%s): validate: %+v", i+1, name, got)
		}
		if got := ir.ValidateWarnings(prog); len(got) != 0 {
			t.Fatalf("gsx block %d (%s): warnings: %+v", i+1, name, got)
		}
		island, err := ir.LowerIsland(prog, 0)
		if err != nil {
			t.Fatalf("gsx block %d (%s): LowerIsland: %v", i+1, name, err)
		}
		if got := len(island.Handlers); got != want {
			t.Fatalf("gsx block %d (%s): handlers = %d, want %d", i+1, name, got, want)
		}
		delete(wantHandlers, name)
	}
	if len(wantHandlers) != 0 {
		t.Fatalf("docs/island-events.md: missing gsx examples: %v", wantHandlers)
	}
}
