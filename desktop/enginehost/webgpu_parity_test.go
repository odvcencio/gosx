package enginehost

import (
	"encoding/json"
	"strings"
	"testing"

	"m31labs.dev/gosx/desktop/bridge"
)

func TestWebGPUParityMatrixAcrossOS(t *testing.T) {
	matrix := WebGPUParityMatrix()
	if len(matrix) != 3 {
		t.Fatalf("parity matrix entries = %d, want 3", len(matrix))
	}
	wantBackends := map[string]string{
		ParityOSLinux:   GraphicsBackendVulkan,
		ParityOSWindows: GraphicsBackendD3D12,
		ParityOSDarwin:  GraphicsBackendMetal,
	}
	for osName, wantBackend := range wantBackends {
		spec, ok := matrix[osName]
		if !ok {
			t.Fatalf("missing parity spec for %s", osName)
		}
		if spec.GraphicsBackend != wantBackend {
			t.Fatalf("%s backend = %q, want %q", osName, spec.GraphicsBackend, wantBackend)
		}
		caps, err := DefaultDesktopCapabilities(osName)
		if err != nil {
			t.Fatalf("DefaultDesktopCapabilities(%s): %v", osName, err)
		}
		report := ValidateWebGPUParity(spec, caps, ParityProfileAllLazyFeatures)
		if !report.OK || !report.Tier1Supported || !report.VisBufferSupported || !report.VSMSupported {
			t.Fatalf("%s full parity failed: %+v", osName, report)
		}
		if report.VisBufferMode != "visbuffer" {
			t.Fatalf("%s VisBufferMode = %q, want visbuffer", osName, report.VisBufferMode)
		}
	}

	if _, err := DefaultWebGPUParitySpec("freebsd"); err == nil {
		t.Fatal("expected error for unsupported OS")
	}
	if spec, err := DefaultWebGPUParitySpec("macos"); err != nil || spec.OS != ParityOSDarwin {
		t.Fatalf("alias macos failed: spec=%+v err=%v", spec, err)
	}
}

func TestWebGPUParityRejectsInsufficientLimitsAndFormats(t *testing.T) {
	spec, err := DefaultWebGPUParitySpec(ParityOSLinux)
	if err != nil {
		t.Fatal(err)
	}
	caps, err := DefaultDesktopCapabilities(ParityOSLinux)
	if err != nil {
		t.Fatal(err)
	}
	caps.GraphicsBackend = GraphicsBackendD3D12 // wrong backend for Linux
	caps.PreferredSurfaceFormat = "rgb8unorm"   // invalid WebGPU surface format
	caps.Limits.MaxTextureDimension2D = 4096    // below 8192 Tier-1 & VSM minimum
	caps.Limits.MaxComputeWorkgroupSizeX = 64   // below 256
	caps.Formats = []string{"rgba8unorm"}       // missing required formats

	report := ValidateWebGPUParity(spec, caps, ParityProfileAllLazyFeatures)
	if report.OK || report.Tier1Supported || report.VisBufferSupported || report.VSMSupported {
		t.Fatalf("expected failure report, got %+v", report)
	}

	codes := make(map[string]bool)
	for _, f := range report.Findings {
		codes[f.Code] = true
	}
	for _, want := range []string{
		"backend-mismatch",
		"surface-format-unsupported",
		"limit-maxTextureDimension2D",
		"limit-maxComputeWorkgroupSizeX",
		"missing-format-rgba16float",
		"missing-format-r32uint",
		"vsm-unsupported",
	} {
		if !codes[want] {
			t.Fatalf("missing expected finding %q in %+v", want, report.Findings)
		}
	}
}

