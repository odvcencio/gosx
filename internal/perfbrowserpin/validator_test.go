package perfbrowserpin

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
)

func TestRepositoryWorkflow(t *testing.T) {
	workflow := repositoryWorkflow(t)
	if err := Validate(workflow); err != nil {
		t.Fatalf("Validate(repository workflow): %v", err)
	}
}

func TestStructuralMutationsFailClosed(t *testing.T) {
	base := string(repositoryWorkflow(t))
	tests := []struct {
		name   string
		mutate func(*testing.T, string) string
		want   string
	}{
		{
			name: "go-tests timeout regression",
			mutate: replace(
				"  go-tests:\n    runs-on: ubuntu-latest\n    timeout-minutes: 25",
				"  go-tests:\n    runs-on: ubuntu-latest\n    timeout-minutes: 20",
			),
			want: "go-tests job.timeout-minutes",
		},
		{
			name: "numeric pin drift",
			mutate: replaceBrowserOnce(
				"          chrome-version: '1688711'",
				"          chrome-version: latest",
			),
			want: "pinned perf browser setup.with.chrome-version",
		},
		{
			name: "memory browser drifts from perf snapshot",
			mutate: replaceJobOnce(wireJobName,
				"          chrome-version: '1688711'",
				"          chrome-version: latest",
			),
			want: "pinned memory browser setup.with.chrome-version",
		},
		{
			name: "memory browser identity reads a different executable",
			mutate: replaceJobOnce(wireJobName,
				"          PERF_CHROME_PATH: ${{ steps.memory-chrome.outputs.chrome-path }}",
				"          PERF_CHROME_PATH: /usr/bin/google-chrome",
			),
			want: "pinned memory browser identity.env.PERF_CHROME_PATH",
		},
		{
			name: "memory measurement ignores the verified executable",
			mutate: replaceJobOnce(wireJobName,
				"          GOSX_CHROME_BIN: ${{ steps.memory-chrome.outputs.chrome-path }}",
				"          GOSX_CHROME_BIN: /usr/bin/google-chrome",
			),
			want: "memory budget gate.env.GOSX_CHROME_BIN",
		},
		{
			name: "memory measurement only calibrates",
			mutate: replaceJobOnce(wireJobName,
				"node perf/memory/run.mts --software",
				"node perf/memory/run.mts --software --calibrate",
			),
			want: "memory budget gate.run",
		},
		{
			name: "browser checkout redirects to main",
			mutate: replaceBrowserOnce(
				"      - name: Check out repository\n        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0\n",
				"      - name: Check out repository\n        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0\n        with:\n          ref: main\n",
			),
			want: "repository checkout: unexpected field \"with\"",
		},
		{
			name: "budget uses floating browser",
			mutate: replace(
				"      - name: Perf budget gate\n        env:\n          CHROME_PATH: ${{ steps.perf-chrome.outputs.chrome-path }}",
				"      - name: Perf budget gate\n        env:\n          CHROME_PATH: ${{ steps.chrome.outputs.chrome-path }}",
			),
			want: "perf budget gate.env.CHROME_PATH",
		},
		{
			name: "driver uses ungoverned browser output",
			mutate: replace(
				"      - name: Perf driver browser tests\n        env:\n          CHROME_PATH: ${{ steps.chrome.outputs.chrome-path }}",
				"      - name: Perf driver browser tests\n        env:\n          CHROME_PATH: ${{ steps.chrome.outputs.chrome-version }}",
			),
			want: "perf driver browser tests.env.CHROME_PATH",
		},
		{
			name: "identity receipt path drift",
			mutate: replace(
				"            \"$PERF_CHROME_VERSION\" \\\n            build/perf-browser-identity.txt",
				"            \"$PERF_CHROME_VERSION\" \\\n            build/not-the-governed-receipt.txt",
			),
			want: "pinned perf browser identity.run",
		},
		{
			name:   "timeout prefix",
			mutate: replaceBrowserOnce("    timeout-minutes: 45", "    timeout-minutes: 300"),
			want:   "browser-tests job.timeout-minutes",
		},
		{
			name: "pinned action prefix",
			mutate: replace(
				"      - name: Set up pinned Chromium for perf budget\n        id: perf-chrome\n        uses: browser-actions/setup-chrome@48ad923757ca74d66703209fe939badbdf80f2f4 # v2.2.0",
				"      - name: Set up pinned Chromium for perf budget\n        id: perf-chrome\n        uses: browser-actions/setup-chrome@v20",
			),
			want: "pinned perf browser setup.uses",
		},
		{
			name:   "latest action prefix",
			mutate: replaceBrowserOnce("        uses: browser-actions/setup-chrome@c785b87e244131f27c9f19c1a33e2ead956ab7ce # v1.7.3", "        uses: browser-actions/setup-chrome@v10"),
			want:   "latest browser setup.uses",
		},
		{
			name:   "budget ignores failure",
			mutate: replace("        run: make perf-budget-ci", "        run: make perf-budget-ci || true"),
			want:   "perf budget gate.run",
		},
		{
			name: "identity ignores failure",
			mutate: replace(
				"            build/perf-browser-identity.txt\n\n      - name: Perf budget gate",
				"            build/perf-browser-identity.txt || true\n\n      - name: Perf budget gate",
			),
			want: "pinned perf browser identity.run",
		},
		{
			name:   "artifact condition suppressed",
			mutate: replace("        if: failure()", "        if: failure() && false"),
			want:   "perf failure diagnostic upload.if",
		},
		{
			name: "retention prefix",
			mutate: replace(
				"          if-no-files-found: ignore\n          retention-days: 7\n\n  # test:",
				"          if-no-files-found: ignore\n          retention-days: 70\n\n  # test:",
			),
			want: "perf failure diagnostic upload.with.retention-days",
		},
		{
			name: "identity continue on error",
			mutate: insertAfter(
				"      - name: Verify pinned perf browser identity\n",
				"        continue-on-error: true\n",
			),
			want: "pinned perf browser identity: unexpected field \"continue-on-error\"",
		},
		{
			name: "budget continue on error",
			mutate: insertAfter(
				"      - name: Perf budget gate\n",
				"        continue-on-error: true\n",
			),
			want: "perf budget gate: unexpected field \"continue-on-error\"",
		},
		{
			name: "artifact continue on error",
			mutate: insertAfter(
				"      - name: Upload perf budget failure diagnostics\n",
				"        continue-on-error: true\n",
			),
			want: "perf failure diagnostic upload: unexpected field \"continue-on-error\"",
		},
		{
			name: "identity skipped",
			mutate: insertAfter(
				"      - name: Verify pinned perf browser identity\n",
				"        if: false\n",
			),
			want: "pinned perf browser identity: unexpected field \"if\"",
		},
		{
			name: "budget skipped",
			mutate: insertAfter(
				"      - name: Perf budget gate\n",
				"        if: false\n",
			),
			want: "perf budget gate: unexpected field \"if\"",
		},
		{
			name:   "earlier job shadow",
			mutate: shadowLatestSetup,
			want:   "latest browser setup.uses",
		},
		{
			name: "pin displaced into env decoy",
			mutate: replace(
				"        with:\n          chrome-version: '1688711'\n\n      - name: Verify pinned perf browser identity",
				"        with:\n          chrome-version: latest\n        env:\n          chrome-version: '1688711'\n\n      - name: Verify pinned perf browser identity",
			),
			want: "pinned perf browser setup: unexpected field \"env\"",
		},
		{
			name: "quoted identity skip",
			mutate: insertAfter(
				"      - name: Verify pinned perf browser identity\n",
				"        \"if\": false\n",
			),
			want: "pinned perf browser identity: unexpected field \"if\"",
		},
		{
			name: "quoted budget continue on error",
			mutate: insertAfter(
				"      - name: Perf budget gate\n",
				"        \"continue-on-error\": true\n",
			),
			want: "perf budget gate: unexpected field \"continue-on-error\"",
		},
		{
			name: "browser job skipped",
			mutate: replace(
				"  browser-tests:\n    needs: changes\n    if: "+changedLaneIf("browser_e2e", true)+"\n",
				"  browser-tests:\n    needs: changes\n    if: false\n",
			),
			want: "browser-tests job.if",
		},
		{
			name: "browser job reverts to pushes only",
			mutate: replace(
				"  browser-tests:\n    needs: changes\n    if: "+changedLaneIf("browser_e2e", true)+"\n",
				"  browser-tests:\n    needs: changes\n    if: "+"${{ !cancelled() && github.event_name != 'pull_request' }}"+"\n",
			),
			want: "browser-tests job.if",
		},
		{
			name: "browser job draft gate omitted",
			mutate: replace(
				"  browser-tests:\n    needs: changes\n    if: "+changedLaneIf("browser_e2e", true)+"\n",
				"  browser-tests:\n    needs: changes\n",
			),
			want: "browser-tests job: missing field \"if\"",
		},
		{
			name: "browser job continue on error",
			mutate: insertAfter(
				"  browser-tests:\n",
				"    continue-on-error: true\n",
			),
			want: "browser-tests job: unexpected field \"continue-on-error\"",
		},
		{
			name: "identity custom shell masks exit",
			mutate: insertAfter(
				"      - name: Verify pinned perf browser identity\n",
				"        shell: bash -c '{0}; exit 0'\n",
			),
			want: "pinned perf browser identity: unexpected field \"shell\"",
		},
		{
			name: "budget custom shell masks exit",
			mutate: insertAfter(
				"      - name: Perf budget gate\n",
				"        shell: bash -c '{0}; exit 0'\n",
			),
			want: "perf budget gate: unexpected field \"shell\"",
		},
		{
			name:   "artifact path displaced into env decoy",
			mutate: displaceArtifactReceipt,
			want:   "perf failure diagnostic upload: unexpected field \"env\"",
		},
		{
			name:   "artifact retention displaced into env decoy",
			mutate: displaceArtifactRetention,
			want:   "perf failure diagnostic upload: unexpected field \"env\"",
		},
		{
			name:   "aggregate browser need removed",
			mutate: removeBrowserAggregateContract,
			want:   "aggregate test job.needs",
		},
		{
			name: "latest driver skipped",
			mutate: insertAfter(
				"      - name: Perf driver browser tests\n",
				"        if: false\n",
			),
			want: "perf driver browser tests: unexpected field \"if\"",
		},
		{
			name: "browser docs skipped",
			mutate: insertAfterBrowser(
				"      - name: Browser docs E2E gate\n",
				"        if: false\n",
			),
			want: "browser docs E2E gate: unexpected field \"if\"",
		},
		{
			name:   "encoder browser skipped",
			mutate: insertAfter("      - name: WebAssembly encoder browser validation\n", "        if: false\n"),
			want:   "WebAssembly encoder browser validation: unexpected field \"if\"",
		},
		{
			name:   "encoder browser failure ignored",
			mutate: insertAfter("      - name: WebAssembly encoder browser validation\n", "        continue-on-error: true\n"),
			want:   "WebAssembly encoder browser validation: unexpected field \"continue-on-error\"",
		},
		{
			name:   "encoder browser availability weakened",
			mutate: replace("          test -x \"$GOSX_CHROME_BIN\"\n", "          true\n"),
			want:   "WebAssembly encoder browser validation.run",
		},
		{
			name:   "encoder browser command masks failure",
			mutate: replace("          make test-wasmgen\n", "          make test-wasmgen || true\n"),
			want:   "WebAssembly encoder browser validation.run",
		},
		{
			name:   "encoder browser source changed",
			mutate: replaceBrowserOnce("          GOSX_CHROME_BIN: ${{ steps.chrome.outputs.chrome-path }}\n", "          GOSX_CHROME_BIN: ${{ steps.chrome.outputs.chrome-version }}\n"),
			want:   "WebAssembly encoder browser validation.env.GOSX_CHROME_BIN",
		},
		{
			name: "pre-driver BASH_ENV injection",
			mutate: insertAfterBrowser(
				"        run: scripts/install-ci-tinygo.sh\n",
				"\n      - name: Poison later shells\n        run: |\n          printf '%s\\n' 'sh() { :; }' 'make() { :; }' > /tmp/fail-open-shell-prelude\n          printf '%s\\n' 'BASH_ENV=/tmp/fail-open-shell-prelude' >> \"$GITHUB_ENV\"\n",
			),
			want: "browser-tests job.steps: got 14 steps, want exact governed roster of 13",
		},
		{
			name: "governed ordering interrupted",
			mutate: insertAfter(
				"        run: make test-perf-browser\n",
				"\n      - name: Unreviewed interposed browser step\n        run: echo interposed\n",
			),
			want: "exact governed roster",
		},
		{
			name: "duplicate governed step name",
			mutate: replaceBrowserOnce(
				"      - name: Browser docs E2E gate",
				"      - name: Set up Chrome",
			),
			want: "duplicate step name \"Set up Chrome\"",
		},
		{
			name: "aggregate always weakened",
			mutate: replace(
				"    if: ${{ always() }}\n    runs-on: ubuntu-latest\n    needs:",
				"    if: ${{ success() }}\n    runs-on: ubuntu-latest\n    needs:",
			),
			want: "aggregate test job.if",
		},
		{
			name: "aggregate always omitted",
			mutate: replace(
				"  test:\n    if: ${{ always() }}\n    runs-on:",
				"  test:\n    runs-on:",
			),
			want: "aggregate test job: missing field \"if\"",
		},
		{
			name: "aggregate always made conditional",
			mutate: replace(
				"    if: ${{ always() }}\n    runs-on: ubuntu-latest\n    needs:",
				"    if: ${{ always() && needs.browser-tests.result == 'success' }}\n    runs-on: ubuntu-latest\n    needs:",
			),
			want: "aggregate test job.if",
		},
		{
			name: "aggregate needs reordered",
			mutate: replace(
				"      - go-tests\n      - go-desktop-fuzz\n",
				"      - go-desktop-fuzz\n      - go-tests\n",
			),
			want: "aggregate test job.needs",
		},
		{
			name: "aggregate result binding omitted",
			mutate: replace(
				"          GO_RACE_TESTS_RESULT: ${{ needs.go-race-tests.result }}\n",
				"",
			),
			want: "aggregate dependency assertion.env: missing field \"GO_RACE_TESTS_RESULT\"",
		},
		{
			name: "aggregate result binding redirected",
			mutate: replace(
				"          GO_TESTS_RESULT: ${{ needs.go-tests.result }}\n",
				"          GO_TESTS_RESULT: ${{ needs.browser-tests.result }}\n",
			),
			want: "aggregate dependency assertion.env.GO_TESTS_RESULT",
		},
		{
			name:   "native macOS aggregate contract omitted",
			mutate: removeAggregateSlot("desktop-macos", "DESKTOP_MACOS_RESULT"),
			want:   "aggregate test job.needs",
		},
		{
			name: "native macOS result binding omitted",
			mutate: replace(
				"          DESKTOP_MACOS_RESULT: ${{ needs.desktop-macos.result }}\n",
				"",
			),
			want: "aggregate dependency assertion.env: missing field \"DESKTOP_MACOS_RESULT\"",
		},
		{
			name: "native macOS result binding redirected",
			mutate: replace(
				"          DESKTOP_MACOS_RESULT: ${{ needs.desktop-macos.result }}\n",
				"          DESKTOP_MACOS_RESULT: ${{ needs.go-tests.result }}\n",
			),
			want: "aggregate dependency assertion.env.DESKTOP_MACOS_RESULT",
		},
		{
			name: "aggregate failure exit weakened",
			mutate: replace(
				"            exit 1\n          done\n",
				"            exit 0\n          done\n",
			),
			want: "aggregate dependency assertion.run",
		},
		{
			name: "aggregate skipped result allowed",
			mutate: replace(
				"\n            case \"$result\" in\n              *=success) continue ;;\n",
				"\n            case \"$result\" in\n              *=success|go-tests=skipped) continue ;;\n",
			),
			want: "aggregate dependency assertion.run",
		},
		{
			name: "aggregate draft binding omitted",
			mutate: replace(
				"          DRAFT_PULL_REQUEST: ${{ github.event_name == 'pull_request' && github.event.pull_request.draft }}\n",
				"",
			),
			want: "aggregate dependency assertion.env: missing field \"DRAFT_PULL_REQUEST\"",
		},
		{
			name: "aggregate draft binding forced false",
			mutate: replace(
				"          DRAFT_PULL_REQUEST: ${{ github.event_name == 'pull_request' && github.event.pull_request.draft }}\n",
				"          DRAFT_PULL_REQUEST: ${{ false }}\n",
			),
			want: "aggregate dependency assertion.env.DRAFT_PULL_REQUEST",
		},
		{
			name: "aggregate fuzz binding omitted",
			mutate: replace(
				"          FUZZ: ${{ needs.changes.outputs.fuzz }}\n",
				"",
			),
			want: "aggregate dependency assertion.env: missing field \"FUZZ\"",
		},
		{
			name: "aggregate water runner binding omitted",
			mutate: replace(
				"          WATER_WEBGPU_RUNNER_ENABLED: ${{ vars.WATER_WEBGPU_RUNNER != '' }}\n",
				"",
			),
			want: "aggregate dependency assertion.env: missing field \"WATER_WEBGPU_RUNNER_ENABLED\"",
		},
		{
			name: "aggregate draft passes without full suite",
			mutate: replace(
				"            exit 1\n          fi\n",
				"            exit 0\n          fi\n",
			),
			want: "aggregate dependency assertion.run",
		},
		{
			name: "aggregate assertion reordered",
			mutate: replace(
				"            \"go-tests=$GO_TESTS_RESULT\" \\\n            \"go-desktop-fuzz=$GO_DESKTOP_FUZZ_RESULT\" \\\n",
				"            \"go-desktop-fuzz=$GO_DESKTOP_FUZZ_RESULT\" \\\n            \"go-tests=$GO_TESTS_RESULT\" \\\n",
			),
			want: "aggregate dependency assertion.run",
		},
		{
			name: "aggregate assertion continue on error",
			mutate: insertAfter(
				"      - name: All test jobs passed\n",
				"        continue-on-error: true\n",
			),
			want: "aggregate dependency assertion: unexpected field \"continue-on-error\"",
		},
		{
			name: "aggregate assertion skipped",
			mutate: insertAfter(
				"      - name: All test jobs passed\n",
				"        if: false\n",
			),
			want: "aggregate dependency assertion: unexpected field \"if\"",
		},
		{
			name: "aggregate assertion custom shell",
			mutate: insertAfter(
				"      - name: All test jobs passed\n",
				"        shell: bash -c '{0}; exit 0'\n",
			),
			want: "aggregate dependency assertion: unexpected field \"shell\"",
		},
		{
			name:   "aggregate extra bypass step",
			mutate: insertAggregateBypassStep,
			want:   "aggregate test job.steps: got 2 steps, want exact governed roster of 1",
		},
		{
			name: "workflow default shell masks exits",
			mutate: replace(
				"\njobs:\n",
				"\ndefaults:\n  run:\n    shell: bash -c '{0}; exit 0'\n\njobs:\n",
			),
			want: "workflow: forbidden inherited execution field \"defaults\"",
		},
		{
			name: "workflow environment injects shell prelude",
			mutate: replace(
				"\njobs:\n",
				"\nenv:\n  BASH_ENV: /tmp/fail-open-shell-prelude\n\njobs:\n",
			),
			want: "workflow: forbidden inherited execution field \"env\"",
		},
		{
			name: "browser job environment injects shell prelude",
			mutate: insertAfter(
				"  browser-tests:\n",
				"    env:\n      BASH_ENV: /tmp/fail-open-shell-prelude\n",
			),
			want: "browser-tests job: unexpected field \"env\"",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			mutated := test.mutate(t, base)
			assertCausalRejection(t, mutated, test.want)
		})
	}
}

