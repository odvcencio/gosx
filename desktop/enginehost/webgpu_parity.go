package enginehost

import (
	"fmt"
	"runtime"
	"slices"
	"sort"
	"strings"

	"m31labs.dev/gosx/desktop/bridge"
	"m31labs.dev/gosx/render/gpu/metal"
)

// MethodWebGPUParity is the desktop bridge method that validates reported
// native WebView/desktop WebGPU adapter capabilities against the host parity
// contract.
const MethodWebGPUParity = "gosx.engine.webgpu_parity"

// WebGPUParityVersion identifies the desktop WebGPU parity contract schema.
const WebGPUParityVersion = 1

// Platform and graphics backend identifiers for desktop WebGPU parity.
const (
	ParityOSLinux   = "linux"
	ParityOSWindows = "windows"
	ParityOSDarwin  = "darwin"

	GraphicsBackendVulkan = "vulkan"
	GraphicsBackendD3D12  = "d3d12"
	GraphicsBackendMetal  = "metal"
)

// WebGPUParityProfile selects which rendering capability tier to validate.
type WebGPUParityProfile string

const (
	ParityProfileTier1           WebGPUParityProfile = "tier1"
	ParityProfileVisBuffer       WebGPUParityProfile = "visbuffer"
	ParityProfileVSM             WebGPUParityProfile = "vsm"
	ParityProfileAllLazyFeatures WebGPUParityProfile = "all-lazy-features"
)

// WebGPUAdapterLimits mirrors the WebGPU GPUSupportedLimits fields that
// Scene3D Tier-1, VisBuffer, and VSM pipelines rely on.
type WebGPUAdapterLimits struct {
	MaxTextureDimension2D             uint32 `json:"maxTextureDimension2D"`
	MaxTextureDimension3D             uint32 `json:"maxTextureDimension3D"`
	MaxTextureArrayLayers             uint32 `json:"maxTextureArrayLayers"`
	MaxBindGroups                     uint32 `json:"maxBindGroups"`
	MaxBindingsPerBindGroup           uint32 `json:"maxBindingsPerBindGroup"`
	MaxStorageBuffersPerShaderStage   uint32 `json:"maxStorageBuffersPerShaderStage"`
	MaxStorageBuffersInVertexStage    uint32 `json:"maxStorageBuffersInVertexStage"`
	MaxStorageTexturesPerShaderStage  uint32 `json:"maxStorageTexturesPerShaderStage"`
	MaxSampledTexturesPerShaderStage  uint32 `json:"maxSampledTexturesPerShaderStage"`
	MaxSamplersPerShaderStage         uint32 `json:"maxSamplersPerShaderStage"`
	MaxUniformBufferBindingSize       uint64 `json:"maxUniformBufferBindingSize"`
	MaxStorageBufferBindingSize       uint64 `json:"maxStorageBufferBindingSize"`
	MaxBufferSize                     uint64 `json:"maxBufferSize"`
	MaxComputeWorkgroupSizeX          uint32 `json:"maxComputeWorkgroupSizeX"`
	MaxComputeWorkgroupSizeY          uint32 `json:"maxComputeWorkgroupSizeY"`
	MaxComputeWorkgroupSizeZ          uint32 `json:"maxComputeWorkgroupSizeZ"`
	MaxComputeInvocationsPerWorkgroup uint32 `json:"maxComputeInvocationsPerWorkgroup"`
	MaxComputeWorkgroupsPerDimension  uint32 `json:"maxComputeWorkgroupsPerDimension"`
	MaxColorAttachments               uint32 `json:"maxColorAttachments"`
	MinUniformBufferOffsetAlignment   uint32 `json:"minUniformBufferOffsetAlignment"`
	MinStorageBufferOffsetAlignment   uint32 `json:"minStorageBufferOffsetAlignment"`
}

