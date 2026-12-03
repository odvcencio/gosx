package scene

import (
	"encoding/json"
	"fmt"
	"maps"
	"strings"
)

const (
	// ElioResourceRefPrefix starts a texture or buffer reference backed by a live
	// scene ComputeGraph export: "gosx:elio:<graphID>:<exportName>".
	ElioResourceRefPrefix = "gosx:elio:"
)

// ElioResourceRef returns the resource reference string for one exported
// texture or buffer of a ComputeGraph.
func ElioResourceRef(graphID, exportName string) string {
	return ElioResourceRefPrefix + strings.TrimSpace(graphID) + ":" + strings.TrimSpace(exportName)
}

// ValidateElioResourceRef checks whether ref is a "gosx:elio:<graph>:<export>"
// resource reference. Non-prefixed values return ok=false, err=nil so callers
// can let URLs and other gosx:* schemes fall through.
func ValidateElioResourceRef(ref string) (graphID, exportName string, ok bool, err error) {
	trimmed := strings.TrimSpace(ref)
	rest, matched := strings.CutPrefix(trimmed, ElioResourceRefPrefix)
	if !matched {
		return "", "", false, nil
	}
	if rest == "" || strings.ContainsAny(rest, " \t\r\n") {
		return "", "", true, fmt.Errorf("invalid Elio resource reference %q (want %s<graph>:<export>)", ref, ElioResourceRefPrefix)
	}
	parts := strings.Split(rest, ":")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return "", "", true, fmt.Errorf("invalid Elio resource reference %q (want %s<graph>:<export>)", ref, ElioResourceRefPrefix)
	}
	return parts[0], parts[1], true, nil
}

// ElioArtifact holds a compiler-free decoded `.elio.json` / `elio emit` module
// payload (kernels + pass graphs) that js/wasm and server scenes can embed without
// importing the Elio compiler.
type ElioArtifact struct {
	Version int            `json:"version,omitempty"`
	Name    string         `json:"name,omitempty"`
	SHA256  string         `json:"sha256,omitempty"`
	Kernels map[string]any `json:"kernels,omitempty"`
	Graphs  map[string]any `json:"graphs,omitempty"`
}

// DecodeElioArtifact decodes a serialized Elio kernel/graph module JSON payload
// without invoking the Elio compiler.
func DecodeElioArtifact(data []byte) (ElioArtifact, error) {
	var art ElioArtifact
	if err := json.Unmarshal(data, &art); err != nil {
		return ElioArtifact{}, fmt.Errorf("scene: decode elio artifact: %w", err)
	}
	if art.Version == 0 {
		art.Version = 1
	}
	if art.Version != 1 {
		return ElioArtifact{}, fmt.Errorf("scene: unsupported elio artifact version %d", art.Version)
	}
	if len(art.Kernels) == 0 || len(art.Graphs) == 0 {
		return ElioArtifact{}, fmt.Errorf("scene: elio artifact requires non-empty kernels and graphs")
	}
	return art, nil
}

// ComputeGraph attaches an Elio pass graph (with its precompiled module or
// decoded ElioArtifact) to a Scene so both WebGPU compute and WebGL2 gather
// execute it before rendering and publish its exports as `gosx:elio:<id>:<export>`.
type ComputeGraph struct {
	ID       string            `json:"id"`
	Artifact *ElioArtifact     `json:"-"`
	Module   map[string]any    `json:"module,omitempty"`
	Tier     string            `json:"tier,omitempty"`
	Params   map[string]any    `json:"params,omitempty"`
	Nodes    map[string]string `json:"nodes,omitempty"`
	Tween    *float64          `json:"tween,omitempty"`
	Enabled  *bool             `json:"enabled,omitempty"`
}

// ComputeGraphIR is the lowered wire representation of one ComputeGraph.
type ComputeGraphIR struct {
	ID      string            `json:"id"`
	Module  map[string]any    `json:"module,omitempty"`
	Tier    string            `json:"tier,omitempty"`
	Params  map[string]any    `json:"params,omitempty"`
	Nodes   map[string]string `json:"nodes,omitempty"`
	Tween   *float64          `json:"tween,omitempty"`
	Enabled *bool             `json:"enabled,omitempty"`
}

func (g ComputeGraph) sceneIR() ComputeGraphIR {
	ir := ComputeGraphIR{
		ID:    strings.TrimSpace(g.ID),
		Tier:  strings.TrimSpace(g.Tier),
		Tween: g.Tween,
	}
	if g.Enabled != nil {
		v := *g.Enabled
		ir.Enabled = &v
	}
	if g.Module != nil {
		ir.Module = maps.Clone(g.Module)
	} else if g.Artifact != nil {
		ir.Module = map[string]any{
			"sha256":  g.Artifact.SHA256,
			"kernels": maps.Clone(g.Artifact.Kernels),
			"graphs":  maps.Clone(g.Artifact.Graphs),
		}
	}
	if g.Params != nil {
		ir.Params = maps.Clone(g.Params)
	}
	if g.Nodes != nil {
		ir.Nodes = maps.Clone(g.Nodes)
	}
	return ir
}

func computeGraphsSceneIR(graphs []ComputeGraph) []ComputeGraphIR {
	if len(graphs) == 0 {
		return nil
	}
	out := make([]ComputeGraphIR, 0, len(graphs))
	for _, g := range graphs {
		out = append(out, g.sceneIR())
	}
	return out
}

func legacyComputeGraphs(graphs []ComputeGraphIR) []map[string]any {
	if len(graphs) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(graphs))
	for _, g := range graphs {
		entry := map[string]any{
			"id": g.ID,
		}
		if g.Module != nil {
			entry["module"] = g.Module
		}
		if g.Tier != "" {
			entry["tier"] = g.Tier
		}
		if g.Params != nil {
			entry["params"] = g.Params
		}
		if g.Nodes != nil {
			entry["nodes"] = g.Nodes
		}
		if g.Tween != nil {
			entry["tween"] = *g.Tween
		}
		if g.Enabled != nil {
			entry["enabled"] = *g.Enabled
		}
		out = append(out, entry)
	}
	return out
}
