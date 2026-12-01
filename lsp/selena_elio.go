package lsp

import (
	"fmt"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"

	sellsp "m31labs.dev/selena/lsp"
)

// CrossLanguageDoc represents an in-memory or on-disk source document
// participating in cross-language LSP analysis (.gsx, .go, .sel, .elio).
type CrossLanguageDoc struct {
	Path   string
	Source []byte
}

// SelenaParamSymbol describes a Selena `param` uniform or `context` input.
type SelenaParamSymbol struct {
	Name    string
	Kind    string // "param" | "context"
	Type    string
	Default string
	Line    int
	File    string
}

// SelenaMaterialSymbol describes a parsed `.sel` material block.
type SelenaMaterialSymbol struct {
	Name          string
	Base          string
	Params        []SelenaParamSymbol
	Context       []SelenaParamSymbol
	HasSurface    bool
	SurfaceParams string
	SurfaceReturn string
	Functions     []string
	Line          int
	File          string
}

// ElioFieldSymbol describes a field inside an Elio `struct`.
type ElioFieldSymbol struct {
	Name string
	Type string
	Line int
}

// ElioBindingSymbol describes a `@group(g) @binding(b)` resource binding in
// an `.elio` compute module.
type ElioBindingSymbol struct {
	Group     int
	Binding   int
	Qualifier string // "uniform" | "storage"
	Access    string // "read" | "read_write" | ""
	Name      string
	Type      string
	Line      int
	File      string
}

// ElioKernelSymbol describes an Elio `@workgroup(...) kernel` entrypoint.
type ElioKernelSymbol struct {
	Name      string
	Workgroup [3]int
	HasWG     bool
	Params    string
	Line      int
	File      string
}

// ElioModuleSymbol describes symbols indexed from one `.elio` file.
type ElioModuleSymbol struct {
	File     string
	Structs  map[string][]ElioFieldSymbol
	Bindings []ElioBindingSymbol
	Kernels  []ElioKernelSymbol
}

// CrossLanguageIndex aggregates Selena materials/uniforms, Elio compute
// bindings/kernels, and Scene3D/@scene3d properties across workspace files.
type CrossLanguageIndex struct {
	Materials  map[string]SelenaMaterialSymbol
	ElioByFile map[string]ElioModuleSymbol
	Bindings   map[string]ElioBindingSymbol
	Kernels    map[string]ElioKernelSymbol
}

var (
	selMaterialRe = regexp.MustCompile(`^\s*material\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+extends\s+([A-Za-z_][A-Za-z0-9_]*))?\s*\{`)
	selParamRe    = regexp.MustCompile(`^\s*param\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([A-Za-z_][A-Za-z0-9_]*)(?:\s*=\s*(.+))?$`)
	selContextRe  = regexp.MustCompile(`^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([A-Za-z_][A-Za-z0-9_]*)\s*$`)
	selSurfaceRe  = regexp.MustCompile(`^\s*surface\s*\(([^)]*)\)\s*(?:->\s*([A-Za-z_][A-Za-z0-9_]*))?\s*\{`)
	selFnRe       = regexp.MustCompile(`^\s*fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(`)

	elioStructRe   = regexp.MustCompile(`^\s*struct\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{`)
	elioFieldRe    = regexp.MustCompile(`^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^;]+);`)
	elioGroupRe    = regexp.MustCompile(`@group\(\s*(-?\d+)\s*\)`)
	elioBindingRe  = regexp.MustCompile(`@binding\(\s*(-?\d+)\s*\)`)
	elioBindingVar = regexp.MustCompile(`\b(uniform|storage)\s+(?:(read_write|read)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^;]+);`)
	elioWorkgroup  = regexp.MustCompile(`@workgroup\(\s*([^)]*)\s*\)`)
	elioKernelRe   = regexp.MustCompile(`\bkernel\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*\{`)

	scene3DDirectiveRe = regexp.MustCompile(`@scene3d\s*\(([^)]*)\)`)
	scene3DCommentRe   = regexp.MustCompile(`//\s*@scene3d\b(.*)$`)
	elioRefLiteralRe   = regexp.MustCompile(`"gosx:elio:([^"]*)"`)
	materialKVRe       = regexp.MustCompile(`(?:material|Material)\s*[:=]\s*"([A-Za-z_][A-Za-z0-9_]*)"`)
)

var elioBuiltinTypes = map[string]string{
	"f32":    "32-bit IEEE-754 floating-point scalar",
	"f16":    "16-bit floating-point scalar",
	"i32":    "32-bit signed integer scalar",
	"u32":    "32-bit unsigned integer scalar",
	"bool":   "Boolean scalar",
	"vec2":   "2-component vector",
	"vec3":   "3-component vector",
	"vec4":   "4-component vector",
	"vec2f":  "2-component f32 vector",
	"vec3f":  "3-component f32 vector",
	"vec4f":  "4-component f32 vector",
	"vec2u":  "2-component u32 vector",
	"vec3u":  "3-component u32 vector",
	"vec4u":  "4-component u32 vector",
	"mat3x3": "3x3 floating-point matrix",
	"mat4x4": "4x4 floating-point matrix",
}

var elioBuiltinDocs = map[string]attrDoc{
	"@group":               {Name: "@group(n)", Detail: "Elio/WGSL bind group attribute", Doc: "Assigns the uniform or storage resource to GPU bind group index `n`."},
	"@binding":             {Name: "@binding(n)", Detail: "Elio/WGSL binding slot attribute", Doc: "Assigns the resource to binding slot `n` inside its `@group`."},
	"@workgroup":           {Name: "@workgroup(x, y, z)", Detail: "Elio compute workgroup size", Doc: "Specifies compute shader threadgroup dimensions `(x, y, z)` (product <= 256 for baseline WebGPU)."},
	"kernel":               {Name: "kernel", Detail: "Elio compute kernel declaration", Doc: "Declares a GPU compute kernel entrypoint accepting invocation coordinates such as `gid: global_invocation_id`."},
	"uniform":              {Name: "uniform", Detail: "Elio uniform buffer binding", Doc: "Read-only GPU uniform buffer bound via `@group(g) @binding(b)`."},
	"storage":              {Name: "storage", Detail: "Elio storage buffer binding", Doc: "GPU storage buffer (`read` or `read_write`) bound via `@group(g) @binding(b)`."},
	"global_invocation_id": {Name: "global_invocation_id", Detail: "vec3<u32> builtin", Doc: "Global 3D invocation thread coordinate across all dispatched workgroups."},
	"local_invocation_id":  {Name: "local_invocation_id", Detail: "vec3<u32> builtin", Doc: "Thread coordinate within the current `@workgroup`."},
	"workgroup_id":         {Name: "workgroup_id", Detail: "vec3<u32> builtin", Doc: "Index of the current workgroup within the dispatch grid."},
	"workgroupBarrier":     {Name: "workgroupBarrier()", Detail: "fn()", Doc: "Synchronizes execution and workgroup-shared memory across all threads in a workgroup."},
	"storageBarrier":       {Name: "storageBarrier()", Detail: "fn()", Doc: "Synchronizes storage buffer memory accesses across threads in a workgroup."},
}