// VisBufferParityContract captures the WebGPU limits and features required for
// GPU-driven 2-pass Hi-Z visibility-buffer rendering (matching visbuffer-wgpu.ts
// and gpu-scene-wgpu.ts).
type VisBufferParityContract struct {
	StorageBuffersPerStage         uint32   `json:"storageBuffersPerStage"`
	MinStorageBuffersInVertexStage uint32   `json:"minStorageBuffersInVertexStage"`
	RequireIndirectFirstInstance   bool     `json:"requireIndirectFirstInstance"`
	RequiredFormats                []string `json:"requiredFormats"`
	OptionalFeatures               []string `json:"optionalFeatures"`
}

// VSMParityContract captures the Virtual Shadow Maps page-pool contract
// (matching vsm-wgpu.ts).
type VSMParityContract struct {
	PageSize              uint32   `json:"pageSize"`
	VirtualPagesPerAxis   uint32   `json:"virtualPagesPerAxis"`
	DefaultPoolSize       uint32   `json:"defaultPoolSize"`
	MaxPoolSize           uint32   `json:"maxPoolSize"`
	MaxLights             uint32   `json:"maxLights"`
	MinTextureDimension2D uint32   `json:"minTextureDimension2D"`
	RequiredFormats       []string `json:"requiredFormats"`
}

// WebGPUParitySpec defines the native desktop WebGPU parity contract for one OS.
type WebGPUParitySpec struct {
	Version                int                     `json:"version"`
	OS                     string                  `json:"os"`
	GraphicsBackend        string                  `json:"graphicsBackend"`
	PreferredSurfaceFormat string                  `json:"preferredSurfaceFormat"`
	AcceptedSurfaceFormats []string                `json:"acceptedSurfaceFormats"`
	RequiredLimits         WebGPUAdapterLimits     `json:"requiredLimits"`
	RequiredFormats        []string                `json:"requiredFormats"`
	OptionalFormats        []string                `json:"optionalFormats"`
	RequiredFeatures       []string                `json:"requiredFeatures"`
	OptionalFeatures       []string                `json:"optionalFeatures"`
	VisBuffer              VisBufferParityContract `json:"visBuffer"`
	VSM                    VSMParityContract       `json:"vsm"`
}

// CapabilitySource distinguishes expected test/baseline data from measurements.
type CapabilitySource string

const (
	CapabilitySourceSyntheticExpected CapabilitySource = "synthetic-expected"
	CapabilitySourceSyntheticUnprobed CapabilitySource = "synthetic-unprobed"
	CapabilitySourceProbed            CapabilitySource = "probed"
)

// MetalBackendProbe obtains actual Metal adapter capabilities from a native
// host. Implementations should return observed device values, not baseline
// defaults.
type MetalBackendProbe interface {
	ProbeMetalBackend() (WebGPUDeviceCapabilities, error)
}

// WebGPUDeviceCapabilities reports adapter/device capabilities. Source makes
// explicit whether these are observed or synthetic expectations.
type WebGPUDeviceCapabilities struct {
	Source                 CapabilitySource    `json:"capabilitySource"`
	OS                     string              `json:"os"`
	GraphicsBackend        string              `json:"graphicsBackend"`
	AdapterName            string              `json:"adapterName,omitempty"`
	IsFallbackAdapter      bool                `json:"isFallbackAdapter,omitempty"`
	PreferredSurfaceFormat string              `json:"preferredSurfaceFormat"`
	Limits                 WebGPUAdapterLimits `json:"limits"`
	Features               []string            `json:"features"`
	Formats                []string            `json:"formats"`
}

// WebGPUParityFinding describes a capability mismatch or degradation notice.
type WebGPUParityFinding struct {
	Code     string `json:"code"`
	Severity string `json:"severity"` // "error" | "warn"
	Category string `json:"category"` // "backend" | "surface" | "limits" | "format" | "feature" | "visbuffer" | "vsm"
	Message  string `json:"message"`
	Expected string `json:"expected,omitempty"`
	Actual   string `json:"actual,omitempty"`
}

