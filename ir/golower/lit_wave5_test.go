package golower

import (
	"strings"
	"testing"

	"m31labs.dev/gosx/client/vm"
	"m31labs.dev/gosx/island/program"
)

func TestLowerStringEscapesAndRuneLiterals(t *testing.T) {
	src := []byte("package handlers\n\nfunc Str() string { return \"line1\\nline2\\t\\\"q\\\"\\u00b0\" }\n\nfunc Raw() string { return `raw\\n` }\n\nfunc Ch() int { return 'A' }\n")
	prog, err := LowerFile(src)
	if err != nil {
		t.Fatalf("LowerFile: %v", err)
	}
	machine := vm.NewVM(prog, nil)
	find := func(name string) vm.Value {
		for _, h := range prog.Handlers {
			if h.Name == name {
				return machine.EvalWithFrame(h.Body[0])
			}
		}
		t.Fatalf("missing handler %s", name)
		return vm.Value{}
	}

	if got := find("Str"); got.Type != program.TypeString || got.String() != "line1\nline2\t\"q\"\u00b0" {
		t.Fatalf("Str() = %#v, want unquoted string with escapes", got)
	}
	if got := find("Raw"); got.Type != program.TypeString || got.String() != `raw\n` {
		t.Fatalf("Raw() = %#v, want literal raw string", got)
	}
	if got := find("Ch"); got.Type != program.TypeInt || got.Number() != float64('A') {
		t.Fatalf("Ch() = %#v, want int 'A' (%d)", got, 'A')
	}
	if strings.Contains(escapeHatchSuggestion, "gosx-vm-capability-gaps.md") {
		t.Fatalf("escapeHatchSuggestion references nonexistent doc: %q", escapeHatchSuggestion)
	}
}
