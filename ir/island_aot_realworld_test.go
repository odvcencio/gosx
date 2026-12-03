//go:build !tinygo && !js

package ir_test

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/island/aot"
	"m31labs.dev/gosx/island/program"
)

func repoRootFromIRTest(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	return filepath.Dir(filepath.Dir(file))
}

func TestCounterAndConfiguratorCompileViaAOTWithoutWASMVM(t *testing.T) {
	root := repoRootFromIRTest(t)
	cases := []struct {
		name      string
		relPath   string
		pkgPath   string
		component string
		propsJSON string
	}{
		{
			name:      "Counter",
			relPath:   filepath.Join("examples", "counter", "counter.gsx"),
			pkgPath:   "m31labs.dev/gosx/examples/counter",
			component: "Counter",
			propsJSON: `{"Initial":5,"Label":"Clicks"}`,
		},
		{
			name:      "SlotControl",
			relPath:   filepath.Join("examples", "gosx-docs", "app", "demos", "moonshot", "configurator", "page.gsx"),
			pkgPath:   "m31labs.dev/gosx/examples/gosx-docs/app/demos/moonshot/configurator",
			component: "SlotControl",
			propsJSON: `{"InitialSlot":1}`,
		},
	}

	nodeBin, nodeErr := exec.LookPath("node")

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			abs := filepath.Join(root, tc.relPath)
			raw, err := os.ReadFile(abs)
			if err != nil {
				t.Fatalf("ReadFile(%s): %v", abs, err)
			}
			src, err := parse(t, raw)
			if err != nil {
				t.Fatalf("parse(%s): %v", abs, err)
			}
			src.Dir = filepath.Dir(abs)
			src.PackagePath = tc.pkgPath
			idx := -1
			for i, comp := range src.Components {
				if comp.Name == tc.component {
					idx = i
					break
				}
			}
			if idx < 0 {
				t.Fatalf("component %s not found in %s", tc.component, abs)
			}

			// 1. ScalarDOMV1 AOT WASM lowering + Link must succeed without fallback.
			unit, err := ir.LowerIslandAOT(src, idx)
			if err != nil {
				t.Fatalf("LowerIslandAOT(%s): %v", tc.component, err)
			}
			if r := aot.Classify(unit, aot.ScalarDOMV1); !r.Eligible {
				t.Fatalf("Classify(%s, ScalarDOMV1) rejected: %+v", tc.component, r)
			}
			artifact, err := aot.Link([]aot.Unit{unit})
			if err != nil {
				t.Fatalf("aot.Link(%s): %v", tc.component, err)
			}
			if artifact.Receipt.BrotliBytes == 0 || artifact.Receipt.BrotliBytes > aot.ProgramBrotliLimit {
				t.Fatalf("unexpected compressed WASM size: %d", artifact.Receipt.BrotliBytes)
			}

			// 2. ESModuleV1 AOT lowering + EmitUnitESModule must produce tiny ES module.
			esmUnit, err := ir.LowerIslandAOTWithProfile(src, idx, aot.ESModuleV1)
			if err != nil {
				t.Fatalf("LowerIslandAOTWithProfile(%s, ESModuleV1): %v", tc.component, err)
			}
			esm, err := aot.EmitUnitESModule(esmUnit)
			if err != nil {
				t.Fatalf("EmitUnitESModule(%s): %v", tc.component, err)
			}
			if esm.RawSize == 0 || esm.BrotliSize > aot.ProgramBrotliLimit {
				t.Fatalf("unexpected ES module size raw=%d br=%d", esm.RawSize, esm.BrotliSize)
			}

			if nodeErr == nil {
				codeJSON, _ := json.Marshal(string(esm.Code))
				script := `
const assert = require('node:assert/strict');
function makeNode(type, name) {
  return {
    nodeType: type, tagName: name ? name.toUpperCase() : '', nodeValue: '',
    attributes: new Map(), children: [], listeners: new Map(),
    get firstChild() { return this.children[0] || null; },
    get ownerDocument() { return doc; },
    setAttribute(k, v) { this.attributes.set(String(k), String(v)); },
    getAttribute(k) { return this.attributes.get(String(k)) ?? null; },
    removeAttribute(k) { this.attributes.delete(String(k)); },
    hasAttribute(k) { return this.attributes.has(String(k)); },
    appendChild(c) {
      if (c.nodeType === 11) { for (const ch of [...c.children]) this.children.push(ch); c.children.length = 0; return c; }
      this.children.push(c); return c;
    },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); },
    addEventListener(ev, fn) { if (!this.listeners.has(ev)) this.listeners.set(ev, []); this.listeners.get(ev).push(fn); },
    dispatch(ev) { for (const fn of (this.listeners.get(ev) || [])) fn({ type: ev, preventDefault() {}, target: this }); },
    text() { return this.nodeType === 3 ? this.nodeValue : this.children.map(c => c.text()).join(''); },
    findButtons(acc = []) { if (this.tagName === 'BUTTON') acc.push(this); for (const c of this.children) c.findButtons && c.findButtons(acc); return acc; }
  };
}
const doc = {
  createElement(tag) { return makeNode(1, tag); },
  createTextNode(t) { const n = makeNode(3, ''); n.nodeValue = String(t); return n; },
  createComment(t) { const n = makeNode(8, ''); n.nodeValue = String(t); return n; },
  createDocumentFragment() { return makeNode(11, ''); },
};
globalThis.document = doc;
(async () => {
  const m = await import('data:text/javascript;base64,' + Buffer.from(` + string(codeJSON) + `).toString('base64'));
  const root = doc.createElement('div');
  m.mount(root, ` + tc.propsJSON + `);
  const btns = root.findButtons();
  assert.ok(btns.length >= 1, 'expected buttons');
  for (const b of btns) assert.equal(b.getAttribute('type'), 'button');
  const before = root.text();
  btns[0].dispatch('click');
  await new Promise(res => queueMicrotask(res));
  const after = root.text();
  assert.notEqual(before, after, 'expected click to update rendered DOM');
  console.log('REAL_ESM_OK');
})();`
				cmd := exec.Command(nodeBin, "-e", script)
				out, err := cmd.CombinedOutput()
				if err != nil || !strings.Contains(string(out), "REAL_ESM_OK") {
					t.Fatalf("node execution of %s failed (%v):\n%s\nCode:\n%s", tc.name, err, string(out), string(esm.Code))
				}
			}
		})
	}
}

