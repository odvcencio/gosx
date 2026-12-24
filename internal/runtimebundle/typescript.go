package runtimebundle

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"

	esbuild "github.com/evanw/esbuild/pkg/api"
	gotreesitter "github.com/odvcencio/gotreesitter"
	"github.com/odvcencio/gotreesitter/grammars"
)

// sourceLanguage describes the syntax one source file uses. Each source
// transpiles with its own loader (see transpileSource): a typed source in a
// chunk never promotes its JavaScript neighbors to the TypeScript parser.
//
// TSX is not a supported extension yet. The bootstrap runtime configures no
// JSX factory, so an esbuild TSX transform would emit React.createElement
// calls into a bundle that ships no React. TSX support returns once a JSX
// factory is configured for the bootstrap runtime.
type sourceLanguage uint8

const (
	sourceJavaScript sourceLanguage = iota
	sourceTypeScript
)

func languageForSource(src source) (sourceLanguage, error) {
	switch strings.ToLower(filepath.Ext(src.rel)) {
	case ".js", ".mjs", ".cjs":
		return sourceJavaScript, nil
	case ".ts", ".mts", ".cts":
		return sourceTypeScript, nil
	default:
		return sourceJavaScript, fmt.Errorf("source %s has an unsupported browser source extension", src.rel)
	}
}

// outputIsAllTypeScript reports whether every source in a chunk is
// TypeScript. Only such a chunk may be transpiled as ONE unit.
//
// That distinction is what lets a bootstrap source be a FRAGMENT: the
// prefix/suffix pairs that wrap a feature chunk (26a-feature-islands-prefix
// opens two scopes, -suffix closes them) are not parseable on their own, so
// per-source transpilation rejects them with "Unexpected end of file" and
// they had to stay JavaScript. Concatenated, the chunk is balanced and the
// TypeScript parser accepts it.
//
// A chunk holding even one JavaScript source keeps per-source transpilation:
// feeding a .js file through the TypeScript parser silently reinterprets
// `a < b > (c)` as a generic-argument call and drops the comparison.
func outputIsAllTypeScript(entry output) (bool, error) {
	if len(entry.sources) == 0 {
		return false, nil
	}
	for _, src := range entry.sources {
		language, err := languageForSource(src)
		if err != nil {
			return false, err
		}
		if language != sourceTypeScript {
			return false, nil
		}
	}
	return true, nil
}

// transpileChunkBody erases TypeScript types from one already-concatenated
// chunk body and returns the erased code plus esbuild's mappings from the
// erased text back to that concatenated body. Callers map a concatenated
// line back to its (source, line) with chunkSectionOffsets.
func transpileChunkBody(entry output, body string, labels []string, sectionStartLines []int) (code string, mappings string, err error) {
	return transpileChunkBodyWithMap(entry, body, labels, sectionStartLines, true)
}

func transpileChunkBodyWithMap(entry output, body string, labels []string, sectionStartLines []int, needMap bool) (code string, mappings string, err error) {
	sourcemap := esbuild.SourceMapNone
	if needMap {
		sourcemap = esbuild.SourceMapExternal
	}
	result := esbuild.Transform(body, esbuild.TransformOptions{
		Charset:       esbuild.CharsetUTF8,
		LegalComments: esbuild.LegalCommentsNone,
		Loader:        esbuild.LoaderTS,
		Sourcefile:    entry.name,
		Target:        esbuild.ES2020,
		Sourcemap:     sourcemap,
	})
	if len(result.Errors) > 0 {
		// Report the position in the file that AUTHORED the line, not an
		// offset into the concatenated chunk. Without this a syntax error in
		// one fragment would name only the bundle.
		first := result.Errors[0]
		if first.Location != nil && len(labels) == len(sectionStartLines) && len(labels) > 0 {
			section, within := sectionForJoinedLine(sectionStartLines, first.Location.Line-1)
			return "", "", fmt.Errorf("transpile %s:%d:%d: %s", labels[section], within+1, first.Location.Column+1, first.Text)
		}
		return "", "", fmt.Errorf("transpile chunk %s: %s", entry.name, first.Text)
	}
	if !needMap {
		return string(result.Code), "", nil
	}
	var parsed struct {
		Mappings string `json:"mappings"`
	}
	if err := json.Unmarshal(result.Map, &parsed); err != nil {
		return "", "", fmt.Errorf("decode transpile map for chunk %s: %w", entry.name, err)
	}
	return string(result.Code), parsed.Mappings, nil
}

