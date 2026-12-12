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

// esmExprProgram builds div > expr | expr | ... for expression-level tests.
func esmExprProgram(exprs []program.Expr, shown []program.ExprID) *program.Program {
	nodes := []program.Node{{Kind: program.NodeElement, Tag: "div"}}
	var children []program.NodeID
	for i, id := range shown {
		if i > 0 {
			nodes = append(nodes, program.Node{Kind: program.NodeText, Text: "|"})
			children = append(children, program.NodeID(len(nodes)-1))
		}
		nodes = append(nodes, program.Node{Kind: program.NodeExpr, Expr: id})
		children = append(children, program.NodeID(len(nodes)-1))
	}
	nodes[0].Children = children
	return &program.Program{Name: "ExprProbe", Exprs: exprs, Nodes: nodes, StaticMask: make([]bool, len(nodes))}
}

func runESMMountedText(t *testing.T, p *program.Program, propsJS string) string {
	t.Helper()
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not found in PATH")
	}
	code, err := EmitESModule(p)
	if err != nil {
		t.Fatalf("EmitESModule: %v", err)
	}
	script := esmHarnessJS + `
(async () => {
  const m = await import('data:text/javascript;base64,' + Buffer.from(` + jsJSON(string(code)) + `).toString('base64'));
  const r = doc.createElement('div');
  m.mount(r, ` + propsJS + `);
  console.log('TEXT:' + r.text());
})();`
	cmd := exec.Command(nodeBin, "-e", script)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("node execution failed (%v):\n%s\nGenerated code:\n%s", err, string(out), string(code))
	}
	for _, line := range strings.Split(string(out), "\n") {
		if strings.HasPrefix(line, "TEXT:") {
			return strings.TrimPrefix(line, "TEXT:")
		}
	}
	t.Fatalf("no TEXT line in node output:\n%s", string(out))
	return ""
}

// TestESMIntegerDivisionBeyond32Bits pins that integer division and OpToInt
// do not narrow through JS |0 at the 32-bit boundary.
func TestESMIntegerDivisionBeyond32Bits(t *testing.T) {
	p := esmExprProgram([]program.Expr{
		{Op: program.OpLitInt, Value: "4294967296", Type: program.TypeInt},           // 0
		{Op: program.OpLitInt, Value: "2", Type: program.TypeInt},                    // 1
		{Op: program.OpDiv, Operands: []program.ExprID{0, 1}, Type: program.TypeInt}, // 2
		{Op: program.OpLitFloat, Value: "4294967296", Type: program.TypeFloat},       // 3
		{Op: program.OpToInt, Operands: []program.ExprID{3}, Type: program.TypeInt},  // 4
		{Op: program.OpLitInt, Value: "2147483648", Type: program.TypeInt},           // 5
		{Op: program.OpDiv, Operands: []program.ExprID{5, 1}, Type: program.TypeInt}, // 6
	}, []program.ExprID{2, 4, 6})
	if got := runESMMountedText(t, p, `{}`); got != "2147483648|4294967296|1073741824" {
		t.Fatalf("ESM integer results = %q, want %q", got, "2147483648|4294967296|1073741824")
	}
}

// TestESMNonDecimalIntegerLiterals pins base-zero parsing with canonical
// decimal emission: 0x10 is 16 and 010 is 8, and the module still loads.
func TestESMNonDecimalIntegerLiterals(t *testing.T) {
	p := esmExprProgram([]program.Expr{
		{Op: program.OpLitInt, Value: "0x10", Type: program.TypeInt}, // 0
		{Op: program.OpLitInt, Value: "010", Type: program.TypeInt},  // 1
	}, []program.ExprID{0, 1})
	if got := runESMMountedText(t, p, `{}`); got != "16|8" {
		t.Fatalf("ESM literal results = %q, want %q", got, "16|8")
	}
}

