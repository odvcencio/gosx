package harness_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

type v1CorpusManifest struct {
	Schema         string         `json:"schema"`
	Contract       string         `json:"contract"`
	ContractCI     v1CIOwner      `json:"contractCI"`
	CompletionRule string         `json:"completionRule"`
	NonGoals       []string       `json:"nonGoals"`
	Cases          []v1CorpusCase `json:"cases"`
}

type v1CorpusCase struct {
	ID             string             `json:"id"`
	State          string             `json:"state"`
	Requirement    string             `json:"requirement"`
	TargetBackends []string           `json:"targetBackends"`
	CIOwners       []v1CIOwner        `json:"ciOwners"`
	Evidence       []v1CorpusEvidence `json:"evidence"`
}

type v1CIOwner struct {
	Label   string `json:"label"`
	Job     string `json:"job"`
	Step    string `json:"step"`
	Command string `json:"command"`
}

type v1CorpusEvidence struct {
	Kind     string   `json:"kind"`
	Path     string   `json:"path"`
	Contains string   `json:"contains"`
	Backends []string `json:"backends"`
	CILabel  string   `json:"ciLabel"`
}

func TestV1CorpusContract(t *testing.T) {
	manifest, repoRoot, docs, workflow := loadV1Corpus(t)
	errs := validateV1Corpus(manifest, repoRoot, docs, workflow)
	if len(errs) != 0 {
		t.Fatalf("Scene3D v1 corpus contract failed:\n- %s", strings.Join(errs, "\n- "))
	}
	blocked := make([]string, 0)
	for _, entry := range manifest.Cases {
		if entry.State == "blocked" {
			blocked = append(blocked, entry.ID)
		}
	}
	sort.Strings(blocked)
	t.Logf("Scene3D v1 contract is coherent; blocked completion cases: %s", strings.Join(blocked, ", "))
}

func TestValidateNodeTestGroup(t *testing.T) {
	tests := []struct {
		name    string
		path    string
		group   string
		wantErr bool
	}{
		{"runtime file in runtime", "client/js/runtime-20-scene-shaders-custom-post.test.ts", "runtime", false},
		{"runtime file in other", "client/js/runtime-20-scene-shaders-custom-post.test.ts", "other", true},
		{"scene3d a-k mjs in scene3d", "client/js/scene3d-cubic-spline.test.mts", "scene3d", false},
		{"scene3d a-k js in scene3d", "client/js/scene3d-animation.test.js", "scene3d", false},
		{"scene3d c mjs in other (the old hole)", "client/js/scene3d-cubic-spline.test.mts", "other", true},
		{"scene3d c mjs in scene3d-b", "client/js/scene3d-cubic-spline.test.mts", "scene3d-b", true},
		{"scene3d c mjs in runtime", "client/js/scene3d-cubic-spline.test.mts", "runtime", true},
		{"scene3d l-s mjs in scene3d-b", "client/js/scene3d-meshopt.test.mjs", "scene3d-b", false},
		{"scene3d l-s js in scene3d-b", "client/js/scene3d-post.test.js", "scene3d-b", false},
		{"scene3d l-s mjs in scene3d", "client/js/scene3d-meshopt.test.mjs", "scene3d", true},
		{"scene3d l-s mjs in scene3d-c", "client/js/scene3d-shadow.test.mjs", "scene3d-c", true},
		{"scene3d t+ mjs in scene3d-c", "client/js/scene3d-water-world-composite.test.mjs", "scene3d-c", false},
		{"scene3d digit js in scene3d-c", "client/js/scene3d-2d.test.js", "scene3d-c", false},
		{"scene3d t+ mjs in scene3d-b", "client/js/scene3d-water-world-composite.test.mjs", "scene3d-b", true},
		{"other file in other", "client/js/17-scene-input-pick.test.mts", "other", false},
		{"other file in scene3d", "client/js/17-scene-input-pick.test.mts", "scene3d", true},
		{"other file in scene3d-b", "client/js/17-scene-input-pick.test.mts", "scene3d-b", true},
		{"script test in other", "scripts/build.test.mjs", "other", false},
		{"e2e file no group runs", "e2e/water_demo_http.test.mjs", "other", true},
		{"example file no group runs", "examples/gosx-docs/app/demos/beacon/reveal.test.mjs", "other", true},
		{"scripts js extension", "scripts/x.test.js", "other", false},
		{"runtime dir too deep", "client/runtime/a/b/x.test.js", "other", true},
		{"runtime dir one level", "client/runtime/a/x.test.js", "other", false},
		{"unknown group", "client/js/17-scene-input-pick.test.mts", "scene3d-d", true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			owner := v1CIOwner{Label: "job", Command: "make test-js-node NODE_TEST_GROUP=" + tt.group}
			for _, ext := range []string{".js", ".mjs", ".ts", ".mts"} {
				path := strings.TrimSuffix(tt.path, filepath.Ext(tt.path)) + ext
				got := validateNodeTestGroup(v1CorpusEvidence{Kind: "node-test", Path: path}, owner)
				if (got != "") != tt.wantErr {
					t.Fatalf("validateNodeTestGroup(%s, %s) = %q, want error %v", path, tt.group, got, tt.wantErr)
				}
			}
		})
	}
	// Other evidence kinds are not checked; a node-test must resolve to a group.
	if got := validateNodeTestGroup(v1CorpusEvidence{Kind: "go-test", Path: "x_test.go"}, v1CIOwner{Command: "NODE_TEST_GROUP=runtime"}); got != "" {
		t.Fatalf("go-test evidence was checked: %q", got)
	}
	if got := validateNodeTestGroup(v1CorpusEvidence{Kind: "node-test", Path: "client/js/a.test.js"}, v1CIOwner{Command: "node --test"}); got == "" {
		t.Fatal("a command without NODE_TEST_GROUP must fail the check")
	}
}