func TestStableRendererProofComposition(t *testing.T) {
	stable := ensureStableProof(t, string(repositoryWorkflow(t)))
	assertActionlintValid(t, stable)
	if err := Validate([]byte(stable)); err != nil {
		t.Fatalf("Validate(stable composition): %v", err)
	}

	tests := []struct {
		name   string
		mutate func(*testing.T, string) string
		want   string
	}{
		{
			name:   "stable Node drifts to a floating major",
			mutate: replaceStableOnce("          node-version: '22.23.4'", "          node-version: '22'"),
			want:   "stable Scene3D renderer proof Node setup.with.node-version",
		},
		{
			name:   "stable Node rolls back before the decoder fix",
			mutate: replaceStableOnce("          node-version: '22.23.4'", "          node-version: '22.23.2'"),
			want:   "stable Scene3D renderer proof Node setup.with.node-version",
		},
		{
			name:   "numeric fixture leaks into stable lane",
			mutate: replaceStableOnce("          chrome-version: stable", "          chrome-version: '1688711'"),
			want:   "stable Scene3D renderer proof setup.with.chrome-version",
		},
		{
			name: "stable input displaced into env decoy",
			mutate: replaceStableOnce(
				"        with:\n          chrome-version: stable\n",
				"        with:\n          chrome-version: latest\n        env:\n          chrome-version: stable\n",
			),
			want: "stable Scene3D renderer proof setup: unexpected field \"env\"",
		},
		{
			name: "stable job skipped",
			mutate: replace(
				"  scene3d-v1-browser-renderer-proof:\n    needs: changes\n    if: "+changedLaneIf("scene3d", true)+"\n",
				"  scene3d-v1-browser-renderer-proof:\n    needs: changes\n    if: false\n",
			),
			want: "stable Scene3D renderer proof job.if",
		},
		{
			name: "stable job draft gate omitted",
			mutate: replace(
				"  scene3d-v1-browser-renderer-proof:\n    needs: changes\n    if: "+changedLaneIf("scene3d", true)+"\n",
				"  scene3d-v1-browser-renderer-proof:\n    needs: changes\n",
			),
			want: "stable Scene3D renderer proof job: missing field \"if\"",
		},
		{
			name: "stable checkout redirects to main",
			mutate: replaceStableOnce(
				"      - name: Check out repository\n        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0\n",
				"      - name: Check out repository\n        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0\n        with:\n          ref: main\n",
			),
			want: "repository checkout: unexpected field \"with\"",
		},
		{
			name: "desktop renderer proof skipped",
			mutate: insertAfter(
				"      - name: Run Scene3D desktop browser proof\n",
				"        if: false\n",
			),
			want: "stable Scene3D desktop browser proof: unexpected field \"if\"",
		},
		{
			name:   "desktop renderer proof unpinned",
			mutate: replaceStableOnce("playwright-core@1.58.2", "playwright-core"),
			want:   "stable Scene3D desktop browser proof.run",
		},
		{
			name:   "lighting test skipped",
			mutate: replaceStableOnce("node scripts/scene3d-lighting-defaults.mts --software", "true"),
			want:   "stable Scene3D desktop browser proof.run",
		},
		{
			name:   "area light test skipped",
			mutate: replaceStableOnce("node scripts/scene3d-rect-webgl.mts --software", "true"),
			want:   "stable Scene3D desktop browser proof.run",
		},
		{
			name: "stable renderer proof skipped",
			mutate: insertAfter(
				"      - name: Run Scene3D CUBICSPLINE browser renderer proof\n",
				"        if: false\n",
			),
			want: "stable Scene3D renderer proof: unexpected field \"if\"",
		},
		{
			name: "stable job environment injects shell prelude",
			mutate: insertAfter(
				"  scene3d-v1-browser-renderer-proof:\n",
				"    env:\n      BASH_ENV: /tmp/fail-open-shell-prelude\n",
			),
			want: "stable Scene3D renderer proof job: unexpected field \"env\"",
		},
		{
			name:   "stable aggregate need removed",
			mutate: removeStableAggregateContract,
			want:   "aggregate test job.needs",
		},
		{
			name: "stable aggregate need reordered",
			mutate: replace(
				"      - scene3d-v1-browser-renderer-proof\n      - scene3d-v1-adapter-proof\n",
				"      - scene3d-v1-adapter-proof\n      - scene3d-v1-browser-renderer-proof\n",
			),
			want: "aggregate test job.needs",
		},
		{
			name: "stable aggregate result omitted",
			mutate: replace(
				"          SCENE3D_V1_BROWSER_RENDERER_PROOF_RESULT: ${{ needs.scene3d-v1-browser-renderer-proof.result }}\n",
				"",
			),
			want: "aggregate dependency assertion.env: missing field \"SCENE3D_V1_BROWSER_RENDERER_PROOF_RESULT\"",
		},
		{
			name: "stable aggregate result redirected",
			mutate: replace(
				"          SCENE3D_V1_BROWSER_RENDERER_PROOF_RESULT: ${{ needs.scene3d-v1-browser-renderer-proof.result }}\n",
				"          SCENE3D_V1_BROWSER_RENDERER_PROOF_RESULT: ${{ needs.browser-tests.result }}\n",
			),
			want: "aggregate dependency assertion.env.SCENE3D_V1_BROWSER_RENDERER_PROOF_RESULT",
		},
		{
			name: "stable aggregate skipped result allowed",
			mutate: replace(
				"\n            case \"$result\" in\n              *=success) continue ;;\n",
				"\n            case \"$result\" in\n              *=success|scene3d-v1-browser-renderer-proof=skipped) continue ;;\n",
			),
			want: "aggregate dependency assertion.run",
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			assertCausalRejection(t, test.mutate(t, stable), test.want)
		})
	}
}

