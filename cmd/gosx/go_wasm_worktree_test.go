package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestGoWASMWorktreeRevision(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not found")
	}
	t.Setenv("GOFLAGS", "")
	gitKeys := []string{"GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"}
	for _, k := range gitKeys {
		t.Setenv(k, "")
		os.Unsetenv(k)
	}
	root := t.TempDir()
	run := func(dir string, args ...string) string {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		env := make([]string, 0, len(os.Environ())+3)
		for _, e := range os.Environ() {
			if !slices.Contains(gitKeys, strings.SplitN(e, "=", 2)[0]) {
				env = append(env, e)
			}
		}
		cmd.Env = append(env, "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_SYSTEM=/dev/null")
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v in %s: %v\n%s", args, dir, err, out)
		}
		return string(out)
	}
	mkdir := func(p string) {
		if err := os.MkdirAll(p, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	mkdir(filepath.Join(root, "empty", ".git"))
	mkdir(filepath.Join(root, "malformed"))
	if err := os.WriteFile(filepath.Join(root, "malformed", ".git"), []byte("garbage\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ name, path string }{
		{"missing", filepath.Join(root, "missing")},
		{"malformed", filepath.Join(root, "malformed")},
		{"empty .git", filepath.Join(root, "empty")},
	} {
		if got := goWASMWorktreeRevision(tc.path); got != "" {
			t.Errorf("%s: got %q, want empty", tc.name, got)
		}
	}
	repo, gitdir := filepath.Join(root, "repo"), filepath.Join(root, "gitdir")
	run(root, "init", "--separate-git-dir", gitdir, repo)
	if info, err := os.Stat(filepath.Join(repo, ".git")); err != nil || !info.Mode().IsRegular() {
		t.Fatalf(".git is not a regular file: info=%v err=%v", info, err)
	}
	run(repo, "-c", "core.hooksPath=/dev/null", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "--allow-empty", "-m", "test")
	rev := strings.TrimSpace(run(repo, "rev-parse", "HEAD"))
	if len(rev) != 40 {
		t.Fatalf("rev-parse HEAD = %q, want full SHA", rev)
	}
	if got := goWASMWorktreeRevision(repo); got != rev {
		t.Errorf("clean repo: got %q, want %q", got, rev)
	}
	mkdir(filepath.Join(repo, "sub"))
	if got := goWASMWorktreeRevision(filepath.Join(repo, "sub")); got != "" {
		t.Errorf("subdir: got %q, want empty", got)
	}
	t.Setenv("GOFLAGS", "-buildvcs=false")
	if got := goWASMWorktreeRevision(repo); got != "" {
		t.Errorf("-buildvcs=false: got %q, want empty", got)
	}
	t.Setenv("GOFLAGS", "")
	t.Setenv("GIT_DIR", gitdir)
	if got := goWASMWorktreeRevision(repo); got != "" {
		t.Errorf("GIT_DIR override: got %q, want empty", got)
	}
	t.Setenv("GIT_DIR", "")
	os.Unsetenv("GIT_DIR")
	if err := os.WriteFile(filepath.Join(repo, "untracked.txt"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got, want := goWASMWorktreeRevision(repo), rev+"-dirty"; got != want {
		t.Errorf("dirty repo: got %q, want %q", got, want)
	}
}

func TestGoWASMWorktreeLinkFlags(t *testing.T) {
	for _, prod := range []bool{false, true} {
		args := goWASMModuleBuildArgs("app.wasm", "./cmd/app", prod, "a", "b")
		if got := goWASMRevisionArgs(args, ""); !slices.Equal(got, args) {
			t.Errorf("prod=%v empty revision: got %v, want unchanged %v", prod, got, args)
		}
		rev := "HASH-dirty"
		got := goWASMRevisionArgs(args, rev)
		var ldflags []string
		for _, a := range got {
			if strings.HasPrefix(a, "-ldflags=") {
				ldflags = append(ldflags, a)
			}
		}
		if len(ldflags) != 1 {
			t.Fatalf("prod=%v: got %d -ldflags args in %v, want 1", prod, len(ldflags), got)
		}
		if want := "-X=m31labs.dev/gosx/buildinfo.worktreeRevision=" + rev; !strings.Contains(ldflags[0], want) {
			t.Errorf("prod=%v ldflags %q missing %q", prod, ldflags[0], want)
		}
		if n := len(got); n == 0 || got[n-1] != "./cmd/app" || !slices.Contains(got[:n-1], "-tags=a,b") {
			t.Errorf("prod=%v: got %v, want -tags=a,b anywhere before ./cmd/app last", prod, got)
		}
		foundO := false
		for i := 0; i+1 < len(got); i++ {
			if got[i] == "-o" && got[i+1] == "app.wasm" {
				foundO = true
				break
			}
		}
		if !foundO {
			t.Errorf("prod=%v: got %v, want -o app.wasm in adjacent args", prod, got)
		}
		if fields := strings.Fields(strings.TrimPrefix(ldflags[0], "-ldflags=")); slices.Contains(fields, "-s") != prod || slices.Contains(fields, "-w") != prod {
			t.Errorf("prod=%v: ldflags %q fields %v, want -s and -w present iff prod", prod, ldflags[0], fields)
		}
	}
}
