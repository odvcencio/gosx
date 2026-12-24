package main

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// The test program is also every tool: a copy in a folder "real" is the go,
// tinygo or wasm-opt behind the cache, and one in "bin" is the cache.
func TestMain(m *testing.M) {
	self, err := os.Executable()
	if err != nil {
		panic(err)
	}
	switch filepath.Base(filepath.Dir(self)) {
	case "real":
		os.Exit(fakeTool(filepath.Base(self), os.Args[1:]))
	case "bin":
		main()
	default:
		os.Exit(m.Run())
	}
}

// fakeTool counts its runs and writes a module that names the run.
func fakeTool(name string, args []string) int {
	if name == "go" || name == "tinygo" && args[0] != "build" {
		fmt.Println(name, strings.Join(args, " "), os.Getenv("FAKE_VERSION_"+name))
		return 0
	}
	if name == "wasm-opt" {
		for _, arg := range args {
			if filepath.Ext(arg) != ".wasm" || arg == args[slices.Index(args, "-o")+1] && !slices.Contains(args, "-in-place") {
				continue
			}
			if _, err := os.ReadFile(arg); err != nil {
				fmt.Fprintln(os.Stderr, err)
				return 1
			}
		}
	}
	log := os.Getenv("FAKE_LOG")
	runs, _ := os.ReadFile(log)
	runs = append(runs, 'x')
	if err := os.WriteFile(log, runs, 0o644); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	if slices.Contains(args, "-broken") {
		fmt.Fprintln(os.Stderr, "broken input")
		return 3
	}
	if slices.Contains(args, "-silent") {
		return 0
	}
	if slices.Contains(args, "-chatty") {
		var writers sync.WaitGroup
		for _, stream := range []*os.File{os.Stdout, os.Stderr} {
			writers.Go(func() {
				for range chattyLines {
					fmt.Fprintln(stream, "a line")
				}
			})
		}
		writers.Wait()
	} else {
		fmt.Fprintf(os.Stderr, "message %d\n", len(runs))
	}
	if err := os.WriteFile(args[slices.Index(args, "-o")+1], fmt.Appendf(nil, "module %d", len(runs)), 0o644); err != nil {
		return 1
	}
	return 0
}

const chattyLines = 300 // on each stream