func TestAdapterProofComposition(t *testing.T) {
	base := string(repositoryWorkflow(t))
	assertActionlintValid(t, base)
	if err := Validate([]byte(base)); err != nil {
		t.Fatalf("Validate(adapter composition): %v", err)
	}

	tests := []struct {
		name   string
		mutate func(*testing.T, string) string
		want   string
	}{
		{
			name:   "adapter job and aggregate removed together",
			mutate: removeAdapterJobAndAggregate,
			want:   "workflow.jobs: scene3d-v1-adapter-proof job is missing",
		},
		{
			name: "adapter setup action regresses",
			mutate: replaceAdapterOnce(
				"        uses: browser-actions/setup-chrome@48ad923757ca74d66703209fe939badbdf80f2f4 # v2.2.0",
				"        uses: browser-actions/setup-chrome@c785b87e244131f27c9f19c1a33e2ead956ab7ce # v1.7.3",
			),
			want: "Scene3D adapter proof browser setup.uses",
		},
		{
			name: "adapter stable input displaced into env decoy",
			mutate: replaceAdapterOnce(
				"        with:\n          chrome-version: stable\n",
				"        with:\n          chrome-version: latest\n        env:\n          chrome-version: stable\n",
			),
			want: "Scene3D adapter proof browser setup: unexpected field \"env\"",
		},
		{
			name: "adapter job skipped",
			mutate: replace(
				"  scene3d-v1-adapter-proof:\n    needs: changes\n    if: "+changedLaneIf("scene3d", true)+"\n",
				"  scene3d-v1-adapter-proof:\n    needs: changes\n    if: false\n",
			),
			want: "Scene3D adapter proof job.if",
		},
		{
			name: "adapter job draft gate omitted",
			mutate: replace(
				"  scene3d-v1-adapter-proof:\n    needs: changes\n    if: "+changedLaneIf("scene3d", true)+"\n",
				"  scene3d-v1-adapter-proof:\n    needs: changes\n",
			),
			want: "Scene3D adapter proof job: missing field \"if\"",
		},
		{
			name: "adapter checkout redirects to main",
			mutate: replaceAdapterOnce(
				"      - name: Check out repository\n        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0\n",
				"      - name: Check out repository\n        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0\n        with:\n          ref: main\n",
			),
			want: "repository checkout: unexpected field \"with\"",
		},
		{
			name: "adapter proof skipped",
			mutate: insertAfter(
				"      - name: Run Scene3D adapter hydrate browser proof\n",
				"        if: false\n",
			),
			want: "Scene3D adapter proof: unexpected field \"if\"",
		},
		{
			name: "adapter expected browser version omitted",
			mutate: replaceAdapterOnce(
				"          GOSX_EXPECTED_CHROME_VERSION: ${{ steps.chrome.outputs.chrome-version }}\n",
				"",
			),
			want: "Scene3D adapter proof.env: missing field \"GOSX_EXPECTED_CHROME_VERSION\"",
		},
		{
			name: "adapter upload condition suppressed",
			mutate: replaceAdapterOnce(
				"        if: ${{ failure() }}",
				"        if: ${{ failure() && false }}",
			),
			want: "Scene3D adapter diagnostic upload.if",
		},
		{
			name: "adapter cleanup condition weakened",
			mutate: replaceAdapterOnce(
				"        if: ${{ always() }}",
				"        if: ${{ success() }}",
			),
			want: "Scene3D adapter artifact cleanup.if",
		},
		{
			name: "adapter extra shell step",
			mutate: replaceAdapterOnce(
				"      - name: Clean Scene3D adapter proof artifacts\n",
				"      - name: Unreviewed adapter prelude\n        run: echo bypass\n\n      - name: Clean Scene3D adapter proof artifacts\n",
			),
			want: "Scene3D adapter proof job.steps: got 8 steps, want exact governed roster of 7",
		},
		{
			name:   "adapter aggregate need removed",
			mutate: removeAdapterAggregateContract,
			want:   "aggregate test job.needs",
		},
		{
			name: "adapter aggregate result redirected",
			mutate: replace(
				"          SCENE3D_V1_ADAPTER_PROOF_RESULT: ${{ needs.scene3d-v1-adapter-proof.result }}\n",
				"          SCENE3D_V1_ADAPTER_PROOF_RESULT: ${{ needs.browser-tests.result }}\n",
			),
			want: "aggregate dependency assertion.env.SCENE3D_V1_ADAPTER_PROOF_RESULT",
		},
		{
			name: "adapter skipped result allowed",
			mutate: replace(
				"\n            case \"$result\" in\n              *=success) continue ;;\n",
				"\n            case \"$result\" in\n              *=success|scene3d-v1-adapter-proof=skipped) continue ;;\n",
			),
			want: "aggregate dependency assertion.run",
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			assertCausalRejection(t, test.mutate(t, base), test.want)
		})
	}
}

