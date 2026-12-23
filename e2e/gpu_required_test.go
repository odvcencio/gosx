//go:build e2e

package e2e

import (
	"fmt"
	"os"
	"strings"
	"testing"
)

// requireGPUEnv names the variable that turns every "needs a real GPU" skip in
// this package into a failure. `make gpu-gate` sets it. A CI job on a
// self-hosted GPU runner sets it so that a runner that lost its GPU turns red
// instead of reporting a green run of zero executed GPU tests.
const requireGPUEnv = "GOSX_REQUIRE_GPU"

func gpuRequired() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(requireGPUEnv))) {
	case "", "0", "false", "no":
		return false
	}
	return true
}

type gpuSkipper interface {
	Helper()
	Fatalf(format string, args ...any)
	Skipf(format string, args ...any)
}

// skipOrFailGPU is the one place a missing GPU becomes a skip or a failure.
func skipOrFailGPU(t gpuSkipper, required bool, format string, args ...any) {
	t.Helper()
	if required {
		t.Fatalf(requireGPUEnv+" is set, so a real GPU is required here: "+format, args...)
		return
	}
	t.Skipf(format, args...)
}

// skipNoGPU skips a test that needs a real GPU, or fails it under GOSX_REQUIRE_GPU.
func skipNoGPU(t *testing.T, format string, args ...any) {
	t.Helper()
	skipOrFailGPU(t, gpuRequired(), format, args...)
}

// requireGPUBrowser fails under GOSX_REQUIRE_GPU when the browser is not one of
// the real-GPU runners. A test that would otherwise fall back to SwiftShader
// calls it first.
func requireGPUBrowser(t *testing.T) {
	t.Helper()
	if gpuRequired() && !gpuRunnerAvailable() {
		t.Fatalf("%s is set, so this test needs a real GPU browser (gpu-chrome.sh run, mac-gpu-run, or %s=1)", requireGPUEnv, "GOSX_WATER_E2E_REQUIRE_WEBGPU")
	}
}

// realGPUBrowserSignalled reports whether the environment names a genuine GPU
// browser: the Windows relay, or an endpoint or state directory from a GPU gate.
// GOSX_WATER_E2E_REQUIRE_WEBGPU alone names an intent, not a browser.
func realGPUBrowserSignalled() bool {
	return e2eWindowsRelay() || os.Getenv("GPU_CHROME_ENDPOINT") != "" || os.Getenv("GPU_CHROME_STATE") != ""
}

// TestGPUGateNamesARealGPUBrowser runs first among the GPU tests under
// GOSX_REQUIRE_GPU and fails if no GPU browser is wired in, so a misconfigured
// gate says so once and plainly. Without the variable it skips.
func TestGPUGateNamesARealGPUBrowser(t *testing.T) {
	if !gpuRequired() {
		t.Skipf("%s is not set", requireGPUEnv)
	}
	if !realGPUBrowserSignalled() {
		t.Fatalf("%s is set but GOSX_E2E_CHROME is not fake-chrome.sh and neither GPU_CHROME_ENDPOINT, GPU_CHROME_STATE nor GOSX_GPU_NATIVE is set; run through gpu-chrome.sh or mac-gpu-run", requireGPUEnv)
	}
}

type recordedGPUDecision struct{ fatal, skip string }

func (r *recordedGPUDecision) Helper() {}
func (r *recordedGPUDecision) Fatalf(format string, args ...any) {
	r.fatal = fmt.Sprintf(format, args...)
}
func (r *recordedGPUDecision) Skipf(format string, args ...any) {
	r.skip = fmt.Sprintf(format, args...)
}

func TestGPURequiredReadsEnvironment(t *testing.T) {
	for value, want := range map[string]bool{"": false, "0": false, "false": false, " No ": false, "1": true, "true": true} {
		t.Setenv(requireGPUEnv, value)
		if got := gpuRequired(); got != want {
			t.Errorf("%s=%q: gpuRequired() = %v, want %v", requireGPUEnv, value, got, want)
		}
	}
}

func TestSkipOrFailGPUDecision(t *testing.T) {
	var got recordedGPUDecision
	skipOrFailGPU(&got, true, "needs %s", "a GPU")
	if got.skip != "" || !strings.Contains(got.fatal, "needs a GPU") || !strings.Contains(got.fatal, requireGPUEnv) {
		t.Fatalf("required and missing must fail, got %+v", got)
	}
	got = recordedGPUDecision{}
	skipOrFailGPU(&got, false, "needs %s", "a GPU")
	if got.fatal != "" || !strings.Contains(got.skip, "needs a GPU") {
		t.Fatalf("not required and missing must skip, got %+v", got)
	}
}
