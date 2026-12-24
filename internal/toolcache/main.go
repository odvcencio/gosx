// Command toolcache keeps the output of tinygo build and wasm-opt for test jobs
// that build several production apps from one checkout. Every gosx build --prod
// compiles the same runtime variants from the same GoSX sources, about a minute
// and a half on a hosted runner, and only the app around them differs.
//
//	toolcache install DIR
//
// writes DIR/bin/tinygo and DIR/bin/wasm-opt, two copies of this program, and
// prints DIR/bin to put first on PATH. A copy runs the real tool and keeps what
// it wrote. When a later run has the same inputs, the copy writes the kept
// output instead. Any other command goes to the real tool.
package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
)

func main() {
	// Not os.Args[0], which is a bare name for a program found on PATH.
	self, err := os.Executable()
	if err != nil {
		fmt.Fprintf(os.Stderr, "toolcache: %v\n", err)
		os.Exit(1)
	}
	name := strings.TrimSuffix(filepath.Base(self), ".exe")
	if name == "tinygo" || name == "wasm-opt" {
		os.Exit(runShim(name, filepath.Dir(filepath.Dir(self)), os.Args[1:]))
	}
	if len(os.Args) != 3 || os.Args[1] != "install" {
		fmt.Fprintln(os.Stderr, "usage: toolcache install DIR")
		os.Exit(2)
	}
	bin, err := install(os.Args[2])
	if err != nil {
		fmt.Fprintf(os.Stderr, "toolcache: %v\n", err)
		os.Exit(1)
	}
	fmt.Println(bin)
}

const toolsFile = "tools.json"

// install puts a copy of this program into dir/bin for each tool that is there.
// gosx build looks for a missing one as it does without the cache.
func install(dir string) (string, error) {
	dir, err := filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	bin := filepath.Join(dir, "bin")
	if err := os.MkdirAll(bin, 0o755); err != nil {
		return "", err
	}
	tools := map[string]string{"tinygo": lookPathOutside(bin, "tinygo"), "wasm-opt": lookPathOutside(bin, "wasm-opt")}
	if tools["wasm-opt"] == "" && tools["tinygo"] != "" {
		tools["wasm-opt"] = bundledWASMOpt(tools["tinygo"])
	}
	data, err := json.Marshal(tools)
	if err != nil {
		return "", err
	}
	if err := os.WriteFile(filepath.Join(dir, toolsFile), data, 0o644); err != nil {
		return "", err
	}
	self, err := os.Executable()
	if err != nil {
		return "", err
	}
	program, err := os.ReadFile(self)
	if err != nil {
		return "", err
	}
	for name, tool := range tools {
		if tool == "" {
			err = os.RemoveAll(filepath.Join(bin, name))
		} else {
			err = writeFile(filepath.Join(bin, name), program, 0o755)
		}
		if err != nil {
			return "", err
		}
	}
	return bin, nil
}

// lookPathOutside finds a tool on PATH but not in bin, so that a second install
// does not take the first one for the real tool. It returns "" for no tool.
func lookPathOutside(bin, name string) string {
	for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
		if dir == "" || dir == bin {
			continue
		}
		if path, err := exec.LookPath(filepath.Join(dir, name)); err == nil {
			if path, err = filepath.Abs(path); err == nil {
				return path
			}
		}
	}
	return ""
}

// bundledWASMOpt mirrors the fallback of gosx build (cmd/gosx resolveWASMOpt).
func bundledWASMOpt(tinygo string) string {
	var candidates []string
	if out, err := exec.Command(tinygo, "env", "TINYGOROOT").Output(); err == nil && len(bytes.TrimSpace(out)) > 0 {
		candidates = append(candidates, filepath.Join(string(bytes.TrimSpace(out)), "bin", "wasm-opt"))
	}
	if real, err := filepath.EvalSymlinks(tinygo); err == nil {
		tinygo = real
	}
	candidates = append(candidates, filepath.Join(filepath.Dir(tinygo), "..", "lib", "tinygo", "bin", "wasm-opt"))
	for _, path := range candidates {
		if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() && info.Mode()&0o111 != 0 {
			return path
		}
	}
	return ""
}

func runShim(name, dir string, args []string) int {
	var tools map[string]string
	data, err := os.ReadFile(filepath.Join(dir, toolsFile))
	if err == nil {
		err = json.Unmarshal(data, &tools)
	}
	if err == nil && tools[name] == "" {
		err = errors.New("no real tool recorded")
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "toolcache %s: %v\n", name, err)
		return 1
	}
	return tool{name: name, path: tools[name], cache: filepath.Join(dir, "entries")}.run(args, os.Stdout, os.Stderr)
}

type tool struct{ name, path, cache string }

func (t tool) run(args []string, stdout, stderr io.Writer) int {
	key, output := t.key(args)
	if key == "" {
		return exitCode(t.exec(args, stdout, stderr), stderr)
	}
	entry := filepath.Join(t.cache, key)
	if module, messages, ok := readEntry(entry); ok {
		if err := os.WriteFile(output, module, 0o644); err != nil {
			fmt.Fprintf(stderr, "toolcache %s: %v\n", t.name, err)
			return 1
		}
		_, _ = stderr.Write(messages)
		return 0
	}
	// A run that leaves an older file in place must not be kept.
	if err := os.Remove(output); err != nil && !os.IsNotExist(err) {
		return exitCode(t.exec(args, stdout, stderr), stderr)
	}
	var messages lockedBuffer
	if err := t.exec(args, io.MultiWriter(stdout, &messages), io.MultiWriter(stderr, &messages)); err != nil {
		return exitCode(err, stderr)
	}
	if module, err := os.ReadFile(output); err == nil {
		// Without the entry the next run only takes longer.
		_ = storeEntry(entry, module, messages.Bytes())
	}
	return 0
}