func TestAggregateRunFailsClosed(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("aggregate shell contract runs on the governed ubuntu-latest job")
	}
	for _, hasStableJob := range []bool{false, true} {
		needs := aggregateNeeds(hasStableJob)
		name := "base"
		if hasStableJob {
			name = "stable-composition"
		}
		t.Run(name+"/success", func(t *testing.T) {
			output, err := runAggregate(t, needs, false, "", "")
			if err != nil {
				t.Fatalf("aggregate success: %v\n%s", err, output)
			}
		})
		for _, need := range needs {
			for _, result := range []string{"failure", "cancelled", "skipped", ""} {
				need, result := need, result
				t.Run(name+"/"+need+"/"+result, func(t *testing.T) {
					output, err := runAggregate(t, needs, false, need, result)
					if err == nil {
						t.Fatalf("aggregate unexpectedly accepted %s=%q\n%s", need, result, output)
					}
					if want := "required test job did not succeed: " + need + "=" + result; !strings.Contains(output, want) {
						t.Fatalf("aggregate output %q does not contain %q", output, want)
					}
				})
			}
		}
		t.Run(name+"/draft/all-passed", func(t *testing.T) {
			output, err := runAggregate(t, needs, true, "", "")
			if err == nil {
				t.Fatalf("aggregate accepted a draft run\n%s", output)
			}
			if want := "::error title=Draft pull request::"; !strings.Contains(output, want) {
				t.Fatalf("aggregate output %q does not contain %q", output, want)
			}
		})
	}
}

func runAggregate(t *testing.T, needs []string, draft bool, changedNeed, changedResult string) (string, error) {
	// Push to main with the opt-in water runner enabled: the one context
	// where a water-webgpu-certification skip must fail closed.
	return runAggregateWithEnv(t, needs, draft, changedNeed, changedResult,
		[]string{"WATER_WEBGPU_RUNNER_ENABLED=true", "REF=refs/heads/main"})
}

func runAggregateWithEnv(t *testing.T, needs []string, draft bool, changedNeed, changedResult string, extraEnv []string) (string, error) {
	t.Helper()
	command := exec.Command("sh", "-c", aggregateRun(needs))
	command.Env = append([]string{}, os.Environ()...)
	command.Env = append(command.Env, fmt.Sprintf("%s=%t", draftEnvName, draft), "EVENT_NAME=push")
	command.Env = append(command.Env, extraEnv...)
	for _, need := range needs {
		result := "success"
		if need == changedNeed {
			result = changedResult
		}
		command.Env = append(command.Env, aggregateResultEnv(need)+"="+result)
	}
	output, err := command.CombinedOutput()
	return string(output), err
}

func TestAggregateDomainSkips(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("aggregate shell contract runs on the governed ubuntu-latest job")
	}
	needs := aggregateNeeds(true)
	cases := []struct {
		job     string
		domains []string
	}{
		{"go-desktop-fuzz", []string{"DESKTOP", "FUZZ"}}, {"desktop-macos", []string{"DESKTOP"}},
		{"js-tests", []string{"JS_CLIENT"}}, {"js-tests-b", []string{"JS_CLIENT"}},
		{"js-tests-scene3d", []string{"SCENE3D"}}, {"js-tests-scene3d-b", []string{"SCENE3D"}},
		{"js-tests-scene3d-c", []string{"SCENE3D"}},
		{"scene3d-v1-browser-renderer-proof", []string{"SCENE3D"}}, {"scene3d-v1-adapter-proof", []string{"SCENE3D"}},
		{"wasm-tests", []string{"WASM"}}, {"wire-gates", []string{"JS_CLIENT", "WASM", "BROWSER"}},
		{"go-nested-modules", []string{"NESTED_MODS"}},
		{"browser-tests", []string{"BROWSER_E2E"}}, {"browser-tests-b", []string{"BROWSER_E2E"}},
		{"browser-tests-c", []string{"BROWSER_E2E"}}, {"browser-tests-d", []string{"BROWSER_E2E"}},
		{"browser-tests-e", []string{"BROWSER_E2E"}},
	}
	for _, tc := range cases {
		t.Run(tc.job, func(t *testing.T) {
			disabled := []string{"EVENT_NAME=pull_request", "DESKTOP=false", "FUZZ=false", "JS_CLIENT=false", "SCENE3D=false", "WASM=false", "BROWSER=false", "BROWSER_E2E=false", "NESTED_MODS=false"}
			if output, err := runAggregateWithEnv(t, needs, false, tc.job, "skipped", disabled); err != nil {
				t.Fatalf("disabled domain skip rejected: %v\n%s", err, output)
			}
			for _, domain := range tc.domains {
				for _, value := range []string{"true", ""} {
					env := append(append([]string{}, disabled...), domain+"="+value)
					if output, err := runAggregateWithEnv(t, needs, false, tc.job, "skipped", env); err == nil {
						t.Fatalf("skip accepted with %s=%q: %s", domain, value, output)
					}
				}
			}
			if output, err := runAggregateWithEnv(t, needs, false, tc.job, "skipped", append(disabled, "EVENT_NAME=push")); err == nil {
				t.Fatalf("push skip accepted: %s", output)
			}
		})
	}
	if output, err := runAggregateWithEnv(t, needs, false, "go-tests", "skipped", []string{"EVENT_NAME=pull_request"}); err == nil {
		t.Fatalf("unconditional job skip accepted: %s", output)
	}
}

