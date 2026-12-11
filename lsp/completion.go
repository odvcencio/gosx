package lsp

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"unicode"

	"m31labs.dev/gosx/ir"
)

const (
	completionKindText     = 1
	completionKindMethod   = 2
	completionKindFunction = 3
	completionKindField    = 5
	completionKindClass    = 7
	completionKindProperty = 10
	completionKindKeyword  = 14
	completionKindStruct   = 22
)

// CompletionItem is an LSP completion item.
type CompletionItem struct {
	Label         string `json:"label"`
	Kind          int    `json:"kind,omitempty"`
	Detail        string `json:"detail,omitempty"`
	Documentation string `json:"documentation,omitempty"`
	InsertText    string `json:"insertText,omitempty"`
}

type propField struct {
	Name string
	Type string
}

type discoveredComponent struct {
	Name          string
	PropsName     string
	PropsType     string
	Detail        string
	Description   string
	Span          ir.Span
	InCurrentFile bool
}

var (
	strictCompHeaderPattern = regexp.MustCompile(`(?m)^component\s+([A-Z][A-Za-z0-9_]*)\s*\(([^)]*)\)`)
	legacyCompHeaderPattern = regexp.MustCompile(`(?m)^func\s+([A-Z][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*(?:\(\s*Node\s*\)|Node)`)
	structDeclStartPattern  = regexp.MustCompile(`(?m)\btype\s+([A-Za-z_][A-Za-z0-9_]*)\s+struct\s*\{`)
)

// CompleteAt computes context-aware LSP completions for a .gsx file at pos.
func CompleteAt(path string, source []byte, pos Position) []CompletionItem {
	return completeWithSchemas(path, source, pos, nil)
}

func completeWithSchemas(path string, source []byte, pos Position, schemas schemaLookup) []CompletionItem {
	text := string(source)
	offset := positionOffset(text, pos)
	if offset < 0 {
		offset = 0
	}
	if offset > len(text) {
		offset = len(text)
	}

	idx, _ := indexSourceWithSchemas(path, source, schemas)
	if ident, prefix, ok := detectExprDotContext(text, offset); ok && schemas != nil {
		comps, structs := collectWorkspaceSymbols("", text, idx)
		if items := completePropFields(ident, prefix, offset, text, comps, structs); len(items) > 0 {
			return items
		}
	}
	comps, structs := collectWorkspaceSymbols(path, text, idx)

	// 1. Typeoracle-powered dot completion (`props.`, `props.User.`, `count.`, `signal.`, etc.).
	if items, ok := oracleDotCompletions(path, source, offset, idx, comps, structs); ok {
		return items
	}
	if ident, prefix, ok := detectExprDotContext(text, offset); ok {
		return completePropFields(ident, prefix, offset, text, comps, structs)
	}

	// 2. Open tag name completion (`<Sc`, `<Card`, `<div`).
	if prefix, ok := detectTagNameContext(text, offset); ok {
		return completeTags(prefix, comps)
	}

	// 3. Attribute completion inside an open tag (`<Scene3D ...`, `<Card ...`, `<a data-gosx-`).
	if tagName, attrPrefix, ok := detectAttributeContext(text, offset); ok {
		return completeAttributes(tagName, attrPrefix, comps, structs)
	}

	// 4. Expression-hole identifier completion (signals, props, imports, package Go symbols).
	if items, ok := oracleHoleIdentifierCompletions(path, source, offset, idx); ok {
		return items
	}

	return []CompletionItem{}
}

func collectWorkspaceSymbols(path, currentText string, idx sourceIndex) (map[string]discoveredComponent, map[string][]propField) {
	comps := make(map[string]discoveredComponent)
	structs := make(map[string][]propField)

	addFromSource := func(src string, prog *ir.Program) {
		extractStructsInto(src, structs)
		if prog != nil {
			for _, c := range prog.Components {
				comps[c.Name] = discoveredComponent{
					Name:          c.Name,
					PropsName:     c.PropsName,
					PropsType:     c.PropsType,
					Detail:        componentSignature(c),
					Description:   componentDescription(c),
					Span:          c.Span,
					InCurrentFile: true,
				}
			}
			return
		}
		for _, c := range extractComponentsFallback(src) {
			if _, exists := comps[c.Name]; !exists {
				c.InCurrentFile = true
				comps[c.Name] = c
			}
		}
	}

	addFromSource(currentText, idx.program)
	if idx.goSchemas != nil {
		var packageName string
		if idx.program != nil {
			packageName = idx.program.Package
		} else if file, _ := parser.ParseFile(token.NewFileSet(), path, currentText, parser.PackageClauseOnly); file != nil && file.Name != nil {
			packageName = file.Name.Name
		}
		types, _ := idx.goSchemas(packageName)
		for name, fields := range types {
			if _, exists := structs[name]; exists {
				continue
			}
			projected := make([]propField, 0, len(fields))
			for field, fieldType := range fields {
				projected = append(projected, propField{Name: field, Type: fieldType})
			}
			sort.Slice(projected, func(i, j int) bool { return projected[i].Name < projected[j].Name })
			structs[name] = projected
		}
	}

	if path == "" {
		return comps, structs
	}
	dir := filepath.Dir(path)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return comps, structs
	}
	absCurrent, _ := filepath.Abs(filepath.Clean(path))
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		ext := strings.ToLower(filepath.Ext(name))
		if ext != ".gsx" && (ext != ".go" || idx.goSchemas != nil) {
			continue
		}
		full := filepath.Join(dir, name)
		absFull, _ := filepath.Abs(filepath.Clean(full))
		if absCurrent != "" && absFull == absCurrent {
			continue
		}
		data, err := os.ReadFile(full)
		if err != nil {
			continue
		}
		if ext == ".go" {
			extractStructsFromGoFile(string(data), structs)
			continue
		}
		sibIdx, _ := indexSourceWithSchemas(full, data, idx.goSchemas)
		for k, v := range structsFromMap(string(data)) {
			if _, exists := structs[k]; !exists {
				structs[k] = v
			}
		}
		if sibIdx.program != nil {
			for _, c := range sibIdx.program.Components {
				if _, exists := comps[c.Name]; !exists {
					comps[c.Name] = discoveredComponent{
						Name:        c.Name,
						PropsName:   c.PropsName,
						PropsType:   c.PropsType,
						Detail:      componentSignature(c),
						Description: componentDescription(c) + " (" + name + ")",
						Span:        c.Span,
					}
				}
			}
		} else {
			for _, c := range extractComponentsFallback(string(data)) {
				if _, exists := comps[c.Name]; !exists {
					c.Description += " (" + name + ")"
					comps[c.Name] = c
				}
			}
		}
	}

	return comps, structs
}

