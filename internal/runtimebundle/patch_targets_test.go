package runtimebundle

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/odvcencio/gotreesitter"
	"github.com/odvcencio/gotreesitter/grammars"
)

// The runtime builds shader variants by searching a shader for a piece of its
// text and replacing it. Packing shortens shader text, so a search that needs
// the authored spacing stops matching, in shipped bundles only: a plain replace
// then does nothing, and the variant is silently wrong. The JavaScript tests
// read the sources and cannot see it.
//
// TestPackedShadersKeepPatchTargets fails when a string or a RegExp written in
// the runtime matches an authored shader and none of the shipped ones. To fix a
// failure, search with a RegExp that allows both spellings, or shorten the
// search to a part that packing keeps.
func TestPackedShadersKeepPatchTargets(t *testing.T) {
	for _, line := range lostPatchTargets(t) {
		t.Error(line)
	}
}

// packedChunk holds the shader texts of one packed chunk before and after
// packing, in the same order.
type packedChunk struct {
	entry             output
	authored, shipped []string
}

// The shipped tree is immutable for a test run, and one parse of a large chunk
// takes seconds under the race detector. The tests below share these scans.
var packedChunks = sync.OnceValues(func() ([]packedChunk, error) {
	dir, err := findClientJS("")
	if err != nil {
		return nil, err
	}
	var chunks []packedChunk
	for _, entry := range outputs {
		if glslPackedChunks[entry.name] || wgslPackedChunks[entry.name] {
			chunks = append(chunks, packedChunk{entry: entry})
		}
	}
	return chunks, runWorkerPool(len(chunks), func(i int) error {
		chunk := &chunks[i]
		built, err := buildCompactedBundleWithMap(dir, chunk.entry, false)
		if err != nil {
			return err
		}
		if _, chunk.authored, err = shaderStrings(built.code); err != nil {
			return err
		}
		_, chunk.shipped, err = shaderStrings(packChunkShaders(chunk.entry.name, built.code))
		return err
	})
})

// sourceShaders holds what shaderStrings finds in one source file.
type sourceShaders struct {
	rel      string
	literals map[string]int
	shaders  []string
}

// shippedSourceShaders scans every source of every chunk once.
var shippedSourceShaders = sync.OnceValues(func() ([]sourceShaders, error) {
	dir, err := findClientJS("")
	if err != nil {
		return nil, err
	}
	var sources []sourceShaders
	seen := map[string]bool{}
	for _, entry := range outputs {
		for _, src := range entry.sources {
			if !seen[src.rel] {
				seen[src.rel] = true
				sources = append(sources, sourceShaders{rel: src.rel})
			}
		}
	}
	return sources, runWorkerPool(len(sources), func(i int) error {
		source := &sources[i]
		raw, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(source.rel)))
		if err != nil {
			return err
		}
		source.literals, source.shaders, err = shaderStrings(normalizeNewlines(string(raw)))
		return err
	})
})

// patchesOtherChunk names the sources that patch the shaders of a chunk they are
// not part of. The renderer hands them its shipped text.
var patchesOtherChunk = map[string]string{
	"../runtime/scene3d/indirect-instancing.ts": "bootstrap-feature-scene3d-webgpu.js",
}

// vertexOutput matches the declaration of a value a vertex shader passes on.
var vertexOutput = regexp.MustCompile(`\bout\s+(?:(?:highp|mediump|lowp)\s+)?\w+\s+(\w+)\s*(?:\[[^\]]*\])?\s*;`)

// GLSL compiles a vertex shader that never writes one of its outputs, and the
// value is then undefined. The WebGL terrain shader lost its position that way
// and drew nothing.
func TestVertexShadersWriteEveryOutput(t *testing.T) {
	sources, err := shippedSourceShaders()
	if err != nil {
		t.Fatal(err)
	}
	checked := 0
	for _, src := range sources {
		for _, shader := range src.shaders {
			if !strings.Contains(shader, "gl_Position") {
				continue
			}
			for _, match := range vertexOutput.FindAllStringSubmatch(shader, -1) {
				checked++
				written := regexp.MustCompile(`\b` + match[1] + `(?:\[[^\]]*\])?(?:\.\w+)?\s*=[^=]`)
				if !written.MatchString(shader) {
					t.Errorf("%s: a vertex shader declares %q and never writes it", src.rel, strings.TrimSpace(match[0]))
				}
			}
		}
	}
	if checked < 50 {
		t.Fatalf("checked only %d outputs; the scan no longer finds them", checked)
	}
	t.Logf("%d vertex shader outputs are written", checked)
}

