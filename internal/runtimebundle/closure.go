package runtimebundle

// closure.go proves that each chunk is closed: every identifier a chunk reads
// is either declared inside that chunk or is a real browser global.
//
// A chunk is one script. The browser evaluates it on its own, so an identifier
// that no source file in the chunk declares throws ReferenceError the first
// time the chunk reaches it. A split that leaves a symbol behind therefore
// ships a latent crash, and the size gates cannot see it.
//
// The parser is github.com/tdewolff/parse/v2/js, which the minifier already
// pulls in. It builds real scopes, so it reports free identifiers only, and it
// never confuses a comment or a string for code. The repo keeps a second
// implementation on acorn at cmd/buildbootstrap/freevars.mts for cross-checks.
//
// Two classes of report are noise, not bugs:
//
//  1. A read the code guards with `typeof X === "function"`: the typeof
//     operand itself, and reads in the branch (or &&/|| right side, or
//     after an exiting early-return guard) where that test holds. Any
//     other read of the same name is still reported.
//  2. A real browser global. The allowlist below carries those.

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"

	"github.com/tdewolff/parse/v2"
	"github.com/tdewolff/parse/v2/js"
)

// browserGlobals lists the identifiers a browser supplies. The bundles target
// ES2020 in a DOM window with WebGL2, WebGPU and Web Audio.
var browserGlobals = map[string]bool{}

func init() {
	names := strings.Fields(`
	globalThis window self document navigator console location history screen
	Math JSON Object Array String Number Boolean Symbol BigInt Function RegExp
	Date Error EvalError RangeError ReferenceError SyntaxError TypeError
	URIError AggregateError Promise Proxy Reflect Map Set WeakMap WeakSet
	WeakRef FinalizationRegistry ArrayBuffer SharedArrayBuffer DataView Atomics
	Int8Array Uint8Array Uint8ClampedArray Int16Array Uint16Array Int32Array
	Uint32Array Float16Array Float32Array Float64Array BigInt64Array
	BigUint64Array Infinity NaN undefined isNaN isFinite parseInt parseFloat
	decodeURI decodeURIComponent encodeURI encodeURIComponent escape unescape
	eval Intl setTimeout clearTimeout setInterval clearInterval setImmediate
	queueMicrotask structuredClone requestAnimationFrame cancelAnimationFrame
	requestIdleCallback cancelIdleCallback performance fetch Headers Request
	Response AbortController AbortSignal Blob File FileReader FormData URL
	URLSearchParams TextEncoder TextDecoder atob btoa crypto localStorage
	sessionStorage indexedDB caches matchMedia getComputedStyle alert confirm
	prompt open close scrollTo scrollBy getSelection Image Audio Option Event
	CustomEvent ErrorEvent MessageEvent CloseEvent PointerEvent KeyboardEvent
	MouseEvent WheelEvent TouchEvent InputEvent FocusEvent DragEvent
	MessageChannel MessagePort BroadcastChannel EventTarget Node Element
	HTMLElement HTMLCanvasElement HTMLImageElement HTMLVideoElement
	HTMLMediaElement HTMLScriptElement HTMLInputElement HTMLTemplateElement
	CanvasRenderingContext2D OffscreenCanvas OffscreenCanvasRenderingContext2D
	ImageBitmap createImageBitmap ImageData Path2D DOMMatrix DOMPoint
	DOMPointReadOnly DOMRect DOMRectReadOnly DOMException MutationObserver
	ResizeObserver IntersectionObserver PerformanceObserver ReportingObserver
	WebSocket EventSource Worker SharedWorker ServiceWorker XMLHttpRequest
	DOMParser XMLSerializer NodeFilter NodeIterator TreeWalker Range Selection
	CSS CSSStyleSheet FontFace ResizeObserverEntry ResizeObserverSize
	ReadableStream WritableStream TransformStream CompressionStream
	DecompressionStream WebGLRenderingContext WebGL2RenderingContext WebGLBuffer
	WebGLProgram WebGLShader WebGLTexture WebGLFramebuffer WebGLRenderbuffer
	WebGLUniformLocation WebGLVertexArrayObject WebGLQuery WebGLSync
	WebGLSampler WebGLTransformFeedback GPU GPUAdapter GPUDevice GPUBuffer
	GPUTexture GPUSampler GPUShaderModule GPUBufferUsage GPUTextureUsage
	GPUShaderStage GPUMapMode GPUColorWrite GPUOutOfMemoryError
	GPUValidationError GPUInternalError GPUCanvasContext GPUQueue
	GPUCommandEncoder GPUPipelineError AudioContext webkitAudioContext
	OfflineAudioContext AudioBuffer GainNode OscillatorNode BiquadFilterNode
	DynamicsCompressorNode StereoPannerNode AudioBufferSourceNode PannerNode
	ConstantSourceNode AnalyserNode MediaSource SourceBuffer ManagedMediaSource
	VTTCue TextTrack TextTrackCue Gamepad GamepadButton WakeLock
	ResizeObserverBoxOptions IntersectionObserverEntry WebAssembly
	arguments this
	`)
	for _, n := range names {
		browserGlobals[n] = true
	}
}

