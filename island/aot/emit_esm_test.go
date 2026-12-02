package aot

import (
	"fmt"
	"os/exec"
	"strings"
	"testing"

	"m31labs.dev/gosx/island/program"
)

const esmHarnessJS = `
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
    dispatch(ev, extra) {
      const e = Object.assign({ type: ev, prevented: false, preventDefault() { this.prevented = true; }, target: this }, extra || {});
      for (const fn of (this.listeners.get(ev) || [])) fn(e);
      return e;
    },
    text() {
      if (this.nodeType === 3) return this.nodeValue;
      if (this.nodeType === 8) return '';
      return this.children.map(c => c.text()).join('');
    },
    findById(id) {
      if (this.attributes.get('id') === id) return this;
      for (const c of this.children) { const r = c.findById && c.findById(id); if (r) return r; }
      return null;
    }
  };
}
const doc = {
  createElement(tag) { return makeNode(1, tag); },
  createTextNode(t) { const n = makeNode(3, ''); n.nodeValue = String(t); return n; },
  createComment(t) { const n = makeNode(8, ''); n.nodeValue = String(t); return n; },
  createDocumentFragment() { return makeNode(11, ''); },
};
function makeRoot() { return doc.createElement('div'); }
globalThis.document = doc;
`

func TestEmitESModuleExecutesInNodeAllFeatures(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not found in PATH")
	}

	// Build a comprehensive program exercising:
	// - float64 arithmetic, / and %
	// - slices, indexing, len()
	// - <If>, <Each>
	// - shared $cartCount signal
	// - implicit <button> (no type= attr -> gets type="button")
	// - <form onSubmit={...}> with explicit <button type="submit">
	p := &program.Program{
		Name: "ShopWidget",
		Props: []program.PropDef{
			{Name: "Items", Type: program.TypeAny},
		},
		Signals: []program.SignalDef{
			{Name: "$cart", Type: program.TypeInt, Init: 0},
			{Name: "ratio", Type: program.TypeFloat, Init: 1},
		},
		Exprs: []program.Expr{
			{Op: program.OpLitInt, Value: "1", Type: program.TypeInt},                                       // 0: 1
			{Op: program.OpLitFloat, Value: "2.5", Type: program.TypeFloat},                                 // 1: 2.5
			{Op: program.OpLitFloat, Value: "2.0", Type: program.TypeFloat},                                 // 2: 2.0
			{Op: program.OpSignalGet, Value: "ratio", Type: program.TypeFloat},                              // 3: ratio
			{Op: program.OpDiv, Operands: []program.ExprID{3, 2}, Type: program.TypeFloat},                  // 4: ratio / 2.0
			{Op: program.OpLitInt, Value: "3", Type: program.TypeInt},                                       // 5: 3
			{Op: program.OpSignalGet, Value: "$cart", Type: program.TypeInt},                                // 6: $cart
			{Op: program.OpAdd, Operands: []program.ExprID{6, 0}, Type: program.TypeInt},                    // 7: $cart + 1
			{Op: program.OpMod, Operands: []program.ExprID{7, 5}, Type: program.TypeInt},                    // 8: ($cart + 1) % 3
			{Op: program.OpSignalSet, Value: "$cart", Operands: []program.ExprID{8}, Type: program.TypeAny}, // 9: $cart.Set(...)
			{Op: program.OpLitInt, Value: "0", Type: program.TypeInt},                                       // 10: 0
			{Op: program.OpGt, Operands: []program.ExprID{6, 10}, Type: program.TypeBool},                   // 11: $cart > 0
			{Op: program.OpPropGet, Value: "Items", Type: program.TypeAny},                                  // 12: props.Items
			{Op: program.OpLen, Operands: []program.ExprID{12}, Type: program.TypeInt},                      // 13: len(props.Items)
			{Op: program.OpIndex, Operands: []program.ExprID{12, 10}, Type: program.TypeString},             // 14: props.Items[0]
			{Op: program.OpPropGet, Value: "it", Type: program.TypeString},                                  // 15: it (Each var)
			{Op: program.OpLitString, Value: "submit", Type: program.TypeString},                            // 16: "submit"
			{Op: program.OpLitInt, Value: "7", Type: program.TypeInt},                                       // 17: 7
			{Op: program.OpDiv, Operands: []program.ExprID{17, 5}, Type: program.TypeInt},                   // 18: 7 / 3 == 2
			{Op: program.OpSignalSet, Value: "$cart", Operands: []program.ExprID{5}, Type: program.TypeAny}, // 19: $cart.Set(3)
			{Op: program.OpLitString, Value: "empty", Type: program.TypeString},                             // 20: "empty"
		},
		Handlers: []program.Handler{
			{Name: "inc", Body: []program.ExprID{9}},
			{Name: "submitForm", Body: []program.ExprID{19}},
		},
		Nodes: []program.Node{
			{Kind: program.NodeElement, Tag: "div", Children: []program.NodeID{1, 2, 3, 4, 5, 6, 7}},                                                                                                                                   // 0
			{Kind: program.NodeElement, Tag: "span", Attrs: []program.Attr{{Kind: program.AttrStatic, Name: "id", Value: "cart"}}, Children: []program.NodeID{8}},                                                                      // 1
			{Kind: program.NodeElement, Tag: "span", Attrs: []program.Attr{{Kind: program.AttrStatic, Name: "id", Value: "floatval"}}, Children: []program.NodeID{9}},                                                                  // 2
			{Kind: program.NodeElement, Tag: "span", Attrs: []program.Attr{{Kind: program.AttrStatic, Name: "id", Value: "sliceinfo"}}, Children: []program.NodeID{10, 11, 12}},                                                        // 3
			{Kind: program.NodeConditional, Expr: 11, Attrs: []program.Attr{{Kind: program.AttrExpr, Name: "fallback", Expr: 20}}, Children: []program.NodeID{13}},                                                                     // 4
			{Kind: program.NodeElement, Tag: "ul", Children: []program.NodeID{14}},                                                                                                                                                     // 5
			{Kind: program.NodeElement, Tag: "button", Attrs: []program.Attr{{Kind: program.AttrStatic, Name: "id", Value: "btn-implicit"}, {Kind: program.AttrEvent, Name: "onClick", Event: "inc"}}, Children: []program.NodeID{16}}, // 6
			{Kind: program.NodeElement, Tag: "form", Attrs: []program.Attr{{Kind: program.AttrStatic, Name: "id", Value: "myform"}, {Kind: program.AttrEvent, Name: "onSubmit", Event: "submitForm"}}, Children: []program.NodeID{17}}, // 7
			{Kind: program.NodeExpr, Expr: 6},                                      // 8: $cart
			{Kind: program.NodeExpr, Expr: 4},                                      // 9: ratio / 2.0 = 1.25
			{Kind: program.NodeExpr, Expr: 13},                                     // 10: len(Items) = 2
			{Kind: program.NodeExpr, Expr: 14},                                     // 11: Items[0] = "alpha"
			{Kind: program.NodeExpr, Expr: 18},                                     // 12: 7 / 3 = 2
			{Kind: program.NodeElement, Tag: "em", Children: []program.NodeID{18}}, // 13
			{Kind: program.NodeForEach, Expr: 12, Attrs: []program.Attr{{Kind: program.AttrStatic, Name: "as", Value: "it"}}, Children: []program.NodeID{15}}, // 14
			{Kind: program.NodeElement, Tag: "li", Children: []program.NodeID{19}},                                                                            // 15
			{Kind: program.NodeText, Text: "Bump"}, // 16
			{Kind: program.NodeElement, Tag: "button", Attrs: []program.Attr{{Kind: program.AttrStatic, Name: "id", Value: "btn-submit"}, {Kind: program.AttrStatic, Name: "type", Value: "submit"}}, Children: []program.NodeID{20}}, // 17
			{Kind: program.NodeText, Text: "non-zero"}, // 18
			{Kind: program.NodeExpr, Expr: 15},         // 19: it
			{Kind: program.NodeText, Text: "Save"},     // 20
		},
		StaticMask: make([]bool, 21),
	}

	code, err := EmitESModule(p)
	if err != nil {
		t.Fatalf("EmitESModule: %v", err)
	}
	if len(code) == 0 || len(code) > 8192 {
		t.Fatalf("unexpected ES module size %d bytes", len(code))
	}

	// Second tiny island reading the same shared $cart signal.
	reader := &program.Program{
		Name: "CartBadge",
		Exprs: []program.Expr{
			{Op: program.OpSignalGet, Value: "$cart", Type: program.TypeInt},
		},
		Nodes: []program.Node{
			{Kind: program.NodeElement, Tag: "span", Attrs: []program.Attr{{Kind: program.AttrStatic, Name: "id", Value: "badge"}}, Children: []program.NodeID{1}},
			{Kind: program.NodeExpr, Expr: 0},
		},
		StaticMask: []bool{false, false},
	}
	readerCode, err := EmitESModule(reader)
	if err != nil {
		t.Fatalf("EmitESModule reader: %v", err)
	}

	script := `
const assert = require('node:assert/strict');
` + esmHarnessJS + `
(async () => {
  const m1 = await import('data:text/javascript;base64,' + Buffer.from(` + jsJSON(string(code)) + `).toString('base64'));
  const m2 = await import('data:text/javascript;base64,' + Buffer.from(` + jsJSON(string(readerCode)) + `).toString('base64'));
  const r1 = doc.createElement('div');
  const r2 = doc.createElement('div');
  m1.mount(r1, { Items: ['alpha', 'beta'] });
  m2.mount(r2, {});
  assert.equal(r1.findById('cart').text(), '1');
  assert.equal(r1.findById('floatval').text(), '1.25');
  assert.equal(r1.findById('sliceinfo').text(), '2alpha2');
  assert.equal(r1.findById('btn-implicit').getAttribute('type'), 'button');
  assert.equal(r1.findById('btn-submit').getAttribute('type'), 'submit');
  assert.match(r1.text(), /non-zero/);
  assert.match(r1.text(), /alphabeta/);
  assert.equal(r2.findById('badge').text(), '1');
  r1.findById('btn-implicit').dispatch('click');
  await new Promise(res => queueMicrotask(res));
  assert.equal(r1.findById('cart').text(), '2');
  assert.equal(r2.findById('badge').text(), '2');
  const subEv = r1.findById('myform').dispatch('submit');
  assert.equal(subEv.prevented, true);
  await new Promise(res => queueMicrotask(res));
  assert.equal(r1.findById('cart').text(), '3');
  assert.equal(r2.findById('badge').text(), '3');
  console.log('ESM_OK');
})();
`
	cmd := exec.Command(nodeBin, "-e", script)
	out, err := cmd.CombinedOutput()
	if err != nil || !strings.Contains(string(out), "ESM_OK") {
		t.Fatalf("node execution failed (%v):\n%s\nGenerated code:\n%s", err, string(out), string(code))
	}
}