// shaderTokenPattern matches one token of GLSL or WGSL, the longest that fits.
var shaderTokenPattern = regexp.MustCompile(`//[^\n]*|(?s:/\*.*?\*/)|#[^\n]*|[A-Za-z_]\w*|0[xX][0-9a-fA-F]+[iu]?|(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?[a-zA-Z]*|<<=|>>=|->|\+\+|--|<<|>>|&&|\|\||\^\^|[-+*/%<>=!&|^]=|\S`)

func shaderTokenList(shader string) []string {
	var tokens []string
	for _, token := range shaderTokenPattern.FindAllString(shader, -1) {
		if !strings.HasPrefix(token, "//") {
			tokens = append(tokens, token)
		}
	}
	return tokens
}

// A shader and its packed form are the same program: the same tokens in the
// same order, but for the names of locals.
func TestPackedShadersKeepTheirTokens(t *testing.T) {
	chunks, err := packedChunks()
	if err != nil {
		t.Fatal(err)
	}
	word := regexp.MustCompile(`^[A-Za-z_]`)
	// Chunks repeat many shader texts, so each text is split once.
	split := map[string][]string{}
	tokensOf := func(shader string) []string {
		tokens, ok := split[shader]
		if !ok {
			tokens = shaderTokenList(shader)
			split[shader] = tokens
		}
		return tokens
	}
	compared, bytes, saved := 0, 0, 0
	for _, chunk := range chunks {
		entry, authored, shipped := chunk.entry, chunk.authored, chunk.shipped
		if len(authored) != len(shipped) {
			t.Fatalf("%s: %d shader texts before packing, %d after", entry.name, len(authored), len(shipped))
		}
		for i := range authored {
			before, after := tokensOf(authored[i]), tokensOf(shipped[i])
			if len(before) != len(after) {
				t.Errorf("%s: a shader has %d tokens, %d once packed: %.80q", entry.name, len(before), len(after), authored[i])
				continue
			}
			for j := range before {
				if before[j] != after[j] && !(word.MatchString(before[j]) && word.MatchString(after[j])) {
					t.Errorf("%s: token %q became %q in %.80q", entry.name, before[j], after[j], authored[i])
					break
				}
			}
			compared, bytes, saved = compared+1, bytes+len(authored[i]), saved+len(authored[i])-len(shipped[i])
		}
	}
	if compared < 500 {
		t.Fatalf("compared only %d shader texts; the scan no longer finds them", compared)
	}
	t.Logf("%d shader texts keep their tokens; packing removes %d of %d bytes", compared, saved, bytes)
}

