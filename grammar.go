//go:build !tinygo

package gosx

// GosxGrammar returns a grammar extending Go with native GSX component syntax.
// File extension: .gsx
//
// Supported syntax:
//
//	component Card(props: CardProps) { return <article>{props.Title}</article> }
//	                                      -> strict, typed component declaration
//	<div class="counter">...</div>       -> element tags
//	<Counter count={n} />                -> component tags (capitalized)
//	{expression}                         -> expression holes
//	{cond ? a : b}                       -> ternary conditional (text or attribute)
//	<>...</>                             -> fragments
//	<div>{cond && <span>yes</span>}</div> -> conditional via Go expressions
func GosxGrammar() *Grammar {
	return ExtendGrammar("gosx", GoGrammar(), func(g *Grammar) {
		// Use tree-sitter's binary repeat helper shape (aux -> seq(aux, aux) | inner)
		// for every parent rule whose Repeat/Repeat1 body contains an Alias or Field.
		// Under internal/ccore's C-faithful ts_subtree_compress, linear repeat helpers
		// (aux -> aux inner) rotate child[last] into child[0] and child into child[last],
		// which strips aliases/fields from rotated elements and aliases hidden repeat
		// nodes (e.g. Go struct fields `a, b, c, d, e, f float64` or elements with 6+
		// attributes/children).
		g.BinaryRepeatForParents = append(g.BinaryRepeatForParents,
			"field_declaration",
			"parameter_declaration",
			"type_parameter_declaration",
			"var_spec",
			"interpreted_string_literal",
			"jsx_element",
			"jsx_fragment",
			"jsx_opening_element",
			"jsx_raw_opening_element",
			"jsx_self_closing_element",
			"_jsx_child_element",
			"_jsx_child_fragment",
			"_jsx_child_self_closing_element",
			"_jsx_raw_style_opening_element",
		)
		g.ReuseRepeatAuxForParents = append(g.ReuseRepeatAuxForParents,
			"jsx_opening_element",
			"jsx_self_closing_element",
			"_jsx_child_self_closing_element",
		)

		// The generated CST keeps `jsx_*` node names for compatibility with the
		// existing lowering, formatting, and transpile pipeline. The language
		// surface, editor tooling, and public docs should still treat this as GSX.

		// ---------------------------------------------------------------
		// GSX element: <tag attr="val" attr={expr}>children</tag>
		// ---------------------------------------------------------------

		// Tag names: identifiers, custom elements, or dotted paths (pkg.Component)
		g.Define("jsx_identifier",
			Pat(`[a-zA-Z_][a-zA-Z0-9_]*`))

		g.Define("jsx_html_tag_name",
			Pat(`[a-z][a-zA-Z0-9_-]*`))

		g.Define("jsx_dotted_name",
			Seq(
				Field("object", Sym("jsx_identifier")),
				Str("."),
				Field("property", Sym("jsx_identifier")),
			))

		g.Define("jsx_tag_name",
			Choice(
				Sym("jsx_dotted_name"),
				Sym("jsx_html_tag_name"),
				Sym("jsx_identifier"),
			))

		// ---------------------------------------------------------------
		// Attributes
		// ---------------------------------------------------------------

		g.Externals = append(g.Externals, Sym("jsx_attribute_expression"))

		// String attribute value: "hello" or "f(\"x\")".
		//
		// A backslash escapes the next character, so an attribute value can
		// carry a double quote. Without the escape branch the lexer stops at
		// the first inner quote: `data-on-click="f(\"x\")"` then lexes as the
		// value `"f(\"`, a bare boolean attribute `x`, and a trailing run that
		// no rule accepts.
		//
		// Before gotreesitter v0.35.0 that split produced no error node, so
		// the wrong parse shipped in silence. The parser now reports it, which
		// is how this gap surfaced.
		//
		// The whole literal stays one token, so consumers keep reading the
		// value with Node.Text and trimming the quotes.
		g.Define("jsx_string_literal",
			Token(Seq(
				Str(`"`),
				Repeat(Choice(
					Pat(`[^"\\]+`),
					Pat(`\\.`),
				)),
				Str(`"`),
			)))

		// Expression container: {expr}
		//
		// The expression field is Optional so {/* comment */} and {// comment}
		// parse: a comment is an extra (see the "comments are extras" note in
		// parse_error.go), which can appear anywhere between the braces, but
		// extras alone cannot satisfy a required _expression symbol. Without
		// Optional here, a brace pair holding only a comment produced a
		// "missing identifier" ERROR node instead of a comment authors could
		// actually leave in GSX markup. transpile.go's emitExprContainer
		// already returns "" for a nil expression field (previously a
		// defensive branch that was unreachable, since the field used to be
		// required), so no transpile.go change was needed once parsing
		// accepts the empty body — emitChildrenAndSlots already drops a ""
		// child.
		g.Define("jsx_expression_container",
			Seq(
				Str("{"),
				Optional(Seq(
					Field("expression", Sym("_expression")),
					Optional(Sym("_automatic_semicolon")),
				)),
				Str("}"),
			))

		// Expression container inside <script>/<style> (aliased back to
		// jsx_expression_container). Keeping this rule distinct from the
		// ordinary _jsx_child container prevents FOLLOW from merging `jsx_text`
		// into `<script> {expr} </script>`, so trailing spaces before `</script>`
		// are skipped as whitespace extra rather than lexed as jsx_text.
		g.Define("_jsx_raw_expression_container",
			Seq(
				Str("{"),
				Optional(Seq(
					Field("expression", Sym("_expression")),
					Optional(Sym("_automatic_semicolon")),
				)),
				Str("}"),
			))

		g.Define("jsx_attr_name",
			Pat(`[a-zA-Z_][a-zA-Z0-9_:-]*`))

		// Attribute: name="value" or name={expr} or name (boolean)
		g.Define("jsx_attribute",
			Choice(
				Seq(
					Field("name", Sym("jsx_attr_name")),
					Str("="),
					Field("value", Sym("jsx_attribute_expression")),
				),
				Seq(
					Field("name", Sym("jsx_attr_name")),
					Str("="),
					Field("value", Sym("jsx_string_literal")),
				),
				Seq(
					Field("name", Sym("jsx_attr_name")),
				),
			))

		// Spread attribute: {...expr}
		g.Define("jsx_spread_attribute",
			Seq(
				Str("{"),
				Str("..."),
				Field("expression", Sym("_expression")),
				Str("}"),
			))

		// ---------------------------------------------------------------
		// Children
		// ---------------------------------------------------------------

		// Text content between tags. Produced by the external scanner so that
		// text can begin immediately after a closing tag (e.g. `<p>a<span>b</span>c</p>`)
		// without requiring intervening whitespace. The internal LR lexer cannot
		// resolve the boundary between a closing tag and adjacent text without
		// a whitespace separator; an external scanner has unconstrained
		// lookahead and can.
		g.Externals = append(g.Externals, Sym("jsx_text"))

		// Body of a raw-text element (<script> vs <style>). Produced by the
		// external scanner, which runs it to the matching closing tag without
		// interpreting `<` or `{`. Splitting script and style externals (with
		// style aliased back to `jsx_raw_text` in the CST) guarantees that
		// `</style>` inside a `<script>` string or `</script>` inside a
		// `<style>` comment never prematurely terminates the element.
		g.Externals = append(g.Externals, Sym("jsx_raw_text"))
		g.Externals = append(g.Externals, Sym("jsx_raw_style_text"))

		// Child can be: element, raw-text element, expression, text, or fragment.
		//
		// Elements, self-closing elements, and fragments inside `_jsx_child` use
		// dedicated child-context rules aliased to the exact same public CST
		// node types (`jsx_element`, `jsx_self_closing_element`, `jsx_fragment`,
		// `jsx_closing_element`). Keeping expression-context and child-context
		// rules structurally separate guarantees that FOLLOW sets never merge
		// Go's `_automatic_semicolon` with GSX's `jsx_text` in any LR state —
		// required for C-faithful lookahead semantics on gotreesitter v1+.
		g.Define("_jsx_child",
			Choice(
				Alias(Sym("_jsx_child_element"), "jsx_element", true),
				Sym("jsx_raw_text_element"),
				Alias(Sym("_jsx_child_self_closing_element"), "jsx_self_closing_element", true),
				Sym("jsx_expression_container"),
				Alias(Sym("_jsx_child_fragment"), "jsx_fragment", true),
				Sym("jsx_text"),
			))

		// ---------------------------------------------------------------
		// Elements
		// ---------------------------------------------------------------

		// Opening tag: <tag attrs...>
		g.Define("jsx_opening_element",
			Seq(
				Str("<"),
				Field("name", Sym("jsx_tag_name")),
				Repeat(Field("attributes", Choice(
					Sym("jsx_attribute"),
					Sym("jsx_spread_attribute"),
				))),
				Str(">"),
			))

		// Closing tag: </tag> (Go expression context)
		g.Define("jsx_closing_element",
			Seq(
				Str("<"),
				Str("/"),
				Field("name", Sym("jsx_tag_name")),
				Str(">"),
			))

		// Closing tag: </tag> (nested JSX child context, aliased to jsx_closing_element)
		g.Define("_jsx_child_closing_element",
			Seq(
				Str("<"),
				Str("/"),
				Field("name", Sym("jsx_tag_name")),
				Str(">"),
			))

		// Full element: <tag attrs>children</tag> (Go expression context)
		g.Define("jsx_element",
			Seq(
				Field("open", Sym("jsx_opening_element")),
				Repeat(Field("children", Sym("_jsx_child"))),
				Field("close", Sym("jsx_closing_element")),
			))

		// Full element: <tag attrs>children</tag> (nested JSX child context)
		g.Define("_jsx_child_element",
			Seq(
				Field("open", Sym("jsx_opening_element")),
				Repeat(Field("children", Sym("_jsx_child"))),
				Field("close", Alias(Sym("_jsx_child_closing_element"), "jsx_closing_element", true)),
			))

		// ---------------------------------------------------------------
		// Raw-text elements (<script>, <style>)
		// ---------------------------------------------------------------

		// `<` and the tag name are ONE token so the raw-text path is chosen by
		// the lexer, not the parser. Splitting `<script` and `<style` into
		// separate start tokens (aliased to `jsx_raw_text_start_tag`) lets the
		// scanner match only the corresponding closing tag for each element.
		g.Define("jsx_raw_text_start_tag",
			Token(Prec(1, Str("<script"))))

		g.Define("_jsx_raw_style_start_tag",
			Token(Prec(1, Str("<style"))))

		g.Define("jsx_raw_opening_element",
			Seq(
				Field("name", Sym("jsx_raw_text_start_tag")),
				Repeat(Field("attributes", Choice(
					Sym("jsx_attribute"),
					Sym("jsx_spread_attribute"),
				))),
				Str(">"),
			))

		g.Define("_jsx_raw_style_opening_element",
			Seq(
				Field("name", Alias(Sym("_jsx_raw_style_start_tag"), "jsx_raw_text_start_tag", true)),
				Repeat(Field("attributes", Choice(
					Sym("jsx_attribute"),
					Sym("jsx_spread_attribute"),
				))),
				Str(">"),
			))

		// <script>...</script> and <style>...</style> — body captured verbatim
		// by the scanner, each matching only its own closing tag.
		g.Define("jsx_raw_text_element",
			Choice(
				Seq(
					Field("open", Sym("jsx_raw_opening_element")),
					Choice(
						Field("children", Sym("jsx_raw_text")),
						Seq(
							Field("children", Alias(Sym("_jsx_raw_expression_container"), "jsx_expression_container", true)),
							Field("close", Alias(Sym("_jsx_child_closing_element"), "jsx_closing_element", true)),
						),
						Field("close", Alias(Sym("_jsx_child_closing_element"), "jsx_closing_element", true)),
					),
				),
				Seq(
					Field("open", Alias(Sym("_jsx_raw_style_opening_element"), "jsx_raw_opening_element", true)),
					Choice(
						Field("children", Alias(Sym("jsx_raw_style_text"), "jsx_raw_text", true)),
						Seq(
							Field("children", Alias(Sym("_jsx_raw_expression_container"), "jsx_expression_container", true)),
							Field("close", Alias(Sym("_jsx_child_closing_element"), "jsx_closing_element", true)),
						),
						Field("close", Alias(Sym("_jsx_child_closing_element"), "jsx_closing_element", true)),
					),
				),
			))

		// Self-closing element: <tag attrs /> (Go expression context)
		g.Define("jsx_self_closing_element",
			Seq(
				Str("<"),
				Field("name", Sym("jsx_tag_name")),
				Repeat(Field("attributes", Choice(
					Sym("jsx_attribute"),
					Sym("jsx_spread_attribute"),
				))),
				Str("/"),
				Str(">"),
			))

		// Self-closing element: <tag attrs /> (nested JSX child context)
		g.Define("_jsx_child_self_closing_element",
			Seq(
				Str("<"),
				Field("name", Sym("jsx_tag_name")),
				Repeat(Field("attributes", Choice(
					Sym("jsx_attribute"),
					Sym("jsx_spread_attribute"),
				))),
				Str("/"),
				Str(">"),
			))

		// Fragment: <>children</> (Go expression context)
		g.Define("jsx_fragment",
			Seq(
				Str("<"),
				Str(">"),
				Repeat(Field("children", Sym("_jsx_child"))),
				Str("<"),
				Str("/"),
				Str(">"),
			))

		// Fragment: <>children</> (nested JSX child context)
		g.Define("_jsx_child_fragment",
			Seq(
				Str("<"),
				Str(">"),
				Repeat(Field("children", Sym("_jsx_child"))),
				Str("<"),
				Str("/"),
				Str(">"),
			))

		// ---------------------------------------------------------------
		// Hook into Go grammar
		// ---------------------------------------------------------------

		// Island expression DSL allows JS-style `.map(...)` on slices/arrays
		// (see examples/expressions/expressions.gsx and ir/exprparse.go).
		// Go reserves `map` as a keyword, so explicitly accept it as a
		// selector field_identifier after `.`.
		AppendChoice(g, "_field_identifier", Alias(Str("map"), "field_identifier", true))

		// Strict components provide the TSX-like spelling while deliberately
		// reusing Go's type grammar and block grammar. The result type is implicit
		// (always gosx.Node); the legacy `func Name(props Props) Node` form remains
		// a first-class alternative in the same file.
		g.Define("gosx_component_parameter",
			Seq(
				Field("name", Sym("identifier")),
				Str(":"),
				Field("type", Sym("_type")),
			))
		g.Define("gosx_component_parameters",
			Seq(
				Str("("),
				Choice(Sym("gosx_component_parameter"), Blank()),
				Str(")"),
			))
		g.Define("gosx_component_declaration",
			PrecRight(1, Seq(
				Str("component"),
				Field("name", Sym("identifier")),
				Field("parameters", Sym("gosx_component_parameters")),
				Field("body", Sym("block")),
			)))
		AppendChoice(g, "_top_level_declaration", Sym("gosx_component_declaration"))

		// GSX tags are valid Go expressions
		AppendChoice(g, "_expression", Choice(
			PrecDynamic(5, Sym("jsx_element")),
			PrecDynamic(5, Sym("jsx_self_closing_element")),
			PrecDynamic(5, Sym("jsx_fragment")),
		))

		// Ternary conditional: `cond ? a : b`. Go has no ternary, but the island
		// expression DSL (ir/exprparse.go) does — and attribute `{...}` values
		// already accept it because they are raw-captured by the external
		// scanner. Adding it to _expression lets the same conditional appear in a
		// text-child `{...}` container (`<span>{c.Get() ? "a" : "b"}</span>`),
		// which previously errored as invalid Go. Lowering takes the node's raw
		// text, so the DSL parser evaluates it; no IR change is needed.
		// PrecRight(0) binds looser than `||` (binary level 1) and is
		// right-associative, matching C-family ternary.
		g.Define("gsx_ternary_expression",
			PrecRight(0, Seq(
				Field("condition", Sym("_expression")),
				Str("?"),
				Field("consequence", Sym("_expression")),
				Str(":"),
				Field("alternative", Sym("_expression")),
			)))
		AppendChoice(g, "_expression", Sym("gsx_ternary_expression"))
	})
}
