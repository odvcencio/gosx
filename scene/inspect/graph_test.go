package inspect

import (
	"strings"
	"testing"
)

func TestMaterialGraphCompileDeterministicAndShared(t *testing.T) {
	g := MaterialGraph{Nodes: []ShaderNode{
		{ID: "shared", Op: "constant", Value: [3]float64{0.2, 0.3, 0.4}},
		{ID: "twice", Op: "add", Inputs: []string{"shared", "shared"}},
		{ID: "result", Op: "dot", Inputs: []string{"twice", "shared"}},
	}, Output: "result"}
	w, s, err := g.Compile()
	if err != nil {
		t.Fatal(err)
	}
	w2, s2, err := g.Compile()
	if err != nil || w != w2 || s != s2 {
		t.Fatalf("not deterministic: %v", err)
	}
	if !strings.Contains(w, "fn gosxSurface(uv: vec2<f32>, time: f32)") || !strings.Contains(s, "vec3 gosxSurface(vec2 uv, float time)") {
		t.Fatal("missing shader functions")
	}
	if strings.Count(w, "let n0:") != 1 || strings.Count(s, "vec3 n0 =") != 1 {
		t.Fatal("shared node emitted more than once")
	}
}

func TestMaterialGraphCompileValidation(t *testing.T) {
	cases := []MaterialGraph{
		{Nodes: []ShaderNode{{ID: "a", Op: "add"}}, Output: "a"},
		{Nodes: []ShaderNode{{ID: "a", Op: "constant"}, {ID: "a", Op: "constant"}}, Output: "a"},
		{Nodes: []ShaderNode{{ID: "a", Op: "add", Inputs: []string{"missing", "missing"}}}, Output: "a"},
		{Nodes: []ShaderNode{{ID: "a", Op: "sin", Inputs: []string{"b"}}, {ID: "b", Op: "sin", Inputs: []string{"a"}}}, Output: "a"},
		{Nodes: []ShaderNode{{ID: "a", Op: "evil"}}, Output: "a"},
	}
	for i, g := range cases {
		if _, _, err := g.Compile(); err == nil {
			t.Errorf("case %d unexpectedly compiled", i)
		}
	}
	nodes := make([]ShaderNode, 257)
	for i := range nodes {
		nodes[i] = ShaderNode{ID: "x", Op: "constant"}
	}
	if _, _, err := (MaterialGraph{Nodes: nodes, Output: "x"}).Compile(); err == nil {
		t.Fatal("oversized graph compiled")
	}
}