func extractComponentsFallback(src string) []discoveredComponent {
	var out []discoveredComponent
	for _, m := range strictCompHeaderPattern.FindAllStringSubmatchIndex(src, -1) {
		name := src[m[2]:m[3]]
		params := strings.TrimSpace(src[m[4]:m[5]])
		pName, pType := parseComponentParam(params, true)
		sig := "component " + name + "()"
		if pType != "" {
			sig = "component " + name + "(" + pName + ": " + pType + ")"
		}
		line := strings.Count(src[:m[0]], "\n") + 1
		out = append(out, discoveredComponent{
			Name:        name,
			PropsName:   pName,
			PropsType:   pType,
			Detail:      sig,
			Description: "Strict GoSX server component",
			Span:        ir.Span{StartLine: line, EndLine: line + 1000},
		})
	}
	for _, m := range legacyCompHeaderPattern.FindAllStringSubmatchIndex(src, -1) {
		name := src[m[2]:m[3]]
		params := strings.TrimSpace(src[m[4]:m[5]])
		pName, pType := parseComponentParam(params, false)
		sig := "func " + name + "() Node"
		if pType != "" {
			sig = "func " + name + "(" + pName + " " + pType + ") Node"
		}
		line := strings.Count(src[:m[0]], "\n") + 1
		out = append(out, discoveredComponent{
			Name:        name,
			PropsName:   pName,
			PropsType:   pType,
			Detail:      sig,
			Description: "GoSX component",
			Span:        ir.Span{StartLine: line, EndLine: line + 1000},
		})
	}
	return out
}

func parseComponentParam(raw string, strict bool) (string, string) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", ""
	}
	first := strings.Split(raw, ",")[0]
	if strict {
		if colon := strings.IndexByte(first, ':'); colon >= 0 {
			return strings.TrimSpace(first[:colon]), strings.TrimSpace(first[colon+1:])
		}
	}
	fields := strings.Fields(first)
	if len(fields) >= 2 {
		return fields[0], strings.Join(fields[1:], " ")
	}
	if len(fields) == 1 {
		return "props", fields[0]
	}
	return "", ""
}

func structsFromMap(src string) map[string][]propField {
	out := make(map[string][]propField)
	extractStructsInto(src, out)
	return out
}

func extractStructsInto(src string, out map[string][]propField) {
	matches := structDeclStartPattern.FindAllStringSubmatchIndex(src, -1)
	for _, m := range matches {
		name := src[m[2]:m[3]]
		openBrace := m[1] - 1
		end := matchingBraceOffset(src, openBrace)
		if end <= openBrace {
			continue
		}
		snippet := "package p\n" + src[m[0]:end+1]
		extractStructsFromGoFile(snippet, out)
		_ = name
	}
}

func extractStructsFromGoFile(src string, out map[string][]propField) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "", src, 0)
	if err != nil || file == nil {
		return
	}
	for _, decl := range file.Decls {
		gen, ok := decl.(*ast.GenDecl)
		if !ok || gen.Tok != token.TYPE {
			continue
		}
		for _, spec := range gen.Specs {
			ts, ok := spec.(*ast.TypeSpec)
			if !ok {
				continue
			}
			st, ok := ts.Type.(*ast.StructType)
			if !ok || st.Fields == nil {
				continue
			}
			var fields []propField
			for _, f := range st.Fields.List {
				typeStr := exprString(f.Type)
				for _, ident := range f.Names {
					if ident.IsExported() {
						fields = append(fields, propField{Name: ident.Name, Type: typeStr})
					}
				}
			}
			out[ts.Name.Name] = fields
		}
	}
}

func matchingBraceOffset(src string, open int) int {
	depth := 0
	inStr := byte(0)
	escaped := false
	for i := open; i < len(src); i++ {
		c := src[i]
		if inStr != 0 {
			if escaped {
				escaped = false
				continue
			}
			if c == '\\' && inStr != '`' {
				escaped = true
				continue
			}
			if c == inStr {
				inStr = 0
			}
			continue
		}
		switch c {
		case '"', '\'', '`':
			inStr = c
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				return i
			}
		}
	}
	return -1
}

