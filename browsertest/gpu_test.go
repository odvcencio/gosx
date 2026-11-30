package browsertest

import (
	"os"
	"testing"
)

func TestGPUFlagSetsPassValidateExtraArgs(t *testing.T) {
	sets := []struct {
		name  string
		flags []string
	}{
		{"hardware_or_swiftshader", HardwareOrSwiftShaderGPUFlags()},
		{"swiftshader_webgpu", SwiftShaderWebGPUFlags()},
	}
	for _, tc := range sets {
		if err := validateExtraArgs(tc.flags); err != nil {
			t.Fatalf("%s validateExtraArgs(%v): %v", tc.name, tc.flags, err)
		}
		withNoSandbox := append(append([]string(nil), tc.flags...), "--no-sandbox")
		if err := validateExtraArgs(withNoSandbox); err != nil {
			t.Fatalf("%s+no-sandbox validateExtraArgs(%v): %v", tc.name, withNoSandbox, err)
		}
	}
}

func TestGPUFlagSetsReturnFreshCopies(t *testing.T) {
	h1 := HardwareOrSwiftShaderGPUFlags()
	h1[0] = "--mutated"
	h2 := HardwareOrSwiftShaderGPUFlags()
	if h2[0] == "--mutated" {
		t.Fatalf("HardwareOrSwiftShaderGPUFlags returned aliased slice")
	}

	s1 := SwiftShaderWebGPUFlags()
	s1[0] = "--mutated"
	s2 := SwiftShaderWebGPUFlags()
	if s2[0] == "--mutated" {
		t.Fatalf("SwiftShaderWebGPUFlags returned aliased slice")
	}
}

func TestNoSandboxRequestedEnvValues(t *testing.T) {
	if os.Geteuid() == 0 {
		if !NoSandboxRequested() {
			t.Fatal("expected NoSandboxRequested() == true when euid == 0")
		}
		return
	}
	cases := []struct {
		val  string
		want bool
	}{
		{"1", true},
		{"true", true},
		{"TRUE", true},
		{"yes", true},
		{"on", true},
		{" 1 ", true},
		{"0", false},
		{"false", false},
		{"", false},
	}
	for _, tc := range cases {
		t.Setenv("GOSX_CHROME_NO_SANDBOX", tc.val)
		if got := NoSandboxRequested(); got != tc.want {
			t.Errorf("GOSX_CHROME_NO_SANDBOX=%q: got %v, want %v", tc.val, got, tc.want)
		}
	}
}