func lostPatchTargets(t *testing.T) []string {
	t.Helper()
	chunks, err := packedChunks()
	if err != nil {
		t.Fatal(err)
	}
	scanned, err := shippedSourceShaders()
	if err != nil {
		t.Fatal(err)
	}
	// authored and shipped hold the shaders of the packed chunks before and
	// after packing. A source in no packed chunk ships as authored.
	authored, shipped := map[string]bool{}, map[string]bool{}
	add := func(set map[string]bool, values []string) {
		for _, value := range values {
			if len(value) >= 80 { // shorter ones are pieces of a shader
				set[value] = true
			}
		}
	}
	// pairs holds each shader of a packed chunk with what became of it there.
	type pair struct{ chunk, authored, shipped string }
	pairs := map[pair]bool{}
	searches, searchedIn := map[string]string{}, map[string]map[string]bool{}
	chunksOf := map[string][]string{}
	packed, sources := map[string]bool{}, map[string]bool{}
	for _, src := range scanned {
		sources[src.rel] = true
	}
	for _, chunk := range chunks {
		entry, before, values := chunk.entry, chunk.authored, chunk.shipped
		add(shipped, values)
		for i := range before {
			if len(before) == len(values) && len(before[i]) >= 80 {
				pairs[pair{entry.name, before[i], values[i]}] = true
			}
		}
		for _, src := range entry.sources {
			packed[src.rel] = true
			chunksOf[src.rel] = append(chunksOf[src.rel], entry.name)
		}
	}
	for rel := range patchesOtherChunk {
		if !sources[rel] {
			t.Fatalf("%s is in no chunk; update patchesOtherChunk", rel)
		}
	}
	for _, src := range scanned {
		rel, found, values := src.rel, src.literals, src.shaders
		add(authored, values)
		if !packed[rel] {
			add(shipped, values)
		}
		for search, line := range found {
			searches[search] = fmt.Sprintf("%s:%d", strings.TrimPrefix(rel, "../runtime/"), line)
			if searchedIn[search] == nil {
				searchedIn[search] = map[string]bool{}
			}
			for _, chunk := range chunksOf[rel] {
				searchedIn[search][chunk] = true
			}
			if chunk := patchesOtherChunk[rel]; chunk != "" {
				searchedIn[search][chunk] = true
			}
		}
	}
	var lost []string
	checked, unsupported := 0, 0
	for search, where := range searches {
		matches := func(shader string) bool { return shader != search && strings.Contains(shader, search) }
		if strings.HasPrefix(search, regexMark) {
			pattern, err := goRegexp(strings.TrimPrefix(search, regexMark))
			if err != nil {
				unsupported++ // Go has no lookahead or lookbehind
				continue
			}
			matches = pattern.MatchString
		} else if len(strings.TrimSpace(search)) < 6 || len(search) > 300 {
			continue
		}
		// A search is a piece of code: it has punctuation, unlike a kind or a key.
		if !strings.ContainsAny(search, "(){};=@<>\n") || !anyShader(authored, matches) {
			continue
		}
		checked++
		if !anyShader(shipped, matches) {
			lost = append(lost, fmt.Sprintf("%s: %q matches authored shaders and no shipped one", where, search))
			continue
		}
		for shader := range pairs {
			if searchedIn[search][shader.chunk] && matches(shader.authored) && !matches(shader.shipped) {
				lost = append(lost, fmt.Sprintf("%s: %q no longer matches a shader of %s: %.90q", where, search, shader.chunk, shader.authored))
			}
		}
	}
	if checked < 100 {
		t.Fatalf("checked only %d searches; the scan no longer finds them", checked)
	}
	t.Logf("%d searches match %d authored shaders; skipped %d patterns Go cannot compile", checked, len(authored), unsupported)
	sort.Strings(lost)
	return lost
}

func anyShader(shaders map[string]bool, matches func(string) bool) bool {
	for shader := range shaders {
		if matches(shader) {
			return true
		}
	}
	return false
}

// regexMark starts a search that is a RegExp literal. No string literal in the
// runtime starts with it.
const regexMark = "RegExp\x00"

// goRegexp compiles a JavaScript RegExp literal.
func goRegexp(literal string) (*regexp.Regexp, error) {
	end := strings.LastIndexByte(literal, '/')
	flags := ""
	for _, flag := range literal[end+1:] {
		if strings.ContainsRune("ims", flag) {
			flags += string(flag)
		}
	}
	if flags != "" {
		flags = "(?" + flags + ")"
	}
	return regexp.Compile(flags + strings.ReplaceAll(literal[1:end], `\/`, "/"))
}