// joinChunkSources concatenates chunk bodies exactly as the bundle does and
// returns the starting line of each section in the joined text, so a line in
// the joined body resolves back to the source that authored it.
func joinChunkSources(bodies []string) (joined string, sectionStartLines []int) {
	var b strings.Builder
	line := 0
	for index, body := range bodies {
		if index > 0 {
			b.WriteByte('\n')
			line++
		}
		sectionStartLines = append(sectionStartLines, line)
		b.WriteString(body)
		line += strings.Count(body, "\n")
	}
	return b.String(), sectionStartLines
}

// sectionForJoinedLine returns the index of the source that owns a line in
// the joined chunk body, and that line's offset within it.
func sectionForJoinedLine(sectionStartLines []int, joinedLine int) (section int, lineWithin int) {
	section = 0
	for i, start := range sectionStartLines {
		if joinedLine >= start {
			section = i
			continue
		}
		break
	}
	return section, joinedLine - sectionStartLines[section]
}

func (language sourceLanguage) esbuildLoader() esbuild.Loader {
	if language == sourceTypeScript {
		return esbuild.LoaderTS
	}
	return esbuild.LoaderJS
}

// validateTypedSource validates a standalone TypeScript authority while keeping
// diagnostics tied to its original file and source range. Bootstrap sources may
// also be intentional prefix/suffix fragments, so bundle construction validates
// their concatenated chunk through esbuild rather than parsing each fragment.
func validateTypedSource(src source, body []byte) error {
	language, err := languageForSource(src)
	if err != nil {
		return err
	}
	if language == sourceJavaScript {
		return nil
	}

	grammar := grammars.TypescriptLanguage()
	if grammar == nil {
		return fmt.Errorf("parse %s: gotreesitter TypeScript grammar is unavailable", src.rel)
	}

	tree, err := gotreesitter.NewParser(grammar).Parse(body)
	if err != nil {
		return fmt.Errorf("parse %s: %w", src.rel, err)
	}
	root := tree.RootNode()
	if root == nil {
		return fmt.Errorf("parse %s: gotreesitter returned no syntax tree", src.rel)
	}
	if !root.IsError() && !root.HasError() {
		return nil
	}

	bad := firstSyntaxError(root)
	if bad == nil {
		bad = root
	}
	start := bad.StartPoint()
	end := bad.EndPoint()
	kind := bad.Type(grammar)
	if bad.IsMissing() {
		kind = "missing " + kind
	}
	return fmt.Errorf(
		"parse %s:%d:%d-%d:%d: TypeScript syntax error (%s)",
		src.rel,
		start.Row+1,
		start.Column+1,
		end.Row+1,
		end.Column+1,
		kind,
	)
}

func firstSyntaxError(node *gotreesitter.Node) *gotreesitter.Node {
	if node == nil {
		return nil
	}
	if node.IsError() || node.IsMissing() {
		return node
	}
	for index := 0; index < node.ChildCount(); index++ {
		child := node.Child(index)
		if child == nil || (!child.IsError() && !child.IsMissing() && !child.HasError()) {
			continue
		}
		if bad := firstSyntaxError(child); bad != nil {
			return bad
		}
	}
	if node.HasError() {
		return node
	}
	return nil
}

// transpileSource erases TypeScript types from one source with esbuild and
// returns the erased code plus the "mappings" field of esbuild's own source
// map from the erased code back to the given body. A JavaScript source
// returns unchanged, with no mappings: its content never reaches the
// TypeScript parser, so a JavaScript source beside a .ts source in the same
// chunk parses exactly as authored, generic-looking comparison operators
// included.
func transpileSource(src source, body string) (code string, mappings string, err error) {
	return transpileSourceWithMap(src, body, true)
}

func transpileSourceWithMap(src source, body string, needMap bool) (code string, mappings string, err error) {
	language, err := languageForSource(src)
	if err != nil {
		return "", "", err
	}
	if language == sourceJavaScript {
		return body, "", nil
	}
	sourcemap := esbuild.SourceMapNone
	if needMap {
		sourcemap = esbuild.SourceMapExternal
	}

	result := esbuild.Transform(body, esbuild.TransformOptions{
		Charset:       esbuild.CharsetUTF8,
		LegalComments: esbuild.LegalCommentsNone,
		Loader:        language.esbuildLoader(),
		Sourcefile:    src.rel,
		Target:        esbuild.ES2020,
		Sourcemap:     sourcemap,
	})
	if len(result.Errors) > 0 {
		return "", "", fmt.Errorf("transpile %s: %s", src.rel, result.Errors[0].Text)
	}
	if !needMap {
		return string(result.Code), "", nil
	}

	var parsed struct {
		Mappings string `json:"mappings"`
	}
	if err := json.Unmarshal(result.Map, &parsed); err != nil {
		return "", "", fmt.Errorf("decode transpile map for %s: %w", src.rel, err)
	}
	return string(result.Code), parsed.Mappings, nil
}

