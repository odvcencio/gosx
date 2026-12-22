package main

import (
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// tiny is a released module with one stable package, web. Each test changes it
// and asks the gate what it sees.
type tiny struct {
	t    *testing.T
	root string
}

func newTiny(t *testing.T, files map[string]string) *tiny {
	t.Helper()
	if testing.Short() {
		t.Skip("builds apidiff")
	}
	m := &tiny{t, t.TempDir()}
	m.write("go.mod", "module example.com/m\n\ngo 1.26\n")
	m.write("scripts/pkgmap/layers.txt", ". scene stable\nweb/... web stable\n")
	m.write(".github/api-breaks.txt", "# Baseline: v0.1.0\n")
	m.write("CHANGELOG.md", "## Unreleased\n\n## v0.1.0\n")
	m.write("m.go", "// Package m is a test.\npackage m\n")
	for name, body := range files {
		m.write(name, body)
	}
	m.git("init", "-q")
	m.release("v0.1.0")
	return m
}

func (m *tiny) write(name, body string) {
	m.t.Helper()
	path := filepath.Join(m.root, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		m.t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		m.t.Fatal(err)
	}
}

func (m *tiny) git(args ...string) {
	m.t.Helper()
	cmd := exec.Command("git", append([]string{"-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"}, args...)...)
	cmd.Dir = m.root
	if out, err := cmd.CombinedOutput(); err != nil {
		m.t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

func (m *tiny) release(tag string) {
	m.t.Helper()
	m.git("add", "-A")
	m.git("commit", "-qm", tag, "--allow-empty")
	m.git("tag", tag)
}

func (m *tiny) check() result {
	m.t.Helper()
	res, err := run(m.root, m.root, io.Discard)
	if err != nil {
		m.t.Fatal(err)
	}
	return res
}

// accept records every line with a note and names each in the changelog.
func (m *tiny) accept(heading, names string, lines ...string) {
	m.t.Helper()
	list := "# Baseline: v0.1.0\n"
	for _, l := range lines {
		list += l + "\tpending\tUpdate the caller.\n"
	}
	m.write(".github/api-breaks.txt", list)
	m.write("CHANGELOG.md", "## Unreleased\n\n### "+heading+"\n\n- "+names+"\n\n## v0.1.0\n")
}

func has(t *testing.T, r result, want ...string) {
	t.Helper()
	for _, w := range want {
		if !strings.Contains(r.String(), w) {
			t.Errorf("report does not contain %q:\n%s", w, r)
		}
	}
}

func passes(t *testing.T, r result) {
	t.Helper()
	if len(r.Failures) != 0 {
		t.Errorf("want ok, got:\n%s", r)
	}
}

const head = "// Package web is a test.\npackage web\n\n"

func TestTypeParameterChanges(t *testing.T) {
	m := newTiny(t, map[string]string{"web/web.go": head + `// Number is a constraint.
type Number interface{ ~int | ~float64 }

type small interface{ ~int | ~int8 }

// Read reads.
func Read[T any](v T) {}

// Decode decodes.
func Decode[R any](v R) {}

// Sum sums.
func Sum[T small](v T) {}

// Same compares.
func Same[T comparable](v T) {}

// Add adds.
func Add[T ~int | ~int8](v T) {}

// Set is a set.
type Set[K any] struct{}
`})
	m.write("web/web.go", head+`// Number is a constraint.
type Number interface{ ~int }

type small interface{ ~int }

// Read reads.
func Read[T comparable](v T) {}

// Decode decodes.
func Decode[R any, E error](v R) {}

// Sum sums.
func Sum[T small](v T) {}

// Same takes anything now: no caller can notice.
func Same[V any](v V) {}

// Add takes more now: no caller can notice.
func Add[T ~int8 | ~int | ~int16](v T) {}

// Set is a set.
type Set[K comparable] struct{}
`)
	r := m.check()
	has(t, r, "- ./web.Number: constraint changed", "- ./web.Read: type parameters changed", "- ./web.Decode: type parameters changed",
		"- ./web.Sum: type parameters changed", "- ./web.Set: changed from Set[K any] to Set[K comparable]")
	for _, fine := range []string{"web.Same", "web.Add:"} {
		if strings.Contains(r.String(), fine) {
			t.Errorf("a widening is reported (%s):\n%s", fine, r)
		}
	}
}

func TestExposedInternalTypes(t *testing.T) {
	inner := "package inner\n\ntype Pattern struct{ Methods []string; Cache Cache }\n\ntype Cache struct{}\n\nfunc (Cache) Revision() int { return 0 }\n\ntype Unused struct{ A int }\n"
	m := newTiny(t, map[string]string{
		"internal/inner/i.go": inner,
		"web/web.go":          head + "import \"example.com/m/internal/inner\"\n\n// Pattern is one.\ntype Pattern = inner.Pattern\n",
	})
	// An unexposed type, and a function or constant, are nobody's promise.
	m.write("internal/inner/i.go", strings.Replace(inner, "A int", "B int", 1))
	passes(t, m.check())

	m.write("internal/inner/i.go", strings.NewReplacer("Methods", "Verbs", "Revision", "Version").Replace(inner))
	has(t, m.check(), "- ./internal/inner.Pattern.Methods: removed", "- ./internal/inner.Cache.Revision: removed", "web")
}

func TestStructTags(t *testing.T) {
	old := head + "// Result is one.\ntype Result struct {\n\tMessage string `json:\"message,omitempty\" xml:\"m\"`\n\tOK bool\n}\n"
	m := newTiny(t, map[string]string{"web/web.go": old})
	m.write("web/web.go", strings.Replace(old, "`json:\"message,omitempty\" xml:\"m\"`", "`xml:\"m\"  json:\"message,omitempty\"`", 1))
	passes(t, m.check())

	m.write("web/web.go", strings.NewReplacer(`json:"message,`, `json:"msg,`, "OK bool", "OK bool `json:\"ok\"`").Replace(old))
	const line = `- ./web.Result: field tags changed: Message json:"message,omitempty" xml:"m" to json:"msg,omitempty" xml:"m"; OK (no tag) to json:"ok"`
	has(t, m.check(), line+"\n")

	// An accepted entry must not cover what happens to the field later.
	m.accept("Breaking", "`Result` has new keys.", line)
	passes(t, m.check())
	m.write("web/web.go", strings.NewReplacer(`json:"message,`, `json:"text,`, "OK bool", "OK bool `json:\"ok\"`").Replace(old))
	has(t, m.check(), "stale entry", `to json:"text,omitempty"`)
}

func TestMainFileDoesNotHideAPackage(t *testing.T) {
	m := newTiny(t, map[string]string{
		"web/web.go": head + "// Bash is one.\nfunc Bash() {}\n",
		"web/gen.go": "//go:build tools\n\npackage main\n\nfunc main() {}\n",
	})
	m.write("web/web.go", head)
	has(t, m.check(), "- ./web.Bash: removed", "add this line")
}

func TestDemotionIsABreak(t *testing.T) {
	m := newTiny(t, map[string]string{"web/web.go": head + "// Gone goes.\nfunc Gone() {}\n"})
	m.write("scripts/pkgmap/layers.txt", ". scene stable\nweb/... web experimental\n")
	m.write("web/web.go", head)
	const tier = "- package example.com/m/web: tier changed from stable to experimental"
	has(t, m.check(), tier, "- ./web.Gone: removed", "apigate: 4 problem(s)")

	m.accept("Breaking", "`web` is experimental and `Gone` is removed.", tier, "- ./web.Gone: removed")
	passes(t, m.check())
}

func TestMethodOfTwoTypeParameters(t *testing.T) {
	old := head + "// Typed is one.\ntype Typed[In, Out any] struct{}\n\n// Tags lists.\nfunc (*Typed[In, Out]) Tags() {}\n"
	m := newTiny(t, map[string]string{"web/web.go": old})
	m.write("web/web.go", strings.Split(old, "// Tags")[0])
	m.accept("Breaking", "`(*Typed[In, Out]).Tags` is removed.", "- ./web.(*Typed[In, Out]).Tags: removed")
	passes(t, m.check())
}

func TestStableNestedModule(t *testing.T) {
	m := newTiny(t, map[string]string{
		"web/quic/go.mod": "module example.com/m/web/quic\n\ngo 1.26\n",
		"web/quic/q.go":   "// Package quic is a test.\npackage quic\n\n// Dial dials.\nfunc Dial() {}\n",
	})
	passes(t, m.check())
	m.write("web/quic/q.go", "// Package quic is a test.\npackage quic\n\n// Connect dials.\nfunc Connect() {}\n")
	has(t, m.check(), "- ./web/quic.Dial: removed", "add this line")
}

func TestAliasMoveSaysWhatToDo(t *testing.T) {
	m := newTiny(t, map[string]string{"web/web.go": head + "// Rect is one.\ntype Rect struct{ W int }\n\n// Look looks.\nfunc Look() Rect { return Rect{} }\n"})
	m.write("web/geo/geo.go", "// Package geo is a test.\npackage geo\n\n// Rect is one.\ntype Rect struct{ W int }\n")
	m.write("web/web.go", head+"import \"example.com/m/web/geo\"\n\n// Rect is one.\ntype Rect = geo.Rect\n\n// Look looks.\nfunc Look() Rect { return Rect{} }\n")
	// The gate cannot prove that the two types are identical, so the note does
	// not spare the changelog; the hint has to say so.
	has(t, m.check(), "no action needed", "Each symbol that the gate lists still has to be named under `### Breaking`")
}

func TestEntriesAfterARelease(t *testing.T) {
	m := newTiny(t, map[string]string{"web/web.go": head + "// Gone goes.\nfunc Gone() {}\n"})
	m.write("web/web.go", head)
	m.accept("Breaking", "`Gone` is removed.", "- ./web.Gone: removed")
	m.release("v0.2.0")
	r := m.check()
	passes(t, r)
	has(t, r, "Note:")

	m.accept("Breaking", "`Gone` is removed.", "- ./web.Gone: removed", "- ./web.NeverExisted: removed")
	has(t, m.check(), "stale entry", "NeverExisted", "apigate: 1 problem(s)")
}

func TestRecordMustSaySomething(t *testing.T) {
	m := newTiny(t, map[string]string{"web/web.go": head + "// Kept goes.\nfunc Kept() {}\n"})
	m.write("web/web.go", head)
	const line = "- ./web.Kept: removed"
	m.accept("Changed", "`Kept` files are now smaller.", line)
	has(t, m.check(), "does not mention `Kept`", "### Breaking", "apigate: 1 problem(s)")

	m.accept("Breaking changes and migration", "`Kept` is removed.", line)
	passes(t, m.check())
	m.write(".github/api-breaks.txt", "# Baseline: v0.1.0\n"+line+"\tpending\t<what callers must do>\n")
	has(t, m.check(), "upgrade note", "apigate: 1 problem(s)")
}

func TestInterfaceLinesAreStable(t *testing.T) {
	const body = head + `// A reads.
type A interface{ Read() }

// B reads.
type B interface{ Read() }

// C reads.
type C interface{ Read() }

// File is one.
type File struct{}
`
	m := newTiny(t, map[string]string{"web/web.go": body + "\n// Read reads.\nfunc (File) Read() {}\n"})
	m.write("web/web.go", body)
	first := m.check().String()
	for i := 0; i < 9; i++ {
		if got := m.check().String(); got != first {
			t.Fatalf("run %d differs:\n%s\nfirst:\n%s", i+2, got, first)
		}
	}
	if !strings.Contains(first, "- ./web.File: no longer implements some interfaces") {
		t.Errorf("report:\n%s", first)
	}
}

func TestOneBuildOnlyIsNamed(t *testing.T) {
	m := newTiny(t, map[string]string{"web/web.go": head, "web/a.go": "package web\n\n// Is checks.\nfunc Is() {}\n"})
	m.write("web/a.go", "//go:build !js\n\npackage web\n\n// Is checks.\nfunc Is() {}\n")
	has(t, m.check(), "(js/wasm build only)", "\t<what callers must do>")
}

func TestStandardMethodsNeedNoComment(t *testing.T) {
	m := newTiny(t, map[string]string{"web/web.go": head})
	m.write("web/web.go", head+`// PageError is one.
type PageError struct{}

func (PageError) Error() string   { return "" }
func (PageError) Unwrap() error   { return nil }
func (PageError) Is(error) bool   { return false }
func (PageError) As(any) bool     { return false }
func (PageError) String() string  { return "" }
`)
	passes(t, m.check())
	m.write("web/b.go", "package web\n\nfunc String() {}\n")
	has(t, m.check(), "String in a stable package has no doc comment")
}

func TestWidens(t *testing.T) {
	for _, tc := range []struct {
		old, new string
		want     bool
	}{
		{"comparable", "any", true},
		{"any", "comparable", false},
		{"~int | ~int8", "~int | ~int16 | ~int8", true},
		{"~int | ~int8", "~int", false},
		{"int | int8", "~int | ~int8", true},
		{"int", "any", false}, // a caller could leave it to be inferred
		{"[]byte", "any", false},
		{"~[]$2", "any", false}, // the other parameter is inferred from it
		{"error", "any", true},
	} {
		if got := widens([]string{tc.old}, []string{tc.new}); got != tc.want {
			t.Errorf("widens(%q, %q) = %v", tc.old, tc.new, got)
		}
	}
}

// apidiff pairs types in map order, so one comparison can report a change to one
// of several fields as changes to all the others. Two such changes in one release
// are enough to fail nearly every run.
func TestSameResultOnEveryRun(t *testing.T) {
	old := head + `// Vector is one.
type Vector struct{ X float64 }

// Euler is one.
type Euler struct{ X float64 }

// Light is one.
type Light struct{ Direction, Position *Vector }

// Point is one.
type Point struct{ X int }

// Size is one.
type Size struct{ W int }

// Box is one.
type Box struct{ Min, Max *Point }
`
	m := newTiny(t, map[string]string{"web/web.go": old})
	m.write("web/web.go", strings.NewReplacer("Direction, Position *Vector", "Direction *Euler; Position *Vector", "Min, Max *Point", "Min *Size; Max *Point").Replace(old))
	m.accept("Breaking", "`Light.Direction` is an `Euler`, `Box.Min` is a `Size`.", "- ./web.Light.Direction: changed from *Vector to *Euler", "- ./web.Box.Min: changed from *Point to *Size")
	for i := 0; i < 6; i++ {
		if r := m.check(); len(r.Failures) != 0 {
			t.Fatalf("run %d:\n%s", i+1, r)
		}
	}
}

// With one such field apidiff never names it, so the gate says where to look.
func TestSameSidesSaysWhereToLook(t *testing.T) {
	old := head + "// Vector is one.\ntype Vector struct{ X float64 }\n\n// Euler is one.\ntype Euler struct{ X float64 }\n\n// Light is one.\ntype Light struct{ Direction *Vector }\n"
	m := newTiny(t, map[string]string{"web/web.go": old})
	m.write("web/web.go", strings.Replace(old, "Direction *Vector", "Direction *Euler", 1))
	has(t, m.check(), "Look for a field, result or variable that changed from this type to another one.")
}

func TestNarrowingBesideASignatureChange(t *testing.T) {
	m := newTiny(t, map[string]string{"web/web.go": head + "// Sub subscribes.\nfunc Sub[T any](h func(T)) {}\n"})
	m.write("web/web.go", head+"// Sub subscribes.\nfunc Sub[T comparable](h func(T), once ...bool) {}\n")
	has(t, m.check(), "- ./web.Sub: changed from func(func(T)) to func(func(T), ...bool)", "- ./web.Sub: type parameters changed from [any] to [comparable]")
}

func TestPackageRename(t *testing.T) {
	m := newTiny(t, map[string]string{"web/presence/p.go": "// Package presence is a test.\npackage presence\n"})
	m.write("web/presence/p.go", "// Package roster is a test.\npackage roster\n")
	const line = "- package example.com/m/web/presence: name changed from presence to roster"
	has(t, m.check(), line)
	m.accept("Breaking", "`web/presence` is now package roster.", line)
	passes(t, m.check())
}

func TestTagsOfUnexportedStructs(t *testing.T) {
	old := head + strings.ReplaceAll(`type stage struct {
	Stage string 'json:"stage"'
}

// Entry shows stage in a field.
type Entry struct{ Descriptor stage }

type mixin struct {
	A int 'json:"a"'
}

// Wrap embeds mixin.
type Wrap struct{ mixin }

type report struct {
	B int 'json:"b"'
}

// Report is report by name.
type Report report

type aliased struct {
	C int 'json:"c"'
}

// Alias is aliased.
type Alias = aliased

type result struct {
	D int 'json:"d"'
}

// Open returns result.
func Open() result { return result{} }

type unused struct {
	E int 'json:"e"'
}
`, "'", "`")
	m := newTiny(t, map[string]string{"web/web.go": old})
	m.write("web/web.go", strings.Replace(old, `json:"e"`, `json:"ee"`, 1))
	passes(t, m.check())

	m.write("web/web.go", strings.NewReplacer(`json:"stage"`, `json:"shaderStage"`, `json:"a"`, `json:"aa"`,
		`json:"b"`, `json:"bb"`, `json:"c"`, `json:"cc"`, `json:"d"`, `json:"dd"`).Replace(old))
	lines := []string{
		`- ./web.aliased: field tags changed: C json:"c" to json:"cc"`,
		`- ./web.mixin: field tags changed: A json:"a" to json:"aa"`,
		`- ./web.report: field tags changed: B json:"b" to json:"bb"`,
		`- ./web.result: field tags changed: D json:"d" to json:"dd"`,
		`- ./web.stage: field tags changed: Stage json:"stage" to json:"shaderStage"`,
	}
	has(t, m.check(), lines...)

	// Callers never see these names, so the changelog uses the ones they do.
	m.accept("Breaking", "New JSON keys in `web.Entry`, `Wrap`, `Report`, `Alias` and `Open`.", lines...)
	passes(t, m.check())
}

func TestPublicNamesInTheChangelog(t *testing.T) {
	inner := "package inner\n\ntype Group struct {\n\tName string `json:\"name\"`\n}\n"
	web := head + "import \"example.com/m/internal/inner\"\n\n// GroupIR is one.\ntype GroupIR = inner.Group\n\ntype base struct{}\n\n// Start starts.\nfunc (*base) Start() {}\n\n// Server serves.\ntype Server struct{ *base }\n"
	m := newTiny(t, map[string]string{"internal/inner/i.go": inner, "web/web.go": web})
	m.write("internal/inner/i.go", strings.Replace(inner, `json:"name"`, `json:"title"`, 1))
	m.write("web/web.go", strings.Replace(web, "// Start starts.\nfunc (*base) Start() {}\n", "", 1))
	r := m.check()
	var lines []string
	for _, l := range strings.Split(r.String(), "\n") {
		if l, ok := strings.CutSuffix(strings.TrimSpace(l), "\tpending\t<what callers must do>"); ok {
			lines = append(lines, l)
		}
	}
	has(t, r, "does not mention `GroupIR`", "does not mention `Server.Start`")
	m.accept("Breaking", "`web.GroupIR` has a new key and `Server.Start` is gone.", lines...)
	passes(t, m.check())
}

func TestConstraintNamedByAnother(t *testing.T) {
	old := head + `type numeric interface{ ~int | ~int64 }

// Defined is numeric.
type Defined numeric

// Aliased is numeric.
type Aliased = numeric
`
	m := newTiny(t, map[string]string{
		"web/web.go": old,
		"web/a.go":   "//go:build !js\n\npackage web\n\ntype wide interface{ ~int | ~string }\n\n// Wide takes wide.\nfunc Wide[T wide]() {}\n",
		"web/b.go":   "//go:build js\n\npackage web\n\ntype wide interface{ ~int }\n",
	})
	passes(t, m.check())
	m.write("web/web.go", strings.Replace(old, " | ~int64", "", 1))
	m.write("web/a.go", "//go:build !js\n\npackage web\n\ntype wide interface{ ~int }\n\n// Wide takes wide.\nfunc Wide[T wide]() {}\n")
	has(t, m.check(), "- ./web.Defined: constraint changed", "- ./web.Aliased: constraint changed", "- ./web.Wide: type parameters changed")
}

func TestExperimentalTypeInsideAStableOne(t *testing.T) {
	exp := "// Package exp is a test.\npackage exp\n\ntype Base struct{}\n\nfunc (Base) Start() {}\n\ntype Flusher interface{ Close() }\n\ntype Aliased struct{}\n\nfunc (Aliased) Stop() {}\n\ntype Held struct{}\n\nfunc (Held) Run() {}\n"
	m := newTiny(t, map[string]string{
		"scripts/pkgmap/layers.txt": ". scene stable\nweb/... web stable\nexp exp experimental\n",
		"exp/e.go":                  exp,
		"web/web.go":                head + "import \"example.com/m/exp\"\n\ntype mid struct{ exp.Base }\n\n// Server serves.\ntype Server struct {\n\tmid\n\tHeld *exp.Held\n}\n\n// Store stores.\ntype Store interface{ exp.Flusher }\n\n// Old is one.\ntype Old = exp.Aliased\n",
	})
	// A field of an experimental type does not promise what that type has.
	m.write("exp/e.go", strings.Replace(exp, "func (Held) Run() {}\n", "", 1))
	r := m.check()
	passes(t, r)
	has(t, r, "./exp.Held.Run: removed")

	m.write("exp/e.go", strings.NewReplacer("func (Base) Start() {}\n", "", "Close() }", "Close(); Flush() }", "func (Aliased) Stop() {}\n", "").Replace(exp))
	has(t, m.check(), "apigate: 8 problem(s)", "- ./exp.Base.Start: removed", "- ./exp.Flusher.Flush: added", "- ./exp.Aliased.Stop: removed")
}

func TestHarmlessChangesPass(t *testing.T) {
	core := "package core\n\ntype Logger struct{}\n\nfunc (*Logger) Rotate() {}\n\nfunc NewLogger() *Logger { return &Logger{} }\n"
	web := head + `import "example.com/m/internal/core"

// Runner runs.
type Runner interface{ Run() }

type service struct{}

func (service) Run() {}

func wrap(any) service { return service{} }

// Wrap hides its argument.
func Wrap(any) Runner { return service{} }

// Typed says its type.
var Typed Runner = wrap(core.NewLogger())

// Called has the type that Wrap returns.
var Called = Wrap(core.NewLogger())

// Visit visits.
func Visit[L interface{ Deck() }](l L) {}
`
	m := newTiny(t, map[string]string{"internal/core/c.go": core, "web/web.go": web})
	m.write("internal/core/c.go", strings.Replace(core, "Rotate", "Roll", 1))
	m.write("web/web.go", strings.Replace(web, "func Visit[L interface{ Deck() }](l L) {}", "func Visit[L Deck](l L) {}\n\n// Deck has decks.\ntype Deck interface{ Deck() }", 1))
	passes(t, m.check())
}

func TestNestedModuleThatJoinsTheRoot(t *testing.T) {
	m := newTiny(t, map[string]string{
		"web/quic/go.mod": "module example.com/m/web/quic\n\ngo 1.26\n",
		"web/quic/q.go":   "// Package quic is a test.\npackage quic\n\n// Dial dials.\nfunc Dial() {}\n",
	})
	if err := os.Remove(filepath.Join(m.root, "web/quic/go.mod")); err != nil {
		t.Fatal(err)
	}
	m.write("web/quic/q.go", "// Package quic is a test.\npackage quic\n")
	has(t, m.check(), "- package example.com/m/web/quic: module removed")
}

func TestEmbeddedAndPerBuildTags(t *testing.T) {
	old := head + `// Common is shared.
type Common struct{ A int }

// Outer embeds it.
type Outer struct {
	Common
}
`
	built := func(tag, key string) string {
		return "//go:build " + tag + "\n\npackage web\n\n// Per differs by build.\ntype Per struct {\n\tB int `json:\"" + key + "\"`\n}\n"
	}
	m := newTiny(t, map[string]string{"web/web.go": old, "web/a.go": built("!js", "b"), "web/b.go": built("js", "b")})
	m.write("web/web.go", strings.Replace(old, "\tCommon\n", "\tCommon `json:\"Common\"`\n", 1))
	m.write("web/b.go", built("js", "other"))
	has(t, m.check(), `- ./web.Outer: field tags changed: Common (no tag) to json:"Common"`,
		`- ./web.Per: field tags changed: B json:"b" to json:"b" or json:"other"`)
}

func TestOnlyTheIgnoreTagIsIgnored(t *testing.T) {
	old := "//go:build ignored_never || linux || js\n\n" + head + "// R is one.\ntype R struct {\n\tA int `json:\"a\"`\n}\n"
	m := newTiny(t, map[string]string{"web/web.go": old, "web/gen.go": "//go:build ignore\n\npackage web\n\nfunc Skipped() {}\n"})
	m.write("web/web.go", strings.Replace(old, `json:"a"`, `json:"b"`, 1)+"\nfunc Bare() {}\n")
	has(t, m.check(), "field tags changed: A", "symbol Bare ", "apigate: 3 problem(s)")
}

// Only a type that callers cannot name goes by another one: a function that
// returns an exported type does not stand for it.
func TestAnExportedTypeKeepsItsName(t *testing.T) {
	old := head + "// Kept is one.\ntype Kept struct {\n\tA int `json:\"a\"`\n}\n\n// NewKept makes one.\nfunc NewKept() Kept { return Kept{} }\n"
	m := newTiny(t, map[string]string{"web/web.go": old})
	m.write("web/web.go", strings.Replace(old, `json:"a"`, `json:"b"`, 1))
	m.accept("Breaking", "`NewKept` has a new key.", `- ./web.Kept: field tags changed: A json:"a" to json:"b"`)
	has(t, m.check(), "does not mention `Kept`", "apigate: 1 problem(s)")
}

// None of these breaks a promise.
func TestNoPromiseBroken(t *testing.T) {
	const tiers = ". scene stable\nweb/... web stable\nlab/... web experimental\n"
	lab := strings.ReplaceAll("// Package lab is a test.\npackage lab\n\ntype state struct {\n\tA int 'json:\"a\"'\n}\n\n// Probe is one.\ntype Probe struct{ State state }\n\n// Event is one.\ntype Event struct{ Name string }\n", "'", "`")
	for name, c := range map[string]struct{ file, old, new, web string }{
		"tag of an unexported struct in an experimental package": {"lab/l.go", lab, strings.Replace(lab, `json:"a"`, `json:"aa"`, 1), "import \"example.com/m/lab\"\n\n// Server serves.\ntype Server struct{ Probe *lab.Probe }\n"},
		"experimental type mentioned in an alias of a func type": {"lab/l.go", lab, strings.Replace(lab, "Name string", "Title string", 1), "import \"example.com/m/lab\"\n\n// Handler handles.\ntype Handler = func(lab.Event)\n"},
		"constraint of one build widened":                        {"web/num_js.go", "package web\n\ntype num interface{ ~int | ~int32 }\n", "package web\n\ntype num interface{ ~int | ~int32 | ~int8 }\n", "// Sum sums.\nfunc Sum[N num](n N) {}\n"},
	} {
		t.Run(name, func(t *testing.T) {
			m := newTiny(t, map[string]string{"scripts/pkgmap/layers.txt": tiers, c.file: c.old, "web/web.go": head + c.web, "web/num_other.go": "//go:build !js\n\npackage web\n\ntype num interface{ ~int | ~int64 }\n", "web/z_js.go": map[bool]string{true: "package web\n\ntype num interface{ ~int | ~int32 }\n", false: "package web\n"}[c.file != "web/num_js.go"]})
			m.write(c.file, c.new)
			r := m.check()
			passes(t, r)
			if strings.HasPrefix(c.file, "lab/") && len(r.Experimental) != 1 {
				t.Errorf("the change is not listed: %q", r.Experimental)
			}
		})
	}
}

func TestNarrowedInOneBuild(t *testing.T) {
	const tiers = ". scene stable\nweb/... web stable\n"
	js := "package web\n\ntype num interface{ ~int | ~int32 }\n"
	m := newTiny(t, map[string]string{"scripts/pkgmap/layers.txt": tiers, "web/web.go": head + "// Sum sums.\nfunc Sum[N num](n N) {}\n", "web/num_js.go": js, "web/num_other.go": "//go:build !js\n\npackage web\n\ntype num interface{ ~int | ~int32 | ~int64 }\n"})
	m.write("web/num_js.go", "package web\n\ntype num interface{ ~int }\n")
	has(t, m.check(), "./web.Sum: type parameters changed")
	m.write("web/num_js.go", js)
	m.write("web/num_other.go", "//go:build !js\n\npackage web\n\ntype num interface{ ~int | ~int32 }\n")
	has(t, m.check(), "./web.Sum: type parameters changed")
}