func TestV1CorpusContractRejectsFalseClaims(t *testing.T) {
	base, repoRoot, docs, workflow := loadV1Corpus(t)
	tests := []struct {
		name string
		want string
		edit func(*v1CorpusManifest, *string)
	}{
		{
			name: "Node evidence cannot enforce frame times",
			want: "gltf-cubic-trs-morph requires browser-e2e or hardware evidence",
			edit: func(manifest *v1CorpusManifest, _ *string) {
				findV1Case(manifest, "gltf-cubic-trs-morph").Requirement = "Record p95 and p99 frame times."
			},
		},
		{
			name: "Go evidence cannot enforce end-to-end behavior",
			want: "gltf-cubic-trs-morph requires browser-e2e or hardware evidence",
			edit: func(manifest *v1CorpusManifest, _ *string) {
				entry := findV1Case(manifest, "gltf-cubic-trs-morph")
				entry.Requirement = "One end-to-end proof of the route."
				entry.Evidence[0].Kind = "go-test"
			},
		},
		{
			name: "false native backend claim",
			want: `gltf-cubic-trs-morph does not cover target backend "native-preview"`,
			edit: func(manifest *v1CorpusManifest, _ *string) {
				entry := findV1Case(manifest, "gltf-cubic-trs-morph")
				entry.TargetBackends = append(entry.TargetBackends, "native-preview")
			},
		},
		{
			name: "false CI label claim",
			want: `workflow has no job "native-tests"`,
			edit: func(manifest *v1CorpusManifest, _ *string) {
				entry := findV1Case(manifest, "gltf-cubic-trs-morph")
				entry.CIOwners[0].Label = "native-tests"
				entry.CIOwners[0].Job = "native-tests"
				entry.Evidence[0].CILabel = "native-tests"
			},
		},
		{
			name: "false evidence backend claim",
			want: `covers unclaimed backend "headless"`,
			edit: func(manifest *v1CorpusManifest, _ *string) {
				entry := findV1Case(manifest, "gltf-cubic-trs-morph")
				entry.Evidence[0].Backends = append(entry.Evidence[0].Backends, "headless")
			},
		},
		{
			name: "false CI command claim",
			want: `does not run exact command "make imaginary-native-proof"`,
			edit: func(manifest *v1CorpusManifest, _ *string) {
				findV1Case(manifest, "gltf-cubic-trs-morph").CIOwners[0].Command = "make imaginary-native-proof"
			},
		},
		{
			name: "Node evidence claims the job that runs the other group",
			want: `is in NODE_TEST_GROUP=runtime, not the NODE_TEST_GROUP=other that CI owner "js-tests-b" runs`,
			edit: func(manifest *v1CorpusManifest, _ *string) {
				entry := findV1Case(manifest, "desktop-controls-picking")
				entry.Evidence[0].CILabel = "js-tests-b"
			},
		},
		{
			name: "Scene3D evidence claims the other group's job",
			want: `is in NODE_TEST_GROUP=scene3d, not the NODE_TEST_GROUP=other that CI owner "js-tests-b" runs`,
			edit: func(manifest *v1CorpusManifest, _ *string) {
				entry := findV1Case(manifest, "gltf-cubic-trs-morph")
				entry.CIOwners[0] = v1CIOwner{Label: "js-tests-b", Job: "js-tests-b", Step: "JavaScript runtime contract tests (other suites)", Command: "make test-js-node NODE_TEST_GROUP=other"}
				entry.Evidence[0].CILabel = "js-tests-b"
			},
		},
		{
			name: "runtime-group owner claims a file outside the group",
			want: `is in NODE_TEST_GROUP=other, not the NODE_TEST_GROUP=runtime that CI owner "js-tests" runs`,
			edit: func(manifest *v1CorpusManifest, _ *string) {
				entry := findV1Case(manifest, "desktop-controls-picking")
				entry.Evidence[2].CILabel = "js-tests"
			},
		},
		{
			name: "non-test evidence path",
			want: "is not a Node test path",
			edit: func(manifest *v1CorpusManifest, _ *string) {
				entry := findV1Case(manifest, "gltf-cubic-trs-morph")
				entry.Evidence[0].Path = "docs/scene3d-v1-support.md"
				entry.Evidence[0].Contains = "Scene3D v1 support contract"
			},
		},
		{
			name: "documentation state drift",
			want: `docs state "blocked" does not match manifest state "enforced"`,
			edit: func(_ *v1CorpusManifest, docs *string) {
				*docs = strings.Replace(*docs,
					"| `gltf-cubic-trs-morph` | enforced |",
					"| `gltf-cubic-trs-morph` | blocked |", 1)
			},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			manifest := cloneV1Manifest(t, base)
			changedDocs := docs
			tc.edit(&manifest, &changedDocs)
			got := strings.Join(validateV1Corpus(manifest, repoRoot, changedDocs, workflow), "\n")
			if !strings.Contains(got, tc.want) {
				t.Fatalf("validation did not reject claim with %q; errors:\n%s", tc.want, got)
			}
		})
	}
}