// unguardedReads walks a chunk tracking which names are known defined by a
// typeof guard at each read. A name with any unguarded read is reported;
// a typeof test elsewhere in the chunk does not excuse other reads.
type unguardedReads struct {
	names map[string]bool
}

func guardUnion(a, b map[string]bool) map[string]bool {
	if len(b) == 0 {
		return a
	}
	out := make(map[string]bool, len(a)+len(b))
	for k := range a {
		out[k] = true
	}
	for k := range b {
		out[k] = true
	}
	return out
}

func guardWith(a map[string]bool, name string) map[string]bool {
	out := make(map[string]bool, len(a)+1)
	for k := range a {
		out[k] = true
	}
	out[name] = true
	return out
}

func typeofVarName(expr js.INode) (string, bool) {
	unary, ok := expr.(*js.UnaryExpr)
	if !ok || unary.Op != js.TypeofToken {
		return "", false
	}
	v, ok := unary.X.(*js.Var)
	if !ok {
		return "", false
	}
	return string(v.Name()), true
}

func stringLiteralValue(expr js.INode) (string, bool) {
	lit, ok := expr.(*js.LiteralExpr)
	if !ok || lit.TokenType != js.StringToken {
		return "", false
	}
	data := string(lit.Data)
	if len(data) >= 2 && (data[0] == '"' || data[0] == '\'') && data[len(data)-1] == data[0] {
		data = data[1 : len(data)-1]
	}
	return data, true
}

// typeofGuards returns the names known defined when expr is true, and when
// it is false, based solely on recognized typeof comparisons.
func typeofGuards(expr js.INode) (whenTrue, whenFalse map[string]bool) {
	empty := map[string]bool{}
	switch e := expr.(type) {
	case *js.BinaryExpr:
		switch e.Op {
		case js.AndToken:
			tX, _ := typeofGuards(e.X)
			tY, _ := typeofGuards(e.Y)
			return guardUnion(tX, tY), empty
		case js.OrToken:
			_, fX := typeofGuards(e.X)
			_, fY := typeofGuards(e.Y)
			return empty, guardUnion(fX, fY)
		case js.EqEqToken, js.EqEqEqToken, js.NotEqToken, js.NotEqEqToken:
			name, lit, ok := "", "", false
			if n, isTypeof := typeofVarName(e.X); isTypeof {
				if v, isLit := stringLiteralValue(e.Y); isLit {
					name, lit, ok = n, v, true
				}
			}
			if !ok {
				if n, isTypeof := typeofVarName(e.Y); isTypeof {
					if v, isLit := stringLiteralValue(e.X); isLit {
						name, lit, ok = n, v, true
					}
				}
			}
			if !ok {
				return empty, empty
			}
			isEq := e.Op == js.EqEqToken || e.Op == js.EqEqEqToken
			// Defined when the comparison holds: === a type other than
			// "undefined", or !== "undefined".
			definedWhenTrue := (isEq && lit != "undefined") || (!isEq && lit == "undefined")
			if definedWhenTrue {
				return map[string]bool{name: true}, empty
			}
			return empty, map[string]bool{name: true}
		}
	case *js.UnaryExpr:
		if e.Op == js.NotToken {
			t, f := typeofGuards(e.X)
			return f, t
		}
	}
	return empty, empty
}

func stmtAlwaysExits(n js.INode) bool {
	switch stmt := n.(type) {
	case *js.ReturnStmt, *js.ThrowStmt, *js.BranchStmt:
		return true
	case *js.BlockStmt:
		return len(stmt.List) > 0 && stmtAlwaysExits(stmt.List[len(stmt.List)-1])
	case *js.IfStmt:
		return stmt.Else != nil && stmtAlwaysExits(stmt.Body) && stmtAlwaysExits(stmt.Else)
	}
	return false
}