func exprString(expr ast.Expr) string {
	switch t := expr.(type) {
	case *ast.Ident:
		return t.Name
	case *ast.StarExpr:
		return "*" + exprString(t.X)
	case *ast.ArrayType:
		if t.Len == nil {
			return "[]" + exprString(t.Elt)
		}
		return "[...]" + exprString(t.Elt)
	case *ast.SelectorExpr:
		return exprString(t.X) + "." + t.Sel.Name
	case *ast.MapType:
		return "map[" + exprString(t.Key) + "]" + exprString(t.Value)
	default:
		return "any"
	}
}

func detectExprDotContext(text string, offset int) (ident, prefix string, ok bool) {
	i := offset
	for i > 0 && isIdentChar(text[i-1]) {
		i--
	}
	prefix = text[i:offset]
	if i == 0 || text[i-1] != '.' {
		return "", "", false
	}
	dot := i - 1
	j := dot
	for j > 0 && isIdentChar(text[j-1]) {
		j--
	}
	ident = text[j:dot]
	if ident == "" {
		return "", "", false
	}
	// Ensure we are inside an expression hole `{...}` rather than an HTML string literal.
	braceDepth := 0
	inQuote := byte(0)
	for k := 0; k < j; k++ {
		c := text[k]
		if inQuote != 0 {
			if c == inQuote && (k == 0 || text[k-1] != '\\') {
				inQuote = 0
			}
			continue
		}
		switch c {
		case '"', '\'', '`':
			inQuote = c
		case '{':
			braceDepth++
		case '}':
			if braceDepth > 0 {
				braceDepth--
			}
		}
	}
	if inQuote != 0 || braceDepth == 0 {
		return "", "", false
	}
	return ident, prefix, true
}

func detectTagNameContext(text string, offset int) (string, bool) {
	i := offset
	for i > 0 && isTagChar(text[i-1]) {
		i--
	}
	if i == 0 || text[i-1] != '<' {
		return "", false
	}
	// Avoid closing tags `</` or comparisons like `a < b`.
	if i < len(text) && text[i] == '/' {
		return "", false
	}
	return text[i:offset], true
}

func detectAttributeContext(text string, offset int) (tagName, prefix string, ok bool) {
	i := offset
	for i > 0 && isAttrChar(text[i-1]) {
		i--
	}
	prefix = text[i:offset]
	// Must have whitespace before attribute prefix (or right after tag name).
	if i == 0 {
		return "", "", false
	}
	if text[i-1] == '=' || text[i-1] == '"' || text[i-1] == '\'' {
		return "", "", false
	}
	if !unicode.IsSpace(rune(text[i-1])) {
		return "", "", false
	}

	// Walk back to the enclosing `<TagName` not closed by `>` (respecting quotes and `{}`).
	braceDepth := 0
	inQuote := byte(0)
	for pos := i - 1; pos >= 0; pos-- {
		c := text[pos]
		if inQuote != 0 {
			if c == inQuote && (pos == 0 || text[pos-1] != '\\') {
				inQuote = 0
			}
			continue
		}
		if c == '"' || c == '\'' {
			inQuote = c
			continue
		}
		if c == '}' {
			braceDepth++
			continue
		}
		if c == '{' {
			if braceDepth > 0 {
				braceDepth--
				continue
			}
			// Inside an open `{...}` attribute expression, not attribute name position.
			return "", "", false
		}
		if braceDepth > 0 {
			continue
		}
		if c == '>' {
			return "", "", false
		}
		if c == '<' {
			// Found `<`; extract tag name immediately following `<`.
			start := pos + 1
			if start >= len(text) || text[start] == '/' || text[start] == '!' {
				return "", "", false
			}
			end := start
			for end < i && isTagChar(text[end]) {
				end++
			}
			tag := text[start:end]
			if tag == "" || end >= i || !unicode.IsSpace(rune(text[end])) {
				return "", "", false
			}
			return tag, prefix, true
		}
	}
	return "", "", false
}

func completePropFields(ident, prefix string, offset int, text string, comps map[string]discoveredComponent, structs map[string][]propField) []CompletionItem {
	cursorLine := strings.Count(text[:offset], "\n") + 1
	var matched *discoveredComponent
	bestStart := -1
	for _, c := range comps {
		comp := c
		if !comp.InCurrentFile {
			continue
		}
		if comp.Span.StartLine > 0 && comp.Span.StartLine <= cursorLine && (comp.Span.EndLine == 0 || cursorLine <= comp.Span.EndLine) {
			if comp.Span.StartLine > bestStart {
				bestStart = comp.Span.StartLine
				matched = &comp
			}
		}
	}
	if matched == nil || matched.PropsType == "" {
		return []CompletionItem{}
	}
	propVar := matched.PropsName
	if propVar == "" {
		propVar = "props"
	}
	if ident != propVar && ident != "props" {
		return []CompletionItem{}
	}
	typeName := strings.TrimPrefix(strings.TrimSpace(matched.PropsType), "*")
	fields := structs[typeName]
	var items []CompletionItem
	for _, f := range fields {
		if !matchesPrefix(f.Name, prefix) {
			continue
		}
		items = append(items, CompletionItem{
			Label:         f.Name,
			Kind:          completionKindField,
			Detail:        f.Type,
			Documentation: typeName + "." + f.Name,
		})
	}
	return items
}

