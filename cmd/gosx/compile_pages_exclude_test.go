package main

import (
	"bytes"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// Nothing from a build.bundle.exclude folder may reach the artifact: not in
// the server binary through a compiled page, and not in the public assets
// through an island program or page CSS.
func TestBuildLeavesExcludedFoldersOutOfTheArtifact(t *testing.T) {
	if testing.Short() {
		t.Skip("runs two production builds")
	}
	markers := []string{"UNRELEASED-PAGE-TEXT", "UNRELEASED-ISLAND-TEXT", "unreleased-css-rule"}
	build := func(t *testing.T, config string) []string {
		useFakePrebuiltRuntime(t)
		t.Setenv("GOSX_ENV", "production")
		t.Setenv("SESSION_SECRET", "change-me-in-production")
		dir := filepath.Join(t.TempDir(), "exclude-app")
		if err := RunInit(dir, "example.com/exclude-app", ""); err != nil {
			t.Fatal(err)
		}
		addLocalGoSXReplace(t, dir)
		drafts := filepath.Join(dir, "app", "drafts")
		writeCompileFixture(t, filepath.Join(drafts, "page.gsx"), "package drafts\n\nfunc Page() Node {\n\treturn <p>UNRELEASED-PAGE-TEXT</p>\n}\n")
		writeCompileFixture(t, filepath.Join(drafts, "page.css"), ".unreleased-css-rule { color: red; }\n")
		writeCompileFixture(t, filepath.Join(drafts, "widget.gsx"), "package drafts\n\n//gosx:island\nfunc DraftWidget() Node {\n\treturn <div>UNRELEASED-ISLAND-TEXT</div>\n}\n")
		writeCompileFixture(t, filepath.Join(dir, "gosx.config.json"), config)
		tidyModule(t, dir)
		if err := RunBuildWithOptions(dir, BuildOptions{}); err != nil {
			t.Fatal(err)
		}
		var found []string
		dist := filepath.Join(dir, "dist")
		if err := filepath.WalkDir(dist, func(path string, entry fs.DirEntry, err error) error {
			if err != nil || entry.IsDir() {
				return err
			}
			data, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			for _, marker := range markers {
				if bytes.Contains(data, []byte(marker)) {
					relative, _ := filepath.Rel(dist, path)
					found = append(found, marker+" in "+filepath.ToSlash(relative))
				}
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		slices.Sort(found)
		return found
	}
	t.Run("included", func(t *testing.T) {
		// The control: the search finds each marker when nothing is excluded.
		found := strings.Join(build(t, `{"build":{"pages":{"compile":true}}}`), "\n")
		for _, want := range []string{"UNRELEASED-PAGE-TEXT in server/app", "UNRELEASED-ISLAND-TEXT in assets/islands/", "unreleased-css-rule in assets/css/"} {
			if !strings.Contains(found, want) {
				t.Errorf("control lacks %q:\n%s", want, found)
			}
		}
	})
	t.Run("excluded", func(t *testing.T) {
		if found := build(t, `{"build":{"pages":{"compile":true},"bundle":{"exclude":["app/drafts"]}}}`); len(found) != 0 {
			t.Errorf("excluded text is in the artifact:\n%s", strings.Join(found, "\n"))
		}
	})
}