func (u *unguardedReads) walkBlock(list []js.IStmt, guarded map[string]bool) {
	extra := guarded
	for _, stmt := range list {
		u.walk(stmt, extra)
		if ifStmt, ok := stmt.(*js.IfStmt); ok && ifStmt.Else == nil && stmtAlwaysExits(ifStmt.Body) {
			_, whenFalse := typeofGuards(ifStmt.Cond)
			extra = guardUnion(extra, whenFalse)
		}
		if stmtAlwaysExits(stmt) {
			break
		}
	}
}

func (u *unguardedReads) walk(n js.INode, guarded map[string]bool) {
	if n == nil {
		return
	}
	switch node := n.(type) {
	case *js.Var:
		if name := string(node.Name()); !guarded[name] {
			u.names[name] = true
		}
		return
	case *js.UnaryExpr:
		if node.Op == js.TypeofToken {
			if v, ok := node.X.(*js.Var); ok {
				u.walk(v, guardWith(guarded, string(v.Name())))
				return
			}
		}
		u.walk(node.X, guarded)
		return
	case *js.BinaryExpr:
		u.walk(node.X, guarded)
		switch node.Op {
		case js.AndToken:
			whenTrue, _ := typeofGuards(node.X)
			u.walk(node.Y, guardUnion(guarded, whenTrue))
		case js.OrToken:
			_, whenFalse := typeofGuards(node.X)
			u.walk(node.Y, guardUnion(guarded, whenFalse))
		default:
			u.walk(node.Y, guarded)
		}
		return
	case *js.CondExpr:
		u.walk(node.Cond, guarded)
		whenTrue, whenFalse := typeofGuards(node.Cond)
		u.walk(node.X, guardUnion(guarded, whenTrue))
		u.walk(node.Y, guardUnion(guarded, whenFalse))
		return
	case *js.IfStmt:
		u.walk(node.Cond, guarded)
		whenTrue, whenFalse := typeofGuards(node.Cond)
		u.walk(node.Body, guardUnion(guarded, whenTrue))
		if node.Else != nil {
			u.walk(node.Else, guardUnion(guarded, whenFalse))
		}
		return
	case *js.WhileStmt:
		u.walk(node.Cond, guarded)
		whenTrue, _ := typeofGuards(node.Cond)
		u.walk(node.Body, guardUnion(guarded, whenTrue))
		return
	case *js.BlockStmt:
		u.walkBlock(node.List, guarded)
		return
	case js.BlockStmt:
		u.walkBlock(node.List, guarded)
		return
	}
	v := reflect.ValueOf(n)
	if v.Kind() == reflect.Pointer {
		if v.IsNil() {
			return
		}
		v = v.Elem()
	}
	if v.Kind() != reflect.Struct {
		return
	}
	for i := 0; i < v.NumField(); i++ {
		if v.Type().Field(i).Name == "Scope" {
			continue
		}
		u.walkValue(v.Field(i), guarded)
	}
}

func (u *unguardedReads) walkValue(v reflect.Value, guarded map[string]bool) {
	if !v.IsValid() {
		return
	}
	switch v.Kind() {
	case reflect.Pointer, reflect.Interface:
		if v.IsNil() {
			return
		}
		if node, ok := v.Interface().(js.INode); ok {
			u.walk(node, guarded)
			return
		}
		u.walkValue(v.Elem(), guarded)
	case reflect.Slice, reflect.Array:
		for i := 0; i < v.Len(); i++ {
			u.walkValue(v.Index(i), guarded)
		}
	case reflect.Struct:
		if v.Type() == reflect.TypeOf(js.Scope{}) {
			return
		}
		if node, ok := v.Interface().(js.INode); ok {
			u.walk(node, guarded)
			return
		}
		for i := 0; i < v.NumField(); i++ {
			if v.Type().Field(i).Name == "Scope" {
				continue
			}
			u.walkValue(v.Field(i), guarded)
		}
	}
}

// declaredNames collects every name a chunk declares, at any scope depth. The
// parser builds real scopes, so a name inside a comment or a string never
// appears here.
type declaredNames struct {
	names map[string]bool
}

func (d *declaredNames) Enter(n js.INode) js.IVisitor {
	if block, ok := n.(*js.BlockStmt); ok {
		for _, v := range block.Scope.Declared {
			d.names[string(v.Name())] = true
		}
	}
	return d
}

func (d *declaredNames) Exit(js.INode) {}