func completeTags(prefix string, comps map[string]discoveredComponent) []CompletionItem {
	seen := make(map[string]struct{})
	var items []CompletionItem
	add := func(label string, kind int, detail, doc string) {
		if !matchesPrefix(label, prefix) {
			return
		}
		if _, dup := seen[label]; dup {
			return
		}
		seen[label] = struct{}{}
		items = append(items, CompletionItem{
			Label:         label,
			Kind:          kind,
			Detail:        detail,
			Documentation: doc,
		})
	}

	// Same-file and same-package components first.
	compNames := make([]string, 0, len(comps))
	for name := range comps {
		compNames = append(compNames, name)
	}
	sort.Strings(compNames)
	for _, name := range compNames {
		c := comps[name]
		add(c.Name, completionKindFunction, c.Detail, c.Description)
	}

	// Scene3D tags.
	for _, tag := range scene3DTags {
		add(tag.Name, completionKindStruct, "GoSX Scene3D tag", tag.Doc)
	}

	// GoSX builtin tags.
	for _, tag := range gosxBuiltinTags {
		add(tag.Name, completionKindClass, "GoSX built-in tag", tag.Doc)
	}

	// Standard HTML tags.
	for _, tag := range htmlTags {
		add(tag, completionKindKeyword, "HTML element", "")
	}

	return items
}

func completeAttributes(tagName, prefix string, comps map[string]discoveredComponent, structs map[string][]propField) []CompletionItem {
	seen := make(map[string]struct{})
	var items []CompletionItem
	add := func(label string, kind int, detail, doc string) {
		if !matchesPrefix(label, prefix) {
			return
		}
		if _, dup := seen[label]; dup {
			return
		}
		seen[label] = struct{}{}
		items = append(items, CompletionItem{
			Label:         label,
			Kind:          kind,
			Detail:        detail,
			Documentation: doc,
		})
	}

	// 1. Component props if tagName is a discovered component.
	if comp, ok := comps[tagName]; ok && comp.PropsType != "" {
		typeName := strings.TrimPrefix(strings.TrimSpace(comp.PropsType), "*")
		for _, f := range structs[typeName] {
			add(f.Name, completionKindField, f.Type, "Prop on "+comp.Name+" ("+typeName+")")
		}
	}

	// 2. Scene3D tag attributes.
	if attrs, ok := scene3DTagAttrs[tagName]; ok {
		for _, a := range attrs {
			add(a.Name, completionKindProperty, a.Detail, a.Doc)
		}
	}

	// 3. Tag-specific HTML / GoSX builtin attributes.
	if attrs, ok := tagSpecificAttrs[tagName]; ok {
		for _, a := range attrs {
			add(a.Name, completionKindProperty, a.Detail, a.Doc)
		}
	}

	// 4. Global HTML & GoSX event attributes.
	for _, a := range commonHTMLAttrs {
		add(a.Name, completionKindProperty, a.Detail, a.Doc)
	}

	// 5. Declarative data-gosx-* attributes.
	for _, a := range dataGosxAttrs {
		add(a.Name, completionKindProperty, a.Detail, a.Doc)
	}

	return items
}

func matchesPrefix(label, prefix string) bool {
	if prefix == "" {
		return true
	}
	return strings.HasPrefix(strings.ToLower(label), strings.ToLower(prefix))
}

func isIdentChar(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_'
}

func isTagChar(c byte) bool {
	return isIdentChar(c) || c == '-' || c == '.'
}

func isAttrChar(c byte) bool {
	return isIdentChar(c) || c == '-' || c == ':'
}

type attrDoc struct {
	Name   string
	Detail string
	Doc    string
}

var scene3DTags = []attrDoc{
	{Name: "Scene3D", Doc: "Interactive WebGPU/WebGL2 3D viewport powered by GoSX Scene3D"},
	{Name: "Mesh", Doc: "3D mesh node with geometry, PBR/Selena material, and transform"},
	{Name: "Light", Doc: "3D light source (directional, point, spot, hemisphere)"},
	{Name: "Camera", Doc: "Perspective or orthographic 3D camera"},
	{Name: "Model", Doc: "Loaded glTF/GLB 3D model node"},
	{Name: "Environment", Doc: "Scene lighting, IBL, sky, ocean, terrain, fog, and tone mapping"},
	{Name: "PostEffects", Doc: "Post-processing chain (bloom, vignette, DoF, ACES, CustomPost)"},
	{Name: "ComputeGraph", Doc: "Elio GPU compute pass graph attached to Scene3D"},
}

var gosxBuiltinTags = []attrDoc{
	{Name: "Slot", Doc: "Layout content placeholder"},
	{Name: "Form", Doc: "GoSX action form with CSRF and redirect-safe state"},
	{Name: "Image", Doc: "Optimized responsive image asset"},
	{Name: "TextBlock", Doc: "Rich formatted text block"},
	{Name: "Stylesheet", Doc: "Scoped stylesheet link"},
	{Name: "Surface", Doc: "Client interactive Go-WASM / custom runtime surface"},
	{Name: "Worker", Doc: "Background Web Worker surface"},
	{Name: "Link", Doc: "GoSX client-navigated link"},
}

var htmlTags = []string{
	"a", "article", "aside", "body", "br", "button", "canvas", "code",
	"details", "dialog", "div", "em", "footer", "form", "h1", "h2", "h3",
	"h4", "h5", "h6", "head", "header", "hr", "html", "img", "input",
	"label", "li", "link", "main", "meta", "nav", "ol", "option", "output",
	"p", "pre", "script", "section", "select", "span", "strong", "style",
	"summary", "svg", "table", "tbody", "td", "textarea", "th", "thead",
	"title", "tr", "ul",
}

