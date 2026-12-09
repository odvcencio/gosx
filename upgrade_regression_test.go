//go:build !tinygo

package gosx

import (
	"strings"
	"testing"

	gotreesitter "github.com/odvcencio/gotreesitter"
)

// Regressions found by the gotreesitter v0.20.4 to v0.47.0 upgrade.
//
// Each test pins a behaviour that the upgrade changed. Read the comment on
// each one before you relax it.

// TestExternalTokenIndicesResolveByName pins the scanner's index resolution.
//
// gsxScanner once hard-coded the external token indices 0, 1, and 2. The base
// Go grammar declared no externals then. Go later gained _automatic_semicolon,
// which took index 0 and moved every jsx_* token up by one. The fixed indices
// then read the wrong validSymbols slot and every parse failed.
func TestExternalTokenIndicesResolveByName(t *testing.T) {
	lang, err := Language()
	if err != nil {
		t.Fatalf("Language(): %v", err)
	}
	s := newGSXScanner(lang)

	for _, tc := range []struct {
		name string
		idx  int
	}{
		{gsxExternalNameAttributeExpression, s.idxAttributeExpression},
		{gsxExternalNameText, s.idxText},
		{gsxExternalNameRawText, s.idxRawText},
		{gsxExternalNameAutoSemicolon, s.idxAutoSemicolon},
	} {
		if tc.idx < 0 {
			t.Errorf("external %q not found in the language", tc.name)
			continue
		}
		if tc.idx >= len(lang.ExternalSymbols) {
			t.Errorf("external %q index %d is out of range", tc.name, tc.idx)
			continue
		}
		got := lang.SymbolNames[lang.ExternalSymbols[tc.idx]]
		if got != tc.name {
			t.Errorf("external index %d holds %q, want %q", tc.idx, got, tc.name)
		}
	}
}

// TestAutomaticSemicolonKeepsTrailingBrace pins Go's automatic semicolon
// insertion.
//
// Go's terminator rule runs through the _automatic_semicolon external token.
// The scanner must take the newline as the token span. A zero-width match
// drops the final byte of the enclosing declaration, so the closing brace
// falls outside the function node.
func TestAutomaticSemicolonKeepsTrailingBrace(t *testing.T) {
	source := []byte("package main\n\nfunc App() Node {\n\treturn <div>hi</div>\n}\n")
	tree, lang, err := Parse(source)
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	root := tree.RootNode()
	if root.HasError() {
		t.Fatalf("parse error:\n%s", dumpCST(root, lang))
	}
	var fn = firstNodeOfType(root, lang, "function_declaration")
	if fn == nil {
		t.Fatal("no function_declaration")
	}
	got := string(source[fn.StartByte():fn.EndByte()])
	if !strings.HasSuffix(got, "}") {
		t.Fatalf("function_declaration span drops its closing brace: %q", got)
	}
}

// TestCompileRejectsSourceWithoutPackageClause pins the garbage-input guard.
//
// The Go grammar accepts a file with no package clause and reports no error
// node, so text such as "not a valid gsx file" lexes as bare identifiers.
// Compile must still report an error, because callers read a compile error as
// the signal that the input is bad.
func TestCompileRejectsSourceWithoutPackageClause(t *testing.T) {
	for _, src := range []string{
		"not a valid gsx file",
		"this is not go source at all",
		"func App() Node { return <div>hi</div> }\n",
	} {
		if _, err := Compile([]byte(src)); err == nil {
			t.Errorf("Compile(%q) returned no error, want a package-clause error", src)
		}
	}
}

// TestCompileAcceptsLeadingComments checks the guard skips comments.
func TestCompileAcceptsLeadingComments(t *testing.T) {
	source := []byte("// Package demo shows a component.\npackage demo\n\nfunc App() Node {\n\treturn <div>hi</div>\n}\n")
	if _, err := Compile(source); err != nil {
		t.Fatalf("Compile with a leading comment: %v", err)
	}
}

// TestAttributeStringLiteralAcceptsEscapedQuotes pins escape support in
// attribute string values.
//
// jsx_string_literal once matched `"` then any run without a quote then `"`.
// An attribute such as `data-on-click="f(\"x\")"` therefore split into the
// value `"f(\"`, a bare attribute `x`, and an unparsable tail. That split
// produced no error node before gotreesitter v0.35.0, so the wrong parse
// shipped in silence.
func TestAttributeStringLiteralAcceptsEscapedQuotes(t *testing.T) {
	source := []byte("package demo\n\nfunc App() Node {\n\treturn <button data-on-click=\"theme.Set(\\\"light\\\")\">light</button>\n}\n")
	tree, lang, err := Parse(source)
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	root := tree.RootNode()
	if root.HasError() {
		t.Fatalf("parse error:\n%s", dumpCST(root, lang))
	}

	open := firstNodeOfType(root, lang, "jsx_opening_element")
	if open == nil {
		t.Fatal("no jsx_opening_element")
	}
	var attrs []string
	for i := 0; i < open.NamedChildCount(); i++ {
		child := open.NamedChild(i)
		if child != nil && child.Type(lang) == "jsx_attribute" {
			attrs = append(attrs, string(source[child.StartByte():child.EndByte()]))
		}
	}
	if len(attrs) != 1 {
		t.Fatalf("got %d attributes %q, want 1", len(attrs), attrs)
	}
	const want = `data-on-click="theme.Set(\"light\")"`
	if attrs[0] != want {
		t.Fatalf("attribute = %q, want %q", attrs[0], want)
	}
}