func loadV1Corpus(t *testing.T) (v1CorpusManifest, string, string, string) {
	t.Helper()
	const manifestPath = "testdata/v1-corpus.json"
	data, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatal(err)
	}
	var manifest v1CorpusManifest
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&manifest); err != nil {
		t.Fatalf("decode %s: %v", manifestPath, err)
	}
	if err := decoder.Decode(&struct{}{}); err != io.EOF {
		t.Fatalf("%s has trailing JSON: %v", manifestPath, err)
	}
	repoRoot := filepath.Clean(filepath.Join("..", ".."))
	docBytes, err := os.ReadFile(filepath.Join(repoRoot, filepath.FromSlash(manifest.Contract)))
	if err != nil {
		t.Fatal(err)
	}
	workflowBytes, err := os.ReadFile(filepath.Join(repoRoot, ".github", "workflows", "ci.yml"))
	if err != nil {
		t.Fatal(err)
	}
	return manifest, repoRoot, string(docBytes), string(workflowBytes)
}

func validateV1Corpus(manifest v1CorpusManifest, repoRoot, docs, workflow string) []string {
	errs := make([]string, 0)
	add := func(format string, args ...any) { errs = append(errs, fmt.Sprintf(format, args...)) }
	if manifest.Schema != "gosx.scene3d.corpus/v1" || manifest.Contract != "docs/scene3d-v1-support.md" {
		add("unexpected manifest identity: schema=%q contract=%q", manifest.Schema, manifest.Contract)
	}
	if manifest.CompletionRule == "" || manifest.ContractCI.Label != "scene3d-v1-corpus" {
		add("contract metadata is incomplete or carries the wrong CI label")
	}
	if err := validateWorkflowOwner(workflow, manifest.ContractCI); err != "" {
		add("contract CI owner: %s", err)
	}

	requiredNonGoals := []string{
		"advanced-taa-ssr-motion-blur", "alpha-sh-custom-attributes-spot-and-point-shadows-as-v1-gates",
		"full-native-visual-and-platform-parity", "general-mobile-touch-pinch-gamepad-controls", "generic-threejs-parity",
		"ik-retargeting-csg-nurbs-modeling-studio", "runtime-meshopt-draco-basis-transcoders", "webxr",
	}
	gotNonGoals := append([]string(nil), manifest.NonGoals...)
	sort.Strings(gotNonGoals)
	if strings.Join(gotNonGoals, "\n") != strings.Join(requiredNonGoals, "\n") {
		add("Scene3D v1 non-goals changed: got %v", gotNonGoals)
	}

	requiredIDs := []string{
		"desktop-controls-picking", "desktop-gizmo-commit", "generic-adapter-command-envelope",
		"glb-bin-plus-external", "gltf-basis-ktx2-policy", "gltf-cubic-trs-morph",
		"gltf-draco-rejection", "gltf-meshopt-rejection", "gltf-multi-buffer-external",
		"gltf-single-buffer-textured", "gltf-sparse-embedded-image", "hub-command-diff",
		"hub-remount-atomic-reject", "native-preview-degradation", "nested-group-scale-pick",
		"ordered-post-custom-uniforms", "scene-p95-budget-route", "static-shadow-layer",
	}
	allowedBackends := map[string]bool{
		"webgpu": true, "webgl2": true, "native-preview": true,
		"headless": true, "hub": true,
	}
	docStates := v1DocStates(docs)
	seenIDs := make(map[string]bool, len(manifest.Cases))

	for _, entry := range manifest.Cases {
		if entry.ID == "" || seenIDs[entry.ID] {
			add("empty or duplicate corpus id %q", entry.ID)
			continue
		}
		seenIDs[entry.ID] = true
		if entry.State != "enforced" && entry.State != "blocked" {
			add("%s has invalid state %q", entry.ID, entry.State)
		}
		if entry.Requirement == "" || len(entry.TargetBackends) == 0 {
			add("%s must name a requirement and target backends", entry.ID)
		}
		if docStates[entry.ID] != entry.State {
			add("%s docs state %q does not match manifest state %q", entry.ID, docStates[entry.ID], entry.State)
		}
		for _, backend := range entry.TargetBackends {
			if !allowedBackends[backend] {
				add("%s has unknown target backend %q", entry.ID, backend)
			}
		}
		if entry.State == "blocked" {
			if len(entry.CIOwners) != 0 || len(entry.Evidence) != 0 {
				add("%s is blocked but claims CI-owned evidence", entry.ID)
			}
			continue
		}
		if len(entry.CIOwners) == 0 || len(entry.Evidence) == 0 {
			add("%s is enforced without CI owners and evidence", entry.ID)
			continue
		}
		if err := validateV1EvidenceClass(entry); err != "" {
			add("%s %s", entry.ID, err)
		}

		owners := make(map[string]v1CIOwner, len(entry.CIOwners))
		usedLabels := make(map[string]bool)
		coveredBackends := make(map[string]bool)
		for _, owner := range entry.CIOwners {
			if owner.Label == "" || owners[owner.Label].Label != "" {
				add("%s has empty or duplicate CI label %q", entry.ID, owner.Label)
				continue
			}
			if owner.Label != owner.Job {
				add("%s CI label %q must equal its workflow job %q", entry.ID, owner.Label, owner.Job)
			}
			owners[owner.Label] = owner
			if err := validateWorkflowOwner(workflow, owner); err != "" {
				add("%s CI owner %q: %s", entry.ID, owner.Label, err)
			}
		}

		for _, evidence := range entry.Evidence {
			if err := validateEvidencePath(evidence); err != "" {
				add("%s evidence %s: %s", entry.ID, evidence.Path, err)
			}
			body, err := os.ReadFile(filepath.Join(repoRoot, filepath.FromSlash(evidence.Path)))
			if err != nil {
				add("%s evidence %s: %v", entry.ID, evidence.Path, err)
			} else if evidence.Contains == "" || !strings.Contains(string(body), evidence.Contains) {
				add("%s evidence %s is missing marker %q", entry.ID, evidence.Path, evidence.Contains)
			}
			if owners[evidence.CILabel].Label == "" {
				add("%s evidence %s uses undeclared CI label %q", entry.ID, evidence.Path, evidence.CILabel)
			} else {
				usedLabels[evidence.CILabel] = true
				if err := validateNodeTestGroup(evidence, owners[evidence.CILabel]); err != "" {
					add("%s evidence %s: %s", entry.ID, evidence.Path, err)
				}
			}
			if len(evidence.Backends) == 0 {
				add("%s evidence %s names no backends", entry.ID, evidence.Path)
			}
			for _, backend := range evidence.Backends {
				if !containsV1(entry.TargetBackends, backend) {
					add("%s evidence %s covers unclaimed backend %q", entry.ID, evidence.Path, backend)
					continue
				}
				coveredBackends[backend] = true
			}
		}
		for _, backend := range entry.TargetBackends {
			if !coveredBackends[backend] {
				add("%s does not cover target backend %q", entry.ID, backend)
			}
		}
		for label := range owners {
			if !usedLabels[label] {
				add("%s CI label %q owns no evidence", entry.ID, label)
			}
		}
	}

	actualIDs := make([]string, 0, len(seenIDs))
	for id := range seenIDs {
		actualIDs = append(actualIDs, id)
	}
	sort.Strings(actualIDs)
	if strings.Join(actualIDs, "\n") != strings.Join(requiredIDs, "\n") {
		add("corpus case set changed: got %v", actualIDs)
	}
	for id := range docStates {
		if !seenIDs[id] {
			add("docs table has corpus row %q absent from manifest", id)
		}
	}
	return errs
}

