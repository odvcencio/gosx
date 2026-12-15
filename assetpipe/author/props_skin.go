package author

import (
	"fmt"
	"math"

	"m31labs.dev/gosx/assetpipe/gltfedit"
)

// DocumentWithSkin builds the prop document like Document, then skins the
// props named in names so they flex across the joints of sk. The source
// geometry is already in the host's bind space: each selected prop's
// Mesh.Skin[i] holds vertex i's joint influences in the host's bind space,
// and sk's joint bind positions are in that same space. Unselected props
// keep the rigid Document behaviour. The input prop set and skeleton are
// not mutated.
func (s *PropSet) DocumentWithSkin(sk *Skeleton, names ...string) (*gltfedit.Document, error) {
	if s == nil {
		return nil, fmt.Errorf("author: nil PropSet")
	}
	d, err := s.Document()
	if err != nil {
		return nil, err
	}
	if len(names) == 0 {
		return d, nil
	}
	if sk == nil {
		return nil, fmt.Errorf("author: missing skeleton")
	}
	if n := len(sk.Joints); n < 1 || n > 256 {
		return nil, fmt.Errorf("author: skeleton has %d joints, want 1..256", n)
	}
	seenJoint := make(map[string]bool, len(sk.Joints))
	for i, j := range sk.Joints {
		if j.Name == "" {
			return nil, fmt.Errorf("author: skeleton joint %d has an empty name", i)
		}
		if seenJoint[j.Name] {
			return nil, fmt.Errorf("author: duplicate skeleton joint name %q", j.Name)
		}
		seenJoint[j.Name] = true
		for c := 0; c < 3; c++ {
			if v := j.Bind[c]; math.IsNaN(v) || math.IsInf(v, 0) {
				return nil, fmt.Errorf("author: skeleton joint %q bind component %d is not finite", j.Name, c)
			}
		}
		if i == 0 {
			if j.Parent != -1 {
				return nil, fmt.Errorf("author: skeleton root must be joint 0 with parent -1, got parent %d for %q", j.Parent, j.Name)
			}
		} else if j.Parent < 0 || j.Parent >= i {
			return nil, fmt.Errorf("author: skeleton joint %q parent %d must precede it (index %d)", j.Name, j.Parent, i)
		}
	}
	selected := make(map[string]bool, len(names))
	for _, name := range names {
		if selected[name] {
			return nil, fmt.Errorf("author: duplicate requested prop name %q", name)
		}
		selected[name] = true
	}
	byName := make(map[string]int, len(s.Props))
	for i, p := range s.Props {
		if _, dup := byName[p.Name]; dup {
			return nil, fmt.Errorf("author: duplicate prop name %q", p.Name)
		}
		byName[p.Name] = i
	}
	for _, name := range names {
		if _, ok := byName[name]; !ok {
			return nil, fmt.Errorf("author: no prop named %q", name)
		}
	}
	for i, p := range s.Props {
		if !selected[p.Name] {
			continue
		}
		n := len(p.Mesh.P)
		if len(p.Mesh.Skin) != n {
			return nil, fmt.Errorf("author: prop %q skin influence count %d does not match vertex count %d", p.Name, len(p.Mesh.Skin), n)
		}
		joints := make([]int32, 0, 4*n)
		weights := make([]float64, 0, 4*n)
		for v := 0; v < n; v++ {
			inf := p.Mesh.Skin[v]
			sum := 0.0
			for k := 0; k < 4; k++ {
				if j := inf.Joint[k]; j < 0 || j >= len(sk.Joints) {
					return nil, fmt.Errorf("author: prop %q vertex %d slot %d joint %d outside [0,%d)", p.Name, v, k, j, len(sk.Joints))
				}
				w := inf.Weight[k]
				if math.IsNaN(w) || math.IsInf(w, 0) || w < 0 {
					return nil, fmt.Errorf("author: prop %q vertex %d slot %d weight %v is invalid", p.Name, v, k, w)
				}
				sum += w
				j := inf.Joint[k]
				if w == 0 {
					j = 0
				}
				joints = append(joints, int32(j))
				weights = append(weights, w)
			}
			if math.Abs(sum-1) > 1e-5 {
				return nil, fmt.Errorf("author: prop %q vertex %d weights sum to %v, want 1", p.Name, v, sum)
			}
		}
		jID, err := d.AddAccessorInts(joints, "VEC4", gltfedit.ComponentUnsignedByte, false, gltfedit.TargetArrayBuffer)
		if err != nil {
			return nil, err
		}
		wID, err := d.AddAccessor(weights, "VEC4", gltfedit.ComponentFloat, false, gltfedit.TargetArrayBuffer)
		if err != nil {
			return nil, err
		}
		d.Meshes[i].Primitives[0].Attributes["JOINTS_0"] = jID
		d.Meshes[i].Primitives[0].Attributes["WEIGHTS_0"] = wID
		zero := 0
		d.Nodes[i].Skin = &zero
	}
	base := len(d.Nodes)
	children := make([][]int, len(sk.Joints))
	for k, c := range sk.Joints {
		if c.Parent >= 0 {
			children[c.Parent] = append(children[c.Parent], base+k)
		}
	}
	for i, j := range sk.Joints {
		t := j.Bind
		if j.Parent >= 0 {
			t = j.Bind.Sub(sk.Joints[j.Parent].Bind)
		}
		d.AddNode(gltfedit.Node{Name: j.Name, Translation: []float64{t[0], t[1], t[2]}, Children: children[i]})
	}
	var inv []float64
	jointList := make([]int, 0, len(sk.Joints))
	for i, j := range sk.Joints {
		inv = append(inv, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -j.Bind[0], -j.Bind[1], -j.Bind[2], 1)
		jointList = append(jointList, base+i)
	}
	ibm, err := d.AddAccessor(inv, "MAT4", gltfedit.ComponentFloat, false, 0)
	if err != nil {
		return nil, err
	}
	root := base
	d.Skins = []gltfedit.Skin{{InverseBindMatrices: &ibm, Joints: jointList, Skeleton: &root}}
	d.Scenes[0].Nodes = append(d.Scenes[0].Nodes, base)
	d.MarkSkinsChanged()
	d.MarkScenesChanged()
	d.MarkNodesChanged()
	return d, nil
}