func TestWebGPUParityVisBufferFallbackVsRequired(t *testing.T) {
	spec, err := DefaultWebGPUParitySpec(ParityOSWindows)
	if err != nil {
		t.Fatal(err)
	}
	caps, err := DefaultDesktopCapabilities(ParityOSWindows)
	if err != nil {
		t.Fatal(err)
	}
	caps.Limits.MaxStorageBuffersInVertexStage = 0
	caps.Features = []string{"timestamp-query"} // missing indirect-first-instance

	// Tier-1 profile still passes with VisBuffer gracefully degrading to forward-fallback.
	tier1 := ValidateWebGPUParity(spec, caps, ParityProfileTier1)
	if !tier1.OK || !tier1.Tier1Supported {
		t.Fatalf("expected Tier-1 to pass with forward fallback, got %+v", tier1)
	}
	if tier1.VisBufferSupported || tier1.VisBufferMode != "forward-fallback" {
		t.Fatalf("expected VisBuffer fallback, got %+v", tier1)
	}
	if !strings.Contains(tier1.FallbackReason, "insufficient-vertex-storage-buffers") ||
		!strings.Contains(tier1.FallbackReason, "missing-indirect-first-instance") {
		t.Fatalf("unexpected fallback reason: %q", tier1.FallbackReason)
	}

	// VisBuffer profile fails closed when VisBuffer requirements are missing.
	vis := ValidateWebGPUParity(spec, caps, ParityProfileVisBuffer)
	if vis.OK {
		t.Fatalf("expected ParityProfileVisBuffer to fail when VisBuffer unsupported: %+v", vis)
	}
}

func TestWebGPUParityCapabilitySourcesAndMetalProbe(t *testing.T) {
	caps, err := DefaultDesktopCapabilities(ParityOSDarwin)
	if err != nil {
		t.Fatal(err)
	}
	if caps.Source != CapabilitySourceSyntheticExpected {
		t.Fatalf("default capabilities source = %q, want synthetic expected", caps.Source)
	}

	unprobed, err := MetalBackendCapabilities(nil)
	if err != nil {
		t.Fatal(err)
	}
	if unprobed.Source != CapabilitySourceSyntheticUnprobed || unprobed.OS != ParityOSDarwin ||
		unprobed.GraphicsBackend != GraphicsBackendMetal || !strings.Contains(unprobed.AdapterName, "synthetic-unprobed") {
		t.Fatalf("unprobed Metal capabilities = %+v", unprobed)
	}

	probe := fakeMetalProbe{caps: caps}
	probed, err := MetalBackendCapabilities(probe)
	if err != nil {
		t.Fatal(err)
	}
	if probed.Source != CapabilitySourceProbed || probed.AdapterName != caps.AdapterName {
		t.Fatalf("probed Metal capabilities = %+v", probed)
	}
	spec, err := DefaultWebGPUParitySpec(ParityOSDarwin)
	if err != nil {
		t.Fatal(err)
	}
	report := ValidateWebGPUParity(spec, probed, ParityProfileTier1)
	if report.CapabilitySource != CapabilitySourceProbed {
		t.Fatalf("report capability source = %q, want probed", report.CapabilitySource)
	}
}

type fakeMetalProbe struct {
	caps WebGPUDeviceCapabilities
}

func (p fakeMetalProbe) ProbeMetalBackend() (WebGPUDeviceCapabilities, error) {
	return p.caps, nil
}

func TestWebGPUParityBridgeHandler(t *testing.T) {
	p := newFakePage(t)
	spec, err := DefaultWebGPUParitySpec(ParityOSDarwin)
	if err != nil {
		t.Fatal(err)
	}
	if err := RegisterWebGPUParityHandler(p.router, spec); err != nil {
		t.Fatalf("RegisterWebGPUParityHandler: %v", err)
	}
	caps, err := DefaultDesktopCapabilities(ParityOSDarwin)
	if err != nil {
		t.Fatal(err)
	}
	env := p.request(MethodWebGPUParity, map[string]any{
		"profile":      ParityProfileAllLazyFeatures,
		"capabilities": caps,
	})
	if env.Op != bridge.OpResponse {
		t.Fatalf("expected OpResponse, got %+v", env)
	}
	var report WebGPUParityReport
	if err := json.Unmarshal(env.Payload, &report); err != nil {
		t.Fatalf("unmarshal report: %v", err)
	}
	if !report.OK || report.GraphicsBackend != GraphicsBackendMetal || !report.VisBufferSupported || !report.VSMSupported {
		t.Fatalf("unexpected bridge parity report: %+v", report)
	}
}