var measuredV1Requirement = regexp.MustCompile(`(?i)\b(frame[ -]+times?|p95|p99|end-to-end)\b`)

func validateV1EvidenceClass(entry v1CorpusCase) string {
	if entry.State != "enforced" || !measuredV1Requirement.MatchString(entry.Requirement) {
		return ""
	}
	for _, evidence := range entry.Evidence {
		if evidence.Kind == "browser-e2e" || evidence.Kind == "hardware" {
			return ""
		}
	}
	return "requires browser-e2e or hardware evidence for frame-time or end-to-end claims"
}

func TestV1EvidenceClasses(t *testing.T) {
	for _, requirement := range []string{"Frame times under budget", "frame-time budget", "p95 budget", "P99 evidence", "end-to-end proof"} {
		for _, kind := range []string{"go-test", "node-test", "browser-test", "browser-e2e", "hardware"} {
			t.Run(requirement+"/"+kind, func(t *testing.T) {
				entry := v1CorpusCase{State: "enforced", Requirement: requirement, Evidence: []v1CorpusEvidence{{Kind: "go-test"}, {Kind: kind}}}
				wantError := kind != "browser-e2e" && kind != "hardware"
				if got := validateV1EvidenceClass(entry); (got != "") != wantError {
					t.Fatalf("validation = %q, want error %v", got, wantError)
				}
			})
		}
	}
	if got := validateV1EvidenceClass(v1CorpusCase{State: "blocked", Requirement: "p95"}); got != "" {
		t.Fatalf("blocked row needs no evidence: %s", got)
	}
	if got := validateV1EvidenceClass(v1CorpusCase{State: "enforced", Requirement: "Interpolate cubic splines"}); got != "" {
		t.Fatalf("ordinary contract needs no measured evidence: %s", got)
	}
	for _, evidence := range []v1CorpusEvidence{
		{Kind: "browser-e2e", Path: "client/js/testdata/scene3d-cubic-spline-browser.cts"},
		{Kind: "hardware", Path: "perf/testdata/frame-times.json"},
	} {
		if got := validateEvidencePath(evidence); got != "" {
			t.Fatalf("measured evidence kind rejected: %s", got)
		}
	}
}

