package lsp

import (
	"context"
	"go/types"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx/internal/typeoracle"
)

func repoRootFromLSPTest(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	return filepath.Dir(filepath.Dir(file))
}

func positionAtSubstring(t *testing.T, src, substr string) Position {
	t.Helper()
	idx := strings.Index(src, substr)
	if idx < 0 {
		t.Fatalf("substring %q not found in source:\n%s", substr, src)
	}
	return positionForOffset(src, idx)
}

func TestTypeOracleHoverDefinitionAndCompletionsForGSX(t *testing.T) {
	// The time limits keep an editor responsive. A loaded test host exceeds
	// them, and this test is about the answers.
	oracleCacheMu.Lock()
	importWait, loadWait := stdlibImportWait, oracleLoadWait
	stdlibImportWait, oracleLoadWait = time.Minute, time.Minute
	oracleCacheMu.Unlock()
	t.Cleanup(func() {
		oracleCacheMu.Lock()
		stdlibImportWait, oracleLoadWait = importWait, loadWait
		oracleCacheMu.Unlock()
	})
	base := t.TempDir()
	stub := filepath.Join(base, "gosxstub")
	if err := os.MkdirAll(filepath.Join(stub, "signal"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stub, "go.mod"), []byte("module m31labs.dev/gosx\n\ngo 1.24\n"), 0644); err != nil {
		t.Fatal(err)
	}
	gosxStub := `package gosx
type Node struct{}
type AttrValue struct{}
type AttrList []AttrValue
func El(string, ...any) Node { return Node{} }
func Text(string) Node { return Node{} }
func Expr(any) Node { return Node{} }
func RawHTML(string) Node { return Node{} }
func Fragment(...Node) Node { return Node{} }
func Attr(string, any) AttrValue { return AttrValue{} }
func Attrs(...AttrValue) any { return nil }
func Props(...AttrValue) AttrList { return nil }
func Spread(any) AttrValue { return AttrValue{} }
func If(bool, Node) Node { return Node{} }
func Map[T any]([]T, func(T, int) Node) Node { return Node{} }
`
	if err := os.WriteFile(filepath.Join(stub, "gosx.go"), []byte(gosxStub), 0644); err != nil {
		t.Fatal(err)
	}
	sigStub := `package signal
type Signal[T any] struct{}
func New[T any](v T) Signal[T] { return Signal[T]{} }
func (s Signal[T]) Get() T { var z T; return z }
func (s Signal[T]) Set(v T) {}
func (s Signal[T]) Update(fn func(T) T) {}
`
	if err := os.WriteFile(filepath.Join(stub, "signal", "signal.go"), []byte(sigStub), 0644); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(base, "app")
	if err := os.MkdirAll(dir, 0755); err != nil {
		t.Fatal(err)
	}
	goMod := "module example.com/lsporacle\n\ngo 1.24\n\nrequire m31labs.dev/gosx v0.0.0\n\nreplace m31labs.dev/gosx => " + stub + "\n"
	if err := os.WriteFile(filepath.Join(dir, "go.mod"), []byte(goMod), 0644); err != nil {
		t.Fatal(err)
	}

	typesGo := `package app

type HelperRecord struct {
	Label string
}

func FormatLabel(name string) string {
	return name
}
`
	typesFile := filepath.Join(dir, "types.go")
	if err := os.WriteFile(typesFile, []byte(typesGo), 0644); err != nil {
		t.Fatal(err)
	}

	compGSX := `package app

func Badge() Node {
	return <span>ok</span>
}
`
	if err := os.WriteFile(filepath.Join(dir, "badge.gsx"), []byte(compGSX), 0644); err != nil {
		t.Fatal(err)
	}

	pageGSX := `package app

import "strings"
import "m31labs.dev/gosx/signal"

type Profile struct {
	Email string
	Score int
}

type CardProps struct {
	Title string
	Owner Profile
}

//gosx:island
component Card(props: CardProps) {
	count := signal.New(0)
	bump := func() { count.Set(count.Get() + 1) }
	return <div>
		<h1>{props.Owner.Email}</h1>
		<button type="button" onClick={bump}>{count.Get()}</button>
	</div>
}

func RenderHeader(props CardProps, rec HelperRecord) Node {
	return <div><Badge /><span>{strings.ToUpper(FormatLabel(rec.Label))}</span></div>
}
`
	pageFile := filepath.Join(dir, "card.gsx")
	if err := os.WriteFile(pageFile, []byte(pageGSX), 0644); err != nil {
		t.Fatal(err)
	}
	if sess, err := typeoracle.LoadFileWithOptions(context.Background(), pageFile, typeoracle.Options{GOWORK: "off"}); err != nil || sess == nil || sess.Package == nil {
		t.Fatalf("LoadFileWithOptions failed err=%v sess=%v", err, sess)
	}

	// Verify nested prop hover (`props.Owner.Email`).
	posEmail := positionAtSubstring(t, pageGSX, "Email}")
	hoverEmail := HoverAt(pageFile, []byte(pageGSX), posEmail)
	if hoverEmail == nil || !strings.Contains(hoverEmail.Contents.Value, "string") {
		t.Fatalf("expected string type hover on Email, got %+v", hoverEmail)
	}

	// Verify signal hover (`count` and `count.Get`).
	posCountGet := positionAtSubstring(t, pageGSX, "Get()")
	hoverGet := HoverAt(pageFile, []byte(pageGSX), posCountGet)
	if hoverGet == nil || !strings.Contains(hoverGet.Contents.Value, "Get()") {
		t.Fatalf("expected signal Get hover, got %+v", hoverGet)
	}

	// Verify imported package symbol hover (`strings.ToUpper`).
	posUpper := positionAtSubstring(t, pageGSX, "ToUpper")
	hoverUpper := HoverAt(pageFile, []byte(pageGSX), posUpper)
	if hoverUpper == nil || !strings.Contains(hoverUpper.Contents.Value, "ToUpper") {
		t.Fatalf("expected strings.ToUpper hover, got %+v", hoverUpper)
	}

	// Verify Go symbol hover (`FormatLabel`).
	posFormat := positionAtSubstring(t, pageGSX, "FormatLabel(")
	hoverFormat := HoverAt(pageFile, []byte(pageGSX), posFormat)
	if hoverFormat == nil || !strings.Contains(hoverFormat.Contents.Value, "FormatLabel") {
		t.Fatalf("expected FormatLabel hover, got %+v", hoverFormat)
	}

	// Verify Go-to-definition: props.Owner.Email -> Email field declaration in card.gsx.
	defEmail := DefinitionAt(pathToURI(pageFile), pageFile, []byte(pageGSX), posEmail)
	if defEmail == nil || !strings.HasSuffix(defEmail.URI, "card.gsx") || defEmail.Range.Start.Line != 6 {
		t.Fatalf("expected definition in card.gsx line 6, got %+v", defEmail)
	}

	// Verify Go-to-definition: FormatLabel -> sibling types.go FormatLabel func.
	defFormat := DefinitionAt(pathToURI(pageFile), pageFile, []byte(pageGSX), posFormat)
	if defFormat == nil || !strings.HasSuffix(defFormat.URI, "types.go") {
		t.Fatalf("expected FormatLabel definition in types.go, got %+v", defFormat)
	}

	// Verify Go-to-definition: <Badge /> -> sibling badge.gsx component.
	posBadge := positionAtSubstring(t, pageGSX, "Badge />")
	defBadge := DefinitionAt(pathToURI(pageFile), pageFile, []byte(pageGSX), posBadge)
	if defBadge == nil || !strings.HasSuffix(defBadge.URI, "badge.gsx") {
		t.Fatalf("expected Badge definition in badge.gsx, got %+v", defBadge)
	}

	// Verify Go-to-definition: count -> count := signal.New(0).
	posCountRef := positionAtSubstring(t, pageGSX, "count.Get()")
	defCount := DefinitionAt(pathToURI(pageFile), pageFile, []byte(pageGSX), posCountRef)
	if defCount == nil || defCount.Range.Start.Line != 17 {
		t.Fatalf("expected count definition at line 17, got %+v", defCount)
	}

	// Verify nested prop completions (`props.Owner.`).
	nestedDotSrc := strings.Replace(pageGSX, "{props.Owner.Email}", "{props.Owner.}", 1)
	nestedPos := positionForOffset(nestedDotSrc, strings.Index(nestedDotSrc, "{props.Owner.}")+len("{props.Owner."))
	nestedItems := completionLabels(CompleteAt(pageFile, []byte(nestedDotSrc), nestedPos))
	if _, ok := nestedItems["Email"]; !ok {
		t.Fatalf("expected Email completion for props.Owner., got %v", nestedItems)
	}
	if _, ok := nestedItems["Score"]; !ok {
		t.Fatalf("expected Score completion for props.Owner., got %v", nestedItems)
	}

	// Exercise an unsaved type change with the same receiver and cursor.
	// Reusing the on-disk session would offer Email instead of Label.
	edited := strings.Replace(nestedDotSrc, "Owner Profile", "Owner HelperRecord", 1)
	editedPos := positionForOffset(edited, strings.Index(edited, "{props.Owner.}")+len("{props.Owner."))
	editedItems := completionLabels(CompleteAt(pageFile, []byte(edited), editedPos))
	_, hasLabel := editedItems["Label"]
	_, hasEmail := editedItems["Email"]
	if !hasLabel || hasEmail {
		t.Fatalf("live props completions: %v", editedItems)
	}

	// Verify signal dot completions (`count.`).
	sigDotSrc := strings.Replace(pageGSX, "{count.Get()}", "{count.}", 1)
	sigPos := positionForOffset(sigDotSrc, strings.Index(sigDotSrc, "{count.}")+len("{count."))
	sigItems := completionLabels(CompleteAt(pageFile, []byte(sigDotSrc), sigPos))
	if _, ok := sigItems["Get"]; !ok {
		t.Fatalf("expected Get completion for count., got %v", sigItems)
	}
	if _, ok := sigItems["Set"]; !ok {
		t.Fatalf("expected Set completion for count., got %v", sigItems)
	}

	// Verify import dot completions (`strings.`).
	impDotSrc := strings.Replace(pageGSX, "{strings.ToUpper(FormatLabel(rec.Label))}", "{strings.}", 1)
	impPos := positionForOffset(impDotSrc, strings.Index(impDotSrc, "{strings.}")+len("{strings."))
	impItems := completionLabels(CompleteAt(pageFile, []byte(impDotSrc), impPos))
	if _, ok := impItems["ToUpper"]; !ok {
		t.Fatalf("expected ToUpper completion for strings., got %v", impItems)
	}

	// Also verify real repo file (`examples/counter/counter.gsx`) loads cleanly via typeoracle.
	counterPath := filepath.Join(repoRootFromLSPTest(t), "examples", "counter", "counter.gsx")
	counterRaw, err := os.ReadFile(counterPath)
	if err != nil {
		t.Fatal(err)
	}
	counterPos := positionAtSubstring(t, string(counterRaw), "Initial)")
	counterHover := HoverAt(counterPath, counterRaw, counterPos)
	if counterHover == nil || !strings.Contains(counterHover.Contents.Value, "int") {
		t.Fatalf("expected int hover on Counter props.Initial, got %+v", counterHover)
	}
}