func TestLowerIslandAOTWithProfileESModuleSupportsExpandedConstructs(t *testing.T) {
	source := `package demo

import "m31labs.dev/gosx/signal"

type ListProps struct {
	Items []string
	Factor float64
}

//gosx:island
func RichWidget(props ListProps) Node {
	total := signal.NewShared("$sharedTotal", 1)
	bump := func() { total.Set((total.Get() + 1) % 5) }
	submitForm := func() { total.Set(4) }
	return <div>
		<span>{total.Get() / 2}</span>
		<span>{len(props.Items)}</span>
		<span>{props.Items[0]}</span>
		<span>{props.Factor * 2.0}</span>
		<If when={total.Get() > 0}>
			<strong>active</strong>
		</If>
		<ul>
			<Each of={props.Items} as="item">
				<li>{item}</li>
			</Each>
		</ul>
		<button onClick={bump}>Bump</button>
		<form onSubmit={submitForm}>
			<button type="submit">Send</button>
		</form>
	</div>
}
`
	src, err := parse(t, []byte(source))
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	src.Dir = t.TempDir()
	src.PackagePath = "example.com/demo"
	unit, err := ir.LowerIslandAOTWithProfile(src, 0, aot.ESModuleV1)
	if err != nil {
		t.Fatalf("LowerIslandAOTWithProfile(ESModuleV1): %v", err)
	}
	if unit.Program.Nodes[unit.Program.Root].Kind != program.NodeElement {
		t.Fatalf("unexpected root kind %v", unit.Program.Nodes[unit.Program.Root].Kind)
	}
	esm, err := aot.EmitUnitESModule(unit)
	if err != nil {
		t.Fatalf("EmitUnitESModule: %v", err)
	}
	if len(esm.Code) == 0 || !strings.Contains(string(esm.Code), "globalThis.__gosxSharedSignals") {
		t.Fatalf("expected shared signals runtime in emitted ESM, got:\n%s", string(esm.Code))
	}
}