func validateEvidencePath(evidence v1CorpusEvidence) string {
	clean := filepath.ToSlash(filepath.Clean(evidence.Path))
	if evidence.Path == "" || filepath.IsAbs(evidence.Path) || clean == ".." || strings.HasPrefix(clean, "../") {
		return "path must be repository-relative evidence"
	}
	switch evidence.Kind {
	case "go-test":
		if !strings.HasSuffix(clean, "_test.go") {
			return "is not a Go test path"
		}
	case "node-test":
		if !strings.HasSuffix(clean, ".test.js") && !strings.HasSuffix(clean, ".test.mjs") && !strings.HasSuffix(clean, ".test.ts") && !strings.HasSuffix(clean, ".test.mts") {
			return "is not a Node test path"
		}
	case "browser-test", "browser-e2e":
		if !strings.Contains(clean, "/testdata/") || !strings.HasSuffix(clean, "-browser.cts") {
			return "is not a bounded browser test path"
		}
	case "hardware":
		// Hardware records still need a real file, marker and exact CI owner;
		// validateV1Corpus checks those alongside backend coverage.
	default:
		return fmt.Sprintf("has unknown test kind %q", evidence.Kind)
	}
	return ""
}

// The Makefile's Node test groups, by file name. Keep these in step with
// JS_NODE_RUNTIME_TESTS, JS_NODE_SCENE3D_TESTS, JS_NODE_SCENE3D_B_TESTS and
// JS_NODE_SCENE3D_ALL_TESTS:
//
//	runtime   client/js/runtime-[0-9]*.test.js
//	scene3d   client/js/scene3d-[a-k]*.test.js and .test.mjs
//	scene3d-b client/js/scene3d-[l-s]*.test.js and .test.mjs
//	scene3d-c every other client/js/scene3d-*.test.js and .test.mjs
//	other     every remaining Node test
const (
	nodeRuntimeTestPattern   = "client/js/runtime-[0-9]*.test.js"
	nodeSceneTestPatternJS   = "client/js/scene3d-[a-k]*.test.js"
	nodeSceneTestPatternMJS  = "client/js/scene3d-[a-k]*.test.mjs"
	nodeSceneBTestPatternJS  = "client/js/scene3d-[l-s]*.test.js"
	nodeSceneBTestPatternMJS = "client/js/scene3d-[l-s]*.test.mjs"
	nodeSceneAllTestPatternJ = "client/js/scene3d-*.test.js"
	nodeSceneAllTestPatternM = "client/js/scene3d-*.test.mjs"
)