var scene3DTagAttrs = map[string][]attrDoc{
	"Scene3D": {
		{Name: "id", Detail: "string", Doc: "Scene mount DOM ID"},
		{Name: "class", Detail: "string", Doc: "CSS class on the mount container"},
		{Name: "width", Detail: "int", Doc: "Canvas CSS width"},
		{Name: "height", Detail: "int", Doc: "Canvas CSS height"},
		{Name: "background", Detail: "string", Doc: "Clear color hex string"},
		{Name: "controls", Detail: "string", Doc: `Camera controls mode ("orbit" | "first-person" | "fly")`},
		{Name: "autoRotate", Detail: "bool", Doc: "Auto-rotate orbit camera"},
		{Name: "responsive", Detail: "bool", Doc: "Resize canvas with container"},
		{Name: "fillHeight", Detail: "bool", Doc: "Fill parent container height"},
		{Name: "preferWebGPU", Detail: "bool", Doc: "Prefer WebGPU backend when available"},
		{Name: "preferWebGL", Detail: "bool", Doc: "Prefer WebGL2 backend"},
		{Name: "forceWebGL", Detail: "bool", Doc: "Force WebGL2 backend"},
		{Name: "stats", Detail: "bool", Doc: "Show frame stats overlay"},
		{Name: "inspector", Detail: "bool", Doc: "Show Scene3D inspector overlay"},
		{Name: "maxFrameRate", Detail: "float64", Doc: "Maximum render FPS"},
		{Name: "maxDevicePixelRatio", Detail: "float64", Doc: "Cap backing DPR"},
		{Name: "maxPixels", Detail: "int", Doc: "Cap total backing pixels"},
		{Name: "adaptiveQuality", Detail: "bool", Doc: "Enable adaptive quality governor"},
		{Name: "framePacing", Detail: "string", Doc: `Frame pacing policy ("vsync-divisor")`},
		{Name: "cameraInputSignal", Detail: "string", Doc: "Signal feeding camera state"},
		{Name: "cameraOutputSignal", Detail: "string", Doc: "Signal receiving camera updates"},
		{Name: "selectionInputSignal", Detail: "string", Doc: "Signal syncing selected object ID"},
		{Name: "metricsSignal", Detail: "string", Doc: "Signal receiving frame timing metrics"},
		{Name: "textureDeliveryProfile", Detail: "string", Doc: `Texture variant ceiling ("auto" | "low" | "standard" | "high")`},
		{Name: "renderBeforeModels", Detail: "bool", Doc: "Draw first frame before GLB hydration finishes"},
		{Name: "environment", Detail: "scene.Environment", Doc: "Scene environment configuration"},
		{Name: "postFX", Detail: "scene.PostFX", Doc: "Post-processing pipeline configuration"},
		{Name: "shadows", Detail: "scene.Shadows", Doc: "Shadow map settings"},
		{Name: "physics", Detail: "scene.PhysicsWorld", Doc: "Physics world settings"},
		{Name: "graph", Detail: "scene.Graph", Doc: "Declarative Scene3D node graph"},
		{Name: "computeGraphs", Detail: "[]scene.ComputeGraph", Doc: "Elio compute graphs"},
	},
	"Mesh": {
		{Name: "id", Detail: "string", Doc: "Unique mesh node ID"},
		{Name: "geometry", Detail: "string", Doc: `Primitive kind ("box" | "sphere" | "plane" | "cylinder" | "torus" | ...)`},
		{Name: "material", Detail: "string", Doc: "Named material reference"},
		{Name: "materialKind", Detail: "string", Doc: `Material model ("standard" | "physical" | "unlit")`},
		{Name: "color", Detail: "string", Doc: "Base albedo color"},
		{Name: "texture", Detail: "string", Doc: "Albedo texture URL"},
		{Name: "roughness", Detail: "float64", Doc: "PBR roughness [0..1]"},
		{Name: "metalness", Detail: "float64", Doc: "PBR metalness [0..1]"},
		{Name: "opacity", Detail: "float64", Doc: "Surface opacity [0..1]"},
		{Name: "emissive", Detail: "float64", Doc: "Emissive intensity"},
		{Name: "emissiveColor", Detail: "string", Doc: "Emissive RGB color"},
		{Name: "normalMap", Detail: "string", Doc: "Normal map texture URL"},
		{Name: "roughnessMap", Detail: "string", Doc: "Roughness map URL"},
		{Name: "metalnessMap", Detail: "string", Doc: "Metalness map URL"},
		{Name: "occlusionMap", Detail: "string", Doc: "Ambient occlusion map URL"},
		{Name: "wireframe", Detail: "bool", Doc: "Render mesh in wireframe"},
		{Name: "unlit", Detail: "bool", Doc: "Skip lighting calculations"},
		{Name: "castShadow", Detail: "bool", Doc: "Cast shadows onto shadow maps"},
		{Name: "receiveShadow", Detail: "bool", Doc: "Receive shadows"},
		{Name: "visible", Detail: "bool", Doc: "Mesh visibility"},
		{Name: "pickable", Detail: "bool", Doc: "Enable pointer picking"},
		{Name: "x", Detail: "float64", Doc: "World X position"},
		{Name: "y", Detail: "float64", Doc: "World Y position"},
		{Name: "z", Detail: "float64", Doc: "World Z position"},
		{Name: "rotationX", Detail: "float64", Doc: "Euler X rotation (radians)"},
		{Name: "rotationY", Detail: "float64", Doc: "Euler Y rotation (radians)"},
		{Name: "rotationZ", Detail: "float64", Doc: "Euler Z rotation (radians)"},
		{Name: "scaleX", Detail: "float64", Doc: "Scale X"},
		{Name: "scaleY", Detail: "float64", Doc: "Scale Y"},
		{Name: "scaleZ", Detail: "float64", Doc: "Scale Z"},
		{Name: "spinX", Detail: "float64", Doc: "Continuous X angular velocity"},
		{Name: "spinY", Detail: "float64", Doc: "Continuous Y angular velocity"},
		{Name: "spinZ", Detail: "float64", Doc: "Continuous Z angular velocity"},
		{Name: "shaderBackend", Detail: "string", Doc: `Custom shader backend ("selena")`},
		{Name: "customUniforms", Detail: "map[string]any", Doc: "Selena material uniform values"},
		{Name: "shaderLayout", Detail: "map[string]any", Doc: "Selena compiled shader layout"},
	},
	"Light": {
		{Name: "id", Detail: "string", Doc: "Unique light ID"},
		{Name: "kind", Detail: "string", Doc: `Light kind ("directional" | "point" | "spot" | "hemisphere")`},
		{Name: "color", Detail: "string", Doc: "Light color"},
		{Name: "intensity", Detail: "float64", Doc: "Light intensity"},
		{Name: "x", Detail: "float64", Doc: "Light X position"},
		{Name: "y", Detail: "float64", Doc: "Light Y position"},
		{Name: "z", Detail: "float64", Doc: "Light Z position"},
		{Name: "targetX", Detail: "float64", Doc: "Target X position"},
		{Name: "targetY", Detail: "float64", Doc: "Target Y position"},
		{Name: "targetZ", Detail: "float64", Doc: "Target Z position"},
		{Name: "distance", Detail: "float64", Doc: "Maximum attenuation range"},
		{Name: "decay", Detail: "float64", Doc: "Attenuation exponent"},
		{Name: "angle", Detail: "float64", Doc: "Spot cone half-angle (radians)"},
		{Name: "penumbra", Detail: "float64", Doc: "Spot penumbra softness [0..1]"},
		{Name: "castShadow", Detail: "bool", Doc: "Enable shadow map for this light"},
		{Name: "shadowSize", Detail: "int", Doc: "Shadow map resolution"},
		{Name: "shadowBias", Detail: "float64", Doc: "Shadow depth bias"},
	},
	"Camera": {
		{Name: "kind", Detail: "string", Doc: `"perspective" | "orthographic"`},
		{Name: "x", Detail: "float64", Doc: "Camera X position"},
		{Name: "y", Detail: "float64", Doc: "Camera Y position"},
		{Name: "z", Detail: "float64", Doc: "Camera Z position"},
		{Name: "rotationX", Detail: "float64", Doc: "Pitch (radians)"},
		{Name: "rotationY", Detail: "float64", Doc: "Yaw (radians)"},
		{Name: "rotationZ", Detail: "float64", Doc: "Roll (radians)"},
		{Name: "fov", Detail: "float64", Doc: "Vertical field of view (degrees)"},
		{Name: "portraitFOV", Detail: "float64", Doc: "FOV override on portrait viewports"},
		{Name: "near", Detail: "float64", Doc: "Near clip plane"},
		{Name: "far", Detail: "float64", Doc: "Far clip plane"},
		{Name: "zoom", Detail: "float64", Doc: "Orthographic zoom"},
		{Name: "transitionMS", Detail: "float64", Doc: "Ease transition duration (ms)"},
		{Name: "orbit", Detail: "scene.Orbit", Doc: "Orbit target and distance limits"},
	},
	"Model": {
		{Name: "id", Detail: "string", Doc: "Unique model ID"},
		{Name: "src", Detail: "string", Doc: "glTF/GLB asset URL"},
		{Name: "previewSrc", Detail: "string", Doc: "Progressive preview GLB URL"},
		{Name: "fullSrc", Detail: "string", Doc: "Progressive full-res GLB URL"},
		{Name: "progressive", Detail: "bool", Doc: "Enable progressive model upgrade"},
		{Name: "material", Detail: "string", Doc: "Named material override"},
		{Name: "x", Detail: "float64", Doc: "World X position"},
		{Name: "y", Detail: "float64", Doc: "World Y position"},
		{Name: "z", Detail: "float64", Doc: "World Z position"},
		{Name: "rotationX", Detail: "float64", Doc: "Euler X rotation (radians)"},
		{Name: "rotationY", Detail: "float64", Doc: "Euler Y rotation (radians)"},
		{Name: "rotationZ", Detail: "float64", Doc: "Euler Z rotation (radians)"},
		{Name: "scale", Detail: "float64", Doc: "Uniform scale"},
		{Name: "scaleX", Detail: "float64", Doc: "Scale X"},
		{Name: "scaleY", Detail: "float64", Doc: "Scale Y"},
		{Name: "scaleZ", Detail: "float64", Doc: "Scale Z"},
		{Name: "animation", Detail: "string", Doc: "Initial animation clip name"},
		{Name: "loop", Detail: "bool", Doc: "Loop active animation"},
		{Name: "visible", Detail: "bool", Doc: "Model visibility"},
		{Name: "castShadow", Detail: "bool", Doc: "Cast shadows"},
		{Name: "receiveShadow", Detail: "bool", Doc: "Receive shadows"},
		{Name: "pickable", Detail: "bool", Doc: "Enable pointer picking"},
		{Name: "fit", Detail: "string", Doc: "Auto-fit mode"},
	},
	"Environment": {
		{Name: "ambientColor", Detail: "string", Doc: "Ambient light color"},
		{Name: "ambientIntensity", Detail: "float64", Doc: "Ambient light intensity"},
		{Name: "skyColor", Detail: "string", Doc: "Hemisphere sky color"},
		{Name: "skyIntensity", Detail: "float64", Doc: "Hemisphere sky intensity"},
		{Name: "groundColor", Detail: "string", Doc: "Hemisphere ground color"},
		{Name: "groundIntensity", Detail: "float64", Doc: "Hemisphere ground intensity"},
		{Name: "environmentMap", Detail: "string", Doc: "HDR/KTX2 environment map URL"},
		{Name: "envIntensity", Detail: "float64", Doc: "IBL intensity"},
		{Name: "envRotation", Detail: "float64", Doc: "IBL azimuth rotation (radians)"},
		{Name: "exposure", Detail: "float64", Doc: "Tone-mapper exposure"},
		{Name: "toneMapping", Detail: "string", Doc: `"aces" | "agx" | "gt" | "reinhard" | "filmic" | "linear"`},
		{Name: "lightModel", Detail: "string", Doc: `"physical" | ""`},
		{Name: "fogColor", Detail: "string", Doc: "Exponential fog color"},
		{Name: "fogDensity", Detail: "float64", Doc: "Exponential fog density"},
		{Name: "clusteredLighting", Detail: "bool", Doc: "Enable WebGPU clustered lighting"},
	},
	"PostEffects": {
		{Name: "bloom", Detail: "scene.Bloom", Doc: "Bloom pass"},
		{Name: "vignette", Detail: "scene.Vignette", Doc: "Vignette pass"},
		{Name: "aces", Detail: "bool", Doc: "ACES filmic tone mapping"},
		{Name: "toneMapping", Detail: "scene.ToneMapping", Doc: "Tone mapping configuration"},
		{Name: "exposure", Detail: "float64", Doc: "Tone mapping exposure"},
		{Name: "dof", Detail: "scene.DepthOfField", Doc: "Depth of field pass"},
		{Name: "focusDistance", Detail: "float64", Doc: "DoF focus distance"},
		{Name: "aperture", Detail: "float64", Doc: "DoF aperture"},
		{Name: "maxBlur", Detail: "float64", Doc: "DoF max blur"},
		{Name: "threshold", Detail: "float64", Doc: "Bloom luminance threshold"},
		{Name: "intensity", Detail: "float64", Doc: "Effect intensity"},
		{Name: "radius", Detail: "float64", Doc: "Bloom radius"},
		{Name: "saturation", Detail: "float64", Doc: "Color grade saturation"},
		{Name: "contrast", Detail: "float64", Doc: "Color grade contrast"},
	},
	"ComputeGraph": {
		{Name: "id", Detail: "string", Doc: "Unique compute graph ID"},
		{Name: "artifact", Detail: "string", Doc: "Compiled .elio.json artifact"},
		{Name: "module", Detail: "string", Doc: "Elio graph module"},
		{Name: "src", Detail: "string", Doc: "Source .elio path"},
		{Name: "inputs", Detail: "map[string]any", Doc: "Graph input bindings"},
		{Name: "outputs", Detail: "map[string]any", Doc: "Graph output bindings"},
		{Name: "enabled", Detail: "bool", Doc: "Enable graph execution"},
	},
}