// shaderStrings returns the values of the shader constants in code, and every
// other string literal and RegExp literal with its line.
func shaderStrings(code string) (literals map[string]int, shaders []string, err error) {
	grammar := grammars.TypescriptLanguage()
	tree, err := gotreesitter.NewParser(grammar).Parse([]byte(code))
	if err != nil {
		return nil, nil, err
	}
	defer tree.Release()
	bytes, literals, constants := []byte(code), map[string]int{}, map[string]string{}
	// value evaluates the forms shaders are written in: literals, templates,
	// arrays joined with newlines, and sums of those. A part it cannot
	// evaluate becomes a NUL byte, which no search string has.
	var value func(*gotreesitter.Node) (string, bool)
	part := func(node *gotreesitter.Node) string {
		if node != nil {
			if text, ok := value(node); ok {
				return text
			}
		}
		return "\x00"
	}
	value = func(node *gotreesitter.Node) (string, bool) {
		switch node.Type(grammar) {
		case "string":
			text := node.Text(bytes)
			return decodeJSString(text[1 : len(text)-1]), true
		case "template_string":
			var out strings.Builder
			at := int(node.StartByte()) + 1
			for i := 0; i < int(node.ChildCount()); i++ {
				if child := node.Child(i); child.Type(grammar) == "template_substitution" {
					out.WriteString(decodeJSString(code[at:child.StartByte()]))
					out.WriteString(part(child.NamedChild(0)))
					at = int(child.EndByte())
				}
			}
			return out.String() + decodeJSString(code[at:node.EndByte()-1]), true
		case "parenthesized_expression":
			return value(node.NamedChild(0))
		case "identifier":
			text, ok := constants[node.Text(bytes)]
			return text, ok
		case "binary_expression":
			left, right := part(node.ChildByFieldName("left", grammar)), part(node.ChildByFieldName("right", grammar))
			return left + right, left != "\x00" || right != "\x00"
		case "call_expression":
			callee := node.ChildByFieldName("function", grammar)
			if callee == nil || !strings.HasSuffix(callee.Text(bytes), ".join") {
				return "", false
			}
			array := callee.ChildByFieldName("object", grammar)
			if array == nil || array.Type(grammar) != "array" {
				return "", false
			}
			var lines []string
			for i := 0; i < int(array.NamedChildCount()); i++ {
				if child := array.NamedChild(i); child.Type(grammar) != "comment" {
					lines = append(lines, part(child))
				}
			}
			return strings.Join(lines, "\n"), true
		}
		return "", false
	}
	var walk func(*gotreesitter.Node)
	walk = func(node *gotreesitter.Node) {
		switch node.Type(grammar) {
		case "variable_declarator":
			name, init := node.ChildByFieldName("name", grammar), node.ChildByFieldName("value", grammar)
			if name == nil || init == nil {
				break
			}
			if text, ok := value(init); ok {
				constants[name.Text(bytes)] = text
				shaders = append(shaders, text)
				if isSelectedBuiltinShader(name.Text(bytes), true) || isSelectedBuiltinShader(name.Text(bytes), false) {
					return // its literals are shader text, not search strings
				}
			}
		case "call_expression":
			// code.push("...") assembles a shader line by line.
			if callee := node.ChildByFieldName("function", grammar); callee != nil && strings.HasSuffix(callee.Text(bytes), ".push") {
				return
			}
		case "array", "binary_expression":
			// The parts of an assembled shader are its text too. A list of
			// search strings names each one again where it replaces it.
			if text, ok := value(node); ok {
				shaders = append(shaders, text)
			}
			return
		case "ternary_expression":
			// A string that a condition selects is a part of an assembled
			// shader too.
			for i := 0; i < int(node.ChildCount()); i++ {
				if child := node.Child(i); child.Type(grammar) != "string" {
					walk(child)
				}
			}
			return
		case "string", "template_string":
			if text, ok := value(node); ok {
				literals[text] = int(node.StartPoint().Row) + 1
			}
			return
		case "regex":
			literals[regexMark+node.Text(bytes)] = int(node.StartPoint().Row) + 1
			return
		}
		for _, child := range node.Children() {
			walk(child)
		}
	}
	walk(tree.RootNode())
	return literals, shaders, nil
}

// decodeJSString resolves the escapes in the text of a JavaScript literal.
func decodeJSString(raw string) string {
	var out strings.Builder
	for i := 0; i < len(raw); i++ {
		if raw[i] != '\\' || i+1 == len(raw) {
			out.WriteByte(raw[i])
			continue
		}
		i++
		width := map[byte]int{'x': 2, 'u': 4}[raw[i]]
		if width > 0 && i+width < len(raw) {
			if r, err := strconv.ParseUint(raw[i+1:i+1+width], 16, 32); err == nil {
				out.WriteRune(rune(r))
				i += width
				continue
			}
		}
		if at := strings.IndexByte("ntr\n", raw[i]); at >= 0 {
			out.WriteString([]string{"\n", "\t", "\r", ""}[at])
			continue
		}
		out.WriteByte(raw[i])
	}
	return out.String()
}