// WebGPUParityReport summarizes desktop-vs-browser WebGPU capability parity.
type WebGPUParityReport struct {
	Version            int                   `json:"version"`
	CapabilitySource   CapabilitySource      `json:"capabilitySource,omitempty"`
	OS                 string                `json:"os"`
	Profile            WebGPUParityProfile   `json:"profile"`
	GraphicsBackend    string                `json:"graphicsBackend"`
	OK                 bool                  `json:"ok"`
	Tier1Supported     bool                  `json:"tier1Supported"`
	VisBufferSupported bool                  `json:"visBufferSupported"`
	VisBufferMode      string                `json:"visBufferMode"`
	VSMSupported       bool                  `json:"vsmSupported"`
	FallbackReason     string                `json:"fallbackReason,omitempty"`
	Findings           []WebGPUParityFinding `json:"findings,omitempty"`
}

func normalizeParityOS(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case ParityOSLinux:
		return ParityOSLinux, nil
	case ParityOSWindows, "win32":
		return ParityOSWindows, nil
	case ParityOSDarwin, "macos", "osx":
		return ParityOSDarwin, nil
	default:
		return "", fmt.Errorf("enginehost: unsupported parity OS %q (want linux, windows, or darwin)", raw)
	}
}

func defaultTier1WebGPULimits() WebGPUAdapterLimits {
	return WebGPUAdapterLimits{
		MaxTextureDimension2D:             8192,
		MaxTextureDimension3D:             2048,
		MaxTextureArrayLayers:             256,
		MaxBindGroups:                     4,
		MaxBindingsPerBindGroup:           640,
		MaxStorageBuffersPerShaderStage:   8,
		MaxStorageBuffersInVertexStage:    4,
		MaxStorageTexturesPerShaderStage:  4,
		MaxSampledTexturesPerShaderStage:  16,
		MaxSamplersPerShaderStage:         16,
		MaxUniformBufferBindingSize:       65536,
		MaxStorageBufferBindingSize:       134217728,
		MaxBufferSize:                     268435456,
		MaxComputeWorkgroupSizeX:          256,
		MaxComputeWorkgroupSizeY:          256,
		MaxComputeWorkgroupSizeZ:          64,
		MaxComputeInvocationsPerWorkgroup: 256,
		MaxComputeWorkgroupsPerDimension:  65535,
		MaxColorAttachments:               4,
		MinUniformBufferOffsetAlignment:   256,
		MinStorageBufferOffsetAlignment:   256,
	}
}

func baselineTier1RequiredFormats() []string {
	return []string{
		"rgba8unorm",
		"rgba8unorm-srgb",
		"bgra8unorm",
		"bgra8unorm-srgb",
		"rgba16float",
		"rgba32float",
		"rgb10a2unorm",
		"depth16unorm",
		"depth24plus",
		"depth24plus-stencil8",
		"depth32float",
		"r32uint",
	}
}

func defaultVisBufferContract() VisBufferParityContract {
	return VisBufferParityContract{
		StorageBuffersPerStage:         4,
		MinStorageBuffersInVertexStage: 4,
		RequireIndirectFirstInstance:   true,
		RequiredFormats:                []string{"r32uint", "rgba16float", "depth32float"},
		OptionalFeatures:               []string{"primitive-index", "chromium-experimental-primitive-index"},
	}
}

func defaultVSMContract() VSMParityContract {
	return VSMParityContract{
		PageSize:              128,
		VirtualPagesPerAxis:   128,
		DefaultPoolSize:       4096,
		MaxPoolSize:           8192,
		MaxLights:             16,
		MinTextureDimension2D: 8192,
		RequiredFormats:       []string{"depth32float", "r32uint"},
	}
}