func TestEmitESModuleDynamicURLFilteringAndDivByZeroParity(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed")
	}
	p := &program.Program{
		Name: "SafetyProbe",
		Exprs: []program.Expr{
			{Op: program.OpPropGet, Type: program.TypeString, Value: "url"},       // 0
			{Op: program.OpPropGet, Type: program.TypeString, Value: "actionUrl"}, // 1
			{Op: program.OpLitInt, Type: program.TypeInt, Value: "10"},            // 2
			{Op: program.OpLitInt, Type: program.TypeInt, Value: "0"},             // 3
			{Op: program.OpDiv, Type: program.TypeInt, Operands: []program.ExprID{2, 3}},
			{Op: program.OpMod, Type: program.TypeInt, Operands: []program.ExprID{2, 3}},
		},
		Nodes: []program.Node{
			{Kind: program.NodeElement, Tag: "div", Children: []program.NodeID{1, 2, 3, 4}},
			{Kind: program.NodeElement, Tag: "a", Attrs: []program.Attr{{Name: "id", Kind: program.AttrStatic, Value: "lnk"}, {Name: "href", Kind: program.AttrExpr, Expr: 0}}},
			{Kind: program.NodeElement, Tag: "form", Attrs: []program.Attr{{Name: "id", Kind: program.AttrStatic, Value: "frm"}, {Name: "action", Kind: program.AttrExpr, Expr: 1}}},
			{Kind: program.NodeElement, Tag: "span", Attrs: []program.Attr{{Name: "id", Kind: program.AttrStatic, Value: "div0"}}, Children: []program.NodeID{5}},
			{Kind: program.NodeElement, Tag: "span", Attrs: []program.Attr{{Name: "id", Kind: program.AttrStatic, Value: "mod0"}}, Children: []program.NodeID{6}},
			{Kind: program.NodeExpr, Expr: 4},
			{Kind: program.NodeExpr, Expr: 5},
		},
		StaticMask: make([]bool, 7),
	}
	code, err := EmitESModule(p)
	if err != nil {
		t.Fatalf("EmitESModule: %v", err)
	}
	script := `
const assert = require('node:assert/strict');
` + esmHarnessJS + `
(async () => {
  const mod = await import('data:text/javascript;base64,' + Buffer.from(` + fmt.Sprintf("%q", string(code)) + `).toString('base64'));
  const rBad = makeRoot();
  mod.mount(rBad, { url: ' \u0001javascript:alert(1)', actionUrl: 'vbscript:msgbox(1)' });
  assert.equal(rBad.findById('lnk').getAttribute('href'), '#');
  assert.equal(rBad.findById('frm').getAttribute('action'), '#');
  assert.equal(rBad.findById('div0').text(), '0');
  assert.equal(rBad.findById('mod0').text(), '0');

  const rData = makeRoot();
  mod.mount(rData, { url: 'data:text/html,<script>alert(1)</script>', actionUrl: 'https://gosx.test/submit' });
  assert.equal(rData.findById('lnk').getAttribute('href'), '#');
  assert.equal(rData.findById('frm').getAttribute('action'), 'https://gosx.test/submit');
  console.log('ESM_URL_DIV0_OK');
})();
`
	cmd := exec.Command(nodeBin, "-e", script)
	out, err := cmd.CombinedOutput()
	if err != nil || !strings.Contains(string(out), "ESM_URL_DIV0_OK") {
		t.Fatalf("node execution failed (%v):\n%s", err, string(out))
	}
}