func TestImportStdlibBoundedDoesNotStallSerialLSP(t *testing.T) {
	origWait := stdlibImportWait
	origFn := stdlibImportFn
	block := make(chan struct{})
	done := make(chan struct{})
	oracleCacheMu.Lock()
	stdlibImportWait = 25 * time.Millisecond
	stdlibImportFn = func(path string) (*types.Package, error) {
		defer close(done)
		<-block
		return nil, context.DeadlineExceeded
	}
	oracleCacheMu.Unlock()
	t.Cleanup(func() {
		close(block)
		<-done
		oracleCacheMu.Lock()
		stdlibImportWait = origWait
		stdlibImportFn = origFn
		delete(stdlibPkgCache, "slow/testpkg")
		delete(stdlibFailUntil, "slow/testpkg")
		oracleCacheMu.Unlock()
	})

	start := time.Now()
	if pkg := findImportedPackage(nil, "slow/testpkg"); pkg != nil {
		t.Fatalf("expected nil on timed-out import, got %v", pkg)
	}
	if elapsed := time.Since(start); elapsed > 300*time.Millisecond {
		t.Fatalf("findImportedPackage blocked for %v; expected bounded <300ms timeout", elapsed)
	}
	// Second call within cooldown must return immediately from negative cache without re-waiting.
	start2 := time.Now()
	if pkg := findImportedPackage(nil, "slow/testpkg"); pkg != nil {
		t.Fatalf("expected cached nil, got %v", pkg)
	}
	if elapsed := time.Since(start2); elapsed > 10*time.Millisecond {
		t.Fatalf("negative-cached import waited %v", elapsed)
	}
}

