package gameboy

import (
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx/server"
)

func TestFrameworkPlayerAssets(t *testing.T) {
	for name, contentType := range map[string]string{"runtime.js": "javascript", "player.css": "text/css"} {
		b, err := assets.ReadFile("assets/" + name)
		if err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256(b)
		if !strings.HasSuffix(assetURL(name), hex.EncodeToString(sum[:6])) {
			t.Fatalf("asset %s has stale version", name)
		}
		w := httptest.NewRecorder()
		Assets().ServeHTTP(w, httptest.NewRequest(http.MethodGet, assetURL(name), nil))
		if w.Code != http.StatusOK || !strings.Contains(w.Header().Get("Content-Type"), contentType) || w.Body.Len() != len(b) {
			t.Fatalf("asset %s returned %d %s", name, w.Code, w.Header().Get("Content-Type"))
		}
	}
	w := httptest.NewRecorder()
	Assets().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/gosx/gameboy/Pokemon-Yellow.gbc", nil))
	if w.Code != http.StatusNotFound {
		t.Fatal("game cartridge must not be a framework asset")
	}
}

// The emulator is not in git or in the embed: `gosx build` stages it from
// vendor.lock.json under <root>/dist/vendor, and Install serves it at the
// same /gosx/gameboy/vendor/ paths the player imports.
func TestInstallServesStagedVendoredEmulator(t *testing.T) {
	if _, err := assets.ReadFile("assets/vendor/boytacean-0.13.2/boytacean.js"); err == nil {
		t.Fatal("the emulator must not be embedded; it is fetched from vendor.lock.json")
	}
	root := t.TempDir()
	dir := filepath.Join(root, "dist", "vendor", "boytacean-0.13.2")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	files := map[string]string{"boytacean.js": "export default 1;\n", "boytacean_bg.wasm": "\x00asm", "LICENSE": "Apache License\n"}
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	app := server.New()
	app.SetRuntimeRoot(root)
	Install(app)
	handler := app.Build()
	for name, contentType := range map[string]string{"boytacean.js": "javascript", "boytacean_bg.wasm": "application/wasm", "LICENSE": "text/plain"} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/gosx/gameboy/vendor/boytacean-0.13.2/"+name, nil))
		if w.Code != http.StatusOK || !strings.Contains(w.Header().Get("Content-Type"), contentType) || w.Body.String() != files[name] {
			t.Fatalf("%s: %d %q %q", name, w.Code, w.Header().Get("Content-Type"), w.Body.String())
		}
	}
	for _, path := range []string{"/gosx/gameboy/vendor/boytacean-0.13.2/missing.js", "/gosx/gameboy/vendor/../runtime.js/../../x"} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
		if w.Code == http.StatusOK {
			t.Fatalf("%s served", path)
		}
	}
}

func TestInstallVendoredEmulatorIs404BeforeBuild(t *testing.T) {
	app := server.New()
	app.SetRuntimeRoot(t.TempDir())
	Install(app)
	w := httptest.NewRecorder()
	app.Build().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/gosx/gameboy/vendor/boytacean-0.13.2/boytacean.js", nil))
	if w.Code != http.StatusNotFound {
		t.Fatalf("unstaged emulator returned %d", w.Code)
	}
}

func TestRuntimeImportSaveCapturesCartridgeIdentityBeforeAwait(t *testing.T) {
	b, err := os.ReadFile("src/runtime.ts")
	if err != nil {
		t.Fatal(err)
	}
	src := string(b)
	handler := strings.Index(src, `"[data-import-save]"`)
	if handler < 0 {
		t.Fatal("import-save handler not found")
	}
	rest := src[handler:]
	captureRel := strings.Index(rest, "const capturedGeneration=activeLoad,capturedBytes=romBytes")
	readRel := strings.Index(rest, "await file.arrayBuffer()")
	guardRel := strings.Index(rest, "activeLoad!==capturedGeneration||romBytes!==capturedBytes||romHash!==capturedHash")
	capture, read, guard := handler+captureRel, handler+readRel, handler+guardRel
	if captureRel < 0 || readRel < 0 || guardRel < 0 {
		t.Fatalf("import-save capture/read/guard missing: capture=%d read=%d guard=%d", captureRel, readRel, guardRel)
	}
	if capture < 0 || read < 0 || guard < 0 || !(capture < read && read < guard) {
		t.Fatalf("import-save must capture cartridge identity before reading the file and re-check after: capture=%d read=%d guard=%d", capture, read, guard)
	}
	if strings.Contains(src, "await load(romBytes!") {
		t.Fatal("import-save must not reload whatever cartridge is active after the await")
	}
}

func TestRuntimeDeploymentDownloadIsStreamCapped(t *testing.T) {
	b, err := os.ReadFile("src/runtime.ts")
	if err != nil {
		t.Fatal(err)
	}
	src := string(b)
	for _, want := range []string{"cartridgeResponse.body?.getReader()", "received>maxROM", "reader.cancel()"} {
		if !strings.Contains(src, want) {
			t.Fatalf("deployment download missing %q", want)
		}
	}
	if strings.Contains(src, "cartridgeResponse.arrayBuffer()") {
		t.Fatal("deployment cartridge must not be buffered whole before the size check")
	}
}