// TestESMStringByteLengthAndIndex pins UTF-8 byte semantics for OpLen and
// string OpIndex, matching the VM.
func TestESMStringByteLengthAndIndex(t *testing.T) {
	p := &program.Program{
		Name:  "StrProbe",
		Props: []program.PropDef{{Name: "S", Type: program.TypeAny}},
		Exprs: []program.Expr{
			{Op: program.OpPropGet, Value: "S", Type: program.TypeAny},                     // 0
			{Op: program.OpLen, Operands: []program.ExprID{0}, Type: program.TypeInt},      // 1
			{Op: program.OpLitInt, Value: "0", Type: program.TypeInt},                      // 2
			{Op: program.OpIndex, Operands: []program.ExprID{0, 2}, Type: program.TypeInt}, // 3
			{Op: program.OpLitInt, Value: "99", Type: program.TypeInt},                     // 4
			{Op: program.OpIndex, Operands: []program.ExprID{0, 4}, Type: program.TypeInt}, // 5
		},
	}
	// Rebuild the node tree with the shared builder after setting Exprs.
	built := esmExprProgram(p.Exprs, []program.ExprID{1, 3, 5})
	built.Name = p.Name
	built.Props = p.Props
	if got := runESMMountedText(t, built, `{S:"é"}`); got != "2|195|0" {
		t.Fatalf("é results = %q, want %q", got, "2|195|0")
	}
	if got := runESMMountedText(t, built, `{S:"😀"}`); got != "4|240|0" {
		t.Fatalf("supplementary results = %q, want %q", got, "4|240|0")
	}
}

// TestESMTruthinessMatchesVM pins _truth semantics for conditional nodes,
// OpCond, OpAnd and OpOr: "false", "0" and empty collections are false.
func TestESMTruthinessMatchesVM(t *testing.T) {
	exprs := []program.Expr{
		{Op: program.OpPropGet, Value: "P", Type: program.TypeAny},                       // 0
		{Op: program.OpCond, Operands: []program.ExprID{0, 2, 3}, Type: program.TypeAny}, // 1
		{Op: program.OpLitString, Value: "yes", Type: program.TypeString},                // 2
		{Op: program.OpLitString, Value: "no", Type: program.TypeString},                 // 3
		{Op: program.OpAnd, Operands: []program.ExprID{0, 5}, Type: program.TypeBool},    // 4
		{Op: program.OpLitBool, Value: "true", Type: program.TypeBool},                   // 5
		{Op: program.OpOr, Operands: []program.ExprID{0, 7}, Type: program.TypeBool},     // 6
		{Op: program.OpLitBool, Value: "false", Type: program.TypeBool},                  // 7
	}
	nodes := []program.Node{
		{Kind: program.NodeElement, Tag: "div", Children: []program.NodeID{1, 2, 3, 4, 5, 6, 7, 8}}, // 0
		{Kind: program.NodeExpr, Expr: 1},                                       // 1 cond
		{Kind: program.NodeText, Text: "|"},                                     // 2
		{Kind: program.NodeExpr, Expr: 4},                                       // 3 and
		{Kind: program.NodeText, Text: "|"},                                     // 4
		{Kind: program.NodeExpr, Expr: 6},                                       // 5 or
		{Kind: program.NodeText, Text: "|"},                                     // 6
		{Kind: program.NodeConditional, Expr: 0, Children: []program.NodeID{9}}, // 7
		{Kind: program.NodeText, Text: ""},                                      // 8 (spacer replaced below)
		{Kind: program.NodeText, Text: "SHOWN"},                                 // 9
	}
	nodes[0].Children = []program.NodeID{1, 2, 3, 4, 5, 6, 7}
	p := &program.Program{
		Name: "TruthProbe", Props: []program.PropDef{{Name: "P", Type: program.TypeAny}},
		Exprs: exprs, Nodes: nodes, StaticMask: make([]bool, len(nodes)),
	}
	cases := []struct{ props, want string }{
		{`{P:"false"}`, "no|false|false|"},
		{`{P:"0"}`, "no|false|false|"},
		{`{P:[]}`, "no|false|false|"},
		{`{P:[1]}`, "yes|true|true|SHOWN"},
	}
	for _, tc := range cases {
		if got := runESMMountedText(t, p, tc.props); got != tc.want {
			t.Fatalf("props %s: got %q, want %q", tc.props, got, tc.want)
		}
	}
}