func TestAggregateAcceptsMainOnlyJobSkipOnPullRequest(t *testing.T) {
	needs := aggregateNeeds(true)
	const job = "go-runtime-without-bundles"
	if output, err := runAggregateWithEnv(t, needs, false, job, "skipped", []string{"EVENT_NAME=pull_request"}); err != nil {
		t.Fatalf("pull request skip rejected: %v\n%s", err, output)
	}
	if output, err := runAggregateWithEnv(t, needs, false, job, "skipped", []string{"EVENT_NAME=push"}); err == nil {
		t.Fatalf("push skip accepted: %s", output)
	}
}

// The water certification job only runs on main/master when its self-hosted
// runner is configured. The aggregate accepts its skip in every other
// context, and fails closed where it was expected to run.
func TestAggregateWaterCertificationSkips(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("aggregate shell contract runs on the governed ubuntu-latest job")
	}
	needs := aggregateNeeds(true)
	cases := []struct {
		name    string
		env     []string
		wantErr bool
	}{
		{"pull request with runner enabled", []string{"EVENT_NAME=pull_request", "WATER_WEBGPU_RUNNER_ENABLED=true", "REF=refs/heads/main"}, false},
		{"push with runner disabled", []string{"WATER_WEBGPU_RUNNER_ENABLED=false", "REF=refs/heads/main"}, false},
		{"push to a feature ref with runner enabled", []string{"WATER_WEBGPU_RUNNER_ENABLED=true", "REF=refs/heads/topic"}, false},
		{"push to main with runner enabled", []string{"WATER_WEBGPU_RUNNER_ENABLED=true", "REF=refs/heads/main"}, true},
		{"push to master with runner enabled", []string{"WATER_WEBGPU_RUNNER_ENABLED=true", "REF=refs/heads/master"}, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			output, err := runAggregateWithEnv(t, needs, false, "water-webgpu-certification", "skipped", tc.env)
			if tc.wantErr && err == nil {
				t.Fatalf("skip accepted where water certification was expected\n%s", output)
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("skip rejected: %v\n%s", err, output)
			}
		})
	}
	// A failure is never a skip, even where a skip would be accepted.
	if output, err := runAggregateWithEnv(t, needs, false, "water-webgpu-certification", "failure",
		[]string{"EVENT_NAME=pull_request", "WATER_WEBGPU_RUNNER_ENABLED=false", "REF=refs/heads/topic"}); err == nil {
		t.Fatalf("failure accepted\n%s", output)
	}
}

func repositoryWorkflow(t *testing.T) []byte {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	path := filepath.Join(filepath.Dir(file), "..", "..", ".github", "workflows", "ci.yml")
	source, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return source
}

func assertCausalRejection(t *testing.T, mutated, want string) {
	t.Helper()
	if _, err := decode([]byte(mutated)); err != nil {
		t.Fatalf("mutation is not valid YAML: %v", err)
	}
	assertActionlintValid(t, mutated)
	err := Validate([]byte(mutated))
	if err == nil {
		t.Fatal("mutation unexpectedly passed structural validation")
	}
	if !strings.Contains(err.Error(), want) {
		t.Fatalf("rejection %q does not contain causal diagnostic %q", err, want)
	}
}

func assertActionlintValid(t *testing.T, workflow string) {
	t.Helper()
	actionlint, err := exec.LookPath("actionlint")
	if err != nil {
		return
	}
	// Stdin workflows have no file path from which actionlint can discover
	// the repository config (including hosted labels newer than local tools).
	_, file, _, _ := runtime.Caller(0)
	config := filepath.Join(filepath.Dir(file), "..", "..", ".github", "actionlint.yaml")
	command := exec.Command(actionlint, "-config-file", config, "-")
	command.Stdin = strings.NewReader(workflow)
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("mutation must remain actionlint-valid: %v\n%s", err, output)
	}
}

func replace(old, replacement string) func(*testing.T, string) string {
	return func(t *testing.T, source string) string {
		t.Helper()
		return replaceOnce(t, source, old, replacement)
	}
}

func insertAfter(anchor, insertion string) func(*testing.T, string) string {
	return replace(anchor, anchor+insertion)
}

func replaceBrowserOnce(old, replacement string) func(*testing.T, string) string {
	return func(t *testing.T, source string) string {
		t.Helper()
		browserStart := strings.Index(source, "  browser-tests:\n")
		if browserStart < 0 {
			t.Fatal("browser-tests job is missing")
		}
		relativeEnd := strings.Index(source[browserStart:], "\n  # test:")
		if relativeEnd < 0 {
			t.Fatal("browser-tests job end is missing")
		}
		browserEnd := browserStart + relativeEnd
		return source[:browserStart] + replaceOnce(t, source[browserStart:browserEnd], old, replacement) + source[browserEnd:]
	}
}

func insertAfterBrowser(anchor, insertion string) func(*testing.T, string) string {
	return replaceBrowserOnce(anchor, anchor+insertion)
}

func replaceStableOnce(old, replacement string) func(*testing.T, string) string {
	return func(t *testing.T, source string) string {
		t.Helper()
		stableStart := strings.Index(source, "  scene3d-v1-browser-renderer-proof:\n")
		if stableStart < 0 {
			t.Fatal("stable Scene3D renderer proof job is missing")
		}
		stableEnd := len(source)
		if relativeEnd := strings.Index(source[stableStart:], "\n  # scene3d-v1-adapter-proof:"); relativeEnd >= 0 {
			stableEnd = stableStart + relativeEnd
		}
		return source[:stableStart] + replaceOnce(t, source[stableStart:stableEnd], old, replacement) + source[stableEnd:]
	}
}

func replaceAdapterOnce(old, replacement string) func(*testing.T, string) string {
	return func(t *testing.T, source string) string {
		t.Helper()
		adapterStart := strings.Index(source, "  scene3d-v1-adapter-proof:\n")
		if adapterStart < 0 {
			t.Fatal("Scene3D adapter proof job is missing")
		}
		adapterEnd := len(source)
		if relativeEnd := strings.Index(source[adapterStart:], "\n  # browser-tests:"); relativeEnd >= 0 {
			adapterEnd = adapterStart + relativeEnd
		}
		return source[:adapterStart] + replaceOnce(t, source[adapterStart:adapterEnd], old, replacement) + source[adapterEnd:]
	}
}

func replaceOnce(t *testing.T, source, old, replacement string) string {
	t.Helper()
	if got := strings.Count(source, old); got != 1 {
		t.Fatalf("mutation anchor occurs %d times, want 1: %q", got, old)
	}
	return strings.Replace(source, old, replacement, 1)
}

func shadowLatestSetup(t *testing.T, source string) string {
	t.Helper()
	shadow := "  shadow-browser:\n" +
		"    runs-on: ubuntu-latest\n" +
		"    steps:\n" +
		"      - name: Set up Chrome\n" +
		"        id: chrome\n" +
		"        uses: browser-actions/setup-chrome@c785b87e244131f27c9f19c1a33e2ead956ab7ce # v1.7.3\n\n"
	source = replaceOnce(t, source, "  browser-tests:\n", shadow+"  browser-tests:\n")
	return replaceBrowserOnce(
		"        uses: browser-actions/setup-chrome@c785b87e244131f27c9f19c1a33e2ead956ab7ce # v1.7.3",
		"        uses: browser-actions/setup-chrome@v10",
	)(t, source)
}

func displaceArtifactReceipt(t *testing.T, source string) string {
	t.Helper()
	source = replaceOnce(t, source,
		"            build/perf-server.log\n            build/perf-browser-identity.txt\n",
		"            build/perf-server.log\n",
	)
	return replaceOnce(t, source,
		"          retention-days: 7\n\n  # test:",
		"          retention-days: 7\n        env:\n          DECOY: |\n            build/perf-browser-identity.txt\n\n  # test:",
	)
}

func displaceArtifactRetention(t *testing.T, source string) string {
	t.Helper()
	return replaceOnce(t, source,
		"          retention-days: 7\n\n  # test:",
		"          retention-days: 70\n        env:\n          retention-days: 7\n\n  # test:",
	)
}

func removeBrowserAggregateContract(t *testing.T, source string) string {
	t.Helper()
	return removeAggregateSlot("browser-tests", "BROWSER_TESTS_RESULT")(t, source)
}

func insertAggregateBypassStep(t *testing.T, source string) string {
	t.Helper()
	anchor := "          echo \"All required test jobs passed.\"\n"
	return replaceOnce(t, source, anchor, anchor+"\n      - name: Mask aggregate result\n        run: echo masked\n")
}

