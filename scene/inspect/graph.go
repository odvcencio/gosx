package inspect

import (
	"fmt"
	"math"
	"strconv"
	"strings"
)

type MaterialGraph struct {
	Nodes  []ShaderNode `json:"nodes"`
	Output string       `json:"output"`
}

type ShaderNode struct {
	ID     string     `json:"id"`
	Op     string     `json:"op"`
	Inputs []string   `json:"inputs"`
	Value  [3]float64 `json:"value"`
}

func (g MaterialGraph) Compile() (wgsl string, glsl string, err error) {
	if len(g.Nodes) > 256 {
		return "", "", fmt.Errorf("graph exceeds 256 nodes")
	}
	byID := make(map[string]ShaderNode, len(g.Nodes))
	for _, n := range g.Nodes {
		if n.ID == "" {
			return "", "", fmt.Errorf("node ID is empty")
		}
		if _, ok := byID[n.ID]; ok {
			return "", "", fmt.Errorf("duplicate node ID %q", n.ID)
		}
		byID[n.ID] = n
	}
	if _, ok := byID[g.Output]; !ok {
		return "", "", fmt.Errorf("unknown output node")
	}
	for _, n := range g.Nodes {
		arity, ok := graphArity[n.Op]
		if !ok {
			return "", "", fmt.Errorf("unknown op %q", n.Op)
		}
		if len(n.Inputs) != arity {
			return "", "", fmt.Errorf("node %q op %q expects %d inputs", n.ID, n.Op, arity)
		}
		for _, x := range n.Value {
			if math.IsNaN(x) || math.IsInf(x, 0) || math.Abs(x) > 1e6 {
				return "", "", fmt.Errorf("node %q has invalid value", n.ID)
			}
		}
		for _, id := range n.Inputs {
			if _, ok := byID[id]; !ok {
				return "", "", fmt.Errorf("node %q references unknown node", n.ID)
			}
		}
	}
	state := map[string]uint8{}
	var order []ShaderNode
	var visit func(string) error
	visit = func(id string) error {
		if state[id] == 1 {
			return fmt.Errorf("graph contains cycle")
		}
		if state[id] == 2 {
			return nil
		}
		state[id] = 1
		for _, dep := range byID[id].Inputs {
			if err := visit(dep); err != nil {
				return err
			}
		}
		state[id] = 2
		order = append(order, byID[id])
		return nil
	}
	// Validate cycles in every component, including unreachable nodes.
	for _, n := range g.Nodes {
		if err := visit(n.ID); err != nil {
			return "", "", err
		}
	}
	// Emit only nodes reachable from output in stable topological order.
	reachable := map[string]bool{}
	var mark func(string)
	mark = func(id string) {
		if reachable[id] {
			return
		}
		reachable[id] = true
		for _, d := range byID[id].Inputs {
			mark(d)
		}
	}
	mark(g.Output)
	var w, s strings.Builder
	w.WriteString("fn gosxSurface(uv: vec2<f32>, time: f32) -> vec3<f32> {\n")
	s.WriteString("vec3 gosxSurface(vec2 uv, float time) {\n")
	names := map[string]string{}
	for _, n := range order {
		if !reachable[n.ID] {
			continue
		}
		name := fmt.Sprintf("n%d", len(names))
		names[n.ID] = name
		args := make([]string, len(n.Inputs))
		for i, d := range n.Inputs {
			args[i] = names[d]
		}
		we, se := graphExpr(n, args)
		w.WriteString("  let " + name + ": vec3<f32> = " + we + ";\n")
		s.WriteString("  vec3 " + name + " = " + se + ";\n")
	}
	w.WriteString("  return " + names[g.Output] + ";\n}\n")
	s.WriteString("  return " + names[g.Output] + ";\n}\n")
	return w.String(), s.String(), nil
}

var graphArity = map[string]int{"constant": 0, "uv": 0, "time": 0, "add": 2, "sub": 2, "mul": 2, "min": 2, "max": 2, "mix": 3, "sin": 1, "abs": 1, "normalize": 1, "clamp01": 1, "dot": 2}

func graphExpr(n ShaderNode, a []string) (string, string) {
	v := [3]string{}
	for i, x := range n.Value {
		v[i] = strconv.FormatFloat(x, 'g', -1, 64)
	}
	vecW := "vec3<f32>(" + v[0] + ", " + v[1] + ", " + v[2] + ")"
	vecS := "vec3(" + v[0] + ", " + v[1] + ", " + v[2] + ")"
	switch n.Op {
	case "constant":
		return vecW, vecS
	case "uv":
		return "vec3<f32>(uv, 0.0)", "vec3(uv, 0.0)"
	case "time":
		return "vec3<f32>(time)", "vec3(time)"
	case "add":
		return "(" + a[0] + " + " + a[1] + ")", "(" + a[0] + " + " + a[1] + ")"
	case "sub":
		return "(" + a[0] + " - " + a[1] + ")", "(" + a[0] + " - " + a[1] + ")"
	case "mul":
		return "(" + a[0] + " * " + a[1] + ")", "(" + a[0] + " * " + a[1] + ")"
	case "min", "max":
		return n.Op + "(" + a[0] + ", " + a[1] + ")", n.Op + "(" + a[0] + ", " + a[1] + ")"
	case "mix":
		return "mix(" + a[0] + ", " + a[1] + ", " + a[2] + ")", "mix(" + a[0] + ", " + a[1] + ", " + a[2] + ")"
	case "sin", "abs":
		return n.Op + "(" + a[0] + ")", n.Op + "(" + a[0] + ")"
	case "normalize":
		return "(" + a[0] + " * inverseSqrt(max(dot(" + a[0] + ", " + a[0] + "), 1e-20)))", "(" + a[0] + " * inversesqrt(max(dot(" + a[0] + ", " + a[0] + "), 1e-20)))"
	case "clamp01":
		return "clamp(" + a[0] + ", vec3<f32>(0.0), vec3<f32>(1.0))", "clamp(" + a[0] + ", vec3(0.0), vec3(1.0))"
	case "dot":
		return "vec3<f32>(dot(" + a[0] + ", " + a[1] + "))", "vec3(dot(" + a[0] + ", " + a[1] + "))"
	}
	return vecW, vecS
}