// DefaultWebGPUParitySpec returns the canonical native desktop WebGPU parity
// contract matching browser WebGPU Tier-1, VisBuffer, and VSM requirements on
// Linux (Vulkan), Windows (D3D12), or macOS (Metal).
func DefaultWebGPUParitySpec(goos string) (WebGPUParitySpec, error) {
	osName, err := normalizeParityOS(goos)
	if err != nil {
		return WebGPUParitySpec{}, err
	}

	spec := WebGPUParitySpec{
		Version:                WebGPUParityVersion,
		OS:                     osName,
		PreferredSurfaceFormat: "bgra8unorm",
		AcceptedSurfaceFormats: []string{"bgra8unorm", "rgba8unorm"},
		RequiredLimits:         defaultTier1WebGPULimits(),
		RequiredFormats:        baselineTier1RequiredFormats(),
		OptionalFormats: []string{
			"bc1-rgba-unorm",
			"bc1-rgba-unorm-srgb",
			"bc3-rgba-unorm",
			"bc3-rgba-unorm-srgb",
			"bc4-r-unorm",
			"bc5-rg-unorm",
			"bc7-rgba-unorm",
			"bc7-rgba-unorm-srgb",
			"rg11b10ufloat",
		},
		RequiredFeatures: []string{},
		OptionalFeatures: []string{
			"indirect-first-instance",
			"timestamp-query",
			"shader-f16",
			"texture-compression-bc",
			"depth-clip-control",
			"float32-filterable",
		},
		VisBuffer: defaultVisBufferContract(),
		VSM:       defaultVSMContract(),
	}

	switch osName {
	case ParityOSLinux:
		spec.GraphicsBackend = GraphicsBackendVulkan
	case ParityOSWindows:
		spec.GraphicsBackend = GraphicsBackendD3D12
	case ParityOSDarwin:
		spec.GraphicsBackend = GraphicsBackendMetal
		spec.OptionalFormats = append(spec.OptionalFormats,
			"astc-4x4-unorm",
			"astc-4x4-unorm-srgb",
			"astc-6x6-unorm",
			"astc-6x6-unorm-srgb",
		)
		spec.OptionalFeatures = append(spec.OptionalFeatures, "texture-compression-astc")
	}

	return spec, nil
}

// WebGPUParityMatrix returns the complete desktop parity matrix for Linux,
// Windows, and macOS.
func WebGPUParityMatrix() map[string]WebGPUParitySpec {
	out := make(map[string]WebGPUParitySpec, 3)
	for _, osName := range []string{ParityOSLinux, ParityOSWindows, ParityOSDarwin} {
		spec, err := DefaultWebGPUParitySpec(osName)
		if err == nil {
			out[osName] = spec
		}
	}
	return out
}

// DefaultDesktopCapabilities returns the baseline native capabilities expected
// for a compliant desktop WebGPU host on goos.
func DefaultDesktopCapabilities(goos string) (WebGPUDeviceCapabilities, error) {
	spec, err := DefaultWebGPUParitySpec(goos)
	if err != nil {
		return WebGPUDeviceCapabilities{}, err
	}
	features := append([]string(nil), spec.RequiredFeatures...)
	features = append(features, "indirect-first-instance", "timestamp-query", "texture-compression-bc")
	if spec.OS == ParityOSDarwin {
		features = append(features, "texture-compression-astc", "shader-f16")
	}
	formats := append([]string(nil), spec.RequiredFormats...)
	formats = append(formats, spec.OptionalFormats...)

	return WebGPUDeviceCapabilities{
		Source:                 CapabilitySourceSyntheticExpected,
		OS:                     spec.OS,
		GraphicsBackend:        spec.GraphicsBackend,
		AdapterName:            "desktop-native-" + spec.GraphicsBackend,
		PreferredSurfaceFormat: spec.PreferredSurfaceFormat,
		Limits:                 spec.RequiredLimits,
		Features:               features,
		Formats:                formats,
	}, nil
}

// MetalBackendCapabilities uses an injected native probe when available. With
// no probe it returns explicitly synthetic, unprobed Darwin/Metal expectations;
// it does not claim that this process has a Metal device (including on hosts
// that cannot run Metal).
func MetalBackendCapabilities(probe MetalBackendProbe) (WebGPUDeviceCapabilities, error) {
	if probe != nil {
		caps, err := probe.ProbeMetalBackend()
		if err != nil {
			return WebGPUDeviceCapabilities{}, err
		}
		if caps.Source != "" && caps.Source != CapabilitySourceProbed {
			return WebGPUDeviceCapabilities{}, fmt.Errorf("enginehost: Metal probe returned non-hardware capability source %q", caps.Source)
		}
		caps.Source = CapabilitySourceProbed
		return caps, nil
	}
	caps, err := DefaultDesktopCapabilities(ParityOSDarwin)
	if err != nil {
		return WebGPUDeviceCapabilities{}, err
	}
	caps.Source = CapabilitySourceSyntheticUnprobed
	caps.AdapterName = "synthetic-unprobed-metal-baseline"
	if runtime.GOOS != ParityOSDarwin {
		caps.AdapterName += " (host " + runtime.GOOS + " has no Metal probe)"
	}
	return caps, nil
}