func removeStableAggregateContract(t *testing.T, source string) string {
	t.Helper()
	return removeAggregateSlot(stableJobName, "SCENE3D_V1_BROWSER_RENDERER_PROOF_RESULT")(t, source)
}

func removeAdapterAggregateContract(t *testing.T, source string) string {
	t.Helper()
	return removeAggregateSlot(adapterJobName, "SCENE3D_V1_ADAPTER_PROOF_RESULT")(t, source)
}

func removeAdapterJobAndAggregate(t *testing.T, source string) string {
	t.Helper()
	source = removeAdapterAggregateContract(t, source)
	start := strings.Index(source, "  # scene3d-v1-adapter-proof:")
	end := strings.Index(source, "\n  # browser-tests:")
	if start < 0 || end < 0 || end <= start {
		t.Fatal("Scene3D adapter proof job block is missing")
	}
	return source[:start] + source[end:]
}

func ensureStableProof(t *testing.T, source string) string {
	t.Helper()
	if strings.Contains(source, "  scene3d-v1-browser-renderer-proof:\n") {
		return source
	}
	source = replaceOnce(t, source,
		"      - browser-tests\n",
		"      - scene3d-v1-browser-renderer-proof\n      - browser-tests\n",
	)
	source = replaceOnce(t, source,
		"          WASM_TESTS_RESULT: ${{ needs.wasm-tests.result }}\n          BROWSER_TESTS_RESULT: ${{ needs.browser-tests.result }}\n",
		"          WASM_TESTS_RESULT: ${{ needs.wasm-tests.result }}\n          SCENE3D_V1_BROWSER_RENDERER_PROOF_RESULT: ${{ needs.scene3d-v1-browser-renderer-proof.result }}\n          BROWSER_TESTS_RESULT: ${{ needs.browser-tests.result }}\n",
	)
	source = replaceOnce(t, source,
		"            \"wasm-tests=$WASM_TESTS_RESULT\" \\\n            \"browser-tests=$BROWSER_TESTS_RESULT\"\n",
		"            \"wasm-tests=$WASM_TESTS_RESULT\" \\\n            \"scene3d-v1-browser-renderer-proof=$SCENE3D_V1_BROWSER_RENDERER_PROOF_RESULT\" \\\n            \"browser-tests=$BROWSER_TESTS_RESULT\"\n",
	)
	source = replaceOnce(t, source,
		"wasm-tests, and browser-tests all passed\"\n",
		"wasm-tests, scene3d-v1-browser-renderer-proof, and browser-tests all passed\"\n",
	)
	return source + `

  scene3d-v1-browser-renderer-proof:
    runs-on: ubuntu-latest
    timeout-minutes: 10

    steps:
      - name: Check out repository
        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0

      - name: Set up stable Chrome for Testing
        id: chrome
        uses: browser-actions/setup-chrome@48ad923757ca74d66703209fe939badbdf80f2f4 # v2.2.0
        with:
          chrome-version: stable

      - name: Set up Node.js
        uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0
        with:
          node-version: '22.23.4'

      - name: Run Scene3D CUBICSPLINE browser renderer proof
        env:
          GOSX_CHROME_BIN: ${{ steps.chrome.outputs.chrome-path }}
          GOSX_EXPECTED_CHROME_VERSION: ${{ steps.chrome.outputs.chrome-version }}
          GOSX_SCENE3D_CUBIC_WEBGPU_TARGET: private-texture
        run: |
          set -eu
          if [ -z "${RUNNER_TEMP:-}" ] || [ "$RUNNER_TEMP" = "/" ]; then
            echo "unsafe RUNNER_TEMP" >&2
            exit 2
          fi
          artifact_dir="${RUNNER_TEMP}/gosx-cubic-proof"
          rm -rf -- "$artifact_dir"
          mkdir -p "$artifact_dir"
          proof_status=0
          trap 'if [ "$proof_status" -eq 0 ]; then rm -rf -- "$artifact_dir"; fi' EXIT
          set +e
          node client/js/testdata/scene3d-cubic-spline-browser-matrix.cts "$GITHUB_WORKSPACE" "$artifact_dir"
          proof_status=$?
          set -e
          if [ "$proof_status" -ne 0 ] && [ -f "$artifact_dir/matrix-report.json" ]; then
            cat "$artifact_dir/matrix-report.json"
          fi
          exit "$proof_status"

      - name: Run Scene3D desktop browser proof
        env:
          GOSX_CHROME_BIN: ${{ steps.chrome.outputs.chrome-path }}
          GOSX_EXPECTED_CHROME_VERSION: ${{ steps.chrome.outputs.chrome-version }}
        run: |
          set -eu
          if [ -z "${RUNNER_TEMP:-}" ] || [ "$RUNNER_TEMP" = "/" ]; then
            echo "unsafe RUNNER_TEMP" >&2
            exit 2
          fi
          tools="$(mktemp -d "$RUNNER_TEMP/gosx-scene-tools.XXXXXX")"
          trap 'rm -rf -- "$tools"' EXIT
          npm install --prefix "$tools" --ignore-scripts --no-audit --no-fund --no-save playwright-core@1.58.2
          npm ci --prefix client/runtime --ignore-scripts --no-audit --no-fund
          export SCENE3D_TOOLS_DIR="$tools"
          node client/js/testdata/scene3d-desktop-browser.cts "$GITHUB_WORKSPACE" "$RUNNER_TEMP/gosx-cubic-proof/desktop"
          node scripts/scene3d-lighting-defaults.mts --software
          node scripts/scene3d-rect-webgl.mts --software

      - name: Upload Scene3D proof diagnostics
        if: ${{ failure() }}
        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2
        with:
          name: scene3d-v1-cubic-proof-${{ github.run_id }}-${{ github.run_attempt }}
          path: ${{ runner.temp }}/gosx-cubic-proof
          if-no-files-found: ignore
          retention-days: 7

      - name: Clean Scene3D proof artifacts
        if: ${{ always() }}
        run: |
          set -eu
          if [ -z "${RUNNER_TEMP:-}" ] || [ "$RUNNER_TEMP" = "/" ]; then
            echo "unsafe RUNNER_TEMP" >&2
            exit 2
          fi
          rm -rf -- "${RUNNER_TEMP}/gosx-cubic-proof"
`
}

