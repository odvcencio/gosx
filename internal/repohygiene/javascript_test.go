package repohygiene

import (
	"encoding/json"
	"fmt"
	"go/parser"
	"go/token"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

const allowlistPath = "internal/repohygiene/javascript_allowlist.json"

type javascriptAllowlist struct {
	Paths  []string `json:"paths"`
	Embeds []string `json:"embeds"`
}

func TestJavaScriptRatchet(t *testing.T) {
	root := filepath.Join("..", "..")
	data, err := os.ReadFile(filepath.Join(root, allowlistPath))
	if err != nil {
		t.Fatal(err)
	}
	var allowed javascriptAllowlist
	if err := json.Unmarshal(data, &allowed); err != nil {
		t.Fatal(err)
	}
	for _, problem := range javascriptProblems(t, root, allowed) {
		t.Error(problem)
	}
}

func javascriptFile(name string) bool {
	switch path.Ext(name) {
	case ".js", ".mjs", ".cjs":
		return true
	}
	return false
}

func gitFiles(t *testing.T, root string, args ...string) []string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"ls-files", "-z"}, args...)...)
	cmd.Dir = root
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("list repository files: %v", err)
	}
	if len(out) == 0 {
		return nil
	}
	return strings.Split(strings.TrimSuffix(string(out), "\x00"), "\x00")
}

func javascriptProblems(t *testing.T, root string, allowed javascriptAllowlist) []string {
	t.Helper()
	tracked := gitFiles(t, root, "--cached")
	// Also catch a new file before it is staged, so a local foo.js probe tests
	// the same gate as CI. Ignored build output is outside the ratchet.
	files := append(slices.Clone(tracked), gitFiles(t, root, "--others", "--exclude-standard")...)
	live := make(map[string]bool)
	js := make(map[string]bool)
	for _, name := range files {
		if javascriptFile(name) {
			js[name] = true
		}
		if _, err := os.Lstat(filepath.Join(root, filepath.FromSlash(name))); os.IsNotExist(err) {
			continue
		} else if err != nil {
			t.Fatal(err)
		}
		live[name] = true
	}
	embeds := make(map[string]bool)
	for name := range live {
		if !strings.HasSuffix(name, ".go") {
			continue
		}
		file, err := parser.ParseFile(token.NewFileSet(), filepath.Join(root, filepath.FromSlash(name)), nil, parser.ParseComments|parser.SkipObjectResolution)
		if err != nil {
			t.Fatalf("parse embeds in %s: %v", name, err)
		}
		for _, group := range file.Comments {
			for _, comment := range group.List {
				body, ok := strings.CutPrefix(comment.Text, "//go:embed")
				if !ok || body == "" || (body[0] != ' ' && body[0] != '\t') {
					continue
				}
				for _, pattern := range embedPatterns(t, body) {
					// Include literal JS names and sidecars even if the file has
					// not been created yet. Do not mistake .json for .js.
					isJS := javascriptFile(pattern)
					for _, suffix := range []string{".js*", ".js.gz", ".js.br", ".mjs*", ".cjs*"} {
						isJS = isJS || strings.HasSuffix(pattern, suffix)
					}
					for script := range js {
						isJS = isJS || embedMatches(pattern, path.Dir(name), script)
					}
					if isJS {
						embeds[name+": "+comment.Text] = true
					}
				}
			}
		}
	}
	var problems []string
	compare := func(kind string, current map[string]bool, baseline []string) {
		seen := make(map[string]bool)
		for _, entry := range baseline {
			if seen[entry] {
				problems = append(problems, fmt.Sprintf("duplicate %s in %s: %s; remove the duplicate", kind, allowlistPath, entry))
			}
			seen[entry] = true
			if !current[entry] {
				problems = append(problems, fmt.Sprintf("removed %s still allowlisted: %s; remove its entry from %s in the same change", kind, entry, allowlistPath))
			}
		}
		for entry := range current {
			if !seen[entry] {
				problems = append(problems, fmt.Sprintf("new %s: %s; use TypeScript and the runtime build instead; %s may only shrink", kind, entry, allowlistPath))
			}
		}
	}
	// Only tracked paths may retain an allowance; an untracked copy cannot
	// preserve an entry after git rm --cached.
	trackedJS := make(map[string]bool)
	for _, name := range tracked {
		if js[name] {
			trackedJS[name] = true
		}
	}
	compare("JavaScript path", js, allowed.Paths)
	for _, name := range allowed.Paths {
		if js[name] && !live[name] {
			problems = append(problems, fmt.Sprintf("removed JavaScript path still allowlisted: %s; stage the deletion and remove its entry from %s in the same change", name, allowlistPath))
		}
		if js[name] && !trackedJS[name] {
			problems = append(problems, fmt.Sprintf("untracked JavaScript path still allowlisted: %s; remove its entry from %s", name, allowlistPath))
		}
	}
	compare("JavaScript go:embed directive", embeds, allowed.Embeds)
	slices.Sort(problems)
	return problems
}

