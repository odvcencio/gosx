package dev

import (
	"bytes"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"

	"m31labs.dev/gosx/scene/inspect"
	"m31labs.dev/gosx/scene/selenabuild"
	"m31labs.dev/selena"
)

const sceneStudioMaterialPath = "/gosx/dev/studio/material"
const sceneStudioPacksPath = "/gosx/dev/studio/selena/packs"

const sceneStudioMaxRequestBytes = 64 << 10

type sceneStudioMaterialRequest struct {
	Graph inspect.MaterialGraph `json:"graph"`
}

type sceneStudioMaterialResponse struct {
	WGSL         string                   `json:"wgsl"`
	GLSL         string                   `json:"glsl"`
	GLES         string                   `json:"gles,omitempty"`
	Metal        string                   `json:"metal,omitempty"`
	Capabilities *sceneStudioCapabilities `json:"capabilities,omitempty"`
	Layout       any                      `json:"layout,omitempty"`
	Diagnostics  []string                 `json:"diagnostics"`
}

type sceneStudioCapabilities struct {
	RequiredWebGPUFeatures     []string `json:"requiredWebGPUFeatures"`
	MetalFeatureTier           string   `json:"metalFeatureTier"`
	RequiresDescriptorIndexing bool     `json:"requiresDescriptorIndexing"`
	ResourceArrayBudget        int      `json:"resourceArrayBudget"`
	CapabilityNames            []string `json:"capabilityNames"`
}

// registerSceneStudio installs read-only scene studio endpoints on mux.
func (s *Server) registerSceneStudio(mux *http.ServeMux) {
	mux.HandleFunc("GET "+StudioCommitPath, serveStudioUI)
	mux.HandleFunc("GET "+StudioCommitPath+"/{$}", serveStudioUI)
	mux.HandleFunc("GET "+StudioCommitPath+"/{file}", serveStudioUI)
	// Without this route, {file} takes the request and answers 404.
	mux.HandleFunc("GET "+StudioCommitPath+"/origins", s.serveMotionOrigins)
	mux.HandleFunc("GET /gosx/dev/studio/assets", s.serveSceneStudioAssets)
	mux.HandleFunc("GET "+sceneStudioPacksPath, serveSceneStudioPacks)
	mux.HandleFunc("POST "+sceneStudioMaterialPath, s.serveSceneStudioMaterial)
}

func serveSceneStudioPacks(w http.ResponseWriter, _ *http.Request) {
	setDevNoCache(w.Header())
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	packs := selenabuild.FrontierPacks()
	response := make([]struct {
		Name   string `json:"name"`
		Module string `json:"module"`
	}, 0, len(packs))
	for _, pack := range packs {
		response = append(response, struct {
			Name   string `json:"name"`
			Module string `json:"module"`
		}{Name: pack.Name, Module: string(pack.Module)})
	}
	_ = json.NewEncoder(w).Encode(response)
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
	response := sceneStudioMaterialResponse{WGSL: wgsl, GLSL: glsl}
	source, err := sceneStudioSelenaSource(request.Graph)
	if err != nil {
		http.Error(w, "invalid material graph", http.StatusBadRequest)
		return
	}
	compiled, compileErr := selena.Compile(source, selena.CompileOptions{
		Targets: []selena.Target{selena.TargetWGSL, selena.TargetGLES, selena.TargetMetal},
	})
	if compileErr != nil {
		// Preserve the original graph compiler response even if a newer or
		// narrower Selena compiler cannot emit one of the optional targets.
		response.Diagnostics = []string{compileErr.Error()}
	} else {
		response.Layout = compiled.Layout
		capabilities := selenabuild.NegotiateCapabilities(0, nil)
		response.Capabilities = &sceneStudioCapabilities{
			RequiredWebGPUFeatures:     capabilities.RequiredWebGPUFeatures,
			MetalFeatureTier:           capabilities.MetalFeatureTier,
			RequiresDescriptorIndexing: capabilities.RequiresDescriptorIndexing,
			ResourceArrayBudget:        capabilities.ResourceArrayBudget,
			CapabilityNames:            capabilities.CapabilityNames,
		}
		for _, artifact := range compiled.Artifacts {
			switch artifact.Target {
			case selena.TargetGLES:
				response.GLES = artifact.Fragment
			case selena.TargetMetal:
				response.Metal = artifact.Source
			}
		}
		response.Diagnostics = []string{}
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(response)
}

func sceneStudioSelenaSource(graph inspect.MaterialGraph) ([]byte, error) {
	if _, _, err := graph.Compile(); err != nil {
		return nil, err
	}
	byID := make(map[string]inspect.ShaderNode, len(graph.Nodes))
	for _, node := range graph.Nodes {
		byID[node.ID] = node
	}
	state := make(map[string]uint8, len(graph.Nodes))
	order := make([]inspect.ShaderNode, 0, len(graph.Nodes))
	var visit func(string)
	visit = func(id string) {
		if state[id] != 0 {
			return
		}
		state[id] = 1
		for _, dependency := range byID[id].Inputs {
			visit(dependency)
		}
		state[id] = 2
		order = append(order, byID[id])
	}
	visit(graph.Output)

	nameFor := make(map[string]string, len(order))
	var source strings.Builder
	source.WriteString("material StudioGraph {\n    context { time : float }\n    surface(geo) -> color {\n")
	for _, node := range order {
		args := make([]string, len(node.Inputs))
		for i, dependency := range node.Inputs {
			args[i] = nameFor[dependency]
		}
		expr := sceneStudioSelenaExpr(node, args)
		name := "n" + strconv.Itoa(len(nameFor))
		nameFor[node.ID] = name
		source.WriteString("        let " + name + " = " + expr + "\n")
	}
	source.WriteString("        return " + nameFor[graph.Output] + "\n    }\n}\n")
	return []byte(source.String()), nil
}

func sceneStudioSelenaExpr(node inspect.ShaderNode, args []string) string {
	values := [3]string{}
	for i, value := range node.Value {
		values[i] = strconv.FormatFloat(value, 'g', -1, 64)
	}
	vector := "vec3f(" + values[0] + ", " + values[1] + ", " + values[2] + ")"
	switch node.Op {
	case "constant":
		return vector
	case "uv":
		return "vec3f(geo.uv, 0.0)"
	case "time":
		return "vec3f(time, time, time)"
	case "add", "sub", "mul":
		operator := map[string]string{"add": "+", "sub": "-", "mul": "*"}[node.Op]
		return "(" + args[0] + " " + operator + " " + args[1] + ")"
	case "min", "max", "mix", "sin", "abs", "normalize":
		return node.Op + "(" + strings.Join(args, ", ") + ")"
	case "clamp01":
		return "clamp(" + args[0] + ", vec3f(0.0), vec3f(1.0))"
	case "dot":
		return "vec3f(dot(" + args[0] + ", " + args[1] + "))"
	default:
		return vector
	}
}

// The dev server serves an explicit set of modules. Source files, tests and
// project assets have separate handlers.
//
//go:embed studio_ui/index.html studio_ui/node-editor.css studio_ui/profiler.css studio_ui/timeline.css studio_ui/studio.css
//go:embed studio_ui/assets.mts studio_ui/bridge.mts studio_ui/geometry.mts studio_ui/node-editor.mts
//go:embed studio_ui/presets.mts studio_ui/profiler.mts studio_ui/project.mts studio_ui/selena_params.mts studio_ui/session.mts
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