var selenaKeywordDocs = map[string]attrDoc{
	"material":    {Name: "material", Detail: "Selena material block", Doc: "Declares a Selena surface shader material (`material Name [extends Base] { ... }`)."},
	"extends":     {Name: "extends", Detail: "Selena material inheritance", Doc: "Inherits `param`, `context`, and `super.surface(geo)` from a base Selena material."},
	"param":       {Name: "param", Detail: "Selena uniform parameter", Doc: "Declares a hot-swappable material uniform (`param name : type = default`)."},
	"context":     {Name: "context", Detail: "Selena engine context block", Doc: "Declares Scene3D engine-provided inputs (`time`, `sunDir`, `sunColor`, `ambient`)."},
	"surface":     {Name: "surface(geo) -> color", Detail: "Selena surface evaluation block", Doc: "Evaluates shaded surface output from geometry inputs `geo` (worldNormal, worldPos, uv, viewDir)."},
	"worldNormal": {Name: "geo.worldNormal", Detail: "vec3", Doc: "Interpolated world-space surface normal."},
	"worldPos":    {Name: "geo.worldPos", Detail: "vec3", Doc: "World-space fragment position."},
	"localNormal": {Name: "geo.localNormal", Detail: "vec3", Doc: "Object-space surface normal."},
	"localPos":    {Name: "geo.localPos", Detail: "vec3", Doc: "Object-space fragment position."},
	"uv":          {Name: "geo.uv", Detail: "vec2", Doc: "Primary texture coordinate."},
	"viewDir":     {Name: "geo.viewDir", Detail: "vec3", Doc: "Normalized vector from fragment toward the active camera."},
}

var extraScene3DProps = []attrDoc{
	{Name: "preferWebGPU", Detail: "bool", Doc: "@scene3d: Prefer WebGPU backend when supported by the browser"},
	{Name: "adaptiveQuality", Detail: "bool", Doc: "@scene3d: Enable adaptive DPR and post-FX quality governor"},
	{Name: "clusteredLighting", Detail: "bool", Doc: "@scene3d: Enable WebGPU clustered light culling"},
	{Name: "shadowAtlas", Detail: "bool", Doc: "@scene3d: Pack directional/spot shadows into the shared WebGPU shadow atlas"},
	{Name: "volumetrics", Detail: "bool", Doc: "@scene3d: Enable volumetric fog and light shaft pass"},
	{Name: "wboit", Detail: "bool", Doc: "@scene3d: Enable weighted blended order-independent transparency"},
	{Name: "taau", Detail: "bool", Doc: "@scene3d: Enable Temporal Anti-Aliasing & Upsampling pass"},
	{Name: "visBuffer", Detail: "bool", Doc: "@scene3d: Enable GPU-driven Visibility Buffer + meshlet culling"},
	{Name: "shaderBackend", Detail: "string", Doc: `@scene3d: Surface shader backend ("selena" | "pbr")`},
	{Name: "customUniforms", Detail: "map[string]any", Doc: "@scene3d: Selena material uniform overrides"},
	{Name: "computeGraphs", Detail: "[]scene.ComputeGraph", Doc: "@scene3d: Elio GPU compute pass graphs"},
	{Name: "roughness", Detail: "float64", Doc: "@scene3d: PBR surface roughness clamped to [0.0, 1.0]"},
	{Name: "metalness", Detail: "float64", Doc: "@scene3d: PBR metallic factor clamped to [0.0, 1.0]"},
	{Name: "opacity", Detail: "float64", Doc: "@scene3d: Surface opacity clamped to [0.0, 1.0]"},
	{Name: "intensity", Detail: "float64", Doc: "@scene3d: Light or effect intensity (>= 0)"},
	{Name: "exposure", Detail: "float64", Doc: "@scene3d: Tone-mapper exposure multiplier"},
}

// BuildCrossLanguageIndex parses all provided docs (plus sibling .sel/.elio
// files in the same directory when present on disk) into a unified symbol
// index for cross-language completion, hover, and diagnostics.
func BuildCrossLanguageIndex(primaryPath string, primarySource []byte, workspaceDocs ...CrossLanguageDoc) *CrossLanguageIndex {
	idx := &CrossLanguageIndex{
		Materials:  make(map[string]SelenaMaterialSymbol),
		ElioByFile: make(map[string]ElioModuleSymbol),
		Bindings:   make(map[string]ElioBindingSymbol),
		Kernels:    make(map[string]ElioKernelSymbol),
	}

	seenPaths := make(map[string]struct{})
	addDoc := func(path string, src []byte) {
		clean := filepath.Clean(path)
		if path != "" {
			seenPaths[clean] = struct{}{}
		}
		switch strings.ToLower(filepath.Ext(path)) {
		case ".sel":
			for _, mat := range parseSelenaSymbols(path, string(src)) {
				idx.Materials[mat.Name] = mat
			}
		case ".elio":
			mod := parseElioSymbols(path, string(src))
			idx.ElioByFile[path] = mod
			for _, b := range mod.Bindings {
				idx.Bindings[b.Name] = b
			}
			for _, k := range mod.Kernels {
				idx.Kernels[k.Name] = k
			}
		}
	}

	if primaryPath != "" || len(primarySource) > 0 {
		addDoc(primaryPath, primarySource)
	}
	for _, d := range workspaceDocs {
		addDoc(d.Path, d.Source)
	}

	// Best-effort discovery of sibling .sel/.elio files on disk when primaryPath
	// is a real workspace path.
	if primaryPath != "" {
		dir := filepath.Dir(primaryPath)
		if entries, err := os.ReadDir(dir); err == nil {
			for _, e := range entries {
				if e.IsDir() {
					continue
				}
				ext := strings.ToLower(filepath.Ext(e.Name()))
				if ext != ".sel" && ext != ".elio" {
					continue
				}
				full := filepath.Join(dir, e.Name())
				if _, seen := seenPaths[filepath.Clean(full)]; seen {
					continue
				}
				if data, err := os.ReadFile(full); err == nil {
					addDoc(full, data)
				}
			}
		}
	}

	return idx
}

