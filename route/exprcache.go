package route

import (
	"runtime"
	"strings"
	"sync"
	"weak"

	"m31labs.dev/gosx/internal/filepolicy"
	"m31labs.dev/gosx/internal/gsxexpr"
	"m31labs.dev/gosx/internal/pageexpr"
	"m31labs.dev/gosx/ir"
)

// Compiled-expression cache for `.gsx` `{expr}` holes.
//
// WHY: ir.Node.Text keeps the raw Go source of each expression hole, so the
// render path called go/parser.ParseExpr once per hole per request. A profile of
// a `.gsx` page attributed 37.1% of all allocated objects to ParseExpr. Every
// call built a fresh token.FileSet, a scanner and an AST for source text that
// never changes between requests.
//
// The cache stores the lowered closure tree (see route/exprlower.go), not the
// AST, so a cache hit skips both the parse and the per-node type switch.
//
// Sharing one entry across goroutines is safe. A lowered closure captures only
// the operator, the folded literal value and child closures. It writes nothing.
// The same held for the ast.Expr the cache stored before: evalFileNode and its
// helpers only read Kind, Value, Name, Op, X, Y, Sel, Index, Fun and Args.
//
// The key set is finite in production because expression sources come from
// compiled templates, and prewarmFileProgramExprs fills the whole set the first
// time a program compiles. A pathological application could still build keys at
// runtime, so the cache stops accepting new entries at
// fileExprCacheMaxEntries and lowers on every call for the overflow.
// Stop-caching beats eviction here: no key is hotter than another, and an
// eviction policy would add a write lock to the read path.

const fileExprCacheMaxEntries = 8192

var (
	fileExprCacheMu sync.RWMutex
	// A present entry with a nil value records a parse failure. Cache the
	// failure so a malformed hole does not re-parse on every render.
	fileExprCache = make(map[string]fileExprFunc, 128)
	// fileProgramExprTables holds the table of each program, keyed by a
	// weak.Pointer[ir.Program], for as long as the program itself is in memory.
	fileProgramExprTables sync.Map
)

// fileProgramExprTable maps the exact source of every expression of one program,
// tags such as <ui.Card> included, to its evaluator. It never changes once built. A renderer fetches it once with
// the program's other lookups (see newFileProgramRenderer), so evaluating an
// expression takes no lock, inside loop bodies too.
type fileProgramExprTable struct {
	bySource map[string]fileExprFunc
}

// compiledFileExpr returns the lowered form of a `{expr}` hole, or nil when
// neither go/parser nor the GSX plain-value-ternary fallback (see
// exprternary.go) can make sense of the source.
func compiledFileExpr(src string) fileExprFunc {
	src = strings.TrimSpace(src)
	if src == "" {
		return nil
	}

	fileExprCacheMu.RLock()
	cached, ok := fileExprCache[src]
	fileExprCacheMu.RUnlock()
	if ok {
		return cached
	}

	lowered := lowerFileExprSource(src)

	fileExprCacheMu.Lock()
	if len(fileExprCache) < fileExprCacheMaxEntries {
		fileExprCache[src] = lowered
	}
	fileExprCacheMu.Unlock()

	return lowered
}

// lowerFileExprSource parses and lowers one `{expr}` hole's source.
// go/parser.ParseExpr handles every ordinary Go expression — the
// overwhelming majority of holes, and the fast path, since a ternary's "?"
// makes the scanner fail immediately without walking the rest of src. A
// source go/parser rejects gets one more try as a GSX-only plain-value
// ternary before this gives up and returns nil, matching go/parser's
// original "malformed hole renders empty" contract.
func lowerFileExprSource(src string) fileExprFunc {
	lowered := lowerSupportedFileExpr(src)
	findings := pageexpr.Check(src)
	if len(findings) == 0 {
		return lowered
	}
	// "gosx check" reports the same finding. A page served without it must
	// not render a silent blank either.
	report := reportFileExpr(findings[0].Message)
	if lowered == nil {
		return report
	}
	return func(env fileRenderEnv) any {
		// Development names a mistake in any part, whether or not that part
		// runs. Production reports the part that does.
		if !filepolicy.Immutable() {
			report(env)
		}
		return lowered(env)
	}
}

// lowerSupportedFileExpr lowers what the evaluator can run and answers nil for
// the rest.
func lowerSupportedFileExpr(src string) fileExprFunc {
	if parsed, err := gsxexpr.ParseExpr(src); err == nil {
		return lowerFileExpr(parsed)
	}
	if lowered, ok := lowerTernaryExprSource(src); ok {
		return lowered
	}
	if grouped := gsxexpr.RewriteGroupedTernaries(src); grouped != src {
		if parsed, err := gsxexpr.ParseExpr(grouped); err == nil {
			return lowerFileExpr(parsed)
		}
	}
	return nil
}

// prewarmFileProgramExprs lowers every expression a program can evaluate.
//
// Run it once when a program enters the compile cache so the parse happens at
// cache-fill time, not on the first request. After it returns, the render path
// never calls go/parser for that program.
func prewarmFileProgramExprs(prog *ir.Program) {
	fileProgramExprTableFor(prog)
}

// fileProgramExprTableFor returns a program's expression table and builds it
// the first time.
func fileProgramExprTableFor(prog *ir.Program) *fileProgramExprTable {
	key := weak.Make(prog)
	if table, ok := fileProgramExprTables.Load(key); ok {
		return table.(*fileProgramExprTable)
	}
	table := &fileProgramExprTable{bySource: make(map[string]fileExprFunc)}
	for i := range prog.Nodes {
		node := &prog.Nodes[i]
		switch {
		case node.Kind == ir.NodeExpr:
			table.bySource[node.Text] = compiledFileExpr(node.Text)
		case node.Kind == ir.NodeComponent && strings.Contains(node.Tag, "."):
			// fileRenderEnv.component reads such a tag as an expression.
			table.bySource[node.Tag] = compiledFileExpr(node.Tag)
		}
		for _, attr := range node.Attrs {
			switch attr.Kind {
			case ir.AttrExpr, ir.AttrSpread:
				table.bySource[attr.Expr] = compiledFileExpr(attr.Expr)
			}
		}
	}
	// Another goroutine may have won. Both tables are complete.
	if _, exists := fileProgramExprTables.LoadOrStore(key, table); !exists {
		runtime.AddCleanup(prog, func(key weak.Pointer[ir.Program]) { fileProgramExprTables.Delete(key) }, key)
	}
	return table
}

// resetFileExprCache clears the cache. Tests use it to measure a cold lowering.
func resetFileExprCache() {
	fileExprCacheMu.Lock()
	fileExprCache = make(map[string]fileExprFunc, 128)
	fileExprCacheMu.Unlock()
	fileProgramExprTables.Clear()
}

// fileExprCacheLen reports the current entry count. Tests use it to prove the
// prewarm ran and the size cap holds.
func fileExprCacheLen() int {
	fileExprCacheMu.RLock()
	n := len(fileExprCache)
	fileExprCacheMu.RUnlock()
	return n
}