// TestShardLaneMutationsFailClosed proves each pin on the sharded lanes. A
// shard that loses its draft gate, its timeout, its shard number, or its slot
// in the aggregate would drop tests from CI without a failing check.
func TestShardLaneMutationsFailClosed(t *testing.T) {
	const draftGate = "    if: ${{ github.event_name != 'pull_request' || !github.event.pull_request.draft }}\n"
	tests := []struct {
		name   string
		mutate func(*testing.T, string) string
		want   string
	}{
		{
			name:   "browser-tests-b draft gate removed",
			mutate: replaceJobOnce("browser-tests-b", "    if: "+changedLaneIf("browser_e2e", true)+"\n", ""),
			want:   "browser-tests-b job: missing field \"if\"",
		},
		{
			name:   "browser-tests-c uses the wrong domain",
			mutate: replaceJobOnce("browser-tests-c", changedLaneIf("browser_e2e", true), changedLaneIf("browser", true)),
			want:   "browser-tests-c job.if",
		},
		{
			name:   "browser-tests-b timeout raised",
			mutate: replaceJobOnce("browser-tests-b", "timeout-minutes: 45", "timeout-minutes: 300"),
			want:   "browser-tests-b job.timeout-minutes",
		},
		{
			name:   "browser-tests-c timeout shortened",
			mutate: replaceJobOnce("browser-tests-c", "timeout-minutes: 45", "timeout-minutes: 4"),
			want:   "browser-tests-c job.timeout-minutes",
		},
		{
			name:   "browser-tests-b repeats shard 0",
			mutate: replaceJobOnce("browser-tests-b", "E2E_SHARD=1", "E2E_SHARD=0"),
			want:   "browser docs E2E gate.run",
		},
		{
			name:   "browser-tests-c runs the whole suite",
			mutate: replaceJobOnce("browser-tests-c", "make test-e2e E2E_SHARD=2", "make test-e2e"),
			want:   "browser docs E2E gate.run",
		},
		{
			name:   "browser-tests moves to shard 1",
			mutate: replaceJobOnce("browser-tests", "E2E_SHARD=0", "E2E_SHARD=1"),
			want:   "browser docs E2E gate.run",
		},
		{
			name:   "browser-tests-b drops the TinyGo step",
			mutate: replaceJobOnce("browser-tests-b", "      - name: Install TinyGo\n        env:\n          TINYGO_VERSION: 0.41.1\n        run: scripts/install-ci-tinygo.sh\n\n", ""),
			want:   "browser-tests-b job.steps: got 5 steps",
		},
		{
			name:   "browser-tests-c extra step",
			mutate: replaceJobOnce("browser-tests-c", "        run: make test-e2e E2E_SHARD=2", "        run: make test-e2e E2E_SHARD=2\n\n      - name: Extra\n        run: echo extra"),
			want:   "browser-tests-c job.steps: got 7 steps",
		},
		{
			name:   "browser-tests-b binds the browser path to the wrong output",
			mutate: replaceJobOnce("browser-tests-b", "          GOSX_E2E_CHROME: ${{ steps.chrome.outputs.chrome-path }}", "          GOSX_E2E_CHROME: ${{ steps.chrome.outputs.chrome-version }}"),
			want:   "browser docs E2E gate.env.GOSX_E2E_CHROME",
		},
		{
			name:   "browser-tests-c continue on error",
			mutate: replaceJobOnce("browser-tests-c", "      - name: Browser docs E2E gate\n", "      - name: Browser docs E2E gate\n        continue-on-error: true\n"),
			want:   "browser docs E2E gate: unexpected field \"continue-on-error\"",
		},
		{
			name:   "browser-tests-b job removed",
			mutate: removeJobAndSlot("browser-tests-b", "BROWSER_TESTS_B_RESULT"),
			want:   "browser-tests-b job is missing",
		},
		{
			name:   "browser-tests-c job removed",
			mutate: removeJobAndSlot("browser-tests-c", "BROWSER_TESTS_C_RESULT"),
			want:   "browser-tests-c job is missing",
		},
		{
			name:   "browser-tests-d repeats shard 2",
			mutate: replaceJobOnce("browser-tests-d", "E2E_SHARD=3", "E2E_SHARD=2"),
			want:   "browser docs E2E gate.run",
		},
		{
			name:   "browser-tests-d job removed",
			mutate: removeJobAndSlot("browser-tests-d", "BROWSER_TESTS_D_RESULT"),
			want:   "browser-tests-d job is missing",
		},
		{
			name:   "browser-tests-e repeats shard 3",
			mutate: replaceJobOnce("browser-tests-e", "E2E_SHARD=4", "E2E_SHARD=3"),
			want:   "browser docs E2E gate.run",
		},
		{
			name:   "browser-tests-e job removed",
			mutate: removeJobAndSlot("browser-tests-e", "BROWSER_TESTS_E_RESULT"),
			want:   "browser-tests-e job is missing",
		},
		{
			name:   "js-tests-b repeats the runtime group",
			mutate: replaceJobOnce("js-tests-b", "NODE_TEST_GROUP=other", "NODE_TEST_GROUP=runtime"),
			want:   "js-tests-b job shard step.run",
		},
		{
			name:   "js-tests runs the whole Node suite",
			mutate: replaceJobOnce("js-tests", "make test-js NODE_TEST_GROUP=runtime", "make test-js"),
			want:   "js-tests job shard step.run",
		},
		{
			name:   "js-tests-b shard step ignores failure",
			mutate: replaceJobOnce("js-tests-b", "make test-js-node NODE_TEST_GROUP=other", "make test-js-node NODE_TEST_GROUP=other || true"),
			want:   "js-tests-b job shard step.run",
		},
		{
			name:   "js-tests-b skips draft pull requests",
			mutate: replaceJobOnce("js-tests-b", changedLaneIf("js_client", false), changedLaneIf("js_client", true)),
			want:   "js-tests-b job.if",
		},
		{
			name:   "js-tests-b timeout raised",
			mutate: replaceJobOnce("js-tests-b", "timeout-minutes: 10", "timeout-minutes: 30"),
			want:   "js-tests-b job.timeout-minutes",
		},
		{
			name:   "js-tests-b job removed",
			mutate: removeJobAndSlot("js-tests-b", "JS_TESTS_B_RESULT"),
			want:   "js-tests-b job is missing",
		},
		{
			name:   "aggregate drops js-tests-b",
			mutate: removeAggregateSlot("js-tests-b", "JS_TESTS_B_RESULT"),
			want:   "aggregate test job.needs",
		},
		{
			name:   "js-tests-scene3d repeats the runtime group",
			mutate: replaceJobOnce("js-tests-scene3d", "NODE_TEST_GROUP=scene3d", "NODE_TEST_GROUP=runtime"),
			want:   "js-tests-scene3d job shard step.run",
		},
		{
			name:   "js-tests-scene3d shard step ignores failure",
			mutate: replaceJobOnce("js-tests-scene3d", "make test-js-node NODE_TEST_GROUP=scene3d", "make test-js-node NODE_TEST_GROUP=scene3d || true"),
			want:   "js-tests-scene3d job shard step.run",
		},
		{
			name:   "js-tests-scene3d skips draft pull requests",
			mutate: replaceJobOnce("js-tests-scene3d", changedLaneIf("scene3d", false), changedLaneIf("scene3d", true)),
			want:   "js-tests-scene3d job.if",
		},
		{
			name:   "js-tests-scene3d timeout raised",
			mutate: replaceJobOnce("js-tests-scene3d", "timeout-minutes: 10", "timeout-minutes: 30"),
			want:   "js-tests-scene3d job.timeout-minutes",
		},
		{
			name:   "js-tests-scene3d job removed",
			mutate: removeJobAndSlot("js-tests-scene3d", "JS_TESTS_SCENE3D_RESULT"),
			want:   "js-tests-scene3d job is missing",
		},
		{
			name:   "aggregate drops js-tests-scene3d",
			mutate: removeAggregateSlot("js-tests-scene3d", "JS_TESTS_SCENE3D_RESULT"),
			want:   "aggregate test job.needs",
		},
		{
			name:   "js-tests-scene3d-b repeats the runtime group",
			mutate: replaceJobOnce("js-tests-scene3d-b", "NODE_TEST_GROUP=scene3d-b", "NODE_TEST_GROUP=runtime"),
			want:   "js-tests-scene3d-b job shard step.run",
		},
		{
			name:   "js-tests-scene3d-b shard step ignores failure",
			mutate: replaceJobOnce("js-tests-scene3d-b", "make test-js-node NODE_TEST_GROUP=scene3d-b", "make test-js-node NODE_TEST_GROUP=scene3d-b || true"),
			want:   "js-tests-scene3d-b job shard step.run",
		},
		{
			name:   "js-tests-scene3d-b skips draft pull requests",
			mutate: replaceJobOnce("js-tests-scene3d-b", changedLaneIf("scene3d", false), changedLaneIf("scene3d", true)),
			want:   "js-tests-scene3d-b job.if",
		},
		{
			name:   "js-tests-scene3d-b timeout raised",
			mutate: replaceJobOnce("js-tests-scene3d-b", "timeout-minutes: 10", "timeout-minutes: 30"),
			want:   "js-tests-scene3d-b job.timeout-minutes",
		},
		{
			name:   "js-tests-scene3d-b job removed",
			mutate: removeJobAndSlot("js-tests-scene3d-b", "JS_TESTS_SCENE3D_B_RESULT"),
			want:   "js-tests-scene3d-b job is missing",
		},
		{
			name:   "aggregate drops js-tests-scene3d-b",
			mutate: removeAggregateSlot("js-tests-scene3d-b", "JS_TESTS_SCENE3D_B_RESULT"),
			want:   "aggregate test job.needs",
		},
		{
			name:   "js-tests-scene3d-c repeats the second scene3d group",
			mutate: replaceJobOnce("js-tests-scene3d-c", "NODE_TEST_GROUP=scene3d-c", "NODE_TEST_GROUP=scene3d-b"),
			want:   "js-tests-scene3d-c job shard step.run",
		},
		{
			name:   "js-tests-scene3d-c job removed",
			mutate: removeJobAndSlot("js-tests-scene3d-c", "JS_TESTS_SCENE3D_C_RESULT"),
			want:   "js-tests-scene3d-c job is missing",
		},
		{
			name:   "aggregate drops js-tests-scene3d-c",
			mutate: removeAggregateSlot("js-tests-scene3d-c", "JS_TESTS_SCENE3D_C_RESULT"),
			want:   "aggregate test job.needs",
		},
		{
			name:   "js-tests-scene3d-b repeats the first scene3d group",
			mutate: replaceJobOnce("js-tests-scene3d-b", "NODE_TEST_GROUP=scene3d-b", "NODE_TEST_GROUP=scene3d"),
			want:   "js-tests-scene3d-b job shard step.run",
		},
		{
			name:   "js-tests-scene3d runs the second scene3d group",
			mutate: replaceJobOnce("js-tests-scene3d", "NODE_TEST_GROUP=scene3d", "NODE_TEST_GROUP=scene3d-b"),
			want:   "js-tests-scene3d job shard step.run",
		},
		{
			name:   "go-cli-tests-c draft gate removed",
			mutate: replaceJobOnce("go-cli-tests-c", draftGate, ""),
			want:   "go-cli-tests-c job: missing field \"if\"",
		},
		{
			name:   "go-cli-tests-b draft gate weakened",
			mutate: replaceJobOnce("go-cli-tests-b", "!github.event.pull_request.draft }}", "github.event.pull_request.draft }}"),
			want:   "go-cli-tests-b job.if",
		},
		{
			name:   "go-cli-tests-c repeats shard 1",
			mutate: replaceJobOnce("go-cli-tests-c", "CLI_SHARD=2", "CLI_SHARD=1"),
			want:   "go-cli-tests-c job shard step.run",
		},
		{
			name:   "go-cli-tests runs the whole package",
			mutate: replaceJobOnce("go-cli-tests", "make test-cli CLI_SHARD=0", "make test-cli"),
			want:   "go-cli-tests job shard step.run",
		},
		{
			name:   "go-cli-tests-c shard step ignores failure",
			mutate: replaceJobOnce("go-cli-tests-c", "make test-cli CLI_SHARD=2", "make test-cli CLI_SHARD=2 || true"),
			want:   "go-cli-tests-c job shard step.run",
		},
		{
			name:   "go-cli-tests-c job removed",
			mutate: removeJobAndSlot("go-cli-tests-c", "GO_CLI_TESTS_C_RESULT"),
			want:   "go-cli-tests-c job is missing",
		},
		{
			name:   "aggregate drops browser-tests-b",
			mutate: removeAggregateSlot("browser-tests-b", "BROWSER_TESTS_B_RESULT"),
			want:   "aggregate test job.needs",
		},
		{
			name:   "aggregate drops browser-tests-c",
			mutate: removeAggregateSlot("browser-tests-c", "BROWSER_TESTS_C_RESULT"),
			want:   "aggregate test job.needs",
		},
		{
			name:   "aggregate drops browser-tests-d",
			mutate: removeAggregateSlot("browser-tests-d", "BROWSER_TESTS_D_RESULT"),
			want:   "aggregate test job.needs",
		},
		{
			name:   "aggregate drops browser-tests-e",
			mutate: removeAggregateSlot("browser-tests-e", "BROWSER_TESTS_E_RESULT"),
			want:   "aggregate test job.needs",
		},
		{
			name:   "aggregate drops go-cli-tests-c",
			mutate: removeAggregateSlot("go-cli-tests-c", "GO_CLI_TESTS_C_RESULT"),
			want:   "aggregate test job.needs",
		},
		{
			name:   "aggregate drops water-webgpu-certification",
			mutate: removeAggregateSlot("water-webgpu-certification", "WATER_WEBGPU_CERTIFICATION_RESULT"),
			want:   "aggregate test job.needs",
		},
		{
			name: "aggregate needs reordered",
			mutate: replace(
				"      - browser-tests-b\n      - browser-tests-c\n",
				"      - browser-tests-c\n      - browser-tests-b\n",
			),
			want: "aggregate test job.needs",
		},
		{
			name: "aggregate env binds the wrong result",
			mutate: replace(
				"BROWSER_TESTS_C_RESULT: ${{ needs.browser-tests-c.result }}",
				"BROWSER_TESTS_C_RESULT: ${{ needs.browser-tests-b.result }}",
			),
			want: "aggregate dependency assertion.env.BROWSER_TESTS_C_RESULT",
		},
		{
			name: "aggregate run skips browser-tests-c",
			mutate: replace(
				"            \"browser-tests-c=$BROWSER_TESTS_C_RESULT\" \\\n",
				"",
			),
			want: "aggregate dependency assertion.run",
		},
		{
			name: "aggregate run skips go-cli-tests-c",
			mutate: replace(
				"            \"go-cli-tests-c=$GO_CLI_TESTS_C_RESULT\" \\\n",
				"",
			),
			want: "aggregate dependency assertion.run",
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			assertCausalRejection(t, test.mutate(t, string(repositoryWorkflow(t))), test.want)
		})
	}
}

