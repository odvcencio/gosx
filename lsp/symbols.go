package lsp

import (
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/ir"
)

const (
	symbolKindFunction = 12
)

// DocumentSymbol is an LSP documentSymbol result.
type DocumentSymbol struct {
	Name           string           `json:"name"`
	Detail         string           `json:"detail,omitempty"`
	Kind           int              `json:"kind"`
	Range          Range            `json:"range"`
	SelectionRange Range            `json:"selectionRange"`
	Children       []DocumentSymbol `json:"children,omitempty"`
}

// Hover is an LSP hover result.
type Hover struct {
	Contents markupContent `json:"contents"`
	Range    Range         `json:"range,omitempty"`
}

type markupContent struct {
	Kind  string `json:"kind"`
	Value string `json:"value"`
}

// Location is an LSP source location.
type Location struct {
	URI   string `json:"uri"`
	Range Range  `json:"range"`
}

type sourceIndex struct {
	source            string
	program           *ir.Program
	components        map[string]componentSymbol
	refs              []componentRef
	goSchemas         schemaLookup
	completionStructs map[string][]propField
}

type componentSymbol struct {
	name           string
	detail         string
	description    string
	fullRange      Range
	selectionRange Range
}

type componentRef struct {
	tag            string
	selectionRange Range
}

type schemaLookup func(packageName string) (ir.GoStructSchemas, error)

func indexSource(path string, source []byte) (sourceIndex, []Diagnostic) {
	return indexSourceWithSchemas(path, source, nil)
}

func indexSourceWithSchemas(path string, source []byte, lookup schemaLookup) (sourceIndex, []Diagnostic) {
	idx := sourceIndex{
		source:     string(source),
		components: make(map[string]componentSymbol),
		goSchemas:  lookup,
	}

	tree, lang, err := gosx.Parse(source)
	if tree != nil {
		defer tree.Release()
	}
	if err != nil {
		return idx, diagnosticsForError(string(source), err)
	}

	root := tree.RootNode()
	if root.HasError() {
		return idx, diagnosticsForError(string(source), gosx.DescribeParseError(root, source, lang))
	}

	prog, err := ir.LowerWithGoSchemas(root, source, lang, lookup)
	if err != nil {
		return idx, diagnosticsForError(string(source), err)
	}
	idx.program = prog
	idx.indexComponents()
	idx.indexComponentRefs()

	// ir.Validate and ir.ValidateWarnings are siblings (see the latter's doc
	// comment): the LSP is the one caller that always wants both, since an
	// author benefits from seeing a warning-severity finding (for example a
	// near-miss data-gosx-* attribute name, gosx#249) as they type just as
	// much as an error -- neither pass performs file I/O, so running both on
	// every keystroke keeps the same "no I/O in ir.Lower's synchronous path"
	// constraint the fast path already holds. A whole-project check that
	// does need I/O (the stylesheet, the action registry, the route tree)
	// is out of scope here; see AnalyzeProject for where those land instead.
	errs := ir.Validate(prog)
	warnings := ir.ValidateWarnings(prog)
	diags := make([]Diagnostic, 0, len(errs)+len(warnings))
	for _, diag := range errs {
		diags = append(diags, Diagnostic{
			Range:    rangeFromSpan(idx.source, diag.Span),
			Severity: severityFromIR(diag.Severity),
			Source:   diagnosticSource(path),
			Message:  diagnosticMessage(diag),
		})
	}
	for _, diag := range warnings {
		diags = append(diags, Diagnostic{
			Range:    rangeFromSpan(idx.source, diag.Span),
			Severity: severityFromIR(diag.Severity),
			Source:   diagnosticSource(path),
			Message:  diagnosticMessage(diag),
		})
	}

	return idx, diags
}

func (idx *sourceIndex) indexComponents() {
	if idx.program == nil {
		return
	}
	for _, comp := range idx.program.Components {
		fullRange := rangeFromSpan(idx.source, comp.Span)
		prefix := "func "
		if comp.Syntax == ir.ComponentSyntaxStrict {
			prefix = "component "
		}
		selectionRange := idx.nameRangeInSpan(comp.Span, comp.Name, prefix)
		sym := componentSymbol{
			name:           comp.Name,
			detail:         componentSignature(comp),
			description:    componentDescription(comp),
			fullRange:      fullRange,
			selectionRange: selectionRange,
		}
		idx.components[comp.Name] = sym
	}
}

