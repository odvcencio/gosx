//go:build !js || !wasm

package gsxlang

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// TestLongCommentListsTakeLinearWork reads files with 1,000 and 4,000 comments
// in a row. The parser keeps such a run as one flat list, and gotreesitter
// v1.0.0-rc.1 to rc.4 went through the list from the start for each comment. A
// file with 70,000 comments then took minutes.
//
// The test counts how often each block of the parser runs, with Go's coverage
// counters, so a slow or busy machine doesn't change the result. The blocks of
// a run without comments don't count. Four times the comments may take up to six
// times the work: work that grows with the length takes four times as much, and
// work that grows with its square takes sixteen.
func TestLongCommentListsTakeLinearWork(t *testing.T) {
	const helper = "./testdata/longcomments"
	readSources(t, helper)
	program := filepath.Join(t.TempDir(), "longcomments.exe") // Windows runs no program without .exe
	counted := []string{
		"github.com/odvcencio/gotreesitter/internal/ccore",
		"github.com/odvcencio/gotreesitter/internal/engine",
		"m31labs.dev/gosx/internal/gsxlang/testdata/longcomments", // Go writes no counters without the main package
	}
	if out, err := exec.Command("go", "build", "-buildvcs=false", "-covermode=count", "-coverpkg="+strings.Join(counted, ","),
		"-o", program, helper).CombinedOutput(); err != nil {
		t.Fatalf("build: %v\n%s", err, out)
	}
	for _, how := range []string{"highlight", "compile", "format", "query"} {
		t.Run(how, func(t *testing.T) {
			t.Parallel()
			start := parserWork(t, program, how, 0)
			short, long := parserWork(t, program, how, 1000), parserWork(t, program, how, 4000)
			t.Logf("%d blocks without comments, %d for 1,000, %d for 4,000", start, short, long)
			if start == 0 || short <= start || long <= short {
				t.Fatal("the counters don't follow the number of comments")
			}
			if ratio := float64(long-start) / float64(short-start); ratio > 6 {
				t.Errorf("4,000 comments take %.1f times the work of 1,000, want at most 6 times", ratio)
			}
		})
	}
}

// readSources opens each file of this module that goes into program. Go keeps a
// test result until a file that the test opened changes, and it doesn't see what
// a build inside the test reads.
func readSources(t *testing.T, program string) {
	t.Helper()
	const files = `{{if .Module}}{{if .Module.Main}}{{range .GoFiles}}{{$.Dir}}/{{.}}{{"\n"}}{{end}}{{end}}{{end}}`
	out, err := exec.Command("go", "list", "-deps", "-f", files, program).Output()
	if err != nil {
		t.Fatalf("list the sources: %v", err)
	}
	for _, file := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		if _, err := os.ReadFile(strings.TrimSpace(file)); err != nil {
			t.Fatal(err)
		}
	}
}

// parserWork returns how many blocks of the parser one run of program executes.
func parserWork(t *testing.T, program, how string, comments int) uint64 {
	t.Helper()
	dir := t.TempDir()
	run := exec.Command(program, how, strconv.Itoa(comments))
	run.Env = append(os.Environ(), "GOCOVERDIR="+dir)
	if out, err := run.CombinedOutput(); err != nil {
		t.Fatalf("%s %d comments: %v\n%s", how, comments, err, out)
	}
	profile := filepath.Join(dir, "profile.txt")
	if out, err := exec.Command("go", "tool", "covdata", "textfmt", "-i", dir, "-o", profile).CombinedOutput(); err != nil {
		t.Fatalf("read the counters: %v\n%s", err, out)
	}
	data, err := os.ReadFile(profile)
	if err != nil {
		t.Fatal(err)
	}
	// The first line is the mode. Each other line names a block and ends with its count.
	var total uint64
	for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n")[1:] {
		if !strings.HasPrefix(line, "github.com/odvcencio/gotreesitter/") {
			continue
		}
		count, err := strconv.ParseUint(line[strings.LastIndexByte(line, ' ')+1:], 10, 64)
		if err != nil {
			t.Fatal(fmt.Errorf("line %q: %w", line, err))
		}
		total += count
	}
	return total
}