var tagSpecificAttrs = map[string][]attrDoc{
	"a": {
		{Name: "href", Detail: "string", Doc: "Link target URL"},
		{Name: "target", Detail: "string", Doc: "Browsing context"},
		{Name: "rel", Detail: "string", Doc: "Link relationship"},
	},
	"form": {
		{Name: "method", Detail: "string", Doc: "HTTP method (get/post)"},
		{Name: "action", Detail: "string", Doc: "Form submission URL"},
		{Name: "enctype", Detail: "string", Doc: "Encoding type"},
	},
	"input": {
		{Name: "type", Detail: "string", Doc: "Input control type"},
		{Name: "name", Detail: "string", Doc: "Form field name"},
		{Name: "value", Detail: "string", Doc: "Input value"},
		{Name: "placeholder", Detail: "string", Doc: "Placeholder hint"},
		{Name: "disabled", Detail: "bool", Doc: "Disable input"},
		{Name: "required", Detail: "bool", Doc: "Mark field required"},
		{Name: "min", Detail: "string", Doc: "Minimum value"},
		{Name: "max", Detail: "string", Doc: "Maximum value"},
		{Name: "step", Detail: "string", Doc: "Step increment"},
		{Name: "checked", Detail: "bool", Doc: "Checked state"},
	},
	"button": {
		{Name: "type", Detail: "string", Doc: `"button" | "submit" | "reset"`},
		{Name: "disabled", Detail: "bool", Doc: "Disable button"},
		{Name: "name", Detail: "string", Doc: "Button name"},
		{Name: "value", Detail: "string", Doc: "Button value"},
	},
	"img": {
		{Name: "src", Detail: "string", Doc: "Image URL"},
		{Name: "alt", Detail: "string", Doc: "Alternative text"},
		{Name: "width", Detail: "string", Doc: "Intrinsic width"},
		{Name: "height", Detail: "string", Doc: "Intrinsic height"},
		{Name: "loading", Detail: "string", Doc: `"lazy" | "eager"`},
		{Name: "decoding", Detail: "string", Doc: `"async" | "sync" | "auto"`},
		{Name: "fetchpriority", Detail: "string", Doc: `"high" | "low" | "auto"`},
	},
	"Image": {
		{Name: "src", Detail: "string", Doc: "Image source asset path"},
		{Name: "alt", Detail: "string", Doc: "Alternative text"},
		{Name: "width", Detail: "int", Doc: "Intrinsic width"},
		{Name: "height", Detail: "int", Doc: "Intrinsic height"},
		{Name: "sizes", Detail: "string", Doc: "Responsive sizes"},
		{Name: "priority", Detail: "bool", Doc: "Prioritize loading"},
	},
	"Surface": {
		{Name: "name", Detail: "string", Doc: "Engine surface name"},
		{Name: "runtime", Detail: "string", Doc: `"go-wasm" | "js"`},
		{Name: "wasmPath", Detail: "string", Doc: "Go-WASM module URL"},
		{Name: "props", Detail: "any", Doc: "Initial engine props"},
	},
}