func parseSelenaSymbols(path, text string) []SelenaMaterialSymbol {
	lines := strings.Split(text, "\n")
	var out []SelenaMaterialSymbol
	var cur *SelenaMaterialSymbol
	inContext := false
	braceDepth := 0

	flushCur := func() {
		if cur != nil {
			out = append(out, *cur)
			cur = nil
		}
		inContext = false
	}

	for i, line := range lines {
		lineNum := i + 1
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "//") {
			continue
		}
		if cur == nil {
			if m := selMaterialRe.FindStringSubmatch(line); m != nil {
				cur = &SelenaMaterialSymbol{
					Name: m[1],
					Base: m[2],
					Line: lineNum,
					File: path,
				}
				braceDepth = strings.Count(line, "{") - strings.Count(line, "}")
				if braceDepth <= 0 {
					flushCur()
				}
			}
			continue
		}

		braceDepth += strings.Count(line, "{") - strings.Count(line, "}")
		if strings.HasPrefix(trimmed, "context") && strings.Contains(trimmed, "{") {
			inContext = true
			continue
		}
		if inContext {
			if strings.HasPrefix(trimmed, "}") {
				inContext = false
			} else if m := selContextRe.FindStringSubmatch(line); m != nil {
				cur.Context = append(cur.Context, SelenaParamSymbol{
					Name: m[1],
					Kind: "context",
					Type: m[2],
					Line: lineNum,
					File: path,
				})
			}
		} else {
			if m := selParamRe.FindStringSubmatch(line); m != nil {
				cur.Params = append(cur.Params, SelenaParamSymbol{
					Name:    m[1],
					Kind:    "param",
					Type:    m[2],
					Default: strings.TrimSpace(m[3]),
					Line:    lineNum,
					File:    path,
				})
			} else if m := selSurfaceRe.FindStringSubmatch(line); m != nil {
				cur.HasSurface = true
				cur.SurfaceParams = strings.TrimSpace(m[1])
				cur.SurfaceReturn = strings.TrimSpace(m[2])
				if cur.SurfaceReturn == "" {
					cur.SurfaceReturn = "color"
				}
			} else if m := selFnRe.FindStringSubmatch(line); m != nil {
				cur.Functions = append(cur.Functions, m[1])
			}
		}

		if braceDepth <= 0 {
			flushCur()
		}
	}
	flushCur()
	return out
}

func parseElioSymbols(path, text string) ElioModuleSymbol {
	mod := ElioModuleSymbol{
		File:    path,
		Structs: make(map[string][]ElioFieldSymbol),
	}
	lines := strings.Split(text, "\n")
	inStruct := ""
	structDepth := 0

	for i, line := range lines {
		lineNum := i + 1
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "//") || trimmed == "" {
			continue
		}
		if inStruct != "" {
			structDepth += strings.Count(line, "{") - strings.Count(line, "}")
			if m := elioFieldRe.FindStringSubmatch(line); m != nil {
				mod.Structs[inStruct] = append(mod.Structs[inStruct], ElioFieldSymbol{
					Name: m[1],
					Type: strings.TrimSpace(m[2]),
					Line: lineNum,
				})
			}
			if structDepth <= 0 {
				inStruct = ""
			}
			continue
		}

		if m := elioStructRe.FindStringSubmatch(line); m != nil {
			inStruct = m[1]
			mod.Structs[inStruct] = nil
			structDepth = strings.Count(line, "{") - strings.Count(line, "}")
			if structDepth <= 0 {
				inStruct = ""
			}
			continue
		}

		if bm := elioBindingVar.FindStringSubmatch(line); bm != nil {
			group, binding := -1, -1
			if gm := elioGroupRe.FindStringSubmatch(line); gm != nil {
				group, _ = strconv.Atoi(gm[1])
			}
			if bdm := elioBindingRe.FindStringSubmatch(line); bdm != nil {
				binding, _ = strconv.Atoi(bdm[1])
			}
			mod.Bindings = append(mod.Bindings, ElioBindingSymbol{
				Group:     group,
				Binding:   binding,
				Qualifier: bm[1],
				Access:    bm[2],
				Name:      bm[3],
				Type:      strings.TrimSpace(bm[4]),
				Line:      lineNum,
				File:      path,
			})
			continue
		}

		if km := elioKernelRe.FindStringSubmatch(line); km != nil {
			var wg [3]int
			hasWG := false
			if wm := elioWorkgroup.FindStringSubmatch(line); wm != nil {
				hasWG = true
				wg = parseWorkgroupArgs(wm[1])
			}
			mod.Kernels = append(mod.Kernels, ElioKernelSymbol{
				Name:      km[1],
				Workgroup: wg,
				HasWG:     hasWG,
				Params:    strings.TrimSpace(km[2]),
				Line:      lineNum,
				File:      path,
			})
		}
	}
	return mod
}

func parseWorkgroupArgs(raw string) [3]int {
	wg := [3]int{1, 1, 1}
	parts := strings.Split(raw, ",")
	for i := 0; i < len(parts) && i < 3; i++ {
		val, err := strconv.Atoi(strings.TrimSpace(parts[i]))
		if err != nil {
			wg[i] = 0
		} else {
			wg[i] = val
		}
	}
	return wg
}

// AnalyzeCrossLanguage computes semantic diagnostics for .gsx, .go, .sel, and
// .elio files, including cross-language validation against workspace Selena
// materials/uniforms, Elio compute bindings, and @scene3d properties.
func AnalyzeCrossLanguage(path string, source []byte, workspaceDocs ...CrossLanguageDoc) []Diagnostic {
	idx := BuildCrossLanguageIndex(path, source, workspaceDocs...)
	ext := strings.ToLower(filepath.Ext(path))

	switch ext {
	case ".elio":
		return analyzeElioSource(path, string(source))
	case ".sel":
		return analyzeSelenaCrossLanguage(path, string(source), idx)
	case ".go":
		diags := analyzeGoSyntax(path, source)
		diags = append(diags, analyzeCrossRefsInSource(path, string(source), idx)...)
		return diags
	default: // .gsx or unknown
		diags := Analyze(path, source)
		diags = append(diags, analyzeCrossRefsInSource(path, string(source), idx)...)
		return diags
	}
}

func analyzeGoSyntax(path string, source []byte) []Diagnostic {
	fset := token.NewFileSet()
	_, err := parser.ParseFile(fset, path, source, parser.AllErrors)
	if err == nil {
		return nil
	}
	return []Diagnostic{{
		Range:    zeroRange(),
		Severity: SeverityError,
		Source:   "go",
		Message:  err.Error(),
	}}
}

