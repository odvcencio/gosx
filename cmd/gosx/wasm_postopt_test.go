package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"m31labs.dev/gosx/buildmanifest"
)

func TestWASMPostOptEnabled(t *testing.T) {
	for _, tc := range []struct {
		value string
		want  bool
	}{
		{"", true},
		{"on", true},
		{"anything else", true},
		{"off", false},
		{"  OFF  ", false},
	} {
		t.Run(tc.value, func(t *testing.T) {
			t.Setenv("GOSX_WASM_POSTOPT", tc.value)
			if got := wasmPostOptEnabled(); got != tc.want {
				t.Fatalf("wasmPostOptEnabled() = %v, want %v for %q", got, tc.want, tc.value)
			}
		})
	}
}

func TestGoWASMExportWithoutSidecars(t *testing.T) {
	t.Setenv("GOSX_WASM_POSTOPT", "off")
	dir := t.TempDir()
	mustWriteFile(t, filepath.Join(dir, "go.mod"), "module example.com/browser\n\ngo 1.24\n")
	mustWriteFile(t, filepath.Join(dir, "main.go"), "package main\nfunc main() {}\n")

	entries := map[string]string{"app": "."}
	build := func(output string, precompressed bool) (HashedAsset, []byte) {
		t.Helper()
		assets, err := buildGoWASMAssetsForOutput(dir, filepath.Join(dir, output), entries, true, precompressed)
		if err != nil {
			t.Fatal(err)
		}
		asset, ok := assets["app"]
		if !ok {
			t.Fatal("build omitted app asset")
		}
		data, err := os.ReadFile(filepath.Join(dir, output, "assets", "go-wasm", asset.File))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.HasPrefix(data, []byte("\x00asm\x01\x00\x00\x00")) {
			t.Fatal("output is not a standard Go WASM module")
		}
		if asset.Hash != buildmanifest.ContentHash(data) || asset.Size != int64(len(data)) {
			t.Fatalf("asset hash or size does not describe output: %+v", asset)
		}
		return asset, data
	}

	withoutSidecars, raw := build("without-sidecars", false)
	withSidecars, compressedRaw := build("with-sidecars", true)
	if !bytes.Equal(raw, compressedRaw) || withoutSidecars.Hash != withSidecars.Hash {
		t.Fatal("precompression changed the raw WASM bytes or hash")
	}
	for _, ext := range []string{".gz", ".br"} {
		for _, tc := range []struct {
			output string
			want   bool
		}{
			{"without-sidecars", false},
			{"with-sidecars", true},
		} {
			_, err := os.Stat(filepath.Join(dir, tc.output, "assets", "go-wasm", withoutSidecars.File+ext))
			if tc.want && err != nil {
				t.Errorf("expected %s sidecar for %s: %v", ext, tc.output, err)
			} else if !tc.want && !os.IsNotExist(err) {
				t.Errorf("unexpected %s sidecar for %s (stat error %v)", ext, tc.output, err)
			}
		}
	}
}