// TestESMFormatConcatenatesPrefixOperands pins OpFormat as prefix plus
// formatted operands (no printf substitution of a literal %s).
func TestESMFormatConcatenatesPrefixOperands(t *testing.T) {
	p := esmExprProgram([]program.Expr{
		{Op: program.OpLitInt, Value: "3", Type: program.TypeInt},                                             // 0
		{Op: program.OpFormat, Value: "Count: ", Operands: []program.ExprID{0}, Type: program.TypeString},     // 1
		{Op: program.OpFormat, Value: "%s literal ", Operands: []program.ExprID{0}, Type: program.TypeString}, // 2
	}, []program.ExprID{1, 2})
	if got := runESMMountedText(t, p, `{}`); got != "Count: 3|%s literal 3" {
		t.Fatalf("format results = %q, want %q", got, "Count: 3|%s literal 3")
	}
}

// TestESMMapIterationOrderAndOrdinal pins byte-sorted map keys with a
// separate numeric ordinal for _index / the named index.
func TestESMMapIterationOrderAndOrdinal(t *testing.T) {
	exprs := []program.Expr{
		{Op: program.OpPropGet, Value: "M", Type: program.TypeAny},       // 0 collection
		{Op: program.OpPropGet, Value: "idx", Type: program.TypeInt},     // 1
		{Op: program.OpPropGet, Value: "_key", Type: program.TypeString}, // 2
		{Op: program.OpPropGet, Value: "it", Type: program.TypeString},   // 3
	}
	nodes := []program.Node{
		{Kind: program.NodeElement, Tag: "div", Children: []program.NodeID{1}}, // 0
		{Kind: program.NodeForEach, Expr: 0, Attrs: []program.Attr{
			{Kind: program.AttrStatic, Name: "as", Value: "it"},
			{Kind: program.AttrStatic, Name: "index", Value: "idx"},
		}, Children: []program.NodeID{2, 3, 4, 5, 6, 7}}, // 1
		{Kind: program.NodeExpr, Expr: 1},   // 2 idx
		{Kind: program.NodeText, Text: ":"}, // 3
		{Kind: program.NodeExpr, Expr: 2},   // 4 key
		{Kind: program.NodeText, Text: "="}, // 5
		{Kind: program.NodeExpr, Expr: 3},   // 6 it
		{Kind: program.NodeText, Text: ","}, // 7
	}
	p := &program.Program{
		Name: "MapProbe", Props: []program.PropDef{{Name: "M", Type: program.TypeAny}},
		Exprs: exprs, Nodes: nodes, StaticMask: make([]bool, len(nodes)),
	}
	if got := runESMMountedText(t, p, `{M:{b:"B",a:"A"}}`); got != "0:a=A,1:b=B," {
		t.Fatalf("map iteration = %q, want %q", got, "0:a=A,1:b=B,")
	}
}