func embedPatterns(t *testing.T, body string) []string {
	t.Helper()
	var patterns []string
	for body = strings.TrimSpace(body); body != ""; body = strings.TrimSpace(body) {
		var pattern string
		if body[0] == '"' || body[0] == '`' {
			quoted, err := strconv.QuotedPrefix(body)
			if err != nil {
				t.Fatal(err)
			}
			pattern, err = strconv.Unquote(quoted)
			if err != nil {
				t.Fatal(err)
			}
			body = body[len(quoted):]
		} else {
			end := strings.IndexAny(body, " \t")
			if end < 0 {
				end = len(body)
			}
			pattern, body = body[:end], body[end:]
		}
		patterns = append(patterns, strings.TrimPrefix(pattern, "all:"))
	}
	return patterns
}

func embedMatches(pattern, dir, script string) bool {
	for candidate := script; candidate != "."; candidate = path.Dir(candidate) {
		match, _ := path.Match(path.Join(dir, pattern), candidate)
		if match {
			return true // A matched directory embeds its descendants too.
		}
	}
	return false
}

func TestJavaScriptRatchetRejectsRegressions(t *testing.T) {
	for _, tc := range []struct {
		name    string
		files   map[string]string
		allowed javascriptAllowlist
		remove  string
		want    string
	}{
		{name: "unchanged", files: map[string]string{"old.js": ""}, allowed: javascriptAllowlist{Paths: []string{"old.js"}}},
		{name: "new js", files: map[string]string{"foo.js": ""}, want: "new JavaScript path: foo.js"},
		{name: "new mjs", files: map[string]string{"foo.mjs": ""}, want: "new JavaScript path: foo.mjs"},
		{name: "new cjs", files: map[string]string{"foo.cjs": ""}, want: "new JavaScript path: foo.cjs"},
		{name: "removed", allowed: javascriptAllowlist{Paths: []string{"old.js"}}, want: "removed JavaScript path still allowlisted: old.js"},
		{name: "unstaged deletion", files: map[string]string{"old.js": ""}, allowed: javascriptAllowlist{Paths: []string{"old.js"}}, remove: "old.js", want: "removed JavaScript path still allowlisted: old.js"},
		{name: "new path only in index", files: map[string]string{"foo.js": ""}, remove: "foo.js", want: "new JavaScript path: foo.js"},
		{name: "embed existing", files: map[string]string{"old.js": "", "embed.go": "package fixture\n//go:embed old.js\nvar script string\n"}, allowed: javascriptAllowlist{Paths: []string{"old.js"}}, want: "new JavaScript go:embed directive"},
		{name: "embed directory", files: map[string]string{"assets/old.js": "", "embed.go": "package fixture\n//go:embed assets\nvar scripts string\n"}, allowed: javascriptAllowlist{Paths: []string{"assets/old.js"}}, want: "new JavaScript go:embed directive"},
		{name: "embed glob", files: map[string]string{"assets/old.js": "", "embed.go": "package fixture\n//go:embed \"all:assets/*\"\nvar scripts string\n"}, allowed: javascriptAllowlist{Paths: []string{"assets/old.js"}}, want: "new JavaScript go:embed directive"},
		{name: "removed embed", allowed: javascriptAllowlist{Embeds: []string{"embed.go: //go:embed old.js"}}, want: "removed JavaScript go:embed directive still allowlisted"},
		{name: "json and raw string", files: map[string]string{"embed.go": "package fixture\n//go:embed data.json\nvar data string\nvar example = `\n//go:embed example.js\n`\n"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			cmd := exec.Command("git", "init", "--quiet", root)
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("init fixture: %v: %s", err, out)
			}
			for name, body := range tc.files {
				file := filepath.Join(root, filepath.FromSlash(name))
				if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(file, []byte(body), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			cmd = exec.Command("git", "add", ".")
			cmd.Dir = root
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("track fixture: %v: %s", err, out)
			}
			if tc.remove != "" {
				if err := os.Remove(filepath.Join(root, tc.remove)); err != nil {
					t.Fatal(err)
				}
			}
			got := strings.Join(javascriptProblems(t, root, tc.allowed), "\n")
			if tc.want == "" && got != "" || tc.want != "" && !strings.Contains(got, tc.want) {
				t.Fatalf("problems = %q, want %q", got, tc.want)
			}
		})
	}
}
