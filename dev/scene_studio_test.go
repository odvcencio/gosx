package dev

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func sceneStudioHandler(s *Server) http.Handler {
	mux := http.NewServeMux()
	s.registerSceneStudio(mux)
	return mux
}

func TestSceneStudioAssets(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "public"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "public", "model.glb"), []byte("asset"), 0644); err != nil {
		t.Fatal(err)
	}
	rr := httptest.NewRecorder()
	sceneStudioHandler(&Server{Dir: root}).ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/gosx/dev/studio/assets", nil))
	if rr.Code != http.StatusOK || !strings.Contains(rr.Header().Get("Cache-Control"), "no-cache") {
		t.Fatalf("status/cache = %d/%q: %s", rr.Code, rr.Header().Get("Cache-Control"), rr.Body)
	}
	var response struct {
		Assets []struct {
			Path string `json:"path"`
		} `json:"assets"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if len(response.Assets) != 1 || response.Assets[0].Path != "public/model.glb" {
		t.Fatalf("assets = %#v", response.Assets)
	}
	if strings.Contains(rr.Body.String(), root) || strings.Contains(rr.Body.String(), "directory") {
		t.Fatalf("response leaked local path/directory: %s", rr.Body)
	}
}

func TestSceneStudioMaterial(t *testing.T) {
	body := `{"graph":{"nodes":[{"id":"uv","op":"uv","inputs":[],"value":[0,0,0]},{"id":"time","op":"time","inputs":[],"value":[0,0,0]},{"id":"flow","op":"add","inputs":["uv","time"],"value":[0,0,0]},{"id":"wave","op":"sin","inputs":["flow"],"value":[0,0,0]},{"id":"cold","op":"constant","inputs":[],"value":[0.02,0.4,0.5]},{"id":"warm","op":"constant","inputs":[],"value":[0.7,0.2,0.08]},{"id":"surface","op":"mix","inputs":["cold","warm","wave"],"value":[0,0,0]}],"output":"surface"}}`
	rr := httptest.NewRecorder()
	sceneStudioHandler(&Server{}).ServeHTTP(rr, httptest.NewRequest(http.MethodPost, sceneStudioMaterialPath, strings.NewReader(body)))
	if rr.Code != http.StatusOK {
		t.Fatalf("status/body = %d %s", rr.Code, rr.Body)
	}
	var response struct {
		WGSL         string `json:"wgsl"`
		GLSL         string `json:"glsl"`
		GLES         string `json:"gles"`
		Metal        string `json:"metal"`
		Capabilities struct {
			MetalFeatureTier string `json:"metalFeatureTier"`
		} `json:"capabilities"`
		Layout      map[string]any `json:"layout"`
		Diagnostics []string       `json:"diagnostics"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if response.WGSL == "" || response.GLSL == "" || response.GLES == "" || response.Metal == "" || response.Capabilities.MetalFeatureTier == "" || response.Layout == nil || len(response.Diagnostics) != 0 {
		t.Fatalf("missing compiled shader artifact metadata: %+v", response)
	}
	if strings.Contains(rr.Body.String(), "/home/") || !strings.Contains(rr.Header().Get("Cache-Control"), "no-cache") {
		t.Fatalf("unsafe response/cache headers: %s %#v", rr.Body, rr.Header())
	}
}