func analyzeElioSource(path, text string) []Diagnostic {
	var diags []Diagnostic
	lines := strings.Split(text, "\n")
	mod := parseElioSymbols(path, text)

	// 1. Check brace balance.
	depth := 0
	for _, ch := range text {
		switch ch {
		case '{':
			depth++
		case '}':
			depth--
		}
	}
	if depth != 0 {
		diags = append(diags, Diagnostic{
			Range:    zeroRange(),
			Severity: SeverityError,
			Source:   "elio",
			Message:  "[ELIO1003] unbalanced braces in Elio compute module",
		})
	}

	// 2. Duplicate @group/@binding slots and binding/type validation.
	type slotKey struct{ g, b int }
	usedSlots := make(map[slotKey]ElioBindingSymbol)
	for _, b := range mod.Bindings {
		r := lineRange(lines, b.Line)
		if b.Group < 0 || b.Binding < 0 {
			diags = append(diags, Diagnostic{
				Range:    r,
				Severity: SeverityError,
				Source:   "elio",
				Message:  fmt.Sprintf("[ELIO1003] binding %q requires valid non-negative @group(g) and @binding(b)", b.Name),
			})
		} else {
			key := slotKey{b.Group, b.Binding}
			if prev, dup := usedSlots[key]; dup {
				diags = append(diags, Diagnostic{
					Range:    r,
					Severity: SeverityError,
					Source:   "elio",
					Message:  fmt.Sprintf("[ELIO1001] duplicate resource binding @group(%d) @binding(%d) for %q (already bound to %q on line %d)", b.Group, b.Binding, b.Name, prev.Name, prev.Line),
				})
			} else {
				usedSlots[key] = b
			}
		}

		if !isKnownElioType(b.Type, mod.Structs) {
			diags = append(diags, Diagnostic{
				Range:    r,
				Severity: SeverityError,
				Source:   "elio",
				Message:  fmt.Sprintf("[ELIO1004] undefined type %q for binding %q", b.Type, b.Name),
			})
		}
	}

	// 3. Struct field type validation.
	for structName, fields := range mod.Structs {
		for _, f := range fields {
			if !isKnownElioType(f.Type, mod.Structs) {
				diags = append(diags, Diagnostic{
					Range:    lineRange(lines, f.Line),
					Severity: SeverityError,
					Source:   "elio",
					Message:  fmt.Sprintf("[ELIO1004] undefined type %q in struct %s.%s", f.Type, structName, f.Name),
				})
			}
		}
	}

	// 4. Kernel @workgroup & invocation ID validation.
	for _, k := range mod.Kernels {
		r := lineRange(lines, k.Line)
		if !k.HasWG {
			diags = append(diags, Diagnostic{
				Range:    r,
				Severity: SeverityWarning,
				Source:   "elio",
				Message:  fmt.Sprintf("[ELIO1005] kernel %q should specify @workgroup(x, y[, z])", k.Name),
			})
		} else {
			prod := k.Workgroup[0] * k.Workgroup[1] * k.Workgroup[2]
			if k.Workgroup[0] <= 0 || k.Workgroup[1] <= 0 || k.Workgroup[2] <= 0 || prod > 256 {
				diags = append(diags, Diagnostic{
					Range:    r,
					Severity: SeverityError,
					Source:   "elio",
					Message:  fmt.Sprintf("[ELIO1002] invalid @workgroup(%d, %d, %d) on kernel %q: dimensions must be > 0 and product <= 256", k.Workgroup[0], k.Workgroup[1], k.Workgroup[2], k.Name),
				})
			}
		}
		if !strings.Contains(k.Params, "global_invocation_id") && !strings.Contains(k.Params, "local_invocation_id") {
			diags = append(diags, Diagnostic{
				Range:    r,
				Severity: SeverityWarning,
				Source:   "elio",
				Message:  fmt.Sprintf("[ELIO1005] kernel %q has no invocation ID parameter (expected e.g. gid: global_invocation_id)", k.Name),
			})
		}
	}

	// 5. Orphaned @group/@binding attributes without uniform/storage.
	for i, line := range lines {
		if (elioGroupRe.MatchString(line) || elioBindingRe.MatchString(line)) && !elioBindingVar.MatchString(line) {
			diags = append(diags, Diagnostic{
				Range:    lineRange(lines, i+1),
				Severity: SeverityError,
				Source:   "elio",
				Message:  "[ELIO1003] @group/@binding attribute must precede a uniform or storage declaration",
			})
		}
	}

	return diags
}

func isKnownElioType(typ string, structs map[string][]ElioFieldSymbol) bool {
	t := strings.TrimSpace(typ)
	t = strings.TrimPrefix(t, "[]")
	if _, ok := elioBuiltinTypes[t]; ok {
		return true
	}
	if _, ok := structs[t]; ok {
		return true
	}
	if strings.HasPrefix(t, "array<") || strings.HasPrefix(t, "atomic<") {
		return true
	}
	return false
}

func analyzeSelenaCrossLanguage(path, text string, idx *CrossLanguageIndex) []Diagnostic {
	sess := sellsp.NewSession(sellsp.Options{})
	uri := "file://" + path
	if path == "" {
		uri = "file:///memory.sel"
	}
	selDiags := sess.Update(uri, text)
	diags := make([]Diagnostic, 0, len(selDiags))
	for _, d := range selDiags {
		msg := d.Message
		if d.Code != "" {
			msg = "[" + d.Code + "] " + msg
		}
		diags = append(diags, Diagnostic{
			Range: Range{
				Start: Position{Line: d.Range.Start.Line, Character: d.Range.Start.Character},
				End:   Position{Line: d.Range.End.Line, Character: d.Range.End.Character},
			},
			Severity: d.Severity,
			Source:   "selena",
			Message:  msg,
		})
	}

	lines := strings.Split(text, "\n")
	for _, mat := range parseSelenaSymbols(path, text) {
		seenNames := make(map[string]int)
		for _, p := range mat.Params {
			if prev, dup := seenNames[p.Name]; dup {
				diags = append(diags, Diagnostic{
					Range:    lineRange(lines, p.Line),
					Severity: SeverityError,
					Source:   "selena",
					Message:  fmt.Sprintf("[SEL3001] duplicate uniform param %q in material %s (first declared on line %d)", p.Name, mat.Name, prev),
				})
			} else {
				seenNames[p.Name] = p.Line
			}
		}
		if mat.Base != "" {
			if _, ok := idx.Materials[mat.Base]; !ok {
				diags = append(diags, Diagnostic{
					Range:    lineRange(lines, mat.Line),
					Severity: SeverityError,
					Source:   "selena",
					Message:  fmt.Sprintf("[SEL3002] material %s extends unknown base material %q", mat.Name, mat.Base),
				})
			}
		}
		if mat.HasSurface && !surfaceBlockHasReturn(lines, mat.Line) {
			diags = append(diags, Diagnostic{
				Range:    lineRange(lines, mat.Line),
				Severity: SeverityWarning,
				Source:   "selena",
				Message:  fmt.Sprintf("[SEL3003] surface block in material %s should return a %s value", mat.Name, mat.SurfaceReturn),
			})
		}
	}
	return diags
}