func TestOracleCacheDocumentAndDirectoryInvalidationStaysBounded(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "pkg")
	doc := filepath.Join(dir, "page.gsx")
	sibling := filepath.Join(dir, "types.go")
	otherDirDoc := filepath.Join(root, "other", "page.gsx")
	t.Cleanup(func() { invalidateOracleDir(root) })

	addEntry := func(path string) {
		t.Helper()
		oracleCacheMu.Lock()
		cacheOracleEntryLocked(path, oracleCacheEntry{dirStamp: "stamp", failed: true})
		oracleCacheMu.Unlock()
	}
	contains := func(path string) bool {
		t.Helper()
		oracleCacheMu.Lock()
		defer oracleCacheMu.Unlock()
		_, ok := oracleCache[path]
		return ok
	}
	addEntry(doc)
	addEntry(sibling)
	addEntry(otherDirDoc)

	invalidateOracleDocument(doc)
	if contains(doc) {
		t.Fatalf("document invalidation retained %s", doc)
	}
	invalidateOracleDir(dir)
	if contains(sibling) {
		t.Fatalf("directory invalidation retained %s", sibling)
	}
	if !contains(otherDirDoc) {
		t.Fatalf("directory invalidation removed unrelated document %s", otherDirDoc)
	}

	for i := 0; i < oracleCacheLimit+8; i++ {
		addEntry(filepath.Join(root, "many", strconv.Itoa(i)+".gsx"))
	}
	oracleCacheMu.Lock()
	cacheLen, orderLen := len(oracleCache), oracleCacheOrder.Len()
	wellFormed := true
	for path, entry := range oracleCache {
		if entry.lru == nil || entry.lru.Value != path {
			wellFormed = false
			break
		}
	}
	oracleCacheMu.Unlock()
	if cacheLen > oracleCacheLimit || orderLen != cacheLen || !wellFormed {
		t.Fatalf("oracle cache is not strictly bounded/consistent: entries=%d order=%d limit=%d wellFormed=%t", cacheLen, orderLen, oracleCacheLimit, wellFormed)
	}
}