type fixture struct {
	t        *testing.T
	bin, dir string // the folder for PATH, and the module that is compiled
	real     string // the folder of the tools behind the cache
	log      string
	env      []string
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	program, err := os.ReadFile(self)
	if err != nil {
		t.Fatal(err)
	}
	real := filepath.Join(t.TempDir(), "real")
	for _, name := range []string{"go", "tinygo", "wasm-opt"} {
		write(t, filepath.Join(real, name), string(program))
		if err := os.Chmod(filepath.Join(real, name), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", real+string(os.PathListSeparator)+os.Getenv("PATH"))
	// Under -race every copy would sleep for a second before it exits.
	t.Setenv("GORACE", strings.TrimSpace(os.Getenv("GORACE")+" atexit_sleep_ms=0"))
	cache := t.TempDir()
	bin, err := install(cache)
	if err != nil {
		t.Fatal(err)
	}
	f := &fixture{t: t, bin: bin, real: real, dir: t.TempDir(), log: filepath.Join(t.TempDir(), "log")}
	write(t, filepath.Join(f.dir, "go.mod"), "module example.com/runtime\n\ngo 1.25\n")
	write(t, filepath.Join(f.dir, "client", "main.go"), "package main")
	return f
}

func write(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

// run calls the installed copy and returns the module, the messages and the
// number of times the real tool has run.
func (f *fixture) run(name string, args ...string) (module, messages string, runs int, err error) {
	f.t.Helper()
	output := filepath.Join(f.t.TempDir(), "out.wasm")
	cmd := exec.Command(filepath.Join(f.bin, name), append(args, "-o", output)...)
	cmd.Dir, cmd.Env = f.dir, append(append(os.Environ(), "FAKE_LOG="+f.log), f.env...)
	out, err := cmd.CombinedOutput()
	written, _ := os.ReadFile(output)
	log, _ := os.ReadFile(f.log)
	return string(written), string(out), len(log), err
}

func (f *fixture) want(what string, runs int, name string, args ...string) string {
	f.t.Helper()
	module, messages, got, err := f.run(name, args...)
	if err != nil {
		f.t.Fatalf("%s: %v\n%s", what, err, messages)
	}
	if got != runs {
		f.t.Fatalf("%s: the real tool has run %d times, want %d", what, got, runs)
	}
	if number := strings.TrimPrefix(module, "module "); number == module || messages != "message "+number+"\n" {
		f.t.Fatalf("%s: module %q came with messages %q", what, module, messages)
	}
	return module
}

func TestCompileIsReusedOnlyForTheSameInputs(t *testing.T) {
	f := newFixture(t)
	first := f.want("first", 1, "tinygo", "build", "-tags=a")
	if again := f.want("same inputs", 1, "tinygo", "build", "-tags=a"); again != first {
		t.Fatalf("reused module = %q, want %q", again, first)
	}
	f.env = []string{"GOSX_ENV=development"}
	f.want("a variable that no compiler reads", 1, "tinygo", "build", "-tags=a")
	f.env = nil
	f.want("other tags", 2, "tinygo", "build", "-tags=b")
	f.env = []string{"GOFLAGS=-mod=mod"}
	f.want("other GOFLAGS", 3, "tinygo", "build", "-tags=a")
	f.env = []string{"FAKE_VERSION_tinygo=2"}
	f.want("another compiler version", 4, "tinygo", "build", "-tags=a")
	f.env = []string{"FAKE_VERSION_go=2"}
	f.want("another Go", 5, "tinygo", "build", "-tags=a")
	f.env = nil
	f.replaceTool("tinygo")
	f.want("a replaced compiler", 6, "tinygo", "build", "-tags=a")
	write(t, filepath.Join(f.dir, "client", "main.go"), "package main // changed")
	f.want("a changed file", 7, "tinygo", "build", "-tags=a")
	write(t, filepath.Join(f.dir, "client", "more.go"), "package main")
	f.want("a new file", 8, "tinygo", "build", "-tags=a")
	f.want("still the same files", 8, "tinygo", "build", "-tags=a")
	write(t, filepath.Join(f.dir, "go.mod"), "module example.com/runtime\n\nreplace example.com/x => ../x\n")
	f.want("a module in another folder", 9, "tinygo", "build", "-tags=a")
	f.want("a module in another folder again", 10, "tinygo", "build", "-tags=a")
}

// replaceTool gives a tool another time, as an update of the same size does.
func (f *fixture) replaceTool(name string) {
	f.t.Helper()
	changed := time.Now().Add(time.Hour)
	if err := os.Chtimes(filepath.Join(f.real, name), changed, changed); err != nil {
		f.t.Fatal(err)
	}
}

func TestKeptMessagesHoldBothStreams(t *testing.T) {
	f := newFixture(t)
	for range 2 {
		_, messages, runs, err := f.run("tinygo", "build", "-chatty")
		if want := strings.Repeat("a line\n", 2*chattyLines); err != nil || runs != 1 || messages != want {
			t.Fatalf("%v, %d runs, %d of %d lines", err, runs, strings.Count(messages, "a line\n"), 2*chattyLines)
		}
	}
}

func TestToolsAreFoundByTheirBareName(t *testing.T) {
	f := newFixture(t)
	cmd := exec.Command(filepath.Join(f.bin, "tinygo"), "version")
	cmd.Args[0] = "tinygo" // as a shell calls it
	if out, err := cmd.CombinedOutput(); err != nil || !bytes.HasPrefix(out, []byte("tinygo version")) {
		t.Fatalf("tinygo version = %q, %v", out, err)
	}
}

func TestOptimizerIsReusedByContent(t *testing.T) {
	f := newFixture(t)
	input := filepath.Join(t.TempDir(), "in.wasm")
	write(t, input, "input")
	f.want("first", 1, "wasm-opt", "-Oz", input)
	moved := filepath.Join(t.TempDir(), "moved.wasm")
	write(t, moved, "input")
	f.want("the same content elsewhere", 1, "wasm-opt", "-Oz", moved)
	f.want("other flags", 2, "wasm-opt", "-O1", moved)
	write(t, moved, "other")
	f.want("other content", 3, "wasm-opt", "-Oz", moved)
	f.replaceTool("wasm-opt")
	f.want("a replaced optimizer", 4, "wasm-opt", "-Oz", moved)
}

func TestFailuresAreNotKept(t *testing.T) {
	f := newFixture(t)
	for runs := 1; runs <= 2; runs++ {
		_, messages, got, err := f.run("tinygo", "build", "-broken")
		exit, _ := err.(*exec.ExitError)
		if exit == nil || exit.ExitCode() != 3 || messages != "broken input\n" || got != runs {
			t.Fatalf("run %d: %v, %q, %d runs", runs, err, messages, got)
		}
	}
	for runs := 3; runs <= 4; runs++ {
		if module, _, got, err := f.run("tinygo", "build", "-silent"); err != nil || module != "" || got != runs {
			t.Fatalf("a run without output was kept: %q, %v, %d runs", module, err, got)
		}
	}
	f.want("first", 5, "tinygo", "build")
	entries, err := filepath.Glob(filepath.Join(filepath.Dir(f.bin), "entries", "*"))
	if err != nil || len(entries) != 1 {
		t.Fatalf("entries = %v, %v", entries, err)
	}
	data, err := os.ReadFile(entries[0])
	if err != nil {
		t.Fatal(err)
	}
	data[len(data)-1] ^= 1
	write(t, entries[0], string(data))
	f.want("a damaged entry", 6, "tinygo", "build")
	f.want("a repaired entry", 6, "tinygo", "build")
}

func TestOtherCommandsReachTheRealTool(t *testing.T) {
	f := newFixture(t)
	for range 2 {
		cmd := exec.Command(filepath.Join(f.bin, "tinygo"), "env", "TINYGOROOT")
		out, err := cmd.Output()
		if err != nil || !bytes.HasPrefix(out, []byte("tinygo env TINYGOROOT")) {
			t.Fatalf("tinygo env = %q, %v", out, err)
		}
	}
	// The optimizer of an input that is also the output cannot be repeated.
	path := filepath.Join(t.TempDir(), "same.wasm")
	write(t, path, "input")
	for runs := 1; runs <= 2; runs++ {
		cmd := exec.Command(filepath.Join(f.bin, "wasm-opt"), "-in-place", path, "-o", path)
		cmd.Env = append(os.Environ(), "FAKE_LOG="+f.log)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%v\n%s", err, out)
		}
		if log, _ := os.ReadFile(f.log); len(log) != runs {
			t.Fatalf("%d runs, want %d", len(log), runs)
		}
	}
}

func TestInstallTwiceKeepsTheRealTools(t *testing.T) {
	f := newFixture(t)
	f.want("first", 1, "tinygo", "build")
	t.Setenv("PATH", f.bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	bin, err := install(filepath.Dir(f.bin))
	if err != nil || bin != f.bin {
		t.Fatalf("install = %q, %v", bin, err)
	}
	f.want("after the second install", 1, "tinygo", "build")
	f.want("a new compile", 2, "tinygo", "build", "-tags=a")
}

func TestInstallLeavesAMissingToolOut(t *testing.T) {
	f := newFixture(t)
	t.Setenv("PATH", t.TempDir())
	bin, err := install(filepath.Dir(f.bin))
	if err != nil {
		t.Fatal(err)
	}
	if entries, err := os.ReadDir(bin); err != nil || len(entries) != 0 {
		t.Fatalf("without the real tools the folder for PATH holds %v, %v", entries, err)
	}
}