func surfaceBlockHasReturn(lines []string, materialStartLine int) bool {
	inSurface := false
	depth := 0
	for i := max(0, materialStartLine-1); i < len(lines); i++ {
		line := lines[i]
		if !inSurface {
			if selSurfaceRe.MatchString(line) {
				inSurface = true
				depth = strings.Count(line, "{") - strings.Count(line, "}")
				if strings.Contains(line, "return ") {
					return true
				}
				if depth <= 0 {
					return false
				}
			}
			continue
		}
		if strings.Contains(line, "return ") || strings.TrimSpace(line) == "return" {
			return true
		}
		depth += strings.Count(line, "{") - strings.Count(line, "}")
		if depth <= 0 {
			return false
		}
	}
	return true
}

func analyzeCrossRefsInSource(path, text string, idx *CrossLanguageIndex) []Diagnostic {
	var diags []Diagnostic
	lines := strings.Split(text, "\n")

	for i, line := range lines {
		lineNum := i + 1
		// 1. Validate "gosx:elio:<graph>:<export>" references.
		for _, m := range elioRefLiteralRe.FindAllStringSubmatch(line, -1) {
			rest := m[1]
			parts := strings.Split(rest, ":")
			if len(parts) != 2 || strings.TrimSpace(parts[0]) == "" || strings.TrimSpace(parts[1]) == "" {
				diags = append(diags, Diagnostic{
					Range:    lineRange(lines, lineNum),
					Severity: SeverityError,
					Source:   "elio",
					Message:  fmt.Sprintf(`[ELIO2001] malformed Elio resource reference "gosx:elio:%s" (expected gosx:elio:<graph>:<export>)`, rest),
				})
				continue
			}
			exportName := strings.TrimSpace(parts[1])
			if len(idx.Bindings) > 0 {
				if _, ok := idx.Bindings[exportName]; !ok {
					diags = append(diags, Diagnostic{
						Range:    lineRange(lines, lineNum),
						Severity: SeverityWarning,
						Source:   "elio",
						Message:  fmt.Sprintf(`[ELIO2002] Elio resource export %q not found in indexed .elio compute bindings`, exportName),
					})
				}
			}
		}

		// 2. Validate Selena material references when workspace .sel files exist.
		if len(idx.Materials) > 0 {
			if mm := materialKVRe.FindStringSubmatch(line); mm != nil {
				matName := mm[1]
				if _, ok := idx.Materials[matName]; !ok && (strings.Contains(line, "selena") || strings.Contains(text, `shaderBackend="selena"`) || strings.Contains(text, `ShaderBackend: "selena"`)) {
					diags = append(diags, Diagnostic{
						Range:    lineRange(lines, lineNum),
						Severity: SeverityError,
						Source:   "selena",
						Message:  fmt.Sprintf("[SEL3004] Selena material %q is not defined in workspace .sel files", matName),
					})
				}
			}
		}

		// 3. Validate @scene3d(...) directives & scalar bounds.
		for _, dm := range scene3DDirectiveRe.FindAllStringSubmatch(line, -1) {
			for _, prop := range strings.Split(dm[1], ",") {
				kv := strings.SplitN(strings.TrimSpace(prop), "=", 2)
				key := strings.TrimSpace(kv[0])
				if key == "" {
					continue
				}
				if !isKnownScene3DProp(key) {
					diags = append(diags, Diagnostic{
						Range:    lineRange(lines, lineNum),
						Severity: SeverityWarning,
						Source:   "scene3d",
						Message:  fmt.Sprintf("[SCENE3D1001] unknown @scene3d property %q", key),
					})
					continue
				}
				if len(kv) == 2 {
					diags = append(diags, validateScene3DPropValue(key, strings.TrimSpace(kv[1]), lineRange(lines, lineNum))...)
				}
			}
		}

		// Check scalar bounds on roughness/metalness/opacity in GSX attributes or Go literals.
		for _, prop := range []string{"roughness", "metalness", "opacity"} {
			if val, ok := extractNumericKVOnLine(line, prop); ok && (val < 0 || val > 1) {
				diags = append(diags, Diagnostic{
					Range:    lineRange(lines, lineNum),
					Severity: SeverityWarning,
					Source:   "scene3d",
					Message:  fmt.Sprintf("[SCENE3D1002] @scene3d property %s=%.3g should be within [0, 1]", prop, val),
				})
			}
		}
	}

	// 4. Validate CustomUniforms keys against referenced Selena material params.
	if len(idx.Materials) > 0 {
		diags = append(diags, validateUniformKeysAgainstSelena(text, lines, idx)...)
	}

	_ = path
	return diags
}

func validateUniformKeysAgainstSelena(text string, lines []string, idx *CrossLanguageIndex) []Diagnostic {
	var diags []Diagnostic
	matMatches := materialKVRe.FindAllStringSubmatch(text, -1)
	if len(matMatches) != 1 {
		return nil
	}
	mat, ok := idx.Materials[matMatches[0][1]]
	if !ok {
		return nil
	}
	allowed := collectMaterialParamSet(mat, idx, map[string]bool{})
	uniformLineRe := regexp.MustCompile(`(?:customUniforms|CustomUniforms)\s*[:=].*?"([A-Za-z_][A-Za-z0-9_]*)"\s*:`)
	for i, line := range lines {
		if m := uniformLineRe.FindStringSubmatch(line); m != nil {
			key := m[1]
			if !allowed[key] {
				diags = append(diags, Diagnostic{
					Range:    lineRange(lines, i+1),
					Severity: SeverityWarning,
					Source:   "selena",
					Message:  fmt.Sprintf("[SEL3005] uniform %q is not declared as a param on Selena material %s", key, mat.Name),
				})
			}
		}
	}
	return diags
}

func collectMaterialParamSet(mat SelenaMaterialSymbol, idx *CrossLanguageIndex, visited map[string]bool) map[string]bool {
	out := make(map[string]bool)
	if visited[mat.Name] {
		return out
	}
	visited[mat.Name] = true
	for _, p := range mat.Params {
		out[p.Name] = true
	}
	if mat.Base != "" {
		if base, ok := idx.Materials[mat.Base]; ok {
			for k := range collectMaterialParamSet(base, idx, visited) {
				out[k] = true
			}
		}
	}
	return out
}