// nodeTestGroupOf returns the NODE_TEST_GROUP value that runs a Node test path.
// A path that no group runs (outside the Makefile's JS_NODE_TESTS patterns) is
// an error.
func nodeTestGroupOf(path string) (string, error) {
	clean := filepath.ToSlash(filepath.Clean(path))
	// TypeScript keeps its CommonJS or ESM group when Node strips its types.
	if strings.HasSuffix(clean, ".ts") {
		clean = strings.TrimSuffix(clean, ".ts") + ".js"
	} else if strings.HasSuffix(clean, ".mts") {
		clean = strings.TrimSuffix(clean, ".mts") + ".mjs"
	}
	matches := func(patterns ...string) (bool, error) {
		for _, pattern := range patterns {
			ok, err := filepath.Match(pattern, clean)
			if err != nil {
				return false, err
			}
			if ok {
				return true, nil
			}
		}
		return false, nil
	}
	for _, group := range []struct {
		name     string
		patterns []string
	}{
		{"runtime", []string{nodeRuntimeTestPattern, "client/js/runtime-[0-9]*.test.mjs"}},
		{"scene3d", []string{nodeSceneTestPatternJS, nodeSceneTestPatternMJS}},
		{"scene3d-b", []string{nodeSceneBTestPatternJS, nodeSceneBTestPatternMJS}},
		{"scene3d-c", []string{nodeSceneAllTestPatternJ, nodeSceneAllTestPatternM}},
	} {
		ok, err := matches(group.patterns...)
		if err != nil {
			return "", err
		}
		if ok {
			return group.name, nil
		}
	}
	// JS_NODE_TESTS in the Makefile; "other" is these minus the groups above.
	ok, err := matches(
		"client/js/*.test.js",
		"client/js/*.test.mjs",
		"client/runtime/*/*.test.js",
		"client/runtime/*/*.test.mjs",
		"scripts/*.test.js",
		"scripts/*.test.mjs",
	)
	if err != nil {
		return "", err
	}
	if !ok {
		return "", fmt.Errorf("no Node test group runs this file")
	}
	return "other", nil
}