// removeAggregateSlot drops a job's need, env binding and run entry from the
// aggregate together, the way a careless edit would when deleting a lane.
func removeAggregateSlot(job, envName string) func(*testing.T, string) string {
	return func(t *testing.T, source string) string {
		t.Helper()
		source = replaceOnce(t, source, "      - "+job+"\n", "")
		source = replaceOnce(t, source, "          "+envName+": ${{ needs."+job+".result }}\n", "")
		start := strings.Index(source, "\"required test job did not succeed")
		if start < 0 {
			t.Fatal("aggregate failure message is missing")
		}
		line := "\"" + job + "=$" + envName + "\""
		if got := strings.Count(source, line); got != 1 {
			t.Fatalf("aggregate run entry %s occurs %d times, want 1", line, got)
		}
		for _, indent := range []string{"              ", "            "} {
			source = strings.Replace(source, indent+line+" \\\n", "", -1)
			source = strings.Replace(source, " \\\n"+indent+line+"\n", "\n", -1)
		}
		return source
	}
}

// jobWindow returns the byte range of a top-level job: from its key to the
// blank line that precedes the next job or comment.
func jobWindow(t *testing.T, source, job string) (int, int) {
	t.Helper()
	start := strings.Index(source, "\n  "+job+":\n")
	if start < 0 {
		t.Fatalf("job %s is missing", job)
	}
	start++
	end := len(source)
	if loc := regexp.MustCompile(`\n\n  \S`).FindStringIndex(source[start:]); loc != nil {
		end = start + loc[0]
	}
	return start, end
}

func replaceJobOnce(job, old, replacement string) func(*testing.T, string) string {
	return func(t *testing.T, source string) string {
		t.Helper()
		start, end := jobWindow(t, source, job)
		return source[:start] + replaceOnce(t, source[start:end], old, replacement) + source[end:]
	}
}

func removeJob(job string) func(*testing.T, string) string {
	return func(t *testing.T, source string) string {
		t.Helper()
		start, end := jobWindow(t, source, job)
		return source[:start] + strings.TrimPrefix(source[end:], "\n\n")
	}
}

func removeJobAndSlot(job, envName string) func(*testing.T, string) string {
	return func(t *testing.T, source string) string {
		t.Helper()
		return removeAggregateSlot(job, envName)(t, removeJob(job)(t, source))
	}
}

// Every browser shard retains the same source-bound proof directory. Pin the
// upload as tightly as the existing test steps so evidence cannot redirect
// execution, hide failures, or silently refer to a different shard.
func TestBrowserEvidenceMutationsFailClosed(t *testing.T) {
	for shard, job := range browserShardJobs {
		t.Run(job, func(t *testing.T) {
			artifactName := fmt.Sprintf("gosx-browser-proof-${{ github.run_id }}-${{ github.run_attempt }}-%d", shard)
			tests := []struct{ name, old, replacement, want string }{
				{"proof directory absent", "          GOSX_E2E_PROOF_DIR: ${{ runner.temp }}/gosx-e2e-proof\n", "", "browser docs E2E gate.env"},
				{"proof directory redirected", "GOSX_E2E_PROOF_DIR: ${{ runner.temp }}/gosx-e2e-proof", "GOSX_E2E_PROOF_DIR: /other-proof", "browser docs E2E gate.env.GOSX_E2E_PROOF_DIR"},
				{"browser requirement dropped", "          GOSX_REQUIRE_CHROME: \"1\"\n", "", "browser docs E2E gate.env"},
				{"browser requirement weakened", "GOSX_REQUIRE_CHROME: \"1\"", "GOSX_REQUIRE_CHROME: \"0\"", "browser docs E2E gate.env.GOSX_REQUIRE_CHROME"},
				{"upload skips successful evidence", "        if: always()", "        if: failure()", "browser behavior evidence upload.if"},
				{"upload action changed", "if: always()\n        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2", "if: always()\n        uses: actions/upload-artifact@v5", "browser behavior evidence upload.uses"},
				{"artifact shard changed", "name: " + artifactName, "name: wrong-shard", "browser behavior evidence upload.with.name"},
				{"upload directory redirected", "path: ${{ runner.temp }}/gosx-e2e-proof", "path: /other-proof", "browser behavior evidence upload.with.path"},
				{"retention changed", "retention-days: 14", "retention-days: 15", "browser behavior evidence upload.with.retention-days"},
				{"upload ignores failure", "      - name: Retain browser behavior evidence\n", "      - name: Retain browser behavior evidence\n        continue-on-error: true\n", "browser behavior evidence upload: unexpected field \"continue-on-error\""},
				{"upload adds an ungoverned output", "      - name: Retain browser behavior evidence\n", "      - name: Retain browser behavior evidence\n        id: ungoverned\n", "browser behavior evidence upload: unexpected field \"id\""},
			}
			for _, test := range tests {
				t.Run(test.name, func(t *testing.T) {
					mutated := replaceJobOnce(job, test.old, test.replacement)(t, string(repositoryWorkflow(t)))
					assertCausalRejection(t, mutated, test.want)
				})
			}
		})
	}
}