func (idx *sourceIndex) indexComponentRefs() {
	if idx.program == nil {
		return
	}
	for _, node := range idx.program.Nodes {
		if node.Kind != ir.NodeComponent || node.Tag == "" {
			continue
		}
		idx.refs = append(idx.refs, componentRef{
			tag:            node.Tag,
			selectionRange: idx.nameRangeInSpan(node.Span, node.Tag, "<"),
		})
	}
}

// DocumentSymbols returns top-level GoSX component symbols for an editor.
func DocumentSymbols(path string, source []byte) []DocumentSymbol {
	idx, _ := indexSource(path, source)
	return idx.documentSymbols()
}

func (idx sourceIndex) documentSymbols() []DocumentSymbol {
	if idx.program == nil {
		return nil
	}
	out := make([]DocumentSymbol, 0, len(idx.program.Components))
	for _, comp := range idx.program.Components {
		sym, ok := idx.components[comp.Name]
		if !ok {
			continue
		}
		out = append(out, DocumentSymbol{
			Name:           sym.name,
			Detail:         sym.detail,
			Kind:           symbolKindFunction,
			Range:          sym.fullRange,
			SelectionRange: sym.selectionRange,
		})
	}
	return out
}

// HoverAt returns component hover information for a source position.
func HoverAt(path string, source []byte, pos Position) *Hover {
	idx, _ := indexSource(path, source)
	return idx.hoverAt(path, source, pos)
}

func (idx sourceIndex) hoverAt(path string, source []byte, pos Position) *Hover {
	if idx.program == nil {
		return oracleHoverAt(path, source, idx, pos)
	}
	for _, sym := range idx.components {
		if positionInRange(pos, sym.selectionRange) {
			return componentHover(sym)
		}
	}
	for _, ref := range idx.refs {
		if !positionInRange(pos, ref.selectionRange) {
			continue
		}
		sym, ok := idx.components[ref.tag]
		if !ok {
			break
		}
		hover := componentHover(sym)
		hover.Range = ref.selectionRange
		return hover
	}
	return oracleHoverAt(path, source, idx, pos)
}

// DefinitionAt resolves a local component reference or Go/typeoracle symbol to its definition.
func DefinitionAt(uri, path string, source []byte, pos Position) *Location {
	idx, _ := indexSource(path, source)
	return idx.definitionAt(uri, path, source, pos)
}

func (idx sourceIndex) definitionAt(uri, path string, source []byte, pos Position) *Location {
	if idx.program == nil {
		return oracleDefinitionAt(uri, path, source, idx, pos)
	}
	for _, ref := range idx.refs {
		if !positionInRange(pos, ref.selectionRange) {
			continue
		}
		sym, ok := idx.components[ref.tag]
		if !ok {
			break
		}
		return &Location{
			URI:   uri,
			Range: sym.selectionRange,
		}
	}
	return oracleDefinitionAt(uri, path, source, idx, pos)
}

func componentHover(sym componentSymbol) *Hover {
	value := "```go\n" + sym.detail + "\n```\n\n" + sym.description
	return &Hover{
		Contents: markupContent{
			Kind:  "markdown",
			Value: value,
		},
		Range: sym.selectionRange,
	}
}

func componentSignature(comp ir.Component) string {
	if comp.Syntax == ir.ComponentSyntaxStrict {
		if comp.PropsType == "" {
			return "component " + comp.Name + "()"
		}
		return "component " + comp.Name + "(props: " + comp.PropsType + ")"
	}
	if comp.PropsType == "" {
		return "func " + comp.Name + "() Node"
	}
	return "func " + comp.Name + "(props " + comp.PropsType + ") Node"
}

