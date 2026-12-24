//go:build !js || !wasm

package loop_test

import (
	"bytes"
	"encoding/binary"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// A page built without the gosx_capture tag carries none of the capture clock:
// the attribute names are not in the file. With the tag they are.
func TestCaptureClockOnlyInTaggedWasm(t *testing.T) {
	if testing.Short() {
		t.Skip("builds two wasm programs")
	}
	needles := []string{"gosxCaptureStep", "gosxCaptureGrant", "gosxCaptureDone", "gosx-capture"}
	for _, tagged := range []bool{false, true} {
		out := filepath.Join(t.TempDir(), "page.wasm")
		args := []string{"build", "-o", out}
		if tagged {
			args = append(args, "-tags", "gosx_capture")
		}
		cmd := exec.Command("go", append(args, "./testdata/capturepage")...)
		cmd.Env = append(os.Environ(), "GOOS=js", "GOARCH=wasm", "GOWORK=off")
		if msg, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("build (tagged=%v): %v\n%s", tagged, err, msg)
		}
		data, err := os.ReadFile(out)
		if err != nil {
			t.Fatal(err)
		}
		for _, needle := range needles {
			if found := holdsText(data, needle); found != tagged {
				t.Errorf("tagged=%v: %q present=%v, want %v", tagged, needle, found, tagged)
			}
		}
	}
}

// holdsText reports whether a wasm file holds text as a string, or its first
// eight bytes as an i64 constant. Go 1.28 compares a short constant string that
// way, and the string itself is then not in the file.
func holdsText(wasm []byte, text string) bool {
	if bytes.Contains(wasm, []byte(text)) {
		return true
	}
	constant := []byte{0x42} // i64.const, then the value as signed LEB128
	for value := int64(binary.LittleEndian.Uint64([]byte(text))); ; value >>= 7 {
		if value >= -64 && value < 64 {
			return bytes.Contains(wasm, append(constant, byte(value&0x7f)))
		}
		constant = append(constant, byte(value&0x7f)|0x80)
	}
}
