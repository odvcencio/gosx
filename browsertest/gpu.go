package browsertest

import (
	"os"
	"strings"
)

// HardwareOrSwiftShaderGPUFlags returns the Chromium GPU flags used to enable
// WebGPU and hardware or SwiftShader ANGLE/EGL acceleration in headless runs.
func HardwareOrSwiftShaderGPUFlags() []string {
	return []string{
		"--enable-unsafe-webgpu",
		"--enable-unsafe-swiftshader",
		"--use-gl=angle",
		"--use-angle=gl-egl",
		"--ignore-gpu-blocklist",
	}
}

// SwiftShaderWebGPUFlags returns the headless Chrome flags that force
// SwiftShader software ANGLE and WebGPU adapter selection for deterministic
// visual captures without a hardware GPU.
func SwiftShaderWebGPUFlags() []string {
	return []string{
		"--headless=new",
		"--use-gl=angle",
		"--use-angle=swiftshader",
		"--enable-unsafe-swiftshader",
		"--enable-webgl",
		"--ignore-gpu-blocklist",
		"--enable-unsafe-webgpu",
		"--use-webgpu-adapter=swiftshader",
	}
}

// NoSandboxRequested reports whether Chrome should launch with --no-sandbox,
// either because the current process runs as root or GOSX_CHROME_NO_SANDBOX is
// set to a truthy value.
func NoSandboxRequested() bool {
	if os.Geteuid() == 0 {
		return true
	}
	switch strings.ToLower(strings.TrimSpace(os.Getenv("GOSX_CHROME_NO_SANDBOX"))) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}