func isKnownScene3DProp(name string) bool {
	for _, p := range extraScene3DProps {
		if strings.EqualFold(p.Name, name) {
			return true
		}
	}
	for _, attrs := range scene3DTagAttrs {
		for _, a := range attrs {
			if strings.EqualFold(a.Name, name) {
				return true
			}
		}
	}
	return false
}

func validateScene3DPropValue(key, rawVal string, r Range) []Diagnostic {
	switch strings.ToLower(key) {
	case "roughness", "metalness", "opacity":
		v, err := strconv.ParseFloat(rawVal, 64)
		if err == nil && (v < 0 || v > 1) {
			return []Diagnostic{{
				Range:    r,
				Severity: SeverityWarning,
				Source:   "scene3d",
				Message:  fmt.Sprintf("[SCENE3D1002] @scene3d property %s=%.3g should be within [0, 1]", key, v),
			}}
		}
	}
	return nil
}

func extractNumericKVOnLine(line, key string) (float64, bool) {
	re := regexp.MustCompile(`(?i)\b` + regexp.QuoteMeta(key) + `\b\s*(?::\s*|=\s*\{?)\s*(-?\d+(?:\.\d+)?)`)
	m := re.FindStringSubmatch(line)
	if m == nil {
		return 0, false
	}
	v, err := strconv.ParseFloat(m[1], 64)
	if err != nil {
		return 0, false
	}
	return v, true
}

func lineRange(lines []string, oneBasedLine int) Range {
	lineIdx := clampZeroBased(oneBasedLine - 1)
	lineLen := 1
	if lineIdx < len(lines) && len(lines[lineIdx]) > 0 {
		lineLen = len(lines[lineIdx])
	}
	return Range{
		Start: Position{Line: lineIdx, Character: 0},
		End:   Position{Line: lineIdx, Character: lineLen},
	}
}

// CompleteCrossLanguage returns cross-language LSP completion items at pos for
// .gsx, .go, .sel, and .elio documents.
func CompleteCrossLanguage(path string, source []byte, pos Position, workspaceDocs ...CrossLanguageDoc) []CompletionItem {
	idx := BuildCrossLanguageIndex(path, source, workspaceDocs...)
	text := string(source)
	offset := positionOffset(text, pos)
	if offset < 0 {
		offset = 0
	}
	if offset > len(text) {
		offset = len(text)
	}

	ext := strings.ToLower(filepath.Ext(path))
	switch ext {
	case ".elio":
		return completeElioAt(text, offset, idx.ElioByFile[path])
	case ".sel":
		return completeSelenaAt(path, text, pos, offset, idx)
	default:
		return completeGoOrGSXCrossLanguage(path, source, text, pos, offset, idx)
	}
}

func completeElioAt(text string, offset int, mod ElioModuleSymbol) []CompletionItem {
	// 1. Struct field dot completion (e.g. `tile.`).
	if ident, prefix, ok := detectSimpleDot(text, offset); ok {
		var structType string
		for _, b := range mod.Bindings {
			if b.Name == ident {
				structType = b.Type
				break
			}
		}
		if fields, exists := mod.Structs[structType]; exists {
			var items []CompletionItem
			for _, f := range fields {
				if matchesPrefix(f.Name, prefix) {
					items = append(items, CompletionItem{
						Label:         f.Name,
						Kind:          completionKindField,
						Detail:        f.Type,
						Documentation: structType + "." + f.Name + " : " + f.Type,
					})
				}
			}
			return items
		}
	}

	prefix, hasAt := wordPrefixWithAt(text, offset)
	var items []CompletionItem
	seen := make(map[string]struct{})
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

	if hasAt {
		add("@group(0)", completionKindProperty, "Elio bind group", elioBuiltinDocs["@group"].Doc)
		add("@binding(0)", completionKindProperty, "Elio binding slot", elioBuiltinDocs["@binding"].Doc)
		add("@workgroup(8, 8)", completionKindProperty, "Elio compute workgroup size", elioBuiltinDocs["@workgroup"].Doc)
		return items
	}

	for _, b := range mod.Bindings {
		add(b.Name, completionKindField, fmt.Sprintf("@group(%d) @binding(%d) %s : %s", b.Group, b.Binding, b.Qualifier, b.Type), "Elio compute resource binding")
	}
	for _, k := range mod.Kernels {
		add(k.Name, completionKindFunction, fmt.Sprintf("kernel %s(%s)", k.Name, k.Params), "Elio compute kernel")
	}
	for sName := range mod.Structs {
		add(sName, completionKindStruct, "Elio struct", "Compute buffer/uniform struct")
	}
	for kw, doc := range elioBuiltinDocs {
		if !strings.HasPrefix(kw, "@") {
			add(kw, completionKindKeyword, doc.Detail, doc.Doc)
		}
	}
	for typ, doc := range elioBuiltinTypes {
		add(typ, completionKindClass, "Elio WGSL scalar/vector type", doc)
	}
	for _, fn := range []string{"clamp", "mix", "dot", "normalize", "floor", "fract", "sin", "cos", "sqrt", "max", "min", "atomicAdd"} {
		add(fn, completionKindFunction, "Elio compute builtin", "GPU compute math/atomic builtin")
	}
	return items
}

func completeSelenaAt(path, text string, pos Position, offset int, idx *CrossLanguageIndex) []CompletionItem {
	seen := make(map[string]struct{})
	var items []CompletionItem
	add := func(item CompletionItem) {
		if _, dup := seen[item.Label]; dup {
			return
		}
		seen[item.Label] = struct{}{}
		items = append(items, item)
	}

	// Delegate to Selena's compiler-backed LSP session first.
	sess := sellsp.NewSession(sellsp.Options{})
	uri := "file://" + path
	if path == "" {
		uri = "file:///memory.sel"
	}
	_ = sess.Update(uri, text)
	for _, sc := range sess.Completion(uri, sellsp.Position{Line: pos.Line, Character: pos.Character}) {
		doc := ""
		if sc.Documentation != nil {
			doc = sc.Documentation.Value
		}
		add(CompletionItem{
			Label:         sc.Label,
			Kind:          sc.Kind,
			Detail:        sc.Detail,
			Documentation: doc,
			InsertText:    sc.InsertText,
		})
	}

	// Augment with geo.* dot completions inside surface(geo) blocks and material/surface keywords.
	if ident, prefix, ok := detectSimpleDot(text, offset); ok && ident == "geo" {
		for _, field := range []string{"worldNormal", "worldPos", "localNormal", "localPos", "uv", "viewDir"} {
			if matchesPrefix(field, prefix) {
				doc := selenaKeywordDocs[field]
				add(CompletionItem{Label: field, Kind: completionKindField, Detail: doc.Detail, Documentation: doc.Doc})
			}
		}
		return items
	}

	prefix, _ := wordPrefixWithAt(text, offset)
	for kw, doc := range selenaKeywordDocs {
		if matchesPrefix(kw, prefix) {
			add(CompletionItem{Label: kw, Kind: completionKindKeyword, Detail: doc.Detail, Documentation: doc.Doc})
		}
	}
	for matName, mat := range idx.Materials {
		if matchesPrefix(matName, prefix) {
			add(CompletionItem{Label: matName, Kind: completionKindClass, Detail: "Selena material", Documentation: fmt.Sprintf("material %s (%d params)", matName, len(mat.Params))})
		}
	}
	return items
}

