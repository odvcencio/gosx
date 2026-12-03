//go:build gosx_devinspector

package motion

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/token"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"weak"

	"m31labs.dev/gosx/internal/studiomotion"
)

type studioCaller struct {
	file string
	line int
}

type studioProgramSites struct {
	program studioCaller
	signals map[string]studioCaller
	stagger map[string]StudioStaggerOrigin
}

type studioRecipe struct {
	caller studioCaller
	ids    []int
}

// Weak keys let the compiler and renderer keep the ordinary Program and Track
// layouts. Cleanup only retains the weak key, never the program or track.
var studioPrograms sync.Map
var studioRecipes sync.Map

func studioProgramSitesFor(p *Program) *studioProgramSites {
	key := weak.Make(p)
	if value, ok := studioPrograms.Load(key); ok {
		return value.(*studioProgramSites)
	}
	sites := &studioProgramSites{signals: make(map[string]studioCaller), stagger: make(map[string]StudioStaggerOrigin)}
	value, loaded := studioPrograms.LoadOrStore(key, sites)
	if !loaded {
		runtime.AddCleanup(p, func(key weak.Pointer[Program]) { studioPrograms.Delete(key) }, key)
	}
	return value.(*studioProgramSites)
}

func studioCallsite() studioCaller {
	var stack [24]uintptr
	frames := runtime.CallersFrames(stack[:runtime.Callers(2, stack[:])])
	for {
		frame, more := frames.Next()
		if frame.File != "" && !strings.HasPrefix(frame.Function, "m31labs.dev/gosx/motion.") {
			return studioCaller{frame.File, frame.Line}
		}
		if !more {
			return studioCaller{}
		}
	}
}

func recordStudioProgram(p *Program) { studioProgramSitesFor(p).program = studioCallsite() }

func recordStudioSignal(p *Program, id string) {
	studioProgramSitesFor(p).signals[id] = studioCallsite()
}

func recordStudioStagger(tracks []Track, ids []int) {
	if len(tracks) == 0 || len(tracks[0].Keys) == 0 {
		return
	}
	recipe := &studioRecipe{caller: studioCallsite(), ids: append([]int(nil), ids...)}
	for i := range tracks {
		first := &tracks[i].Keys[0]
		key := weak.Make(first)
		studioRecipes.Store(key, recipe)
		runtime.AddCleanup(first, func(key weak.Pointer[Key]) { studioRecipes.Delete(key) }, key)
	}
}

func recordStudioTrack(p *Program, id string, track Track) {
	if len(track.Keys) == 0 {
		return
	}
	if value, ok := studioRecipes.Load(weak.Make(&track.Keys[0])); ok {
		recipe := value.(*studioRecipe)
		origin := studioResolve(recipe.caller, p.ID, id, "ExpandStagger")
		studioProgramSitesFor(p).stagger[id] = StudioStaggerOrigin{StudioOrigin: origin, TrackIDs: recipe.ids, SignalID: id}
	}
	runtime.KeepAlive(track.Keys)
}

type studioSource struct {
	source             *studiomotion.Source
	relative, revision string
}

type studioSourceKey struct{ root, manifest string }

var studioBuildSources = sync.OnceValues(func() (studioSourceKey, map[string]studioSource) {
	key := studioSourceKey{os.Getenv("GOSX_APP_ROOT"), os.Getenv("GOSX_STUDIO_INPUTS")}
	sources := make(map[string]studioSource)
	if key.manifest != "" {
		data, err := os.ReadFile(key.manifest)
		if err == nil {
			var inputs map[string]string
			if json.Unmarshal(data, &inputs) == nil {
				for file, revision := range inputs {
					if source, ok := studioReadSource(key.root, file, revision); ok {
						sources[file] = source
					}
				}
			}
		}
	}
	return key, sources
})

func studioProjectRoot(file string) string {
	if root := os.Getenv("GOSX_APP_ROOT"); root != "" {
		return root
	}
	for dir := filepath.Dir(file); dir != "."; dir = filepath.Dir(dir) {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		if dir == filepath.Dir(dir) {
			break
		}
	}
	return ""
}

func studioReadSource(root, file, revision string) (studioSource, bool) {
	if root == "" || !filepath.IsAbs(file) {
		return studioSource{}, false
	}
	rel, err := filepath.Rel(root, file)
	if err != nil || !filepath.IsLocal(rel) {
		return studioSource{}, false
	}
	data, err := os.ReadFile(file)
	if err != nil || !bytes.Contains(data, []byte(studiomotion.Import)) {
		return studioSource{}, false
	}
	sum := fmt.Sprintf("%x", sha256.Sum256(data))
	if revision != "" && revision != sum {
		return studioSource{}, false
	}
	source, err := studiomotion.Parse(file, data)
	if err != nil || len(source.Sites) == 0 {
		return studioSource{}, false
	}
	return studioSource{source, filepath.ToSlash(rel), sum}, true
}

func studioSourceAt(file, revision string) (studioSource, bool) {
	key, sources := studioBuildSources()
	if key.manifest != "" {
		src, ok := sources[file]
		if !ok && !filepath.IsAbs(file) {
			for _, candidate := range sources {
				if strings.HasSuffix(filepath.ToSlash(file), "/"+candidate.relative) {
					if ok {
						return studioSource{}, false
					}
					src, ok = candidate, true
				}
			}
		}
		return src, ok && (revision == "" || revision == src.revision)
	}
	return studioReadSource(studioProjectRoot(file), file, revision)
}