// ValidateWebGPUParity validates reported adapter capabilities against spec
// for the requested parity profile (defaulting to ParityProfileAllLazyFeatures).
func ValidateWebGPUParity(spec WebGPUParitySpec, caps WebGPUDeviceCapabilities, profile ...WebGPUParityProfile) WebGPUParityReport {
	activeProfile := ParityProfileAllLazyFeatures
	if len(profile) > 0 && profile[0] != "" {
		activeProfile = profile[0]
	}

	report := WebGPUParityReport{
		Version:          WebGPUParityVersion,
		CapabilitySource: caps.Source,
		OS:               spec.OS,
		Profile:          activeProfile,
		GraphicsBackend:  caps.GraphicsBackend,
		VisBufferMode:    "forward-fallback",
	}

	var findings []WebGPUParityFinding
	addFinding := func(code, severity, category, message, expected, actual string) {
		findings = append(findings, WebGPUParityFinding{
			Code:     code,
			Severity: severity,
			Category: category,
			Message:  message,
			Expected: expected,
			Actual:   actual,
		})
	}

	capsOS := strings.ToLower(strings.TrimSpace(caps.OS))
	if capsOS != "" && capsOS != spec.OS {
		addFinding("os-mismatch", "error", "backend", "adapter OS does not match parity spec", spec.OS, capsOS)
	}
	backend := strings.ToLower(strings.TrimSpace(caps.GraphicsBackend))
	if backend == "" {
		addFinding("missing-backend", "error", "backend", "native graphics backend is empty", spec.GraphicsBackend, "")
	} else if spec.GraphicsBackend != "" && backend != spec.GraphicsBackend {
		addFinding("backend-mismatch", "error", "backend", "native graphics backend differs from platform parity target", spec.GraphicsBackend, backend)
	}
	if caps.IsFallbackAdapter {
		addFinding("fallback-adapter", "warn", "backend", "running on software/fallback adapter; performance and advanced GPU passes may degrade", "hardware", "fallback")
	}

	surface := strings.ToLower(strings.TrimSpace(caps.PreferredSurfaceFormat))
	if surface == "" || !containsCI(spec.AcceptedSurfaceFormats, surface) {
		addFinding("surface-format-unsupported", "error", "surface", "preferred surface format is not in accepted WebGPU canvas formats", strings.Join(spec.AcceptedSurfaceFormats, ","), surface)
	}

	checkMinU32 := func(code, name string, got, want uint32) {
		if got < want {
			addFinding(code, "error", "limits", fmt.Sprintf("adapter limit %s below WebGPU Tier-1 minimum", name), fmt.Sprintf(">= %d", want), fmt.Sprintf("%d", got))
		}
	}
	checkMinU64 := func(code, name string, got, want uint64) {
		if got < want {
			addFinding(code, "error", "limits", fmt.Sprintf("adapter limit %s below WebGPU Tier-1 minimum", name), fmt.Sprintf(">= %d", want), fmt.Sprintf("%d", got))
		}
	}
	checkMaxAlign := func(code, name string, got, maxAlign uint32) {
		if got == 0 || got > maxAlign {
			addFinding(code, "error", "limits", fmt.Sprintf("adapter alignment %s invalid or exceeds WebGPU baseline", name), fmt.Sprintf("1..%d", maxAlign), fmt.Sprintf("%d", got))
		}
	}

	req := spec.RequiredLimits
	got := caps.Limits
	checkMinU32("limit-maxTextureDimension2D", "maxTextureDimension2D", got.MaxTextureDimension2D, req.MaxTextureDimension2D)
	checkMinU32("limit-maxTextureDimension3D", "maxTextureDimension3D", got.MaxTextureDimension3D, req.MaxTextureDimension3D)
	checkMinU32("limit-maxTextureArrayLayers", "maxTextureArrayLayers", got.MaxTextureArrayLayers, req.MaxTextureArrayLayers)
	checkMinU32("limit-maxBindGroups", "maxBindGroups", got.MaxBindGroups, req.MaxBindGroups)
	checkMinU32("limit-maxBindingsPerBindGroup", "maxBindingsPerBindGroup", got.MaxBindingsPerBindGroup, req.MaxBindingsPerBindGroup)
	checkMinU32("limit-maxStorageBuffersPerShaderStage", "maxStorageBuffersPerShaderStage", got.MaxStorageBuffersPerShaderStage, req.MaxStorageBuffersPerShaderStage)
	checkMinU32("limit-maxStorageTexturesPerShaderStage", "maxStorageTexturesPerShaderStage", got.MaxStorageTexturesPerShaderStage, req.MaxStorageTexturesPerShaderStage)
	checkMinU32("limit-maxSampledTexturesPerShaderStage", "maxSampledTexturesPerShaderStage", got.MaxSampledTexturesPerShaderStage, req.MaxSampledTexturesPerShaderStage)
	checkMinU32("limit-maxSamplersPerShaderStage", "maxSamplersPerShaderStage", got.MaxSamplersPerShaderStage, req.MaxSamplersPerShaderStage)
	checkMinU64("limit-maxUniformBufferBindingSize", "maxUniformBufferBindingSize", got.MaxUniformBufferBindingSize, req.MaxUniformBufferBindingSize)
	checkMinU64("limit-maxStorageBufferBindingSize", "maxStorageBufferBindingSize", got.MaxStorageBufferBindingSize, req.MaxStorageBufferBindingSize)
	checkMinU64("limit-maxBufferSize", "maxBufferSize", got.MaxBufferSize, req.MaxBufferSize)
	checkMinU32("limit-maxComputeWorkgroupSizeX", "maxComputeWorkgroupSizeX", got.MaxComputeWorkgroupSizeX, req.MaxComputeWorkgroupSizeX)
	checkMinU32("limit-maxComputeWorkgroupSizeY", "maxComputeWorkgroupSizeY", got.MaxComputeWorkgroupSizeY, req.MaxComputeWorkgroupSizeY)
	checkMinU32("limit-maxComputeWorkgroupSizeZ", "maxComputeWorkgroupSizeZ", got.MaxComputeWorkgroupSizeZ, req.MaxComputeWorkgroupSizeZ)
	checkMinU32("limit-maxComputeInvocationsPerWorkgroup", "maxComputeInvocationsPerWorkgroup", got.MaxComputeInvocationsPerWorkgroup, req.MaxComputeInvocationsPerWorkgroup)
	checkMinU32("limit-maxComputeWorkgroupsPerDimension", "maxComputeWorkgroupsPerDimension", got.MaxComputeWorkgroupsPerDimension, req.MaxComputeWorkgroupsPerDimension)
	checkMinU32("limit-maxColorAttachments", "maxColorAttachments", got.MaxColorAttachments, req.MaxColorAttachments)
	checkMaxAlign("limit-minUniformBufferOffsetAlignment", "minUniformBufferOffsetAlignment", got.MinUniformBufferOffsetAlignment, req.MinUniformBufferOffsetAlignment)
	checkMaxAlign("limit-minStorageBufferOffsetAlignment", "minStorageBufferOffsetAlignment", got.MinStorageBufferOffsetAlignment, req.MinStorageBufferOffsetAlignment)

	for _, f := range spec.RequiredFormats {
		if !containsCI(caps.Formats, f) {
			addFinding("missing-format-"+f, "error", "format", fmt.Sprintf("required WebGPU texture format %q is unavailable", f), f, "missing")
		}
	}
	for _, feat := range spec.RequiredFeatures {
		if !containsCI(caps.Features, feat) {
			addFinding("missing-feature-"+feat, "error", "feature", fmt.Sprintf("required WebGPU feature %q is unavailable", feat), feat, "missing")
		}
	}

	tier1Errors := 0
	for _, f := range findings {
		if f.Severity == "error" {
			tier1Errors++
		}
	}
	report.Tier1Supported = tier1Errors == 0

	// VisBuffer capability parity (matches visbuffer-wgpu.ts / gpu-scene-wgpu.ts).
	visReasons := make([]string, 0, 4)
	if got.MaxStorageBuffersPerShaderStage < spec.VisBuffer.StorageBuffersPerStage {
		visReasons = append(visReasons, "insufficient-storage-buffers-per-stage")
	}
	if got.MaxStorageBuffersInVertexStage < spec.VisBuffer.MinStorageBuffersInVertexStage {
		visReasons = append(visReasons, "insufficient-vertex-storage-buffers")
	}
	if spec.VisBuffer.RequireIndirectFirstInstance && !containsCI(caps.Features, "indirect-first-instance") {
		visReasons = append(visReasons, "missing-indirect-first-instance")
	}
	for _, fmtName := range spec.VisBuffer.RequiredFormats {
		if !containsCI(caps.Formats, fmtName) {
			visReasons = append(visReasons, "missing-format-"+fmtName)
		}
	}
	if len(visReasons) == 0 && report.Tier1Supported {
		report.VisBufferSupported = true
		report.VisBufferMode = "visbuffer"
	} else {
		sev := "warn"
		if activeProfile == ParityProfileVisBuffer || activeProfile == ParityProfileAllLazyFeatures {
			sev = "error"
		}
		reason := strings.Join(visReasons, ",")
		if reason == "" {
			reason = "tier1-parity-failed"
		}
		report.FallbackReason = reason
		addFinding("visbuffer-fallback", sev, "visbuffer", "VisBuffer GPU-driven path unsupported; falling back to forward rendering", "visbuffer", reason)
	}

	// VSM capability parity (matches vsm-wgpu.ts).
	vsmMissing := make([]string, 0, 3)
	if got.MaxTextureDimension2D < spec.VSM.MinTextureDimension2D {
		vsmMissing = append(vsmMissing, "maxTextureDimension2D")
	}
	if got.MaxStorageBuffersPerShaderStage < 4 {
		vsmMissing = append(vsmMissing, "maxStorageBuffersPerShaderStage")
	}
	for _, fmtName := range spec.VSM.RequiredFormats {
		if !containsCI(caps.Formats, fmtName) {
			vsmMissing = append(vsmMissing, "format:"+fmtName)
		}
	}
	if len(vsmMissing) == 0 && report.Tier1Supported {
		report.VSMSupported = true
	} else {
		sev := "warn"
		if activeProfile == ParityProfileVSM || activeProfile == ParityProfileAllLazyFeatures {
			sev = "error"
		}
		addFinding("vsm-unsupported", sev, "vsm", "Virtual Shadow Maps capability parity check failed", "vsm-ready", strings.Join(vsmMissing, ","))
	}

	sort.Slice(findings, func(i, j int) bool {
		if findings[i].Category != findings[j].Category {
			return findings[i].Category < findings[j].Category
		}
		return findings[i].Code < findings[j].Code
	})
	report.Findings = findings

	hasErrors := slices.ContainsFunc(findings, func(f WebGPUParityFinding) bool { return f.Severity == "error" })
	report.OK = !hasErrors
	return report
}

