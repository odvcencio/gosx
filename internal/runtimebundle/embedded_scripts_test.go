package runtimebundle

import (
	"os"
	"os/exec"
	"strings"
	"testing"
)

func TestEmbeddedScriptBuildAndFreshness(t *testing.T) {
	f := newFixture(t)
	rel := f.writeSource("embedded.ts", `"use strict";
interface Options { value: number }
class Processor { value: number = 7 }
globalThis.registerProcessor("fixture", Processor);
(function () { globalThis.fixtureValue = (p: Options): number => p.value; })();
`)
	useOutputs(t)
	embeddedScripts = []embeddedScript{{source: rel, output: "embedded.js"}}
	if err := runTool(t, "-dir", f.dir); err != nil {
		t.Fatal(err)
	}
	code := string(f.read("embedded.js"))
	if strings.Contains(code, "interface Options") || strings.Contains(code, "export ") || strings.Contains(code, "sourceMappingURL") {
		t.Fatalf("embedded script retained types or changed its script context: %s", code)
	}
	// Execute the generated classic script with worklet-shaped globals. Its
	// top-level class and installed globals must retain their original scope.
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal(err)
	}
	probe := `const vm = require("node:vm"), assert = require("node:assert/strict");
const context = vm.createContext({ registerProcessor(name, C) { assert.equal(name, "fixture"); assert.equal(new C().value, 7); } });
vm.runInContext(process.argv[1], context);
assert.equal(context.fixtureValue({value: 9}), 9);
assert.equal(vm.runInContext("new Processor().value", context), 7);`
	if out, err := exec.Command(node, "-e", probe, code).CombinedOutput(); err != nil {
		t.Fatalf("execute generated script: %v\n%s", err, out)
	}
	if err := runTool(t, "-dir", f.dir, "--check"); err != nil {
		t.Fatalf("fresh output: %v", err)
	}
	f.overwrite("embedded.js", "stale\n")
	if err := runTool(t, "-dir", f.dir, "--check"); err == nil || !strings.Contains(err.Error(), "embedded.js") {
		t.Fatalf("stale output accepted: %v", err)
	}
	if got := string(f.read("embedded.js")); got != "stale\n" {
		t.Fatal("--check rewrote the output")
	}
	if err := runTool(t, "-dir", f.dir); err != nil {
		t.Fatal(err)
	}
	f.appendSource(rel, "\nglobalThis.changed = true;\n")
	if err := runTool(t, "-dir", f.dir, "--check"); err == nil {
		t.Fatal("source edit did not make the embedded script stale")
	}
	f.overwrite(rel, "const broken: number = ;\n")
	if err := runTool(t, "-dir", f.dir); err == nil || !strings.Contains(err.Error(), rel) {
		t.Fatalf("syntax error lost its source path: %v", err)
	}
	for _, suffix := range []string{".map", ".gz", ".br"} {
		if _, err := os.Stat(f.path("embedded.js" + suffix)); !os.IsNotExist(err) {
			t.Fatalf("embedded script unexpectedly has sidecar %s: %v", suffix, err)
		}
	}
}