// lockedBuffer takes stdout and stderr, which os/exec copies side by side.
type lockedBuffer struct {
	mu sync.Mutex
	bytes.Buffer
}

func (b *lockedBuffer) Write(data []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.Buffer.Write(data)
}

func (t tool) exec(args []string, stdout, stderr io.Writer) error {
	cmd := exec.Command(t.path, args...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, stdout, stderr
	return cmd.Run()
}

func exitCode(err error, stderr io.Writer) int {
	if err == nil {
		return 0
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() > 0 {
		return exit.ExitCode()
	}
	fmt.Fprintf(stderr, "toolcache: %v\n", err)
	return 1
}

// localReplace matches a go.mod replacement by a folder, whose files are
// neither in the working directory nor pinned by go.sum.
var localReplace = regexp.MustCompile(`(?m)=>\s*("?[./~]|"?[A-Za-z]:)`)

// key hashes everything that decides what the command writes, and names the
// file it writes. An empty key means that the output cannot be reused.
func (t tool) key(args []string) (key, output string) {
	at := slices.Index(args, "-o") + 1
	if at == 0 || at == len(args) || t.name == "tinygo" && args[0] != "build" {
		return "", ""
	}
	info, err := os.Stat(t.path)
	if err != nil {
		return "", ""
	}
	h := sha256.New()
	fmt.Fprintf(h, "toolcache-v1 %q %d %d\n", t.path, info.Size(), info.ModTime().UnixNano())
	for i, arg := range args {
		if i == at {
			continue
		}
		if arg == args[at] { // it rewrites its input
			return "", ""
		}
		if t.name == "wasm-opt" && !strings.HasPrefix(arg, "-") {
			if data, err := os.ReadFile(arg); err == nil {
				fmt.Fprintf(h, "file %x\n", sha256.Sum256(data))
				continue
			}
		}
		fmt.Fprintf(h, "%q\n", arg)
	}
	if t.name == "tinygo" && !t.hashBuild(h) {
		return "", ""
	}
	return hex.EncodeToString(h.Sum(nil)), args[at]
}

// hashBuild adds the inputs of a compile: the module in the working directory,
// the Go that TinyGo uses, and the environment. gosx build copies the runtime
// sources into that directory, and go.sum pins the modules they need.
func (t tool) hashBuild(h io.Writer) bool {
	dir, err := os.Getwd()
	if err != nil {
		return false
	}
	mod, err := os.ReadFile(filepath.Join(dir, "go.mod"))
	if err != nil || localReplace.Match(mod) {
		return false
	}
	fmt.Fprintf(h, "in %q\n", dir)
	for _, command := range [][]string{{t.path, "version"}, {"go", "env", "GOROOT", "GOVERSION"}} {
		out, err := exec.Command(command[0], command[1:]...).Output()
		if err != nil {
			return false
		}
		fmt.Fprintf(h, "%q\n", out)
	}
	env := os.Environ()
	slices.Sort(env)
	for _, entry := range env {
		name, _, _ := strings.Cut(entry, "=")
		switch {
		case strings.HasPrefix(name, "GOSX_"), strings.HasPrefix(name, "GOTOOLCHAIN_INTERNAL_"):
		case strings.HasPrefix(name, "GO"), strings.HasPrefix(name, "CGO_"), strings.HasPrefix(name, "TINYGO"), name == "WASMOPT":
			fmt.Fprintf(h, "%q\n", entry)
		}
	}
	return filepath.WalkDir(dir, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(dir, path)
		fmt.Fprintf(h, "%q %x\n", rel, sha256.Sum256(data))
		return err
	}) == nil
}

// An entry is one file: the digest of the rest, the length of the messages, the
// messages and the module.
func storeEntry(entry string, module, messages []byte) error {
	body := fmt.Appendf(nil, "%d\n", len(messages))
	body = append(append(body, messages...), module...)
	sum := sha256.Sum256(body)
	if err := os.MkdirAll(filepath.Dir(entry), 0o755); err != nil {
		return err
	}
	return writeFile(entry, append(sum[:], body...), 0o644)
}

func readEntry(entry string) (module, messages []byte, ok bool) {
	data, err := os.ReadFile(entry)
	if err != nil || len(data) < sha256.Size {
		return nil, nil, false
	}
	body := data[sha256.Size:]
	if sum := sha256.Sum256(body); !bytes.Equal(sum[:], data[:sha256.Size]) {
		return nil, nil, false
	}
	var size int
	line, rest, _ := bytes.Cut(body, []byte("\n"))
	if _, err := fmt.Sscan(string(line), &size); err != nil || size < 0 || size > len(rest) {
		return nil, nil, false
	}
	return rest[size:], rest[:size], true
}

// writeFile replaces path at once, because parallel builds share the folder.
func writeFile(path string, data []byte, mode os.FileMode) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".toolcache-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.Write(data)
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Chmod(file.Name(), mode)
	}
	if err == nil {
		err = os.Rename(file.Name(), path)
	}
	return err
}