func TestSceneStudioFrontierPacks(t *testing.T) {
	rr := httptest.NewRecorder()
	sceneStudioHandler(&Server{}).ServeHTTP(rr, httptest.NewRequest(http.MethodGet, sceneStudioPacksPath, nil))
	if rr.Code != http.StatusOK || !strings.Contains(rr.Header().Get("Cache-Control"), "no-cache") {
		t.Fatalf("status/cache = %d/%q: %s", rr.Code, rr.Header().Get("Cache-Control"), rr.Body)
	}
	var response []struct {
		Name   string `json:"name"`
		Module string `json:"module"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	want := []string{"hdr", "volumetrics", "splats", "hair", "layers", "clouds", "optics"}
	if len(response) != len(want) {
		t.Fatalf("frontier packs = %#v; want %v", response, want)
	}
	for i, name := range want {
		if response[i].Name != name || response[i].Module != name {
			t.Errorf("frontier pack %d = %#v; want name/module %q", i, response[i], name)
		}
	}
}

func TestSceneStudioMaterialRejectsInvalidOversizedAndForeignOrigin(t *testing.T) {
	t.Run("invalid json", func(t *testing.T) {
		rr := httptest.NewRecorder()
		sceneStudioHandler(&Server{}).ServeHTTP(rr, httptest.NewRequest(http.MethodPost, sceneStudioMaterialPath, strings.NewReader(`{} trailing`)))
		if rr.Code != http.StatusBadRequest {
			t.Fatalf("status = %d, want 400", rr.Code)
		}
	})
	t.Run("oversized", func(t *testing.T) {
		rr := httptest.NewRecorder()
		sceneStudioHandler(&Server{}).ServeHTTP(rr, httptest.NewRequest(http.MethodPost, sceneStudioMaterialPath, strings.NewReader(strings.Repeat(" ", sceneStudioMaxRequestBytes+1))))
		if rr.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("status = %d, want 413", rr.Code)
		}
	})
	t.Run("foreign origin", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, sceneStudioMaterialPath, strings.NewReader(`{}`))
		req.Header.Set("Origin", "http://evil.example")
		rr := httptest.NewRecorder()
		sceneStudioHandler(&Server{}).ServeHTTP(rr, req)
		if rr.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403", rr.Code)
		}
	})
}

func TestSceneStudioEmbeddedUI(t *testing.T) {
	h := sceneStudioHandler(&Server{Dir: t.TempDir()})
	for file, mime := range map[string]string{
		"": "text/html", "/": "text/html", "/index.html": "text/html",
		"/app.mjs": "text/javascript", "/studio.css": "text/css", "/stage.mjs": "text/javascript",
		"/copper-weave.webp": "image/webp",
		"/bridge.mjs":        "text/javascript", "/timeline.mjs": "text/javascript", "/node-editor.css": "text/css",
	} {
		r := httptest.NewRecorder()
		h.ServeHTTP(r, httptest.NewRequest("GET", StudioCommitPath+file, nil))
		if r.Code != http.StatusOK || !strings.HasPrefix(r.Header().Get("Content-Type"), mime) || r.Body.Len() < 40 {
			t.Errorf("asset %q: %d %s %d bytes", file, r.Code, r.Header().Get("Content-Type"), r.Body.Len())
		}
		if mime == "text/html" && !strings.Contains(r.Body.String(), "/gosx/dev/studio/app.mjs") {
			t.Errorf("missing entry module for %q", file)
		}
	}
	for _, file := range []string{"app.mts", "bridge.mts", "bridge.test.mts", "bridge.test.mjs", "server.go", ".env", "stage.mjs%2findex.html", "missing.css"} {
		r := httptest.NewRecorder()
		h.ServeHTTP(r, httptest.NewRequest("GET", StudioCommitPath+"/"+file, nil))
		if r.Code != http.StatusNotFound {
			t.Errorf("%q returned %d", file, r.Code)
		}
	}
}

func TestStudioStartsWithoutAssetDirectories(t *testing.T) {
	r := httptest.NewRecorder()
	sceneStudioHandler(&Server{Dir: t.TempDir()}).ServeHTTP(r, httptest.NewRequest("GET", StudioCommitPath+"/assets", nil))
	if r.Code != http.StatusOK || strings.TrimSpace(r.Body.String()) != `{"assets":[]}` {
		t.Fatalf("empty project returned %d %s", r.Code, r.Body)
	}
}

func TestStudioBundlesEmbeddedModules(t *testing.T) {
	for _, file := range []string{"app.mjs", "bridge.mjs", "stage.mjs"} {
		t.Run(file, func(t *testing.T) {
			compile := studioModules()[file]
			if compile == nil {
				t.Fatal("missing module")
			}
			body, err := compile()
			if err != nil {
				t.Fatal(err)
			}
			if len(body) == 0 || strings.Contains(string(body), ".mts\"") || strings.Contains(string(body), ".mts'") {
				t.Fatal("expected a self-contained browser module")
			}
			again, err := compile()
			if err != nil || len(again) == 0 || &again[0] != &body[0] {
				t.Fatal("module was not cached")
			}
		})
	}
	for _, file := range []string{"../scene_studio.go", "./../scene_studio.go", "missing.mts", "app.test.mts"} {
		if _, err := buildStudioModule(file); err == nil {
			t.Errorf("compiled unlisted file %q", file)
		}
	}
}
