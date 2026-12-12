package browsertest

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestExecutableForWindowsAcceptsExeWithoutUnixBits(t *testing.T) {
	dir := t.TempDir()
	exe := filepath.Join(dir, "chrome.exe")
	if err := os.WriteFile(exe, []byte("MZ"), 0o644); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(exe)
	if err != nil {
		t.Fatal(err)
	}
	if !executableForGOOS(exe, info, "windows") {
		t.Fatal("regular .exe rejected under Windows semantics")
	}
	if executableForGOOS(filepath.Join(dir, "chrome.txt"), info, "windows") {
		t.Fatal("non-executable extension accepted under Windows semantics")
	}
	if runtime.GOOS == "windows" {
		t.Setenv("CHROME_PATH", exe)
		found, err := FindChrome()
		if err != nil || found != exe {
			t.Fatalf("FindChrome on Windows = %q, %v; want the .exe fixture", found, err)
		}
	}
}