func completeGoOrGSXCrossLanguage(path string, source []byte, text string, pos Position, offset int, idx *CrossLanguageIndex) []CompletionItem {
	seen := make(map[string]struct{})
	var items []CompletionItem
	add := func(item CompletionItem) {
		if _, dup := seen[item.Label]; dup {
			return
		}
		seen[item.Label] = struct{}{}
		items = append(items, item)
	}

	before := text[:offset]
	lineStart := strings.LastIndexByte(before, '\n') + 1
	linePrefix := before[lineStart:]

	// 1. @scene3d directive or property context.
	if strings.Contains(linePrefix, "@scene3d") || strings.Contains(linePrefix, "<Scene3D") || strings.Contains(linePrefix, "scene.") {
		prefix, _ := wordPrefixWithAt(text, offset)
		for _, prop := range extraScene3DProps {
			if matchesPrefix(prop.Name, prefix) || strings.HasSuffix(strings.TrimSpace(linePrefix), "(") || strings.HasSuffix(strings.TrimSpace(linePrefix), ",") {
				add(CompletionItem{
					Label:         prop.Name,
					Kind:          completionKindProperty,
					Detail:        prop.Detail,
					Documentation: prop.Doc,
				})
			}
		}
	}

	// 2. Elio resource reference or compute binding completion (`"gosx:elio:...` or ComputeGraph).
	if strings.Contains(linePrefix, "gosx:elio:") || strings.Contains(linePrefix, "ElioResourceRef") || strings.Contains(linePrefix, "ComputeGraph") {
		for _, b := range sortedBindings(idx.Bindings) {
			ref := "gosx:elio:graph:" + b.Name
			add(CompletionItem{
				Label:         ref,
				Kind:          completionKindField,
				Detail:        fmt.Sprintf("@group(%d) @binding(%d) %s : %s", b.Group, b.Binding, b.Qualifier, b.Type),
				Documentation: fmt.Sprintf("Elio binding %s from %s", b.Name, filepath.Base(b.File)),
			})
		}
		for _, k := range sortedKernels(idx.Kernels) {
			add(CompletionItem{
				Label:         k.Name,
				Kind:          completionKindFunction,
				Detail:        fmt.Sprintf("@workgroup(%d,%d,%d) kernel", k.Workgroup[0], k.Workgroup[1], k.Workgroup[2]),
				Documentation: fmt.Sprintf("Elio kernel %s from %s", k.Name, filepath.Base(k.File)),
			})
		}
	}

	// 3. Selena material name or uniform declaration completion.
	if strings.Contains(linePrefix, "material") || strings.Contains(linePrefix, "Material") {
		for _, matName := range sortedMaterialNames(idx.Materials) {
			mat := idx.Materials[matName]
			add(CompletionItem{
				Label:         matName,
				Kind:          completionKindClass,
				Detail:        "Selena material",
				Documentation: formatSelenaMaterialDoc(mat),
			})
		}
	}
	if strings.Contains(linePrefix, "Uniforms") || strings.Contains(linePrefix, "customUniforms") || strings.Contains(linePrefix, "Params") {
		for _, matName := range sortedMaterialNames(idx.Materials) {
			for _, p := range idx.Materials[matName].Params {
				add(CompletionItem{
					Label:         p.Name,
					Kind:          completionKindProperty,
					Detail:        fmt.Sprintf("%s (%s uniform)", p.Type, matName),
					Documentation: fmt.Sprintf("param %s : %s = %s", p.Name, p.Type, p.Default),
				})
			}
		}
	}

	// 4. Merge standard .gsx completions (tags, attributes, component props).
	if strings.EqualFold(filepath.Ext(path), ".gsx") || path == "" {
		for _, c := range CompleteAt(path, source, pos) {
			add(c)
		}
	}
	return items
}

