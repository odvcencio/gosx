package dev

import (
	"bytes"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"

	"m31labs.dev/gosx/scene/inspect"
)

const sceneStudioMaterialPath = "/gosx/dev/studio/material"

const sceneStudioMaxRequestBytes = 64 << 10

type sceneStudioMaterialRequest struct {
	Graph inspect.MaterialGraph `json:"graph"`
}

type sceneStudioMaterialResponse struct {
	WGSL string `json:"wgsl"`
	GLSL string `json:"glsl"`
}

// registerSceneStudio installs read-only scene studio endpoints on mux.
func (s *Server) registerSceneStudio(mux *http.ServeMux) {
	mux.HandleFunc("GET "+StudioCommitPath, serveStudioUI)
	mux.HandleFunc("GET "+StudioCommitPath+"/{$}", serveStudioUI)
	mux.HandleFunc("GET "+StudioCommitPath+"/{file}", serveStudioUI)
	mux.HandleFunc("GET /gosx/dev/studio/assets", s.serveSceneStudioAssets)
	mux.HandleFunc("POST "+sceneStudioMaterialPath, s.serveSceneStudioMaterial)
}

func (s *Server) serveSceneStudioAssets(w http.ResponseWriter, _ *http.Request) {
	setDevNoCache(w.Header())
	if s == nil || s.Dir == "" {
		http.Error(w, "dev server Dir is not configured", http.StatusBadRequest)
		return
	}
	assets, err := inspect.ListProjectAssets(s.Dir, 10000)
	truncated := errors.Is(err, inspect.ErrAssetScanTruncated)
	if err != nil && !errors.Is(err, inspect.ErrNoAssetDirectory) && !truncated {
		http.Error(w, "unable to list project assets", http.StatusBadRequest)
		return
	}
	if assets == nil {
		assets = []inspect.ProjectAsset{}
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(struct {
		Assets    []inspect.ProjectAsset `json:"assets"`
		Truncated bool                   `json:"truncated,omitempty"`
	}{Assets: assets, Truncated: truncated})
}

func (s *Server) serveSceneStudioMaterial(w http.ResponseWriter, r *http.Request) {
	setDevNoCache(w.Header())
	if rejectForeignDevWrite(w, r) {
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, sceneStudioMaxRequestBytes+1))
	if err != nil {
		http.Error(w, "failed to read material graph", http.StatusBadRequest)
		return
	}
	if len(body) > sceneStudioMaxRequestBytes {
		http.Error(w, "material graph payload too large", http.StatusRequestEntityTooLarge)
		return
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	var request sceneStudioMaterialRequest
	if err := decoder.Decode(&request); err != nil {
		http.Error(w, "invalid material graph JSON", http.StatusBadRequest)
		return
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		http.Error(w, "expected a single JSON object", http.StatusBadRequest)
		return
	}
	wgsl, glsl, err := request.Graph.Compile()
	if err != nil {
		http.Error(w, fmt.Sprintf("invalid material graph: %v", err), http.StatusBadRequest)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(sceneStudioMaterialResponse{WGSL: wgsl, GLSL: glsl})
}

// The dev server serves an explicit set of modules. Source files, tests and
// project assets have separate handlers.
//
//go:embed studio_ui/index.html studio_ui/node-editor.css studio_ui/profiler.css studio_ui/timeline.css studio_ui/studio.css
//go:embed studio_ui/assets.mts studio_ui/bridge.mts studio_ui/geometry.mts studio_ui/node-editor.mts
//go:embed studio_ui/presets.mts studio_ui/profiler.mts studio_ui/project.mts studio_ui/session.mts
//go:embed studio_ui/shader.mts studio_ui/spatial.mts studio_ui/splat-edit.mts studio_ui/stage.mts
//go:embed studio_ui/sync.mts studio_ui/telemetry.mts studio_ui/timeline.mts studio_ui/tracks.mts
//go:embed studio_ui/app.mts studio_ui/copper-weave.webp
var sceneStudioFiles embed.FS

func serveStudioUI(w http.ResponseWriter, r *http.Request) {
	file := r.PathValue("file")
	if file == "" {
		file = "index.html"
	}
	if strings.ContainsAny(file, "/\\") || strings.HasPrefix(file, ".") {
		http.NotFound(w, r)
		return
	}
	var body []byte
	var err error
	if compile := studioModules()[file]; compile != nil {
		body, err = compile()
		if err != nil {
			http.Error(w, "Studio module failed to compile", http.StatusInternalServerError)
			return
		}
	} else {
		if strings.HasSuffix(file, ".mts") {
			http.NotFound(w, r)
			return
		}
		body, err = sceneStudioFiles.ReadFile("studio_ui/" + file)
		if err != nil {
			http.NotFound(w, r)
			return
		}
	}
	kind := "text/html; charset=utf-8"
	switch {
	case strings.HasSuffix(file, ".mjs"):
		kind = "text/javascript; charset=utf-8"
	case strings.HasSuffix(file, ".css"):
		kind = "text/css; charset=utf-8"
	case strings.HasSuffix(file, ".webp"):
		kind = "image/webp"
	}
	setDevNoCache(w.Header())
	w.Header().Set("Content-Type", kind)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'")
	_, _ = w.Write(body)
}
