package ir_test

import (
	"strings"
	"testing"
)

func TestInitAndBlankVariablesAreReportedAsSkipped(t *testing.T) {
	prog := lowerForRepair(t, "func init() {\n\tregister()\n}\n\nvar _ = guard.Protect(\"/a\")\n\nvar (\n\t_ = wrap(1)\n)\n\nvar _ = 1\n\nvar _ Node\n\nvar locked = load()\n\ntype T struct{}\n\nfunc (T) init() {}\n\nfunc Page() Node {\n\treturn <p>ok</p>\n}\n")
	if len(prog.SkippedInit) != 3 {
		t.Fatalf("SkippedInit = %+v", prog.SkippedInit)
	}
	for _, diag := range prog.SkippedInit {
		if diag.Span.StartLine == 0 || !strings.Contains(diag.Message, "never runs") || !strings.Contains(diag.Hint, ".go file") {
			t.Errorf("diagnostic = %+v", diag)
		}
	}
}
