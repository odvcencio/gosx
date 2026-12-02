package dev

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

const studioMotionFixture = `package app
import (
	m "m31labs.dev/gosx/motion"
	tm "time"
)
func example() {
	p := &m.Program{ID: "intro", Version: 1, Transport: &m.TransportSpec{DurationMS: 750}, Signals: []m.SignalSpec{
		{ID: "bare", Kind: m.SignalSpring, Damping: 12},
	}}
	p.Spring("spring", 0, m.SpringOptions{To: 1, Physics: m.Spring{Damping: 11 /* keep */}})
	p.ScrollProgress("scroll", "#old", m.AxisY)
	p.Map("map", "scroll", 0, 1, 0, 10)
	p.Clamp("clamp", "map", 0, 7)
	p.Tween("tween", 0, 1, 750 * tm.Millisecond, m.Ease{Kind: m.EaseOutPow, Args: []float64{2}}, m.ReducedMotionFade)
	p.Keyframes("rise", []m.MotionKeyframe{
		{At: 0, Value: []float64{0, /* middle */ 1, 0}, Ease: &m.MotionEase{Kind: m.EaseInPow, Args: []float64{3}}},
		{At: 1, Value: 2},
	}, tm.Second, "")
	tracks := m.ExpandStagger(m.Track{}, []int{2, 3}, m.StaggerSpec{From: m.FromCenter, Delay: .12})
	p.SampleTrack("staggered", "scroll", tracks[0])
}
`

func motionEdit(t *testing.T, source string, owner, id, field string, expected, value any) StudioEdit {
	t.Helper()
	at := strings.Index(source, owner)
	if at < 0 {
		t.Fatalf("missing fixture owner %q", owner)
	}
	return StudioEdit{Motion: &StudioMotionTarget{ProgramID: "intro", SignalID: id}, Field: field, Line: strings.Count(source[:at], "\n") + 1,
		Column: at - strings.LastIndexByte(source[:at], '\n'), BaseSHA256: studioSHA([]byte(source)), Expected: expected, Value: value, Op: "set"}
}

func TestStudioMotionBatch(t *testing.T) {
	for _, ext := range []string{".go", ".gsx"} {
		t.Run(ext, func(t *testing.T) {
			src := studioMotionFixture
			if ext == ".gsx" {
				src = strings.Replace(src, "func example() {", "func example() any {", 1)
				src = strings.Replace(src, "\n}\n", "\n\treturn <div title={p.Map(\"attr\", \"scroll\", 0, 1, 2, 3)} />\n}\n", 1)
				src = strings.ReplaceAll(src, "\n", "\r\n")
			}
			dir := t.TempDir()
			name := "page" + ext
			path := filepath.Join(dir, name)
			if err := os.WriteFile(path, []byte(src), 0640); err != nil {
				t.Fatal(err)
			}
			var edits []StudioEdit
			want := src
			add := func(owner, id, field string, expected, value any, old, new string) {
				edit := motionEdit(t, src, owner, id, field, expected, value)
				edit.File = name
				edits = append(edits, edit)
				want = strings.Replace(want, old, new, 1)
			}
			add("m.Program{", "", "transport.durationMs", 750, 900, "DurationMS: 750", "DurationMS: 900")
			add("{ID: \"bare\"", "bare", "damping", 12, 13, "Damping: 12", "Damping: 13")
			add("p.Spring(", "spring", "damping", 11, 17, "11 /* keep */", "17 /* keep */")
			add("p.ScrollProgress(", "scroll", "selector", "#old", "#new", "\"#old\"", "\"#new\"")
			add("p.ScrollProgress(", "scroll", "axis", "y", "x", "m.AxisY", "m.AxisX")
			add("p.Map(", "map", "max", 10, 11, "1, 0, 10", "1, 0, 11")
			add("p.Clamp(", "clamp", "clamp", []int{0, 7}, []int{-1, 9}, "\"map\", 0, 7", "\"map\", -1, 9")
			add("p.Tween(", "tween", "duration", .75, .5, "750 * tm.Millisecond", "500 * tm.Millisecond")
			add("p.Tween(", "tween", "ease.kind", 2, 1, "m.EaseOutPow", "m.EaseInPow")
			add("p.Keyframes(", "rise", "frames[0].ease.args[0]", 3, 4, "Args: []float64{3}", "Args: []float64{4}")
			add("p.Keyframes(", "rise", "frames[0].value", []float64{0, 1, 0}, []float64{0, 1.5, 0}, "/* middle */ 1", "/* middle */ 1.5")
			add("m.ExpandStagger(", "staggered", "stagger.from", 2, 1, "From: m.FromCenter", "From: m.FromLast")
			add("m.ExpandStagger(", "staggered", "stagger.delay", .12, .24, "Delay: .12", "Delay: 0.24")
			if ext == ".gsx" {
				add("p.Map(\"attr\"", "attr", "min", 2, 4, "\"scroll\", 0, 1, 2, 3", "\"scroll\", 0, 1, 4, 3")
			}
			results, err := ApplyStudioBatch(dir, edits)
			if err != nil || len(results) != len(edits) {
				t.Fatalf("results=%d, err=%v", len(results), err)
			}
			got, err := os.ReadFile(path)
			if err != nil || string(got) != want {
				t.Fatalf("read: %v\ngot:\n%s\nwant:\n%s", err, got, want)
			}
			info, err := os.Stat(path)
			if err != nil || info.Mode().Perm() != 0640 {
				t.Fatalf("mode: %v, %v", info, err)
			}
			edit := motionEdit(t, want, "p.Spring(", "spring", "damping", 17, 17)
			edit.File = name
			results, err = ApplyStudioBatch(dir, []StudioEdit{edit})
			if err != nil || results[0].Changed {
				t.Fatalf("no-op: %v, %v", results, err)
			}
			after, err := os.Stat(path)
			if err != nil || !after.ModTime().Equal(info.ModTime()) {
				t.Fatalf("no-op changed mtime: %v", err)
			}
		})
	}
}