// Each implementation is private to its lazy output and the standalone monolith.
var scene3DOwners = map[string]string{
	"SCENE_WATER_COMPUTE_SOURCE":         "webgpu-water",
	"sceneWaterObjectMeshFragmentSource": "webgpu-water",
	"SCENE_WEBGPU_CROWD_CULL_WGSL":       "webgpu-crowd",
	"sceneStageModelHydration":           "model-hydration",
	"parseSceneModelAsset":               "model-hydration",
	"sceneManagedFluidObjectStepPhysics": "control-forms",
	"prepareSceneLabelEntries":           "overlay-dom",
	"sceneDOMRegionMeasure":              "dom-regions",
}

func checkScene3DOwners(name string, ast *js.AST) error {
	collector := &declaredNames{names: map[string]bool{}}
	js.Walk(collector, ast)
	for _, v := range ast.BlockStmt.Scope.Declared {
		collector.names[string(v.Name())] = true
	}
	for symbol, leaf := range scene3DOwners {
		owner := "bootstrap-feature-scene3d-" + leaf + ".js"
		want := name == owner || name == "bootstrap.js"
		if collector.names[symbol] != want {
			return fmt.Errorf("%s: %s must be declared only in %s and bootstrap.js", name, symbol, owner)
		}
	}
	return nil
}

// chunkFreeIdentifiers parses one chunk and returns the names it reads but
// never declares, minus the browser globals and the typeof-guarded names.
func chunkFreeIdentifiers(dir string, entry output) ([]string, error) {
	bodies := make([]string, 0, len(entry.sources))
	for _, src := range entry.sources {
		data, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(src.rel)))
		if err != nil {
			return nil, err
		}
		bodies = append(bodies, normalizeNewlines(string(data)))
	}
	chunkSource, err := transpileTypedChunk(entry, bodies)
	if err != nil {
		return nil, err
	}
	ast, err := js.Parse(parse.NewInputString(chunkSource), js.Options{})
	if err != nil {
		return nil, fmt.Errorf("parse %s: %w", entry.name, err)
	}

	if err := checkScene3DOwners(entry.name, ast); err != nil {
		return nil, err
	}
	collector := &unguardedReads{names: map[string]bool{}}
	collector.walk(ast, map[string]bool{})

	var free []string
	for _, v := range ast.BlockStmt.Scope.Undeclared {
		name := string(v.Name())
		if browserGlobals[name] || !collector.names[name] {
			continue
		}
		free = append(free, name)
	}
	sort.Strings(free)
	return free, nil
}

// verifyChunkClosure fails when any chunk reads an identifier that neither the
// chunk nor the browser supplies. It checks both the fetched bundle graph
// (outputs) and the inline-embed assets (inlineAssets): an inline asset is
// still one script the browser evaluates on its own, so it needs the same
// closure guarantee.
func verifyChunkClosure(dir string) error {
	var report []string
	entries := make([]output, 0, len(outputs)+len(inlineAssets))
	entries = append(entries, outputs...)
	entries = append(entries, inlineAssets...)
	if err := verifyOutputDependencies(entries); err != nil {
		return err
	}
	for _, entry := range entries {
		free, err := chunkFreeIdentifiers(dir, entry)
		if err != nil {
			return err
		}
		if len(free) > 0 {
			report = append(report, fmt.Sprintf("%s: %s", entry.name, strings.Join(free, ", ")))
		}
	}
	if len(report) > 0 {
		return fmt.Errorf("chunk closure check failed; these chunks read identifiers nothing declares:\n  %s\n"+
			"Move the declaration into the chunk, bridge it through a window.__gosx_* handoff, "+
			"or guard the read with `typeof X === \"function\"`",
			strings.Join(report, "\n  "))
	}
	return nil
}

// verifyOutputDependencies checks the execution dependencies independently
// of lexical closure, which cannot tell whether a namespace provider ran.
func verifyOutputDependencies(entries []output) error {
	byName := make(map[string]output, len(entries))
	for _, entry := range entries {
		if _, exists := byName[entry.name]; exists {
			return fmt.Errorf("duplicate output %q", entry.name)
		}
		byName[entry.name] = entry
	}
	done := make(map[string]bool, len(entries))
	visiting := make(map[string]bool, len(entries))
	var visit func(string) error
	visit = func(name string) error {
		if done[name] {
			return nil
		}
		if visiting[name] {
			return fmt.Errorf("cyclic output dependency at %q", name)
		}
		visiting[name] = true
		for _, dep := range byName[name].requires {
			if _, ok := byName[dep]; !ok {
				return fmt.Errorf("%s requires missing output %q", name, dep)
			}
			if err := visit(dep); err != nil {
				return err
			}
		}
		delete(visiting, name)
		done[name] = true
		return nil
	}
	for _, entry := range entries {
		if err := visit(entry.name); err != nil {
			return err
		}
	}
	return nil
}
