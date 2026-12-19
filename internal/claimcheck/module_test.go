package claimcheck

import (
	"archive/zip"
	"bytes"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/mod/module"
	modzip "golang.org/x/mod/zip"
)

func claimGit(t *testing.T, root, stdin string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = root
	cmd.Stdin = strings.NewReader(stdin)
	out, err := cmd.Output()
	if err != nil {
		if exit, ok := err.(*exec.ExitError); ok {
			t.Fatalf("git %v: %v: %s", args, err, exit.Stderr)
		}
		t.Fatal(err)
	}
	return string(out)
}

type claimFile struct{ name, local string }

func (f claimFile) Path() string                 { return f.name }
func (f claimFile) Lstat() (os.FileInfo, error)  { return os.Lstat(f.local) }
func (f claimFile) Open() (io.ReadCloser, error) { return os.Open(f.local) }

// omittedClaimTargets checks index membership and archive attributes in two
// Git calls. CheckFiles applies Go's module rules to the targets and their
// enclosing go.mod files. Verify still reads the developer's current edits.
func omittedClaimTargets(t *testing.T, root string, claims []Claim) map[string]string {
	t.Helper()
	if _, err := os.Stat(filepath.Join(root, ".git")); os.IsNotExist(err) {
		// Module downloads and source mirrors have no Git index.
		return nil
	} else if err != nil {
		t.Fatal(err)
	}
	tracked := map[string]bool{}
	for name := range strings.SplitSeq(claimGit(t, root, "", "ls-files", "-z"), "\x00") {
		tracked[name] = true
	}
	omitted := map[string]string{}
	files := map[string]bool{"go.mod": true}
	dirs := map[string]bool{}
	for _, c := range claims {
		if !tracked[c.Target] {
			omitted[c.Target] = "untracked"
			continue
		}
		files[c.Target] = true
		for dir := path.Dir(c.Target); dir != "."; dir = path.Dir(dir) {
			dirs[dir] = true
			if mod := dir + "/go.mod"; tracked[mod] {
				files[mod] = true
			}
		}
	}
	// git archive can prune an entire directory even when a descendant
	// itself has no export-ignore attribute.
	var input strings.Builder
	for dir := range dirs {
		input.WriteString(dir + "\x00" + dir + "/\x00")
	}
	for name := range files {
		input.WriteString(name + "\x00")
	}
	out := claimGit(t, root, input.String(), "check-attr", "--cached", "-z", "--stdin", "export-ignore")
	attrs := strings.Split(strings.TrimSuffix(out, "\x00"), "\x00")
	if len(attrs) != 3*(len(files)+2*len(dirs)) {
		t.Fatalf("unexpected git check-attr output: %q", out)
	}
	ignored := map[string]bool{}
	for i := 0; i < len(attrs); i += 3 {
		if attrs[i+2] == "set" {
			ignored[strings.TrimSuffix(attrs[i], "/")] = true
		}
	}
	var candidates []modzip.File
	for name := range files {
		for p := name; p != "."; p = path.Dir(p) {
			if ignored[p] {
				omitted[name] = "export-ignore on " + p
				break
			}
		}
		if omitted[name] == "" {
			candidates = append(candidates, claimFile{name, filepath.Join(root, filepath.FromSlash(name))})
		}
	}
	checked, err := modzip.CheckFiles(candidates)
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range checked.Omitted {
		omitted[file.Path] = file.Err.Error()
	}
	return omitted
}

func TestClaimTargetVisibilityMatchesModuleZip(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("Git is required to build the fixture module archive")
	}
	root := t.TempDir()
	write := func(name, body string) {
		t.Helper()
		filename := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(filename), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filename, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("go.mod", "module example.com/claims\n\ngo 1.24\n")
	write(".gitattributes", "private.go export-ignore\ndev export-ignore\n")
	write("nested/go.mod", "module example.com/nested\n")
	claims := []Claim{
		{Target: "src/live.go"}, {Target: "private.go"}, {Target: "dev/sub/tool.go"},
		{Target: "nested/sub/file.go"}, {Target: "local.go"},
	}
	for _, c := range claims {
		write(c.Target, "package example\n")
	}
	if omitted := omittedClaimTargets(t, root, claims); len(omitted) != 0 {
		t.Fatalf("source mirror reported Git omissions: %v", omitted)
	}
	// Build an index and tree in the fixture only. No commit or HEAD is needed.
	t.Setenv("GIT_DIR", filepath.Join(root, ".git"))
	t.Setenv("GIT_WORK_TREE", root)
	t.Setenv("GIT_INDEX_FILE", filepath.Join(root, ".git", "index"))
	claimGit(t, root, "", "init", "-q")
	claimGit(t, root, "", "add", "--", ".gitattributes", "go.mod", "src", "private.go", "dev", "nested")
	tree := strings.TrimSpace(claimGit(t, root, "", "write-tree"))
	write("src/live.go", "package example\nfunc LocalEdit() {}\n")
	if r := Verify(root, Claim{Target: "src/live.go", Verb: VerbHas, Pattern: "LocalEdit"}); !r.OK {
		t.Fatal(r.Problem)
	}
	omitted := omittedClaimTargets(t, root, claims)
	var buf bytes.Buffer
	m := module.Version{Path: "example.com/claims", Version: "v1.0.0"}
	if err := modzip.CreateFromVCS(&buf, m, root, tree, ""); err != nil {
		t.Fatal(err)
	}
	archive, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range claims {
		_, err := fs.Stat(archive, m.String()+"/"+c.Target)
		shipped := err == nil
		if shipped != (c.Target == "src/live.go") || shipped != (omitted[c.Target] == "") {
			t.Errorf("%s: shipped=%v, omission=%q", c.Target, shipped, omitted[c.Target])
		}
	}
}