func TestStudioMotionFrames(t *testing.T) {
	const body = `package app
import m "m31labs.dev/gosx/motion"
func example() any {
	p := m.NewProgram("intro")
	p.Keyframes("rise", []m.MotionKeyframe{
		{At: 0, Value: 0},
		{At: 1, Value: 2}, // previous mark
		{At: 2, Value: 3},
	}, 1, "")
	return nil
}
`
	frames := []any{
		map[string]any{"at": 0, "value": 0}, map[string]any{"at": 1, "value": 2}, map[string]any{"at": 2, "value": 3},
	}
	for _, ext := range []string{".go", ".gsx"} {
		t.Run(ext, func(t *testing.T) {
			src := body
			newline := "\n"
			if ext == ".gsx" {
				newline = "\r\n"
				src = strings.ReplaceAll(strings.Replace(src, "return nil", "return <span/>", 1), "\n", newline)
			}
			edit := motionEdit(t, src, "p.Keyframes(", "rise", "frames", frames, []any{map[string]any{"at": .5, "value": 1}})
			edit.Op, edit.Index = "splice", 1
			out, _, err := ApplySourceEdit([]byte(src), ext, edit)
			want := strings.Replace(src, "{At: 1, Value: 2}", "{At: 0.5, Value: 1},"+newline+"\t\t{At: 1, Value: 2}", 1)
			if err != nil || string(out) != want {
				t.Fatalf("%v\ngot:\n%s\nwant:\n%s", err, out, want)
			}
			edit.Index, edit.DeleteCount = 1, 1
			if _, _, err := ApplySourceEdit([]byte(src), ext, edit); !errors.Is(err, ErrStudioNonLiteral) {
				t.Fatalf("comment-ambiguous splice: %v", err)
			}
			edit = motionEdit(t, src, "p.Keyframes(", "rise", "frames[0].ease", map[string]any{"missing": true}, map[string]any{"kind": 1})
			out, _, err = ApplySourceEdit([]byte(src), ext, edit)
			want = strings.Replace(src, "{At: 0, Value: 0}", "{At: 0, Value: 0, Ease: &m.MotionEase{Kind: m.EaseInPow}}", 1)
			if err != nil || string(out) != want {
				t.Fatalf("missing ease: %v\n%s", err, out)
			}
		})
	}
}

func TestStudioMotionHTTP(t *testing.T) {
	dir := t.TempDir()
	src := studioMotionFixture
	writeTestFile(t, filepath.Join(dir, "a.go"), []byte(src))
	writeTestFile(t, filepath.Join(dir, "b.go"), []byte(src))
	first := motionEdit(t, src, "p.Spring(", "spring", "damping", 11, 17)
	first.File = "a.go"
	second := motionEdit(t, src, "p.ScrollProgress(", "scroll", "axis", "y", "x")
	second.File = "b.go"
	check := func(status int, edits ...StudioEdit) {
		t.Helper()
		body, err := json.Marshal(studioBatchRequest{Edits: edits})
		if err != nil {
			t.Fatal(err)
		}
		res := httptest.NewRecorder()
		(&Server{Dir: dir}).StudioHandler().ServeHTTP(res, httptest.NewRequest(http.MethodPost, StudioCommitPath, bytes.NewReader(body)))
		if res.Code != status {
			t.Fatalf("status %d want %d: %s", res.Code, status, res.Body)
		}
	}
	bad := second
	bad.BaseSHA256 = "stale"
	check(http.StatusConflict, first, bad)
	bad = second
	bad.Expected = "x"
	check(http.StatusConflict, first, bad)
	bad = second
	bad.Column++
	check(http.StatusNotFound, first, bad)
	bad = second
	bad.Motion = &StudioMotionTarget{ProgramID: "other", SignalID: "scroll"}
	check(http.StatusConflict, first, bad)
	bad = second
	bad.Expected = nil
	check(http.StatusUnprocessableEntity, first, bad)
	check(http.StatusConflict, first, first)
	for _, name := range []string{"a.go", "b.go"} {
		b, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil || string(b) != src {
			t.Fatalf("%s changed after failed preflight", name)
		}
	}
	check(http.StatusOK, first, second)
}