// transpileTypedChunk builds one chunk's plain-JavaScript text for the
// closure and symbol-placement checks. It transpiles each typed source on
// its own, with its own loader, and leaves each JavaScript source untouched,
// then concatenates the results in chunk order. It never feeds a .js
// source's content through the TypeScript parser, so a JavaScript file next
// to a .ts file in the same chunk parses exactly as authored.
//
// sourceBodies holds one already-read, newline-normalized body per entry in
// entry.sources, in the same order.
// These feature chunks have ES module dependencies. Each entry point and its
// transitive inputs are listed in scenechunks so changes invalidate the cache.
func sceneModuleEntry(name string) string {
	switch name {
	case "bootstrap-feature-scene3d-splat.js":
		return "splat-mount-bridge.ts"
	case "bootstrap-feature-scene3d-xr.js":
		return "xr-attach.ts"
	case "bootstrap-feature-scene3d-xr-session.js":
		return "xr-session.ts"
	case "bootstrap-feature-scene3d-visbuffer.js":
		return "visbuffer-bridge.ts"
	case "bootstrap-feature-scene3d-selena-effect.js":
		return "selena-effect-entry.ts"
	case "bootstrap-feature-scene3d-gpu-driven.js":
		return "gpu-driven-entry.ts"
	case "bootstrap-feature-scene3d-foliage.js":
		return "foliage-entry.ts"
	case "bootstrap-feature-scene3d-water-wakes.js":
		return "water-wakes-entry.ts"
	}
	return ""
}

func bundleSceneModule(name, entry string, needMap bool) (string, string, error) {
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		return "", "", fmt.Errorf("bundle %s: unable to resolve source root", name)
	}
	entryPoint := filepath.Join(filepath.Dir(file), "..", "..", "client", "runtime", "scene3d", entry)
	opts := esbuild.BuildOptions{
		EntryPoints: []string{entryPoint},
		Bundle:      true,
		Write:       false,
		Format:      esbuild.FormatIIFE,
		Platform:    esbuild.PlatformBrowser,
		Target:      esbuild.ES2020,
		Loader:      map[string]esbuild.Loader{".ts": esbuild.LoaderTS, ".mts": esbuild.LoaderTS},
	}
	if needMap {
		opts.Sourcemap = esbuild.SourceMapExternal
		opts.Outfile = name
	}
	result := esbuild.Build(opts)
	if len(result.Errors) > 0 {
		return "", "", fmt.Errorf("bundle %s: %s", name, result.Errors[0].Text)
	}
	var code, rawMap string
	for _, out := range result.OutputFiles {
		if strings.HasSuffix(out.Path, ".map") {
			rawMap = string(out.Contents)
		} else {
			code = string(out.Contents)
		}
	}
	if code == "" {
		return "", "", fmt.Errorf("bundle %s produced no code", name)
	}
	return code, rawMap, nil
}

func bundleLit2DRendererModule() (string, error) {
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		return "", fmt.Errorf("bundle lit2d renderer: unable to resolve source root")
	}
	entryPoint := filepath.Join(filepath.Dir(file), "..", "..", "client", "runtime", "lit2d", "renderer-wgpu.mts")
	result := esbuild.Build(esbuild.BuildOptions{
		EntryPoints:      []string{entryPoint},
		Bundle:           true,
		Write:            false,
		Format:           esbuild.FormatIIFE,
		GlobalName:       "__gosxLit2DRendererWGPU",
		Platform:         esbuild.PlatformBrowser,
		Target:           esbuild.ES2020,
		MinifyWhitespace: true,
		LegalComments:    esbuild.LegalCommentsNone,
		Loader:           map[string]esbuild.Loader{".ts": esbuild.LoaderTS, ".mts": esbuild.LoaderTS},
	})
	if len(result.Errors) > 0 {
		return "", fmt.Errorf("bundle lit2d renderer: %s", result.Errors[0].Text)
	}
	if len(result.OutputFiles) == 0 {
		return "", fmt.Errorf("bundle lit2d renderer produced no code")
	}
	return strings.TrimRight(string(result.OutputFiles[0].Contents), "\r\n"), nil
}

var (
	classicMTSExportDeclRE  = regexp.MustCompile(`^([ \t]*)export[ \t]+((?:async[ \t]+)?function|abstract[ \t]+class|const|let|var|class|type|interface|enum|declare)[ \t]+`)
	classicMTSExportBraceRE = regexp.MustCompile(`^([ \t]*)export[ \t]+\{([^}]*)\}[ \t]*;?[ \t]*$`)
)