// nodeTestGroupFlagRE finds the NODE_TEST_GROUP value in an owner command.
var nodeTestGroupFlagRE = regexp.MustCompile(`NODE_TEST_GROUP=([A-Za-z0-9-]+)`)

// validateNodeTestGroup checks that a Node test is in the group its owning job
// runs, so evidence cannot claim a CI job that never executes the file.
func validateNodeTestGroup(evidence v1CorpusEvidence, owner v1CIOwner) string {
	if evidence.Kind != "node-test" {
		return ""
	}
	match := nodeTestGroupFlagRE.FindStringSubmatch(owner.Command)
	if match == nil {
		return fmt.Sprintf("CI owner %q command names no NODE_TEST_GROUP, so the file's group cannot be checked", owner.Label)
	}
	want := match[1]
	switch want {
	case "runtime", "scene3d", "scene3d-b", "scene3d-c", "other":
	default:
		return fmt.Sprintf("CI owner %q runs unknown NODE_TEST_GROUP=%s", owner.Label, want)
	}
	got, err := nodeTestGroupOf(evidence.Path)
	if err != nil {
		return err.Error()
	}
	if got != want {
		return fmt.Sprintf("is in NODE_TEST_GROUP=%s, not the NODE_TEST_GROUP=%s that CI owner %q runs", got, want, owner.Label)
	}
	return ""
}

func validateWorkflowOwner(workflow string, owner v1CIOwner) string {
	if owner.Job == "" || owner.Step == "" || owner.Command == "" {
		return "job, step, and command must all be exact and non-empty"
	}
	lines := strings.Split(workflow, "\n")
	jobStart := -1
	jobEnd := len(lines)
	for i, line := range lines {
		if line == "  "+owner.Job+":" {
			jobStart = i
			continue
		}
		if jobStart >= 0 && isWorkflowJobHeader(line) {
			jobEnd = i
			break
		}
	}
	if jobStart < 0 {
		return fmt.Sprintf("workflow has no job %q", owner.Job)
	}
	stepStart := -1
	stepEnd := jobEnd
	for i := jobStart + 1; i < jobEnd; i++ {
		if lines[i] == "      - name: "+owner.Step {
			stepStart = i
			continue
		}
		if stepStart >= 0 && strings.HasPrefix(lines[i], "      - name: ") {
			stepEnd = i
			break
		}
	}
	if stepStart < 0 {
		return fmt.Sprintf("job %q has no exact step %q", owner.Job, owner.Step)
	}
	for _, line := range lines[stepStart+1 : stepEnd] {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "run: ") && strings.TrimPrefix(trimmed, "run: ") == owner.Command {
			return ""
		}
		if trimmed == owner.Command {
			return ""
		}
	}
	return fmt.Sprintf("job %q step %q does not run exact command %q", owner.Job, owner.Step, owner.Command)
}

func isWorkflowJobHeader(line string) bool {
	return strings.HasPrefix(line, "  ") && !strings.HasPrefix(line, "   ") &&
		strings.HasSuffix(line, ":") && strings.TrimSpace(line) != ""
}

func v1DocStates(docs string) map[string]string {
	states := make(map[string]string)
	for _, line := range strings.Split(docs, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "| `") {
			continue
		}
		fields := strings.Split(line, "|")
		if len(fields) < 4 {
			continue
		}
		id := strings.Trim(strings.TrimSpace(fields[1]), "`")
		state := strings.TrimSpace(fields[2])
		if id != "" {
			states[id] = state
		}
	}
	return states
}

func cloneV1Manifest(t *testing.T, manifest v1CorpusManifest) v1CorpusManifest {
	t.Helper()
	data, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	var clone v1CorpusManifest
	if err := json.Unmarshal(data, &clone); err != nil {
		t.Fatal(err)
	}
	return clone
}

func findV1Case(manifest *v1CorpusManifest, id string) *v1CorpusCase {
	for i := range manifest.Cases {
		if manifest.Cases[i].ID == id {
			return &manifest.Cases[i]
		}
	}
	panic("missing corpus case " + id)
}

func containsV1(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}
