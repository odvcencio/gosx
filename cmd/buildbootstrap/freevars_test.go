package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func runFreevars(t *testing.T, source string) (string, int) {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is required to run freevars.mts")
	}
	file := filepath.Join(t.TempDir(), "case.js")
	if err := os.WriteFile(file, []byte(source), 0644); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(node, "freevars.mts", file)
	out, err := cmd.CombinedOutput()
	code := 0
	if err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			code = exitErr.ExitCode()
		} else {
			t.Fatal(err)
		}
	}
	if code == 2 && strings.Contains(string(out), "needs acorn") {
		t.Skip("acorn is unavailable for freevars.mts")
	}
	return string(out), code
}

func TestFreevarsBlockBindingsStayInsideTheirBlock(t *testing.T) {
	if out, code := runFreevars(t, "{ let inside = 1; inside; }\n"); code != 0 {
		t.Fatalf("read inside the block reported free: exit %d\n%s", code, out)
	}
	if out, code := runFreevars(t, "{ let inside = 1; } inside;\n"); code != 1 || !strings.Contains(out, "inside") {
		t.Fatalf("read outside the block not reported: exit %d\n%s", code, out)
	}
}

func TestFreevarsDefaultParameterExpressionsAreRead(t *testing.T) {
	if out, code := runFreevars(t, "function f(arg = missing) {} f();\n"); code != 1 || !strings.Contains(out, "missing") {
		t.Fatalf("unbound default not reported: exit %d\n%s", code, out)
	}
	if out, code := runFreevars(t, "function f(a, arg = a) {} f(1);\n"); code != 0 {
		t.Fatalf("default reading an earlier parameter reported free: exit %d\n%s", code, out)
	}
}

func TestFreevarsTypeofGuardSuppressesOnlyGuardedReads(t *testing.T) {
	if out, code := runFreevars(t, "typeof feature; feature();\n"); code != 1 || !strings.Contains(out, "feature") {
		t.Fatalf("unguarded read after a typeof probe not reported: exit %d\n%s", code, out)
	}
	if out, code := runFreevars(t, "if (typeof feature === \"function\") { feature(); }\n"); code != 0 {
		t.Fatalf("guarded read reported free: exit %d\n%s", code, out)
	}
}

func TestFreevarsVarInsideDirectFunctionDeclarationStaysInFunction(t *testing.T) {
	if out, code := runFreevars(t, "function sample() { var localOnly = 1; }\nconsole.log(localOnly);\n"); code != 1 || !strings.Contains(out, "localOnly") {
		t.Fatalf("read outside the function not reported: exit %d\n%s", code, out)
	}
}

func TestFreevarsSwitchLocalDeclarationsShareCaseScope(t *testing.T) {
	if out, code := runFreevars(t, "switch (1) { case 1: const localChoice = 1; console.log(localChoice); }\n"); code != 0 {
		t.Fatalf("read inside the switch reported free: exit %d\n%s", code, out)
	}
	if out, code := runFreevars(t, "switch (1) { case 1: const localChoice = 1; }\nconsole.log(localChoice);\n"); code != 1 || !strings.Contains(out, "localChoice") {
		t.Fatalf("read after the switch not reported: exit %d\n%s", code, out)
	}
}
