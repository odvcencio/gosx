package ciscope

import (
	"encoding/json"
	"path"
	"path/filepath"
	"testing"
)

// The JavaScript jobs are the only ones that run tsc on pull requests, so a
// change to any script these configs check must start them.
func TestJavaScriptJobsGateTypeScriptOutsideTheClient(t *testing.T) {
	scope := emitFlagTokens(t, stepRun(t, loadWorkflow(t, "ci.yml"), "changes", "Detect changed domains"), "js_client")
	for _, config := range []string{"client/runtime/tsconfig.pages.json", "client/runtime/tsconfig.embedded.json"} {
		var parsed struct {
			Include []string `json:"include"`
		}
		if err := json.Unmarshal([]byte(read(t, config)), &parsed); err != nil {
			t.Fatal(err)
		}
		if len(parsed.Include) == 0 {
			t.Fatalf("%s includes nothing", config)
		}
		for _, include := range parsed.Include {
			pattern := path.Join(path.Dir(config), include)
			matches, err := filepath.Glob(filepath.Join(root, filepath.FromSlash(pattern)))
			if err != nil || len(matches) == 0 {
				t.Fatalf("%s: include %s matches no file (%v)", config, include, err)
			}
			for _, match := range matches {
				file, err := filepath.Rel(root, match)
				if err != nil {
					t.Fatal(err)
				}
				if file = filepath.ToSlash(file); !domainCovers(scope, file) {
					t.Errorf("%s must start the JavaScript jobs", file)
				}
			}
		}
	}
}