func (src studioSource) origin(site studiomotion.Site) StudioOrigin {
	line, col := src.source.Position(site.Expr.Pos())
	return StudioOrigin{File: src.relative, Line: line, Column: col, SHA256: src.revision, Editable: true}
}

func studioResolve(caller studioCaller, programID, signalID, builder string) StudioOrigin {
	file, rev, start, end, mapped := studiomotion.DecodeMarker(caller.file)
	if !mapped {
		file = caller.file
		// Declaration-level Go line directives lack an expression mapping.
		if filepath.Ext(file) != ".go" {
			return StudioOrigin{}
		}
	}
	src, ok := studioSourceAt(file, rev)
	if !ok {
		return StudioOrigin{}
	}
	var origin StudioOrigin
	for _, site := range src.source.Sites {
		if site.Builder == "" || builder != "" && site.Builder != builder ||
			builder == "" && (site.Builder == "NewProgram" || site.Builder == "WithTransport" || site.Builder == "ExpandStagger") {
			continue
		}
		identity := site.ProgramID == programID && site.SignalID == signalID
		if mapped {
			if src.source.Offset(site.Expr.Pos()) != start || src.source.ExprEnd(site.Expr) != end {
				continue
			}
		} else {
			first, _ := src.source.Position(site.Expr.Pos())
			last, _ := src.source.Position(site.Expr.End())
			if caller.line < first || caller.line > last {
				continue
			}
		}
		if (mapped || builder == "ExpandStagger") && !identity {
			continue
		}
		// Go caller frames report a line only. A second possible call on
		// that line makes the provenance ambiguous even if its ID differs.
		if !identity || origin.Editable || !studioLiteralBuilder(src.source, site) {
			return StudioOrigin{}
		}
		origin = src.origin(site)
	}
	return origin
}

// References between signals may be variables. Values that the editor can
// author must come from literals or the supported constructors.
func studioLiteralBuilder(src *studiomotion.Source, site studiomotion.Site) bool {
	call, method, _ := studiomotion.Call(site.Expr)
	if call == nil {
		return false
	}
	var fields []ast.Expr
	switch method {
	case "NewProgram", "Time", "Playhead", "Mix", "Velocity", "SampleTrack":
		return true
	case "ExpandStagger":
		if len(call.Args) != 3 {
			return false
		}
		fields = call.Args[2:]
	case "Map", "Clamp", "Curve":
		if len(call.Args) < 3 {
			return false
		}
		fields = call.Args[2:]
	default:
		fields = call.Args[1:]
	}
	for _, field := range fields {
		if !studioAuthoringLiteral(src, field) {
			return false
		}
	}
	return true
}

func studioAuthoringLiteral(src *studiomotion.Source, expr ast.Expr) bool {
	switch e := expr.(type) {
	case *ast.BasicLit:
		return e.Kind == token.STRING || e.Kind == token.INT || e.Kind == token.FLOAT
	case *ast.Ident:
		return e.Obj == nil && (e.Name == "nil" || e.Name == "true" || e.Name == "false")
	case *ast.UnaryExpr:
		return (e.Op == token.AND || e.Op == token.ADD || e.Op == token.SUB) && studioAuthoringLiteral(src, e.X)
	case *ast.ParenExpr:
		return studioAuthoringLiteral(src, e.X)
	case *ast.SelectorExpr:
		return src.MotionName(e) != "" || src.IsPackage(e.X, "time")
	case *ast.BinaryExpr:
		return e.Op == token.MUL && studioAuthoringLiteral(src, e.X) && studioAuthoringLiteral(src, e.Y)
	case *ast.CompositeLit:
		for _, elem := range e.Elts {
			if pair, ok := elem.(*ast.KeyValueExpr); ok {
				if name, ok := pair.Key.(*ast.Ident); ok && name.Name == "Input" {
					continue
				}
				elem = pair.Value
			}
			if !studioAuthoringLiteral(src, elem) {
				return false
			}
		}
		return true
	case *ast.CallExpr:
		if sel, ok := e.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "Vec3" && src.IsPackage(sel.X, "m31labs.dev/gosx/scene") {
			for _, arg := range e.Args {
				if !studioAuthoringLiteral(src, arg) {
					return false
				}
			}
			return len(e.Args) == 3
		}
	}
	return false
}

// StudioOrigins returns source origins for the original, uncompiled program.
func StudioOrigins(p *Program) StudioOriginSet {
	if p == nil || p.ID == "" && len(p.Signals) == 0 {
		return StudioOriginSet{}
	}
	var program StudioOrigin
	var sites *studioProgramSites
	if value, ok := studioPrograms.Load(weak.Make(p)); ok {
		sites = value.(*studioProgramSites)
		program = studioResolve(sites.program, p.ID, "", "NewProgram")
	}
	result := StudioOriginSet{Schema: 1, ProgramID: p.ID, Program: &program}
	if len(p.Signals) > 0 {
		result.Signals = make(map[string]StudioOrigin, len(p.Signals))
	}
	for _, signal := range p.Signals {
		var origin StudioOrigin
		if program.Editable {
			origin = studioResolve(sites.signals[signal.ID], p.ID, signal.ID, "")
			if recipe, ok := sites.stagger[signal.ID]; ok {
				recipe.TrackIDs = append([]int(nil), recipe.TrackIDs...)
				result.Stagger = append(result.Stagger, recipe)
			}
		}
		result.Signals[signal.ID] = origin
	}
	runtime.KeepAlive(p)
	return result
}