// MetalDeviceProbe adapts the native Metal capability hook for desktop parity.
// Values returned by this adapter are measured by the registered native host.
type MetalDeviceProbe struct{}

// ProbeMetalBackend returns hardware-measured Metal capabilities.
func (MetalDeviceProbe) ProbeMetalBackend() (WebGPUDeviceCapabilities, error) {
	caps, err := metal.ProbeCapabilities()
	if err != nil {
		return WebGPUDeviceCapabilities{}, err
	}
	limits, err := metalAdapterLimits(caps.Limits)
	if err != nil {
		return WebGPUDeviceCapabilities{}, err
	}
	return WebGPUDeviceCapabilities{
		Source:                 CapabilitySourceProbed,
		OS:                     caps.OS,
		GraphicsBackend:        caps.GraphicsBackend,
		AdapterName:            caps.AdapterName,
		IsFallbackAdapter:      caps.IsFallbackAdapter,
		PreferredSurfaceFormat: caps.PreferredSurfaceFormat,
		Limits:                 limits,
		Features:               append([]string(nil), caps.Features...),
		Formats:                append([]string(nil), caps.Formats...),
	}, nil
}

func metalAdapterLimits(values map[string]uint64) (WebGPUAdapterLimits, error) {
	read := func(name string) (uint64, error) {
		v, ok := values[name]
		if !ok {
			return 0, fmt.Errorf("enginehost: Metal probe omitted limit %q", name)
		}
		return v, nil
	}
	var out WebGPUAdapterLimits
	fields := []struct {
		name string
		dest *uint32
	}{
		{"maxTextureDimension2D", &out.MaxTextureDimension2D}, {"maxTextureDimension3D", &out.MaxTextureDimension3D},
		{"maxTextureArrayLayers", &out.MaxTextureArrayLayers}, {"maxBindGroups", &out.MaxBindGroups},
		{"maxBindingsPerBindGroup", &out.MaxBindingsPerBindGroup}, {"maxStorageBuffersPerShaderStage", &out.MaxStorageBuffersPerShaderStage},
		{"maxStorageBuffersInVertexStage", &out.MaxStorageBuffersInVertexStage}, {"maxStorageTexturesPerShaderStage", &out.MaxStorageTexturesPerShaderStage},
		{"maxSampledTexturesPerShaderStage", &out.MaxSampledTexturesPerShaderStage}, {"maxSamplersPerShaderStage", &out.MaxSamplersPerShaderStage},
		{"maxComputeWorkgroupSizeX", &out.MaxComputeWorkgroupSizeX}, {"maxComputeWorkgroupSizeY", &out.MaxComputeWorkgroupSizeY},
		{"maxComputeWorkgroupSizeZ", &out.MaxComputeWorkgroupSizeZ}, {"maxComputeInvocationsPerWorkgroup", &out.MaxComputeInvocationsPerWorkgroup},
		{"maxComputeWorkgroupsPerDimension", &out.MaxComputeWorkgroupsPerDimension}, {"maxColorAttachments", &out.MaxColorAttachments},
		{"minUniformBufferOffsetAlignment", &out.MinUniformBufferOffsetAlignment}, {"minStorageBufferOffsetAlignment", &out.MinStorageBufferOffsetAlignment},
	}
	for _, field := range fields {
		value, err := read(field.name)
		if err != nil {
			return WebGPUAdapterLimits{}, err
		}
		if value > uint64(^uint32(0)) {
			return WebGPUAdapterLimits{}, fmt.Errorf("enginehost: Metal limit %q overflows uint32", field.name)
		}
		*field.dest = uint32(value)
	}
	for _, field := range []struct {
		name string
		dest *uint64
	}{{"maxUniformBufferBindingSize", &out.MaxUniformBufferBindingSize}, {"maxStorageBufferBindingSize", &out.MaxStorageBufferBindingSize}, {"maxBufferSize", &out.MaxBufferSize}} {
		value, err := read(field.name)
		if err != nil {
			return WebGPUAdapterLimits{}, err
		}
		*field.dest = value
	}
	return out, nil
}

// RegisterWebGPUParityHandler exposes MethodWebGPUParity over a desktop bridge.
func RegisterWebGPUParityHandler(b Bridge, spec WebGPUParitySpec) error {
	if b == nil {
		return fmt.Errorf("enginehost: bridge is required")
	}
	return b.Register(MethodWebGPUParity, func(ctx *bridge.Context) error {
		var req struct {
			Profile      WebGPUParityProfile      `json:"profile,omitempty"`
			Capabilities WebGPUDeviceCapabilities `json:"capabilities"`
		}
		if err := ctx.Decode(&req); err != nil {
			return ctx.ErrorWithDetail(bridge.CodeDecode, "webgpu parity payload is malformed", err.Error())
		}
		report := ValidateWebGPUParity(spec, req.Capabilities, req.Profile)
		return ctx.Respond(report)
	})
}

func containsCI(items []string, target string) bool {
	want := strings.ToLower(strings.TrimSpace(target))
	for _, item := range items {
		if strings.ToLower(strings.TrimSpace(item)) == want {
			return true
		}
	}
	return false
}