// stripClassicMTSExports removes module-level ES export keywords from .mts
// sources that are concatenated into classic browser scripts (chunks with no
// sceneModuleEntry). It preserves the exact line count so sourcemaps remain
// aligned with the authoring source.
func stripClassicMTSExports(raw string) string {
	lines := strings.Split(raw, "\n")
	for i, line := range lines {
		if classicMTSExportDeclRE.MatchString(line) {
			lines[i] = classicMTSExportDeclRE.ReplaceAllString(line, "${1}${2} ")
			continue
		}
		if match := classicMTSExportBraceRE.FindStringSubmatch(line); match != nil {
			indent := match[1]
			var aliases []string
			for _, part := range strings.Split(match[2], ",") {
				item := strings.TrimSpace(part)
				if item == "" {
					continue
				}
				if fields := strings.Fields(item); len(fields) == 3 && fields[1] == "as" {
					aliases = append(aliases, "const "+fields[2]+" = "+fields[0]+";")
				}
			}
			if len(aliases) > 0 {
				lines[i] = indent + strings.Join(aliases, " ")
			} else {
				lines[i] = ""
			}
		}
	}
	return strings.Join(lines, "\n")
}

func transpileTypedChunk(entry output, sourceBodies []string) (string, error) {
	if module := sceneModuleEntry(entry.name); module != "" {
		code, _, err := bundleSceneModule(entry.name, module, false)
		return code, err
	}
	if len(sourceBodies) != len(entry.sources) {
		return "", fmt.Errorf("transpile %s: got %d source bodies for %d sources", entry.name, len(sourceBodies), len(entry.sources))
	}
	// An all-TypeScript chunk transpiles as one unit so its sources may be
	// fragments; see outputIsAllTypeScript. Any chunk holding a JavaScript
	// source keeps per-source transpilation.
	allTypeScript, err := outputIsAllTypeScript(entry)
	if err != nil {
		return "", err
	}
	if allTypeScript {
		copied := append([]string(nil), sourceBodies...)
		for i, src := range entry.sources {
			if src.rel == "../runtime/lit2d/renderer-wgpu-bundle.ts" {
				bundled, err := bundleLit2DRendererModule()
				if err != nil {
					return "", err
				}
				copied[i] = bundled
			} else if strings.HasSuffix(strings.ToLower(src.rel), ".mts") {
				copied[i] = stripClassicMTSExports(copied[i])
			}
		}
		sourceBodies = copied
		joined, starts := joinChunkSources(sourceBodies)
		labels := make([]string, 0, len(entry.sources))
		for _, src := range entry.sources {
			labels = append(labels, src.label)
		}
		code, _, err := transpileChunkBodyWithMap(entry, joined, labels, starts, false)
		if err != nil {
			return "", err
		}
		if !strings.HasSuffix(code, "\n") {
			code += "\n"
		}
		return code, nil
	}

	var b strings.Builder
	for index, src := range entry.sources {
		code, _, err := transpileSourceWithMap(src, sourceBodies[index], false)
		if err != nil {
			return "", err
		}
		b.WriteString(code)
		b.WriteByte('\n')
	}
	return b.String(), nil
}

// decodeVLQSegment decodes one comma-free base64 VLQ run from a source map
// mappings string into its delta fields, in field order (see the Source Map
// v3 spec: generatedColumn, sourceIndex, sourceLine, sourceColumn, name).
func decodeVLQSegment(segment string) ([]int, error) {
	const continuationBit = 32
	var fields []int
	value, shift := 0, 0
	for i := 0; i < len(segment); i++ {
		digit := strings.IndexByte(base64Chars, segment[i])
		if digit < 0 {
			return nil, fmt.Errorf("source map segment %q holds a byte that is not a base64 digit: %q", segment, segment[i])
		}
		value |= (digit & 31) << shift
		if digit&continuationBit != 0 {
			shift += 5
			continue
		}
		signed := value >> 1
		if value&1 != 0 {
			signed = -signed
		}
		fields = append(fields, signed)
		value, shift = 0, 0
	}
	return fields, nil
}

// firstOriginalLinePerGeneratedLine decodes one esbuild per-source transpile
// map and returns, for each generated (erased) line, the 0-based original
// line its first mapped token names, or -1 when a generated line names no
// source position. buildCompactedBundle composes this per-source result into
// the bundle's hand-rolled, line-only compacted map, so a chunk still reports
// diagnostics against the original .ts file and line after type erasure has
// shifted its lines.
func firstOriginalLinePerGeneratedLine(mappings string) ([]int, error) {
	var origins []int
	sourceLine := 0
	for _, lineSegments := range strings.Split(mappings, ";") {
		found := -1
		if lineSegments != "" {
			for _, segment := range strings.Split(lineSegments, ",") {
				fields, err := decodeVLQSegment(segment)
				if err != nil {
					return nil, err
				}
				if len(fields) < 3 {
					continue
				}
				sourceLine += fields[2]
				if found < 0 {
					found = sourceLine
				}
			}
		}
		origins = append(origins, found)
	}
	return origins, nil
}