// TestExternalLexStatesKeepGoAndGSXTokensDisjoint pins the gotreesitter v1
// C-faithful lookahead invariant: no parser state may accept both Go's
// _automatic_semicolon and GSX's jsx_text, and script/style raw-text tokens
// must never overlap with each other or jsx_text.
func TestExternalLexStatesKeepGoAndGSXTokensDisjoint(t *testing.T) {
	lang, err := Language()
	if err != nil {
		t.Fatalf("Language(): %v", err)
	}
	s := newGSXScanner(lang)
	if s.idxRawStyleText < 0 {
		t.Fatal("style raw-text external token was not resolved")
	}
	for rowIdx, row := range lang.ExternalLexStates {
		active := 0
		for _, v := range row {
			if v {
				active++
			}
		}
		if active > 1 {
			t.Errorf("ExternalLexStates[%d] enables %d external tokens simultaneously (%v); want mutually disjoint external states",
				rowIdx, active, row)
		}
	}
}

// TestRawTextElementsIgnoreForeignClosingTags verifies that `</style>` inside
// `<script>` and `</script>` inside `<style>` do not prematurely close the
// enclosing raw-text element.
func TestRawTextElementsIgnoreForeignClosingTags(t *testing.T) {
	cases := []struct {
		name string
		src  string
	}{
		{
			name: "style_close_inside_script",
			src:  "package main\n\nfunc App() Node {\n\treturn <div><script>const html = \"<style>a{}</style>\";</script><span>after</span></div>\n}\n",
		},
		{
			name: "script_close_inside_style",
			src:  "package main\n\nfunc App() Node {\n\treturn <div><style>/* </script> */ .a > .b { color: red; }</style><span>after</span></div>\n}\n",
		},
		{
			name: "padded_script_expression",
			src:  "package main\n\nfunc App() Node {\n\treturn <div><script> {ClientScript()} </script></div>\n}\n",
		},
		{
			name: "multiline_comment_and_expression",
			src:  "package main\n\nfunc App(data string) Node {\n\treturn <div>{\n\t\t// why\n\t\tdata\n\t}</div>\n}\n",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tree, lang, err := Parse([]byte(tc.src))
			if err != nil {
				t.Fatalf("Parse: %v", err)
			}
			defer tree.Release()
			if tree.RootNode().HasError() {
				t.Fatalf("parse error:\n%s", dumpCST(tree.RootNode(), lang))
			}
		})
	}
}

// TestBalancedRepeatsPreserveAliasesAndFields guards against linear repeat
// helper rules (aux -> aux inner) losing aliases or fields or corrupting child
// counts when internal/ccore runs C-faithful ts_subtree_compress balancing on
// 6+ repeated items.
func TestBalancedRepeatsPreserveAliasesAndFields(t *testing.T) {
	const src = `package main

func CoastChart(props struct{ DriftX, DriftZ, BellX, BellZ, StarX, StarZ float64 }) Node {
	msg := "a\nb\tc\"d\\e\nf\tg"
	_ = msg
	return <div a1="1" a2="2" a3="3" a4="4" a5="5" a6="6" a7="7" a8="8">
		<span>1</span><span>2</span><span>3</span><span>4</span>
		<span>5</span><span>6</span><span>7</span><span>8</span>
	</div>
}
`
	tree, lang, err := Parse([]byte(src))
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	defer tree.Release()
	root := tree.RootNode()
	if root.HasError() {
		t.Fatalf("unexpected parse error:\n%s", dumpCST(root, lang))
	}
	if err := validateCSTBounds(root, lang); err != nil {
		t.Fatalf("CST integrity check failed: %v", err)
	}

	fd := firstNodeOfType(root, lang, "field_declaration")
	if fd == nil {
		t.Fatalf("expected field_declaration in CST")
	}
	if got := fd.NamedChildCount(); got != 7 {
		t.Fatalf("field_declaration NamedChildCount = %d, want 7\n%s", got, dumpCST(fd, lang))
	}
	for i := 0; i < 6; i++ {
		if got := fd.NamedChild(i).Type(lang); got != "field_identifier" {
			t.Fatalf("field_declaration NamedChild(%d).Type = %q, want field_identifier", i, got)
		}
	}
	if got := fd.NamedChild(6).Type(lang); got != "type_identifier" {
		t.Fatalf("field_declaration NamedChild(6).Type = %q, want type_identifier", got)
	}

	openEl := firstNodeOfType(root, lang, "jsx_opening_element")
	if openEl == nil {
		t.Fatalf("expected jsx_opening_element in CST")
	}
	attrCount := 0
	for i := 0; i < openEl.ChildCount(); i++ {
		if openEl.FieldNameForChild(i, lang) == "attributes" {
			attrCount++
		}
	}
	if attrCount != 8 {
		t.Fatalf("jsx_opening_element attributes field count = %d, want 8\n%s", attrCount, dumpCST(openEl, lang))
	}
}

// firstNodeOfType returns the first node of the given type in document order.
func firstNodeOfType(n *gotreesitter.Node, lang *gotreesitter.Language, typ string) *gotreesitter.Node {
	if n == nil {
		return nil
	}
	if n.Type(lang) == typ {
		return n
	}
	for i := 0; i < n.ChildCount(); i++ {
		if got := firstNodeOfType(n.Child(i), lang, typ); got != nil {
			return got
		}
	}
	return nil
}