func TestStudioMotionRejectsComputedAndAmbiguousExpressions(t *testing.T) {
	const source = `package app
import m "m31labs.dev/gosx/motion"
func edit(other *m.Program, damp float64) {
	p := m.NewProgram("intro")
	p.Spring("spring", 0, m.SpringOptions{Physics: m.Spring{Damping: damp}})
	other.Spring("spring", 0, m.SpringOptions{Physics: m.Spring{Damping: 5}})
}
`
	for _, owner := range []string{"p.Spring(", "other.Spring("} {
		edit := motionEdit(t, source, owner, "spring", "damping", 5, 10)
		if _, _, err := ApplySourceEdit([]byte(source), ".go", edit); !errors.Is(err, ErrStudioNonLiteral) {
			t.Fatalf("%s: %v", owner, err)
		}
	}
}

func TestStudioMotionConcurrent(t *testing.T) {
	dir := t.TempDir()
	writeTestFile(t, filepath.Join(dir, "page.go"), []byte(studioMotionFixture))
	edit := motionEdit(t, studioMotionFixture, "p.Spring(", "spring", "damping", 11, 17)
	edit.File = "page.go"
	start := make(chan struct{})
	result := make(chan error, 2)
	var wg sync.WaitGroup
	for range 2 {
		wg.Go(func() {
			<-start
			_, err := ApplyStudioBatch(dir, []StudioEdit{edit})
			result <- err
		})
	}
	close(start)
	wg.Wait()
	close(result)
	var counts [2]int
	for err := range result {
		switch {
		case err == nil:
			counts[0]++
		case errors.Is(err, ErrStudioConflict):
			counts[1]++
		default:
			t.Fatal(err)
		}
	}
	if counts != [2]int{1, 1} {
		t.Fatal(counts)
	}
}

func TestStudioMotionAtomicWriteUnder50ms(t *testing.T) {
	for _, ext := range []string{".go", ".gsx"} {
		t.Run(ext, func(t *testing.T) {
			dir := t.TempDir()
			name := "page" + ext
			path := filepath.Join(dir, name)
			src := studioMotionFixture
			if ext == ".gsx" {
				src = strings.Replace(src, "func example() {", "func example() any {", 1)
				src = strings.Replace(src, "\n}\n", "\n\treturn <span/>\n}\n", 1)
			}
			writeTestFile(t, path, []byte(src))
			edit := motionEdit(t, src, "p.Spring(", "spring", "damping", 11, 17)
			edit.File = name
			start := time.Now()
			result, err := ApplyStudioBatch(dir, []StudioEdit{edit})
			elapsed := time.Since(start)
			if err != nil || len(result) != 1 || !result[0].Changed {
				t.Fatalf("save failed: %v, %v", result, err)
			}
			t.Logf("read/parse/preflight/sync/rename: %s", elapsed)
			if elapsed >= 50*time.Millisecond {
				t.Fatalf("save took %s", elapsed)
			}
			data, err := os.ReadFile(path)
			if err != nil || !reflect.DeepEqual(data, []byte(strings.Replace(src, "11 /* keep */", "17 /* keep */", 1))) {
				t.Fatalf("unexpected saved bytes: %v", err)
			}
		})
	}
}

func TestStudioMotionReportsPartialCommit(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("requires an unprivileged filesystem user")
	}
	dir := t.TempDir()
	locked := filepath.Join(dir, "locked")
	if err := os.Mkdir(locked, 0755); err != nil {
		t.Fatal(err)
	}
	files := []string{"a.go", "locked/b.go"}
	var edits []StudioEdit
	for _, name := range files {
		writeTestFile(t, filepath.Join(dir, name), []byte(studioMotionFixture))
		edit := motionEdit(t, studioMotionFixture, "p.Spring(", "spring", "damping", 11, 17)
		edit.File = name
		edits = append(edits, edit)
	}
	if err := os.Chmod(locked, 0555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(locked, 0755) })
	data, err := json.Marshal(studioBatchRequest{Edits: edits})
	if err != nil {
		t.Fatal(err)
	}
	res := httptest.NewRecorder()
	(&Server{Dir: dir}).StudioHandler().ServeHTTP(res, httptest.NewRequest(http.MethodPost, StudioCommitPath, bytes.NewReader(data)))
	var out studioBatchResponse
	if err := json.Unmarshal(res.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if res.Code != http.StatusInternalServerError || out.OK || len(out.Results) != 1 || out.Results[0].File != files[0] || !out.Results[0].Changed {
		t.Fatalf("partial batch: HTTP %d %s", res.Code, res.Body)
	}
	for i, name := range files {
		src, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil || strings.Contains(string(src), "17 /* keep */") != (i == 0) {
			t.Fatalf("file %q: %v", name, err)
		}
	}
}
