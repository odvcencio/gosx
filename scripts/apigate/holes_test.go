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
	has(t, m.check(), "- ./web.Result: field tags changed: Message, OK\n")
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
	has(t, m.check(), "no action needed")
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