var commonHTMLAttrs = []attrDoc{
	{Name: "class", Detail: "string", Doc: "CSS class list"},
	{Name: "id", Detail: "string", Doc: "Unique element ID"},
	{Name: "style", Detail: "string", Doc: "Inline CSS style"},
	{Name: "role", Detail: "string", Doc: "ARIA role"},
	{Name: "tabindex", Detail: "string", Doc: "Tab focus order"},
	{Name: "hidden", Detail: "bool", Doc: "Hide element"},
	{Name: "title", Detail: "string", Doc: "Advisory title"},
	{Name: "aria-label", Detail: "string", Doc: "Accessible label"},
	{Name: "aria-hidden", Detail: "string", Doc: "Hide from accessibility tree"},
	{Name: "onClick", Detail: "func()", Doc: "Click event handler"},
	{Name: "onChange", Detail: "func()", Doc: "Change event handler"},
	{Name: "onInput", Detail: "func()", Doc: "Input event handler"},
	{Name: "onSubmit", Detail: "func()", Doc: "Submit event handler"},
}

var dataGosxAttrs = []attrDoc{
	{Name: "data-gosx-link", Detail: "bool", Doc: "Enable GoSX client-side navigation on this link"},
	{Name: "data-gosx-link-current-policy", Detail: "string", Doc: `Active link policy ("auto" | "page" | "ancestor" | "none")`},
	{Name: "data-gosx-prefetch", Detail: "string", Doc: `Prefetch policy ("intent" | "render" | "none")`},
	{Name: "data-gosx-region", Detail: "string", Doc: "Named live-swappable region"},
	{Name: "data-gosx-region-url", Detail: "string", Doc: "Same-origin URL for region polling/refresh"},
	{Name: "data-gosx-region-interval", Detail: "string", Doc: `Region polling interval (e.g. "5s", "1m")`},
	{Name: "data-gosx-region-mode", Detail: "string", Doc: `Region growth mode ("replace" | "append" | "prepend")`},
	{Name: "data-gosx-revalidate-src", Detail: "string", Doc: "Same-origin URL for revalidation"},
	{Name: "data-gosx-revalidate-interval", Detail: "string", Doc: `Revalidation interval (e.g. "10s")`},
	{Name: "data-gosx-heartbeat-interval", Detail: "string", Doc: "Foreground heartbeat interval"},
	{Name: "data-gosx-heartbeat-hidden-interval", Detail: "string", Doc: "Background tab heartbeat interval"},
	{Name: "data-gosx-countdown", Detail: "string", Doc: "RFC3339 target timestamp for countdown"},
	{Name: "data-gosx-countdown-format", Detail: "string", Doc: "Countdown display format"},
	{Name: "data-gosx-countdown-segment", Detail: "string", Doc: "Countdown segment selector"},
	{Name: "data-gosx-countdown-warn", Detail: "string", Doc: `Countdown warning threshold ("30s:class")`},
	{Name: "data-gosx-countdown-cue", Detail: "string", Doc: `Countdown cue threshold ("10s:cueName")`},
	{Name: "data-gosx-countdown-then", Detail: "string", Doc: "Post-countdown target action"},
	{Name: "data-gosx-watch", Detail: "string", Doc: `Watch attribute condition ("attr=val")`},
	{Name: "data-gosx-watch-effect", Detail: "string", Doc: "Effect triggered by watch condition"},
	{Name: "data-gosx-live-src", Detail: "string", Doc: "Same-origin live JSON/SSE source URL"},
	{Name: "data-gosx-live-interval", Detail: "string", Doc: `Live polling interval (e.g. "4s")`},
	{Name: "data-gosx-live-bind", Detail: "string", Doc: "Live JSON payload key bound to text"},
	{Name: "data-gosx-live-bind-attr", Detail: "string", Doc: `Comma-separated "attr:key" live bindings`},
	{Name: "data-gosx-live-bind-class", Detail: "string", Doc: `Comma-separated "class:key" boolean bindings`},
	{Name: "data-gosx-live-flash-class", Detail: "string", Doc: "CSS class applied briefly when live data updates"},
	{Name: "data-gosx-scene3d-status", Detail: "string", Doc: `Scene3D status target ("renderer" | "fallback")`},
	{Name: "data-gosx-scene3d-status-scope", Detail: "bool", Doc: "Scope Scene3D status outputs to this container"},
	{Name: "data-gosx-scene3d-control-scope", Detail: "bool", Doc: "Scope Scene3D control inputs to this container"},
	{Name: "data-gosx-scene3d-animation-toggle", Detail: "bool", Doc: "Bind button to toggle Scene3D animation pause"},
	{Name: "data-gosx-scene3d-poster-stage", Detail: "bool", Doc: "Mark Scene3D poster-to-canvas transition container"},
}
