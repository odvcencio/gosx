package runtimebundle

// Shorten built-in shader locals while retaining readable authored GLSL/WGSL.
// Interface names and shader hook replacement text stay unchanged. Edits keep
// every newline, so the compacted source maps remain composable.
import (
	gotreesitter "github.com/odvcencio/gotreesitter"
	"github.com/odvcencio/gotreesitter/grammars"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

type shaderEdit struct {
	start, end int
	text       string
}
type shaderPiece struct {
	start, end, offset int
	masked             string
}
type shaderToken struct {
	text       string
	start, end int
	identifier bool
}

func shaderIdentifierStart(c byte) bool {
	return c == '_' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
}
func shaderIdentifierPart(c byte) bool { return shaderIdentifierStart(c) || c >= '0' && c <= '9' }
func shaderTokens(code string) []shaderToken {
	var tokens []shaderToken
	for i := 0; i < len(code); {
		start := i
		switch {
		case i+1 < len(code) && code[i:i+2] == "//":
			for i < len(code) && code[i] != '\n' {
				i++
			}
		case i+1 < len(code) && code[i:i+2] == "/*":
			i += 2
			for i+1 < len(code) && code[i:i+2] != "*/" {
				i++
			}
			i = min(len(code), i+2)
		case shaderIdentifierStart(code[i]):
			i++
			for i < len(code) && shaderIdentifierPart(code[i]) {
				i++
			}
			tokens = append(tokens, shaderToken{code[start:i], start, i, true})
		case code[i] >= '0' && code[i] <= '9' || code[i] == '.' && i+1 < len(code) && code[i+1] >= '0' && code[i+1] <= '9':
			i++
			for i < len(code) && (shaderIdentifierPart(code[i]) || code[i] == '.' || (code[i] == '+' || code[i] == '-') && (code[i-1] == 'e' || code[i-1] == 'E')) {
				i++
			}
		case code[i] <= ' ':
			i++
		default:
			i++
			tokens = append(tokens, shaderToken{code[start:i], start, i, false})
		}
	}
	return tokens
}
func shaderType(name string) bool {
	switch name {
	case "void", "float", "int", "uint", "bool", "vec2", "vec3", "vec4", "ivec2", "ivec3", "ivec4", "uvec2", "uvec3", "uvec4", "mat2", "mat3", "mat4":
		return true
	}
	return false
}
func shaderReserved(name string) bool {
	switch name {
	case "in", "out", "inout", "const", "flat", "smooth", "centroid", "highp", "mediump", "lowp",
		"struct", "return", "for", "while", "do", "if", "else", "switch", "case", "default",
		"break", "continue", "discard", "true", "false", "uniform", "layout", "precision", "invariant":
		return true
	}
	return false
}
func shaderPair(tokens []shaderToken, open int, left, right string) int {
	depth := 0
	for i := open; i < len(tokens); i++ {
		if tokens[i].text == left {
			depth++
		}
		if tokens[i].text == right {
			depth--
			if depth == 0 {
				return i
			}
		}
	}
	return -1
}
func shaderAlias(i int) string {
	if i < 26 {
		return string(rune('a' + i))
	}
	i -= 26
	return string([]rune{rune('a' + i/26), rune('a' + i%26)})
}

type shaderFunction struct{ start, body, end, name int }

func shaderFunctions(tokens []shaderToken, wgsl bool) []shaderFunction {
	var functions []shaderFunction
	for i := 0; i+3 < len(tokens); i++ {
		if !(wgsl && tokens[i].text == "fn" || !wgsl && shaderType(tokens[i].text)) || !tokens[i+1].identifier || tokens[i+2].text != "(" {
			continue
		}
		close := shaderPair(tokens, i+2, "(", ")")
		if wgsl && close >= 0 {
			// WGSL return types and attributes sit between ')' and the body.
			for close+1 < len(tokens) && tokens[close+1].text != "{" {
				close++
			}
		}
		if close < 0 || close+1 >= len(tokens) || tokens[close+1].text != "{" {
			continue
		}
		end := shaderPair(tokens, close+1, "{", "}")
		if end < 0 {
			continue
		}
		functions = append(functions, shaderFunction{i, close + 1, end, i + 1})
		i = end
	}
	return functions
}

// A substitution can expand to the name of a parameter or local. Its value
// is opaque to the packer, so preserve the entire shader in that case.
func interpolatesShaderBody(source string, substitutions []int, wgsl bool) bool {
	if len(substitutions) == 0 {
		return false
	}
	tokens := shaderTokens(source)
	for _, fn := range shaderFunctions(tokens, wgsl) {
		for _, offset := range substitutions {
			if offset >= tokens[fn.body].end && offset < tokens[fn.end].start {
				return true
			}
		}
	}
	return false
}

func shaderLocalEdits(code string, pinned map[string]bool) []shaderEdit {
	return shaderLocalEditsLanguage(code, pinned, false)
}
func shaderLocalEditsLanguage(code string, pinned map[string]bool, wgsl bool) []shaderEdit {
	tokens := shaderTokens(code)
	attributes := make([]bool, len(tokens))
	if wgsl {
		// Attribute arguments are interface labels or module constants, even
		// when a function parameter uses the same spelling (position, flat).
		for i := 0; i+1 < len(tokens); i++ {
			if tokens[i].text != "@" || !tokens[i+1].identifier {
				continue
			}
			end := i + 1
			if i+2 < len(tokens) && tokens[i+2].text == "(" {
				if close := shaderPair(tokens, i+2, "(", ")"); close >= 0 {
					end = close
				}
			}
			for j := i; j <= end; j++ {
				attributes[j] = true
			}
			i = end
		}
	}
	functions := shaderFunctions(tokens, wgsl)
	covered := make([]bool, len(tokens))
	for _, fn := range functions {
		for j := fn.start; j <= fn.end; j++ {
			covered[j] = true
		}
	}
	globals := map[string]bool{}
	for i, token := range tokens {
		if !covered[i] && token.identifier {
			globals[token.text] = true
		}
	}
	for _, fn := range functions {
		globals[tokens[fn.name].text] = true
	}
	var edits []shaderEdit
	for _, fn := range functions {
		locals := map[string]bool{}
		var names []string
		add := func(name string) {
			if len(name) <= 2 || locals[name] || globals[name] || pinned[name] || shaderType(name) || (!wgsl && shaderReserved(name)) || strings.HasPrefix(name, "gl_") {
				return
			}
			locals[name] = true
			names = append(names, name)
		}
		for i := fn.start; i+1 <= fn.end; i++ {
			if wgsl {
				if attributes[i] {
					continue
				}
				// WGSL declares locals with let/var and annotates parameters
				// (and typed locals) with name: type. Interface members live
				// outside these functions and remain pinned as globals.
				if (tokens[i].text == "let" || tokens[i].text == "var") && tokens[i+1].identifier {
					add(tokens[i+1].text)
				}
				if tokens[i].identifier && tokens[i+1].text == ":" {
					add(tokens[i].text)
				}
				continue
			}
			if !shaderType(tokens[i].text) || !tokens[i+1].identifier || i+1 == fn.name {
				continue
			}
			add(tokens[i+1].text)
			if i < fn.body {
				continue
			}
			// Commas in calls or initializers are not additional declarators.
			depth := 0
			for j := i + 2; j <= fn.end; j++ {
				text := tokens[j].text
				if depth == 0 && (text == ";" || text == ")" || text == "{") {
					break
				}
				if text == "(" || text == "[" {
					depth++
				}
				if text == ")" || text == "]" {
					depth--
				}
				if depth == 0 && text == "," && j+1 <= fn.end && tokens[j+1].identifier {
					if shaderType(tokens[j+1].text) {
						break
					}
					add(tokens[j+1].text)
				}
			}
		}
		blocked := map[string]bool{"do": true, "if": true, "in": true}
		for name := range pinned {
			blocked[name] = true
		}
		for name := range globals {
			blocked[name] = true
		}
		for i := fn.start; i <= fn.end; i++ {
			token := tokens[i]
			if token.identifier && (attributes[i] || !locals[token.text] || i > 0 && tokens[i-1].text == ".") {
				blocked[token.text] = true
			}
		}
		frequency := map[string]int{}
		for i := fn.start; i <= fn.end; i++ {
			if !attributes[i] && (i == 0 || tokens[i-1].text != ".") {
				frequency[tokens[i].text]++
			}
		}
		sort.SliceStable(names, func(i, j int) bool { return frequency[names[i]] > frequency[names[j]] })
		aliases := map[string]string{}
		index := 0
		for _, name := range names {
			alias := shaderAlias(index)
			if wgsl {
				// A single underscore prefix avoids WGSL reserved words.
				alias = "_" + alias
			}
			index++
			for blocked[alias] {
				alias = shaderAlias(index)
				if wgsl {
					alias = "_" + alias
				}
				index++
			}
			aliases[name] = alias
			blocked[alias] = true
		}
		for i := fn.start; i <= fn.end; i++ {
			token := tokens[i]
			alias, ok := aliases[token.text]
			if ok && token.identifier && !attributes[i] && (i == 0 || tokens[i-1].text != ".") && alias != token.text {
				edits = append(edits, shaderEdit{token.start, token.end, alias})
			}
		}
	}
	return edits
}

// Mask JS escapes/interpolations with equal-length spaces. GLSL identifiers
// contain no escapes, and token offsets still address the authored literals.
func shaderLiteral(code []byte, node *gotreesitter.Node, grammar *gotreesitter.Language) (int, int, string) {
	start, end := int(node.StartByte())+1, int(node.EndByte())-1
	masked := append([]byte(nil), code[start:end]...)
	for i := 0; i < len(masked); i++ {
		if masked[i] == '\\' {
			masked[i] = ' '
			i++
			if i < len(masked) {
				masked[i] = ' '
			}
		}
	}
	for i := 0; i < int(node.ChildCount()); i++ {
		child := node.Child(i)
		if child.Type(grammar) != "template_substitution" {
			continue
		}
		for j := max(start, int(child.StartByte())); j < min(end, int(child.EndByte())); j++ {
			if masked[j-start] != '\n' {
				masked[j-start] = ' '
			}
		}
	}
	return start, end, string(masked)
}

// textPatchedShaders lists built-in shader constants that another chunk rewrites by text. Packing renames
// locals and strips indentation, which would leave those rewrites with nothing to match, so they ship as authored.
// WGSL_SCENE_OCEAN and the two SCENE_OCEAN_*_GLSL sources: the spectral ocean (bootstrap-feature-scene3d-ocean-fft.js, ocean-fft-surface.ts and ocean-fft-surface-gl.ts).
var textPatchedShaders = map[string]bool{"WGSL_SCENE_OCEAN": true, "SCENE_OCEAN_VERTEX_GLSL": true, "SCENE_OCEAN_FRAGMENT_GLSL": true}

func packBuiltinGLSL(code string) string {
	return packBuiltinShaders(code, false)
}

func packBuiltinWGSL(code string) string {
	return packBuiltinShaders(code, true)
}

// regexEscape matches an escape in a RegExp literal, such as \b or \(.
var regexEscape = regexp.MustCompile(`\\.`)

// shaderIndentEdits removes the indentation of a generated kernel, whose names
// stay as they are. Text around a substitution is not known here, so a literal
// that has one ships as authored.
func shaderIndentEdits(code []byte, literal *gotreesitter.Node, grammar *gotreesitter.Language) []shaderEdit {
	for i := 0; i < int(literal.ChildCount()); i++ {
		if literal.Child(i).Type(grammar) == "template_substitution" {
			return nil
		}
	}
	var edits []shaderEdit
	for i := int(literal.StartByte()) + 1; i < int(literal.EndByte())-1; i++ {
		if code[i] != '\n' {
			continue
		}
		end := i + 1
		for code[end] == ' ' || code[end] == '\t' {
			end++
		}
		if end > i+1 {
			edits = append(edits, shaderEdit{i + 1, end, ""})
		}
	}
	return edits
}

// shaderGapIsIdle reports whether code means the same without the spaces from
// start to end. They stay beside text that is not known here (a substitution or
// an escape, masked as a space), between two words, and between two operators,
// because "a - -b" and "a / *p" would become other tokens.
func shaderGapIsIdle(code string, start, end int) bool {
	if start == 0 || end >= len(code) {
		return false
	}
	const brackets, operators = "(){}[],;:?", "+-*/%<>=&|^!~"
	left, right := code[start-1], code[end]
	if left == ' ' || right == ' ' || left == '\n' {
		return false
	}
	if strings.IndexByte(brackets, left) >= 0 || strings.IndexByte(brackets, right) >= 0 {
		return true
	}
	leftOperator, rightOperator := strings.IndexByte(operators, left) >= 0, strings.IndexByte(operators, right) >= 0
	if leftOperator == rightOperator {
		return false
	}
	if strings.IndexByte("eEpP", left) < 0 || right != '+' && right != '-' {
		return true
	}
	// "0x1e - 3" must not turn into the exponent of a number.
	word := start - 1
	for word > 0 && (shaderIdentifierPart(code[word-1]) || code[word-1] == '.') {
		word--
	}
	return shaderIdentifierStart(code[word])
}

func packBuiltinShaders(code string, wgsl bool) string {
	marks := findCodeMarks(packMark, code)
	if len(marks) == 0 {
		return code
	}
	grammar := grammars.TypescriptLanguage()
	tree, err := gotreesitter.NewParser(grammar).Parse([]byte(code))
	if err != nil || tree.RootNode() == nil {
		return code
	}
	defer tree.Release()
	bytes := []byte(code)
	pinned := map[string]bool{}
	var replacementText []string
	var constants []*gotreesitter.Node
	var pinReplacement func(*gotreesitter.Node)
	pinReplacement = func(node *gotreesitter.Node) {
		kind := node.Type(grammar)
		if kind == "string" || kind == "template_string" {
			_, _, value := shaderLiteral(bytes, node, grammar)
			replacementText = append(replacementText, value)
			for _, token := range shaderTokens(value) {
				if token.identifier {
					pinned[token.text] = true
				}
			}
			return
		}
		if kind == "regex" {
			// A RegExp allows for the shortened spacing itself, but the names
			// in it must survive too.
			for _, token := range shaderTokens(regexEscape.ReplaceAllString(node.Text(bytes), " ")) {
				if token.identifier {
					pinned[token.text] = true
				}
			}
			return
		}
		for _, child := range node.Children() {
			pinReplacement(child)
		}
	}
	var edits []shaderEdit
	var walk func(*gotreesitter.Node)
	walk = func(node *gotreesitter.Node) {
		if !marks.within(node) {
			return
		}
		kind := node.Type(grammar)
		if kind == "pair" && wgsl {
			key := node.ChildByFieldName("key", grammar)
			value := node.ChildByFieldName("value", grammar)
			if key != nil && value != nil && value.Type(grammar) == "template_string" &&
				(key.Text(bytes) == "wgsl" || key.Text(bytes) == "glsl") {
				edits = append(edits, shaderIndentEdits(bytes, value, grammar)...)
			}
		}
		if kind == "call_expression" {
			callee := node.ChildByFieldName("function", grammar)
			arguments := node.ChildByFieldName("arguments", grammar)
			if callee != nil && arguments != nil {
				calleeText := callee.Text(bytes)
				if strings.HasSuffix(calleeText, ".replace") || strings.Contains(calleeText, "SelenaReplace") || strings.Contains(calleeText, "SelenaInsert") {
					pinReplacement(arguments)
				}
			}
		}
		if kind == "variable_declarator" && !node.HasError() {
			name := node.ChildByFieldName("name", grammar)
			value := node.ChildByFieldName("value", grammar)
			if name != nil && value != nil {
				text := name.Text(bytes)
				if text == "materialBlock" || text == "normalBlock" {
					pinReplacement(value)
				}
				if isSelectedBuiltinShader(text, wgsl) {
					if !strings.Contains(value.Text(bytes), ".replace(") {
						constants = append(constants, value)
					}
				}
			}
		}
		for _, child := range node.Children() {
			walk(child)
		}
	}
	walk(tree.RootNode())
	for _, constant := range constants {
		var pieces []shaderPiece
		var joined strings.Builder
		var substitutions []int
		var gather func(*gotreesitter.Node)
		gather = func(node *gotreesitter.Node) {
			kind := node.Type(grammar)
			// An array splice is just as opaque as a template substitution.
			// Do not rename a light-loop variable out from under code inserted
			// by a sibling literal, helper or spread from a different module.
			if kind == "array" {
				for i := 0; i < int(node.NamedChildCount()); i++ {
					child := node.NamedChild(i)
					switch child.Type(grammar) {
					case "string", "template_string":
						gather(child)
					case "comment":
					default:
						substitutions = append(substitutions, joined.Len())
						joined.WriteByte('\n')
					}
				}
				return
			}
			if kind == "string" || kind == "template_string" {
				start, end, value := shaderLiteral(bytes, node, grammar)
				if kind == "template_string" {
					for i := 0; i < int(node.ChildCount()); i++ {
						child := node.Child(i)
						if child.Type(grammar) == "template_substitution" {
							substitutions = append(substitutions, joined.Len()+int(child.StartByte())-start)
						}
					}
				}
				pieces = append(pieces, shaderPiece{start, end, joined.Len(), value})
				joined.WriteString(value)
				joined.WriteByte('\n')
				return
			}
			for _, child := range node.Children() {
				gather(child)
			}
		}
		gather(constant)
		if interpolatesShaderBody(joined.String(), substitutions, wgsl) {
			continue
		}
		for _, piece := range pieces {
			var protected []shaderPiece
			literal := string(bytes[piece.start:piece.end])
			for _, needle := range replacementText {
				if strings.TrimSpace(needle) == "" {
					continue
				}
				for offset := 0; offset < len(literal); {
					found := strings.Index(literal[offset:], needle)
					if found < 0 {
						break
					}
					start := piece.start + offset + found
					protected = append(protected, shaderPiece{start: start, end: start + len(needle)})
					offset += found + len(needle)
				}
			}
			inBlockComment := false
			for row := piece.start; row < piece.end; {
				end := row
				for end < piece.end && (bytes[end] == ' ' || bytes[end] == '\t') {
					end++
				}
				keep := false
				for _, span := range protected {
					if row < span.end && end > span.start {
						keep = true
						break
					}
				}
				if end > row && !keep {
					edits = append(edits, shaderEdit{row, end, ""})
				}
				next := row
				for next < piece.end && bytes[next] != '\n' {
					next++
				}
				if end+2 <= next && bytes[end] == '/' && bytes[end+1] == '/' && (end+2 == next || bytes[end+2] == ' ' || bytes[end+2] == '\t') {
					keepComment := false
					for _, span := range protected {
						// A shorter argument is some JavaScript edit, such
						// as a RegExp flag, not a comment this shader needs.
						if span.end-span.start >= 4 && end < span.end && next > span.start {
							keepComment = true
							break
						}
					}
					if !keepComment {
						edits = append(edits, shaderEdit{end, next, ""})
						row = next + 1
						continue
					}
				}
				trail := next
				for trail > end && (bytes[trail-1] == ' ' || bytes[trail-1] == '\t') {
					trail--
				}
				if trail < next {
					keepTrail := false
					for _, span := range protected {
						if trail < span.end && next > span.start {
							keepTrail = true
							break
						}
					}
					if !keepTrail {
						edits = append(edits, shaderEdit{trail, next, ""})
					}
				}
				if !(end < trail && bytes[end] == '#') {
					// In a macro definition the space before a parenthesis counts.
					macro := strings.IndexByte(piece.masked[end-piece.start:trail-piece.start], '#') >= 0
					for pos := end; pos < trail; pos++ {
						m := piece.masked[pos-piece.start]
						if inBlockComment {
							if m == '*' && pos+1 < trail && piece.masked[pos+1-piece.start] == '/' {
								inBlockComment = false
								pos++
							}
							continue
						}
						if m == '/' && pos+1 < trail {
							nx := piece.masked[pos+1-piece.start]
							if nx == '*' {
								inBlockComment = true
								pos++
								continue
							}
							if nx == '/' {
								break
							}
						}
						if m != ' ' && m != '\t' || bytes[pos] != m {
							continue
						}
						gap := pos
						for pos < trail && (bytes[pos] == ' ' || bytes[pos] == '\t') {
							pos++
						}
						kept := macro || pos == trail || !shaderGapIsIdle(piece.masked, gap-piece.start, pos-piece.start)
						for _, span := range protected {
							kept = kept || gap < span.end && pos > span.start
						}
						if !kept {
							edits = append(edits, shaderEdit{gap, pos, ""})
						}
						pos--
					}
				}
				row = next + 1
			}
		}
		for _, edit := range shaderLocalEditsLanguage(joined.String(), pinned, wgsl) {
			for _, piece := range pieces {
				if edit.start >= piece.offset && edit.end <= piece.offset+piece.end-piece.start {
					edits = append(edits, shaderEdit{piece.start + edit.start - piece.offset, piece.start + edit.end - piece.offset, edit.text})
					break
				}
			}
		}
	}
	sort.Slice(edits, func(i, j int) bool { return edits[i].start < edits[j].start })
	var out strings.Builder
	out.Grow(len(code))
	cursor := 0
	for _, edit := range edits {
		if edit.start < cursor || edit.end < edit.start || edit.end > len(code) {
			continue
		}
		out.WriteString(code[cursor:edit.start])
		out.WriteString(edit.text)
		cursor = edit.end
	}
	out.WriteString(code[cursor:])
	return foldShaderArrayJoins(out.String(), wgsl)
}

// Compaction may remove JavaScript comments, never text inside a literal.
// Template substitutions also stay intact until esbuild parses the full chunk.
func literalSourceLines(code string) map[int]bool {
	grammar := grammars.TypescriptLanguage()
	tree, err := gotreesitter.NewParser(grammar).Parse([]byte(code))
	if err != nil || tree.RootNode() == nil {
		return nil
	}
	defer tree.Release()
	marks := findCodeMarks(quoteMark, code)
	lines := map[int]bool{}
	var walk func(*gotreesitter.Node)
	walk = func(node *gotreesitter.Node) {
		if !marks.within(node) {
			return
		}
		kind := node.Type(grammar)
		if kind == "template_string" || kind == "string" {
			for row := int(node.StartPoint().Row); row <= int(node.EndPoint().Row); row++ {
				lines[row] = true
			}
			return
		}
		for _, child := range node.Children() {
			walk(child)
		}
	}
	walk(tree.RootNode())
	return lines
}

func isSelectedBuiltinShader(text string, wgsl bool) bool {
	if textPatchedShaders[text] {
		return false
	}
	if !wgsl {
		return strings.HasPrefix(text, "GLSL_") || strings.HasPrefix(text, "SCENE_") && (strings.Contains(text, "SOURCE") || strings.Contains(text, "GLSL") || text == "SCENE_SKY_FRAGMENT")
	}
	if !(strings.HasPrefix(text, "WGSL_") || strings.HasSuffix(text, "_WGSL") || strings.HasPrefix(text, "SCENE_") && (strings.Contains(text, "SOURCE") || strings.Contains(text, "WGSL"))) {
		return false
	}
	for _, kernel := range elioKernels {
		if text == kernel.exportName {
			return false
		}
	}
	for _, post := range selenaPostShaders {
		if text == post.exportName {
			return false
		}
	}
	return true
}

func isJoinNewlineArg(argText string) bool {
	return argText == `"\n"` || argText == `'\n'` || argText == "\"\n\"" || (len(argText) == 4 && argText[0] == '`' && argText[3] == '`' && argText[1] == '\\' && argText[2] == 'n')
}

func decodeFoldableShaderNode(bytes []byte, node *gotreesitter.Node, grammar *gotreesitter.Language) (string, bool) {
	kind := node.Type(grammar)
	if kind == "string" {
		raw := node.Text(bytes)
		if len(raw) < 2 || raw[0] != '"' || raw[len(raw)-1] != '"' {
			return "", false
		}
		val, err := strconv.Unquote(raw)
		if err != nil || strings.ContainsAny(val, "`\r\\") || strings.Contains(val, "${") {
			return "", false
		}
		return strings.ReplaceAll(val, "\n", `\n`), true
	}
	if kind == "template_string" {
		for i := 0; i < int(node.ChildCount()); i++ {
			if node.Child(i).Type(grammar) == "template_substitution" {
				return "", false
			}
		}
		raw := node.Text(bytes)
		if len(raw) < 2 {
			return "", false
		}
		body := raw[1 : len(raw)-1]
		if strings.ContainsAny(body, "`\r\\") || strings.Contains(body, "${") {
			return "", false
		}
		return body, true
	}
	return "", false
}

func cleanArrayGapNewlines(gap string) (int, bool) {
	nl := 0
	for i := 0; i < len(gap); i++ {
		switch gap[i] {
		case ',', ' ', '\t', '\r':
		case '\n':
			nl++
		default:
			return 0, false
		}
	}
	return nl, nl <= 1
}

func foldShaderArrayJoins(code string, wgsl bool) string {
	marks := findCodeMarks(shaderNameMark, code)
	if len(marks) == 0 {
		return code
	}
	grammar := grammars.TypescriptLanguage()
	tree, err := gotreesitter.NewParser(grammar).Parse([]byte(code))
	if err != nil || tree.RootNode() == nil {
		return code
	}
	defer tree.Release()
	bytes := []byte(code)
	var edits []shaderEdit
	var walk func(*gotreesitter.Node)
	walk = func(node *gotreesitter.Node) {
		if !marks.within(node) {
			return
		}
		if node.Type(grammar) == "variable_declarator" && !node.HasError() {
			name := node.ChildByFieldName("name", grammar)
			value := node.ChildByFieldName("value", grammar)
			if name != nil && value != nil && isSelectedBuiltinShader(name.Text(bytes), wgsl) && !strings.Contains(value.Text(bytes), ".replace(") {
				if value.Type(grammar) == "call_expression" {
					fn := value.ChildByFieldName("function", grammar)
					args := value.ChildByFieldName("arguments", grammar)
					if fn != nil && fn.Type(grammar) == "member_expression" && args != nil && args.NamedChildCount() == 1 && isJoinNewlineArg(args.NamedChild(0).Text(bytes)) {
						arr := fn.ChildByFieldName("object", grammar)
						prop := fn.ChildByFieldName("property", grammar)
						if arr != nil && arr.Type(grammar) == "array" && prop != nil && prop.Text(bytes) == "join" {
							count := int(arr.NamedChildCount())
							if count >= 2 {
								elems := make([]*gotreesitter.Node, count)
								vals := make([]string, count)
								ok := make([]bool, count)
								for k := 0; k < count; k++ {
									elems[k] = arr.NamedChild(k)
									vals[k], ok[k] = decodeFoldableShaderNode(bytes, elems[k], grammar)
								}
								gapNL := make([]int, count-1)
								gapOK := make([]bool, count-1)
								for k := 0; k < count-1; k++ {
									gapNL[k], gapOK[k] = cleanArrayGapNewlines(code[elems[k].EndByte():elems[k+1].StartByte()])
								}
								for a := 0; a < count; {
									if !ok[a] {
										a++
										continue
									}
									b := a
									for b+1 < count && ok[b+1] && gapOK[b] {
										b++
									}
									if strings.Contains(code[elems[a].StartByte():elems[b].EndByte()], "\n") {
										var tpl strings.Builder
										tpl.WriteByte('`')
										tpl.WriteString(vals[a])
										for k := a; k < b; k++ {
											if gapNL[k] == 1 {
												tpl.WriteByte('\n')
											} else {
												tpl.WriteString(`\n`)
											}
											tpl.WriteString(vals[k+1])
										}
										tpl.WriteByte('`')
										start, end, repl := 0, 0, ""
										full := false
										if a == 0 && b == count-1 {
											prefix := code[value.StartByte():elems[0].StartByte()]
											suffix := code[elems[b].EndByte():value.EndByte()]
											if !strings.Contains(prefix, "//") && !strings.Contains(prefix, "/*") && !strings.Contains(suffix, "//") && !strings.Contains(suffix, "/*") {
												full = true
												start = int(value.StartByte())
												end = int(value.EndByte())
												repl = "(" + strings.Repeat("\n", strings.Count(prefix, "\n")) + tpl.String() + strings.Repeat("\n", strings.Count(suffix, "\n")) + ")"
											}
										}
										if !full && b > a {
											start = int(elems[a].StartByte())
											end = int(elems[b].EndByte())
											repl = tpl.String()
										}
										if repl != "" && strings.Count(repl, "\n") == strings.Count(code[start:end], "\n") {
											edits = append(edits, shaderEdit{start, end, repl})
										}
									}
									a = b + 1
								}
							}
						}
					}
				}
			}
		}
		for _, child := range node.Children() {
			walk(child)
		}
	}
	walk(tree.RootNode())
	if len(edits) == 0 {
		return code
	}
	sort.Slice(edits, func(i, j int) bool { return edits[i].start < edits[j].start })
	var out strings.Builder
	out.Grow(len(code))
	cursor := 0
	for _, edit := range edits {
		if edit.start < cursor || edit.end < edit.start || edit.end > len(code) {
			continue
		}
		out.WriteString(code[cursor:edit.start])
		out.WriteString(edit.text)
		cursor = edit.end
	}
	out.WriteString(code[cursor:])
	return out.String()
}

// codeMarks holds the sorted offsets of every match of some names. A tree walk
// skips each node without a match, because large chunks are mostly code that
// the walk has no use for.
type codeMarks []int

// findCodeMarks merges the matches of each name. A regular expression with the
// same names as alternatives finds the same marks, but it steps through every
// byte and took hundreds of times longer.
func findCodeMarks(names []string, code string) codeMarks {
	next := make([]int, len(names))
	find := func(i, from int) {
		next[i] = len(code)
		if at := strings.Index(code[from:], names[i]); at >= 0 {
			next[i] = from + at
		}
	}
	for i := range names {
		find(i, 0)
	}
	var marks codeMarks
	for {
		first := 0
		for i := range next {
			if next[i] < next[first] {
				first = i
			}
		}
		if next[first] == len(code) {
			return marks
		}
		marks = append(marks, next[first])
		find(first, next[first]+len(names[first]))
	}
}

func (marks codeMarks) within(node *gotreesitter.Node) bool {
	next := sort.SearchInts(marks, int(node.StartByte()))
	return next < len(marks) && marks[next] < int(node.EndByte())
}

// These lists cover every name the walks look for. A new name to look for must
// be on its list, or the walk never reaches it.
var (
	quoteMark      = []string{`"`, "'", "`"}
	shaderNameMark = []string{"GLSL", "WGSL", "SCENE_"}
	packMark       = append([]string{"wgsl", "glsl", ".replace", "SelenaReplace", "SelenaInsert", "materialBlock", "normalBlock"}, shaderNameMark...)
)