// TestESMKeyboardEventFieldsFromEvent pins that keyboard fields (code,
// shiftKey) are read from the event itself, not from e.target.
func TestESMKeyboardEventFieldsFromEvent(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not found in PATH")
	}
	p := &program.Program{
		Name: "KbdProbe",
		Exprs: []program.Expr{
			{Op: program.OpLitString, Value: "", Type: program.TypeString},           // 0
			{Op: program.OpLitBool, Value: "false", Type: program.TypeBool},          // 1
			{Op: program.OpEventGet, Value: "code", Type: program.TypeString},        // 2
			{Op: program.OpSignalSet, Value: "code", Operands: []program.ExprID{2}},  // 3
			{Op: program.OpEventGet, Value: "shiftKey", Type: program.TypeBool},      // 4
			{Op: program.OpSignalSet, Value: "shift", Operands: []program.ExprID{4}}, // 5
			{Op: program.OpSignalGet, Value: "code", Type: program.TypeString},       // 6
			{Op: program.OpSignalGet, Value: "shift", Type: program.TypeBool},        // 7
		},
		Signals: []program.SignalDef{
			{Name: "code", Type: program.TypeString, Init: 0},
			{Name: "shift", Type: program.TypeBool, Init: 1},
		},
		Handlers: []program.Handler{{Name: "onKey", Body: []program.ExprID{3, 5}}},
		Nodes: []program.Node{
			{Kind: program.NodeElement, Tag: "div", Children: []program.NodeID{1, 2, 3, 4}}, // 0
			{Kind: program.NodeElement, Tag: "input", Attrs: []program.Attr{
				{Kind: program.AttrStatic, Name: "id", Value: "kbd"},
				{Kind: program.AttrEvent, Name: "onKeyDown", Event: "onKey"},
			}}, // 1
			{Kind: program.NodeElement, Tag: "span", Children: []program.NodeID{5}}, // 2
			{Kind: program.NodeText, Text: "|"},                                     // 3
			{Kind: program.NodeElement, Tag: "span", Children: []program.NodeID{6}}, // 4
			{Kind: program.NodeExpr, Expr: 6},                                       // 5
			{Kind: program.NodeExpr, Expr: 7},                                       // 6
		},
		StaticMask: make([]bool, 7),
	}
	code, err := EmitESModule(p)
	if err != nil {
		t.Fatalf("EmitESModule: %v", err)
	}
	script := esmHarnessJS + `
(async () => {
  const m = await import('data:text/javascript;base64,' + Buffer.from(` + jsJSON(string(code)) + `).toString('base64'));
  const r = doc.createElement('div');
  m.mount(r, {});
  r.findById('kbd').dispatch('keydown', { code: 'KeyA', shiftKey: true });
  await new Promise(res => queueMicrotask(res));
  console.log('TEXT:' + r.text());
})();`
	cmd := exec.Command(nodeBin, "-e", script)
	out, err := cmd.CombinedOutput()
	if err != nil || !strings.Contains(string(out), "TEXT:KeyA|true") {
		t.Fatalf("node execution failed (%v):\n%s\nGenerated code:\n%s", err, string(out), string(code))
	}
}

// TestESMSelectValueAssignedAfterOptions pins that a select's value
// property is assigned only after its options exist in the DOM tree.
func TestESMSelectValueAssignedAfterOptions(t *testing.T) {
	p := &program.Program{
		Name: "SelProbe",
		Exprs: []program.Expr{
			{Op: program.OpLitString, Value: "b", Type: program.TypeString}, // 0
		},
		Nodes: []program.Node{
			{Kind: program.NodeElement, Tag: "select", Attrs: []program.Attr{
				{Kind: program.AttrExpr, Name: "value", Expr: 0},
			}, Children: []program.NodeID{1, 3}}, // 0
			{Kind: program.NodeElement, Tag: "option", Children: []program.NodeID{2}}, // 1
			{Kind: program.NodeText, Text: "a"},                                       // 2
			{Kind: program.NodeElement, Tag: "option", Children: []program.NodeID{4}}, // 3
			{Kind: program.NodeText, Text: "b"},                                       // 4
		},
		StaticMask: make([]bool, 5),
	}
	code, err := EmitESModule(p)
	if err != nil {
		t.Fatalf("EmitESModule: %v", err)
	}
	assign := strings.Index(string(code), "el.value=_selVal;")
	appendOpt := strings.Index(string(code), "el.appendChild(S(")
	if assign < 0 {
		t.Fatalf("generated code has no deferred select value assignment:\n%s", string(code))
	}
	if appendOpt < 0 || assign < appendOpt {
		t.Fatalf("select value assigned before options appended (assign=%d append=%d):\n%s", assign, appendOpt, string(code))
	}
}

// TestESMRenderRestoresFocusAfterRebuild pins that generated render()
// captures the focused element's path and selection and restores them
// after rebuilding, so typing in an input does not lose focus.
func TestESMRenderRestoresFocusAfterRebuild(t *testing.T) {
	p := esmExprProgram([]program.Expr{
		{Op: program.OpLitInt, Value: "1", Type: program.TypeInt},
	}, []program.ExprID{0})
	code, err := EmitESModule(p)
	if err != nil {
		t.Fatalf("EmitESModule: %v", err)
	}
	for _, needle := range []string{"activeElement", "setSelectionRange", ".focus("} {
		if !strings.Contains(string(code), needle) {
			t.Fatalf("generated render() lacks %q focus restore:\n%s", needle, string(code))
		}
	}
}