// HoverCrossLanguage returns Markdown hover documentation at pos across .gsx,
// .go, .sel, and .elio files, resolving cross-language Selena uniforms, Elio
// compute bindings, and @scene3d properties.
func HoverCrossLanguage(path string, source []byte, pos Position, workspaceDocs ...CrossLanguageDoc) *Hover {
	idx := BuildCrossLanguageIndex(path, source, workspaceDocs...)
	text := string(source)
	offset := positionOffset(text, pos)
	if offset < 0 || offset > len(text) {
		return nil
	}

	ext := strings.ToLower(filepath.Ext(path))
	word, wStart, wEnd := wordAtOffset(text, offset)
	if word == "" {
		return nil
	}
	rng := rangeForOffset(text, wStart, wEnd-wStart)

	switch ext {
	case ".elio":
		mod := idx.ElioByFile[path]
		if doc, ok := elioBuiltinDocs[word]; ok {
			return markdownHover(doc.Detail+"\n\n"+doc.Doc, rng)
		}
		if typDoc, ok := elioBuiltinTypes[word]; ok {
			return markdownHover("```wgsl\n"+word+"\n```\n\n"+typDoc, rng)
		}
		for _, b := range mod.Bindings {
			if b.Name == word {
				return markdownHover(fmt.Sprintf("```elio\n@group(%d) @binding(%d) %s %s %s : %s\n```\n\nElio GPU compute binding.", b.Group, b.Binding, b.Qualifier, b.Access, b.Name, b.Type), rng)
			}
		}
		for _, k := range mod.Kernels {
			if k.Name == word {
				return markdownHover(fmt.Sprintf("```elio\n@workgroup(%d, %d, %d) kernel %s(%s)\n```\n\nElio compute kernel entrypoint.", k.Workgroup[0], k.Workgroup[1], k.Workgroup[2], k.Name, k.Params), rng)
			}
		}
		if fields, ok := mod.Structs[word]; ok {
			return markdownHover(fmt.Sprintf("```elio\nstruct %s (%d fields)\n```", word, len(fields)), rng)
		}
		// Struct field hover (e.g. tile.width).
		if wStart > 0 && text[wStart-1] == '.' {
			owner, _, _ := wordAtOffset(text, wStart-1)
			for _, b := range mod.Bindings {
				if b.Name == owner {
					for _, f := range mod.Structs[b.Type] {
						if f.Name == word {
							return markdownHover(fmt.Sprintf("```elio\n(field) %s.%s : %s\n```", b.Type, f.Name, f.Type), rng)
						}
					}
				}
			}
		}
		return nil

	case ".sel":
		sess := sellsp.NewSession(sellsp.Options{})
		uri := "file://" + path
		if path == "" {
			uri = "file:///memory.sel"
		}
		_ = sess.Update(uri, text)
		if h := sess.Hover(uri, sellsp.Position{Line: pos.Line, Character: pos.Character}); h != nil {
			return &Hover{
				Contents: markupContent{Kind: h.Contents.Kind, Value: h.Contents.Value},
				Range: Range{
					Start: Position{Line: h.Range.Start.Line, Character: h.Range.Start.Character},
					End:   Position{Line: h.Range.End.Line, Character: h.Range.End.Character},
				},
			}
		}
		if doc, ok := selenaKeywordDocs[word]; ok {
			return markdownHover("```selena\n"+doc.Detail+"\n```\n\n"+doc.Doc, rng)
		}
		return nil

	default:
		// Check cross-language Selena material, Selena param, Elio binding/kernel, and @scene3d props.
		if mat, ok := idx.Materials[word]; ok {
			return markdownHover(formatSelenaMaterialDoc(mat), rng)
		}
		for _, mat := range idx.Materials {
			for _, p := range mat.Params {
				if p.Name == word {
					return markdownHover(fmt.Sprintf("```selena\n(uniform) %s.%s : %s = %s\n```\n\nDeclared in `%s`.", mat.Name, p.Name, p.Type, p.Default, filepath.Base(mat.File)), rng)
				}
			}
		}
		if b, ok := idx.Bindings[word]; ok {
			return markdownHover(fmt.Sprintf("```elio\n@group(%d) @binding(%d) %s %s %s : %s\n```\n\nElio compute binding in `%s`.", b.Group, b.Binding, b.Qualifier, b.Access, b.Name, b.Type, filepath.Base(b.File)), rng)
		}
		if k, ok := idx.Kernels[word]; ok {
			return markdownHover(fmt.Sprintf("```elio\n@workgroup(%d, %d, %d) kernel %s(%s)\n```\n\nElio compute kernel in `%s`.", k.Workgroup[0], k.Workgroup[1], k.Workgroup[2], k.Name, k.Params, filepath.Base(k.File)), rng)
		}
		if doc, ok := lookupScene3DPropDoc(word); ok {
			return markdownHover(fmt.Sprintf("```go\n%s : %s\n```\n\n%s", doc.Name, doc.Detail, doc.Doc), rng)
		}
		if strings.EqualFold(ext, ".gsx") || path == "" {
			return HoverAt(path, source, pos)
		}
		return nil
	}
}

func formatSelenaMaterialDoc(mat SelenaMaterialSymbol) string {
	var b strings.Builder
	b.WriteString("```selena\nmaterial ")
	b.WriteString(mat.Name)
	if mat.Base != "" {
		b.WriteString(" extends ")
		b.WriteString(mat.Base)
	}
	b.WriteString("\n")
	for _, p := range mat.Params {
		b.WriteString(fmt.Sprintf("  param %s : %s", p.Name, p.Type))
		if p.Default != "" {
			b.WriteString(" = " + p.Default)
		}
		b.WriteString("\n")
	}
	if mat.HasSurface {
		b.WriteString(fmt.Sprintf("  surface(%s) -> %s\n", mat.SurfaceParams, mat.SurfaceReturn))
	}
	b.WriteString("```")
	if mat.File != "" {
		b.WriteString("\n\nDefined in `" + filepath.Base(mat.File) + "`.")
	}
	return b.String()
}

func lookupScene3DPropDoc(word string) (attrDoc, bool) {
	if word == "scene3d" || word == "@scene3d" {
		return attrDoc{Name: "@scene3d", Detail: "Scene3D annotation", Doc: "Configures GoSX Scene3D renderer, lighting, quality, and shader/compute bindings."}, true
	}
	for _, p := range extraScene3DProps {
		if strings.EqualFold(p.Name, word) {
			return p, true
		}
	}
	for _, attrs := range scene3DTagAttrs {
		for _, a := range attrs {
			if strings.EqualFold(a.Name, word) {
				return a, true
			}
		}
	}
	return attrDoc{}, false
}

func markdownHover(md string, rng Range) *Hover {
	return &Hover{
		Contents: markupContent{Kind: "markdown", Value: md},
		Range:    rng,
	}
}

func detectSimpleDot(text string, offset int) (ident, prefix string, ok bool) {
	i := offset
	for i > 0 && isIdentChar(text[i-1]) {
		i--
	}
	prefix = text[i:offset]
	if i == 0 || text[i-1] != '.' {
		return "", "", false
	}
	j := i - 1
	for j > 0 && isIdentChar(text[j-1]) {
		j--
	}
	ident = text[j : i-1]
	return ident, prefix, ident != ""
}

func wordPrefixWithAt(text string, offset int) (string, bool) {
	i := offset
	for i > 0 && isIdentChar(text[i-1]) {
		i--
	}
	if i > 0 && text[i-1] == '@' {
		return text[i-1 : offset], true
	}
	return text[i:offset], false
}

func wordAtOffset(text string, offset int) (string, int, int) {
	if offset < 0 {
		offset = 0
	}
	if offset > len(text) {
		offset = len(text)
	}
	start := offset
	for start > 0 && isIdentChar(text[start-1]) {
		start--
	}
	if start > 0 && text[start-1] == '@' {
		start--
	}
	end := offset
	for end < len(text) && isIdentChar(text[end]) {
		end++
	}
	return text[start:end], start, end
}

func sortedMaterialNames(m map[string]SelenaMaterialSymbol) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func sortedBindings(m map[string]ElioBindingSymbol) []ElioBindingSymbol {
	names := make([]string, 0, len(m))
	for k := range m {
		names = append(names, k)
	}
	sort.Strings(names)
	out := make([]ElioBindingSymbol, 0, len(names))
	for _, n := range names {
		out = append(out, m[n])
	}
	return out
}

func sortedKernels(m map[string]ElioKernelSymbol) []ElioKernelSymbol {
	names := make([]string, 0, len(m))
	for k := range m {
		names = append(names, k)
	}
	sort.Strings(names)
	out := make([]ElioKernelSymbol, 0, len(names))
	for _, n := range names {
		out = append(out, m[n])
	}
	return out
}