func componentDescription(comp ir.Component) string {
	switch {
	case comp.IsEngine && comp.EngineKind != "":
		return "GoSX engine component (" + comp.EngineKind + ")"
	case comp.IsEngine:
		return "GoSX engine component"
	case comp.IsIsland:
		return "GoSX island component"
	case comp.Syntax == ir.ComponentSyntaxStrict:
		return "Strict GoSX server component"
	default:
		return "GoSX component"
	}
}

func (idx sourceIndex) nameRangeInSpan(span ir.Span, name, prefix string) Range {
	fallback := rangeFromSpan(idx.source, span)
	if name == "" {
		return fallback
	}
	start, end := spanOffsets(idx.source, span)
	if start < 0 || end <= start || start >= len(idx.source) {
		return fallback
	}
	if end > len(idx.source) {
		end = len(idx.source)
	}
	window := idx.source[start:end]
	offset := -1
	if prefix != "" {
		offset = strings.Index(window, prefix+name)
		if offset >= 0 {
			offset += len(prefix)
		}
	}
	if offset < 0 {
		offset = strings.Index(window, name)
	}
	if offset < 0 {
		return fallback
	}
	absolute := start + offset
	return rangeForOffset(idx.source, absolute, len(name))
}

func spanOffsets(source string, span ir.Span) (int, int) {
	// IR span columns are byte columns, not UTF-16 units, so resolve them
	// as bytes directly instead of via positionOffset (which expects
	// UTF-16 Character values from editors).
	start := byteOffsetForColumn(source, span.StartLine, span.StartCol)
	end := byteOffsetForColumn(source, span.EndLine, span.EndCol)
	return start, end
}

func rangeForOffset(source string, offset, length int) Range {
	if length < 0 {
		length = 0
	}
	return Range{
		Start: positionForOffset(source, offset),
		End:   positionForOffset(source, offset+length),
	}
}

func positionInRange(pos Position, r Range) bool {
	if comparePosition(pos, r.Start) < 0 {
		return false
	}
	return comparePosition(pos, r.End) < 0
}

func comparePosition(a, b Position) int {
	if a.Line < b.Line {
		return -1
	}
	if a.Line > b.Line {
		return 1
	}
	if a.Character < b.Character {
		return -1
	}
	if a.Character > b.Character {
		return 1
	}
	return 0
}

func positionOffset(source string, pos Position) int {
	if pos.Line < 0 || (pos.Line == 0 && pos.Character <= 0) {
		return 0
	}
	line := 0
	lineStart := 0
	for line < pos.Line && lineStart < len(source) {
		nl := strings.IndexByte(source[lineStart:], '\n')
		if nl < 0 {
			return len(source)
		}
		lineStart += nl + 1
		line++
	}
	if line < pos.Line || pos.Character <= 0 {
		return lineStart
	}
	lineEnd := len(source)
	if nl := strings.IndexByte(source[lineStart:], '\n'); nl >= 0 {
		lineEnd = lineStart + nl
		if lineEnd > lineStart && source[lineEnd-1] == '\r' {
			lineEnd--
		}
	}
	units := 0
	i := lineStart
	for i < lineEnd && units < pos.Character {
		r, width := utf8.DecodeRuneInString(source[i:lineEnd])
		u := utf16.RuneLen(r)
		if u < 0 {
			u = 1
		}
		units += u
		i += width
	}
	return i
}

func positionForOffset(source string, offset int) Position {
	if offset < 0 {
		offset = 0
	}
	if offset > len(source) {
		offset = len(source)
	}
	line := 0
	lineStart := 0
	for i := 0; i < offset; i++ {
		if source[i] == '\n' {
			line++
			lineStart = i + 1
		}
	}
	units := 0
	contentEnd := offset
	if contentEnd > lineStart && contentEnd < len(source) && source[contentEnd-1] == '\r' && source[contentEnd] == '\n' {
		contentEnd--
	}
	for i := lineStart; i < contentEnd; {
		r, width := utf8.DecodeRuneInString(source[i:contentEnd])
		u := utf16.RuneLen(r)
		if u < 0 {
			u = 1
		}
		units += u
		i += width
	}
	return Position{
		Line:      line,
		Character: units,
	}
}
