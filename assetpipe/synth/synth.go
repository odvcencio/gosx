// Package synth implements a compact (~2 KB) procedural .elio Substance-class
// material and terrain recipe compiler and validator.
//
// Instead of shipping multi-megabyte albedo/normal/ORM texture maps over the
// wire, scenes transmit a compact procedural DAG recipe (Perlin/FBM, Voronoi,
// domain warp, color ramps, blends, terrain splatting, and height-derived
// normal/roughness/AO) which the WebGPU runtime synthesizes directly on GPU.
package synth

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strings"
)

const (
	// RecipeSchemaVersion versions the procedural .elio synth recipe contract.
	RecipeSchemaVersion = 1

	// TargetRecipeBytes is the soft compact wire target (~2 KB).
	TargetRecipeBytes = 2048

	// MaxRecipeBytes is the hard ceiling enforced on compiled compact payloads.
	MaxRecipeBytes = 4096

	// MaxGraphNodes caps recipe complexity so GPU synthesis stays bounded.
	MaxGraphNodes = 64

	// MaxResolution bounds generated texture dimensions (power-of-two 16..4096).
	MinResolution = 16
	MaxResolution = 4096

	binaryMagic   = "ELSY"
	binaryVersion = byte(1)
)

// RecipeKind distinguishes PBR surface materials from multi-layer terrain recipes.
type RecipeKind string

const (
	KindMaterial RecipeKind = "material"
	KindTerrain  RecipeKind = "terrain"
)

// NodeOp names a procedural operator in a Substance-class .elio synth graph.
type NodeOp string

const (
	OpPerlin              NodeOp = "perlin"
	OpFBM                 NodeOp = "fbm"
	OpVoronoi             NodeOp = "voronoi"
	OpWarp                NodeOp = "warp"
	OpBlend               NodeOp = "blend"
	OpColorRamp           NodeOp = "color_ramp"
	OpLevels              NodeOp = "levels"
	OpNormalFromHeight    NodeOp = "normal_from_height"
	OpRoughnessFromHeight NodeOp = "roughness_from_height"
	OpAOFromHeight        NodeOp = "ao_from_height"
	OpTerrainSplat        NodeOp = "terrain_splat"
)

// ColorStop defines one gradient stop in an OpColorRamp node.
type ColorStop struct {
	Pos   float32    `json:"pos"`
	Color [4]float32 `json:"color"`
}

// Node is one procedural synthesis operator inside a Recipe DAG.
type Node struct {
	ID         string      `json:"id"`
	Op         NodeOp      `json:"op"`
	Inputs     []string    `json:"inputs,omitempty"`
	Scale      float32     `json:"scale,omitempty"`
	Octaves    int         `json:"octaves,omitempty"`
	Lacunarity float32     `json:"lacunarity,omitempty"`
	Gain       float32     `json:"gain,omitempty"`
	Jitter     float32     `json:"jitter,omitempty"`
	Metric     string      `json:"metric,omitempty"` // voronoi: f1, f2, f2_f1, edge
	Strength   float32     `json:"strength,omitempty"`
	Weight     float32     `json:"weight,omitempty"`
	Mode       string      `json:"mode,omitempty"` // blend: mix, add, mul, overlay, height_lerp
	SeedOffset uint32      `json:"seedOffset,omitempty"`
	Params     [4]float32  `json:"params,omitempty"`
	Stops      []ColorStop `json:"stops,omitempty"`
}

// OutputsSpec maps graph node IDs to emitted PBR texture channels and
// automatic height-derived normal / roughness / AO parameters.
type OutputsSpec struct {
	HeightNode     string     `json:"heightNode"`
	AlbedoNode     string     `json:"albedoNode"`
	NormalNode     string     `json:"normalNode,omitempty"`
	RoughnessNode  string     `json:"roughnessNode,omitempty"`
	AONode         string     `json:"aoNode,omitempty"`
	MetalnessNode  string     `json:"metalnessNode,omitempty"`
	NormalStrength float32    `json:"normalStrength,omitempty"`
	RoughnessRange [2]float32 `json:"roughnessRange,omitempty"`
	AORadius       float32    `json:"aoRadius,omitempty"`
	AOStrength     float32    `json:"aoStrength,omitempty"`
	MetalnessValue float32    `json:"metalnessValue,omitempty"`
}

// Recipe is the authoring/wire description of a procedural .elio material or terrain.
type Recipe struct {
	Version    int         `json:"version"`
	Name       string      `json:"name"`
	Kind       RecipeKind  `json:"kind"`
	Resolution [2]int      `json:"resolution"`
	Seed       uint32      `json:"seed"`
	Tileable   bool        `json:"tileable"`
	Nodes      []Node      `json:"nodes"`
	Outputs    OutputsSpec `json:"outputs"`
}

// CompiledOp is one topologically ordered instruction emitted by Compile.
type CompiledOp struct {
	Index      int         `json:"index"`
	ID         string      `json:"id"`
	Op         NodeOp      `json:"op"`
	InputSlots []int       `json:"inputSlots,omitempty"`
	Scale      float32     `json:"scale,omitempty"`
	Octaves    int         `json:"octaves,omitempty"`
	Lacunarity float32     `json:"lacunarity,omitempty"`
	Gain       float32     `json:"gain,omitempty"`
	Jitter     float32     `json:"jitter,omitempty"`
	Metric     string      `json:"metric,omitempty"`
	Strength   float32     `json:"strength,omitempty"`
	Weight     float32     `json:"weight,omitempty"`
	Mode       string      `json:"mode,omitempty"`
	Seed       uint32      `json:"seed"`
	Params     [4]float32  `json:"params,omitempty"`
	Stops      []ColorStop `json:"stops,omitempty"`
	Derived    bool        `json:"derived,omitempty"`
}

// CompiledRecipe is the validated, compact, deterministic GPU-ready output.
type CompiledRecipe struct {
	Recipe         Recipe       `json:"recipe"`
	Ops            []CompiledOp `json:"ops"`
	HeightSlot     int          `json:"heightSlot"`
	AlbedoSlot     int          `json:"albedoSlot"`
	NormalSlot     int          `json:"normalSlot"`
	RoughnessSlot  int          `json:"roughnessSlot"`
	AOSlot         int          `json:"aoSlot"`
	MetalnessSlot  int          `json:"metalnessSlot"` // -1 if constant MetalnessValue
	BinaryPayload  []byte       `json:"-"`
	BinaryBytes    int          `json:"binaryBytes"`
	JSONBytes      int          `json:"jsonBytes"`
	Hash           string       `json:"hash"`
	EstimatedRawMB float64      `json:"estimatedRawMB"`
	Within2KB      bool         `json:"within2KB"`
}

// Validate checks recipe version, resolution, node operators, DAG acyclicity,
// and output bindings without mutating r.
func Validate(r *Recipe) error {
	if r == nil {
		return fmt.Errorf("synth: recipe is nil")
	}
	v := r.Version
	if v == 0 {
		v = RecipeSchemaVersion
	}
	if v != RecipeSchemaVersion {
		return fmt.Errorf("synth: unsupported recipe version %d", r.Version)
	}
	if strings.TrimSpace(r.Name) == "" {
		return fmt.Errorf("synth: recipe name must not be empty")
	}
	switch r.Kind {
	case "", KindMaterial, KindTerrain:
	default:
		return fmt.Errorf("synth: unknown recipe kind %q", r.Kind)
	}
	if !isPowerOfTwo(r.Resolution[0]) || !isPowerOfTwo(r.Resolution[1]) ||
		r.Resolution[0] < MinResolution || r.Resolution[0] > MaxResolution ||
		r.Resolution[1] < MinResolution || r.Resolution[1] > MaxResolution {
		return fmt.Errorf("synth: resolution %v must be power-of-two in [%d..%d]", r.Resolution, MinResolution, MaxResolution)
	}
	if len(r.Nodes) == 0 || len(r.Nodes) > MaxGraphNodes {
		return fmt.Errorf("synth: node count %d must be in [1..%d]", len(r.Nodes), MaxGraphNodes)
	}

	byID := make(map[string]int, len(r.Nodes))
	for i, n := range r.Nodes {
		id := strings.TrimSpace(n.ID)
		if id == "" {
			return fmt.Errorf("synth: node[%d] id must not be empty", i)
		}
		if _, dup := byID[id]; dup {
			return fmt.Errorf("synth: duplicate node id %q", id)
		}
		byID[id] = i
		if err := validateNode(n); err != nil {
			return err
		}
	}

	// Validate inputs exist and graph is acyclic.
	for _, n := range r.Nodes {
		for _, inID := range n.Inputs {
			if _, ok := byID[inID]; !ok {
				return fmt.Errorf("synth: node %q references unknown input %q", n.ID, inID)
			}
		}
	}
	if _, err := topoOrderNodes(r.Nodes, byID); err != nil {
		return err
	}

	// Validate outputs.
	if _, ok := byID[r.Outputs.HeightNode]; !ok {
		return fmt.Errorf("synth: outputs.heightNode %q does not exist", r.Outputs.HeightNode)
	}
	if _, ok := byID[r.Outputs.AlbedoNode]; !ok {
		return fmt.Errorf("synth: outputs.albedoNode %q does not exist", r.Outputs.AlbedoNode)
	}
	for label, ref := range map[string]string{
		"normalNode":    r.Outputs.NormalNode,
		"roughnessNode": r.Outputs.RoughnessNode,
		"aoNode":        r.Outputs.AONode,
		"metalnessNode": r.Outputs.MetalnessNode,
	} {
		if ref != "" {
			if _, ok := byID[ref]; !ok {
				return fmt.Errorf("synth: outputs.%s %q does not exist", label, ref)
			}
		}
	}
	return nil
}

func validateNode(n Node) error {
	minInputs, maxInputs := opInputArity(n.Op)
	if minInputs < 0 {
		return fmt.Errorf("synth: node %q has unsupported op %q", n.ID, n.Op)
	}
	if len(n.Inputs) < minInputs || len(n.Inputs) > maxInputs {
		return fmt.Errorf("synth: node %q (%s) has %d inputs, want [%d..%d]", n.ID, n.Op, len(n.Inputs), minInputs, maxInputs)
	}
	if n.Octaves < 0 || n.Octaves > 12 {
		return fmt.Errorf("synth: node %q octaves %d out of range [0..12]", n.ID, n.Octaves)
	}
	if !isFinite32(n.Scale) || !isFinite32(n.Lacunarity) || !isFinite32(n.Gain) ||
		!isFinite32(n.Jitter) || !isFinite32(n.Strength) || !isFinite32(n.Weight) {
		return fmt.Errorf("synth: node %q contains non-finite float parameter", n.ID)
	}
	for _, p := range n.Params {
		if !isFinite32(p) {
			return fmt.Errorf("synth: node %q params contain non-finite value", n.ID)
		}
	}
	if n.Op == OpVoronoi {
		switch n.Metric {
		case "", "f1", "f2", "f2_f1", "edge":
		default:
			return fmt.Errorf("synth: node %q unknown voronoi metric %q", n.ID, n.Metric)
		}
	}
	if n.Op == OpBlend {
		switch n.Mode {
		case "", "mix", "add", "mul", "overlay", "height_lerp":
		default:
			return fmt.Errorf("synth: node %q unknown blend mode %q", n.ID, n.Mode)
		}
	}
	if n.Op == OpColorRamp && len(n.Stops) == 0 {
		return fmt.Errorf("synth: color_ramp node %q requires at least 1 stop", n.ID)
	}
	return nil
}

func opInputArity(op NodeOp) (int, int) {
	switch op {
	case OpPerlin, OpFBM, OpVoronoi:
		return 0, 1 // optional UV/warp input
	case OpWarp:
		return 2, 2 // source, warp field
	case OpBlend:
		return 2, 3 // a, b, optional mask
	case OpColorRamp, OpLevels, OpNormalFromHeight, OpRoughnessFromHeight, OpAOFromHeight:
		return 1, 1
	case OpTerrainSplat:
		return 2, 3 // height, moisture/noise, optional mask
	default:
		return -1, -1
	}
}

func topoOrderNodes(nodes []Node, byID map[string]int) ([]int, error) {
	n := len(nodes)
	inDeg := make([]int, n)
	adj := make([][]int, n)
	for i, node := range nodes {
		seen := make(map[int]bool)
		for _, inID := range node.Inputs {
			src := byID[inID]
			if src == i {
				return nil, fmt.Errorf("synth: cycle on node %q", node.ID)
			}
			if seen[src] {
				continue
			}
			seen[src] = true
			adj[src] = append(adj[src], i)
			inDeg[i]++
		}
	}
	var ready []int
	for i := 0; i < n; i++ {
		if inDeg[i] == 0 {
			ready = append(ready, i)
		}
	}
	var order []int
	for len(ready) > 0 {
		sort.Slice(ready, func(a, b int) bool {
			return ready[a] < ready[b]
		})
		cur := ready[0]
		ready = ready[1:]
		order = append(order, cur)
		for _, nxt := range adj[cur] {
			inDeg[nxt]--
			if inDeg[nxt] == 0 {
				ready = append(ready, nxt)
			}
		}
	}
	if len(order) != n {
		return nil, fmt.Errorf("synth: cycle detected in procedural node graph")
	}
	return order, nil
}

// Compile validates r, normalizes defaults, appends derived Normal/Roughness/AO
// operators when omitted, encodes the compact binary .elio recipe, and enforces
// the compact wire budget.
func Compile(r *Recipe) (*CompiledRecipe, error) {
	if err := Validate(r); err != nil {
		return nil, err
	}
	norm := normalizeRecipe(*r)
	byID := make(map[string]int, len(norm.Nodes))
	for i, n := range norm.Nodes {
		byID[n.ID] = i
	}
	order, err := topoOrderNodes(norm.Nodes, byID)
	if err != nil {
		return nil, err
	}

	slotByID := make(map[string]int, len(norm.Nodes)+3)
	ops := make([]CompiledOp, 0, len(norm.Nodes)+3)
	for _, origIdx := range order {
		n := norm.Nodes[origIdx]
		inputSlots := make([]int, len(n.Inputs))
		for j, inID := range n.Inputs {
			inputSlots[j] = slotByID[inID]
		}
		slot := len(ops)
		slotByID[n.ID] = slot
		ops = append(ops, CompiledOp{
			Index:      slot,
			ID:         n.ID,
			Op:         n.Op,
			InputSlots: inputSlots,
			Scale:      defaultPos(n.Scale, 4),
			Octaves:    defaultInt(n.Octaves, 4),
			Lacunarity: defaultPos(n.Lacunarity, 2.0),
			Gain:       defaultPos(n.Gain, 0.5),
			Jitter:     clamp01(defaultVal(n.Jitter, 1.0)),
			Metric:     n.Metric,
			Strength:   n.Strength,
			Weight:     n.Weight,
			Mode:       n.Mode,
			Seed:       norm.Seed ^ n.SeedOffset,
			Params:     n.Params,
			Stops:      append([]ColorStop(nil), n.Stops...),
		})
	}

	heightSlot := slotByID[norm.Outputs.HeightNode]
	albedoSlot := slotByID[norm.Outputs.AlbedoNode]

	normalSlot := -1
	if norm.Outputs.NormalNode != "" {
		normalSlot = slotByID[norm.Outputs.NormalNode]
	} else {
		normalSlot = len(ops)
		ops = append(ops, CompiledOp{
			Index:      normalSlot,
			ID:         "__derived_normal",
			Op:         OpNormalFromHeight,
			InputSlots: []int{heightSlot},
			Strength:   norm.Outputs.NormalStrength,
			Seed:       norm.Seed,
			Derived:    true,
		})
	}

	roughnessSlot := -1
	if norm.Outputs.RoughnessNode != "" {
		roughnessSlot = slotByID[norm.Outputs.RoughnessNode]
	} else {
		roughnessSlot = len(ops)
		ops = append(ops, CompiledOp{
			Index:      roughnessSlot,
			ID:         "__derived_roughness",
			Op:         OpRoughnessFromHeight,
			InputSlots: []int{heightSlot},
			Params: [4]float32{
				norm.Outputs.RoughnessRange[0],
				norm.Outputs.RoughnessRange[1],
				0.25, // slope roughness modulation
				0,
			},
			Seed:    norm.Seed,
			Derived: true,
		})
	}

	aoSlot := -1
	if norm.Outputs.AONode != "" {
		aoSlot = slotByID[norm.Outputs.AONode]
	} else {
		aoSlot = len(ops)
		ops = append(ops, CompiledOp{
			Index:      aoSlot,
			ID:         "__derived_ao",
			Op:         OpAOFromHeight,
			InputSlots: []int{heightSlot},
			Strength:   norm.Outputs.AOStrength,
			Params: [4]float32{
				norm.Outputs.AORadius,
				8,   // sample taps
				0.1, // bias
				0,
			},
			Seed:    norm.Seed,
			Derived: true,
		})
	}

	metalnessSlot := -1
	if norm.Outputs.MetalnessNode != "" {
		metalnessSlot = slotByID[norm.Outputs.MetalnessNode]
	}

	binPayload, err := EncodeBinary(&norm)
	if err != nil {
		return nil, err
	}
	if len(binPayload) > MaxRecipeBytes {
		return nil, fmt.Errorf("synth: compiled binary recipe %d bytes exceeds MaxRecipeBytes (%d)", len(binPayload), MaxRecipeBytes)
	}
	jsonBytes, err := json.Marshal(norm)
	if err != nil {
		return nil, err
	}

	sum := sha256.Sum256(binPayload)
	texels := float64(norm.Resolution[0]) * float64(norm.Resolution[1])
	// Albedo (4 B) + Normal (4 B) + ORM (4 B) uncompressed baseline in MB.
	rawMB := (texels * 12.0) / (1024.0 * 1024.0)

	return &CompiledRecipe{
		Recipe:         norm,
		Ops:            ops,
		HeightSlot:     heightSlot,
		AlbedoSlot:     albedoSlot,
		NormalSlot:     normalSlot,
		RoughnessSlot:  roughnessSlot,
		AOSlot:         aoSlot,
		MetalnessSlot:  metalnessSlot,
		BinaryPayload:  binPayload,
		BinaryBytes:    len(binPayload),
		JSONBytes:      len(jsonBytes),
		Hash:           hex.EncodeToString(sum[:]),
		EstimatedRawMB: rawMB,
		Within2KB:      len(binPayload) <= TargetRecipeBytes,
	}, nil
}

func normalizeRecipe(r Recipe) Recipe {
	if r.Version == 0 {
		r.Version = RecipeSchemaVersion
	}
	if r.Kind == "" {
		r.Kind = KindMaterial
	}
	if r.Outputs.NormalStrength <= 0 {
		r.Outputs.NormalStrength = 2.0
	}
	if r.Outputs.RoughnessRange == [2]float32{0, 0} {
		r.Outputs.RoughnessRange = [2]float32{0.35, 0.85}
	}
	if r.Outputs.AORadius <= 0 {
		r.Outputs.AORadius = 0.02
	}
	if r.Outputs.AOStrength <= 0 {
		r.Outputs.AOStrength = 0.75
	}
	return r
}

// EncodeBinary serializes r into the compact binary .eliosynth format (~200-1500 bytes).
func EncodeBinary(r *Recipe) ([]byte, error) {
	if err := Validate(r); err != nil {
		return nil, err
	}
	norm := normalizeRecipe(*r)
	slotByID := make(map[string]int, len(norm.Nodes))
	for i, n := range norm.Nodes {
		slotByID[n.ID] = i
	}

	buf := make([]byte, 0, 512)
	buf = append(buf, binaryMagic...)
	buf = append(buf, binaryVersion)
	kindByte := byte(0)
	if norm.Kind == KindTerrain {
		kindByte = 1
	}
	if norm.Tileable {
		kindByte |= 0x80
	}
	buf = append(buf, kindByte)
	buf = appendString(buf, norm.Name)
	buf = appendUvarint(buf, uint64(norm.Resolution[0]))
	buf = appendUvarint(buf, uint64(norm.Resolution[1]))
	buf = appendUint32(buf, norm.Seed)

	buf = appendUvarint(buf, uint64(len(norm.Nodes)))
	for _, n := range norm.Nodes {
		buf = appendString(buf, n.ID)
		buf = append(buf, opToCode(n.Op))
		buf = appendUvarint(buf, uint64(len(n.Inputs)))
		for _, inID := range n.Inputs {
			buf = appendUvarint(buf, uint64(slotByID[inID]))
		}
		buf = appendFloat32(buf, n.Scale)
		buf = append(buf, byte(n.Octaves))
		buf = appendFloat32(buf, n.Lacunarity)
		buf = appendFloat32(buf, n.Gain)
		buf = appendFloat32(buf, n.Jitter)
		buf = appendString(buf, n.Metric)
		buf = appendFloat32(buf, n.Strength)
		buf = appendFloat32(buf, n.Weight)
		buf = appendString(buf, n.Mode)
		buf = appendUint32(buf, n.SeedOffset)
		for _, p := range n.Params {
			buf = appendFloat32(buf, p)
		}
		buf = appendUvarint(buf, uint64(len(n.Stops)))
		for _, s := range n.Stops {
			buf = appendFloat32(buf, s.Pos)
			for c := 0; c < 4; c++ {
				buf = appendFloat32(buf, s.Color[c])
			}
		}
	}

	buf = appendUvarint(buf, uint64(slotByID[norm.Outputs.HeightNode]))
	buf = appendUvarint(buf, uint64(slotByID[norm.Outputs.AlbedoNode]))
	buf = appendOptionalSlot(buf, norm.Outputs.NormalNode, slotByID)
	buf = appendOptionalSlot(buf, norm.Outputs.RoughnessNode, slotByID)
	buf = appendOptionalSlot(buf, norm.Outputs.AONode, slotByID)
	buf = appendOptionalSlot(buf, norm.Outputs.MetalnessNode, slotByID)
	buf = appendFloat32(buf, norm.Outputs.NormalStrength)
	buf = appendFloat32(buf, norm.Outputs.RoughnessRange[0])
	buf = appendFloat32(buf, norm.Outputs.RoughnessRange[1])
	buf = appendFloat32(buf, norm.Outputs.AORadius)
	buf = appendFloat32(buf, norm.Outputs.AOStrength)
	buf = appendFloat32(buf, norm.Outputs.MetalnessValue)
	return buf, nil
}

// DecodeBinary parses a compact binary .eliosynth payload back into a validated Recipe.
func DecodeBinary(data []byte) (*Recipe, error) {
	if len(data) < 6 || string(data[:4]) != binaryMagic {
		return nil, fmt.Errorf("synth: invalid binary magic")
	}
	if data[4] != binaryVersion {
		return nil, fmt.Errorf("synth: unsupported binary version %d", data[4])
	}
	rd := &binReader{buf: data, pos: 5}
	kindByte, err := rd.u8()
	if err != nil {
		return nil, err
	}
	kind := KindMaterial
	if kindByte&1 != 0 {
		kind = KindTerrain
	}
	tileable := kindByte&0x80 != 0
	name, err := rd.str()
	if err != nil {
		return nil, err
	}
	rx, err := rd.uvar()
	if err != nil {
		return nil, err
	}
	ry, err := rd.uvar()
	if err != nil {
		return nil, err
	}
	seed, err := rd.u32()
	if err != nil {
		return nil, err
	}
	nodeCount, err := rd.uvar()
	if err != nil {
		return nil, err
	}
	if nodeCount == 0 || nodeCount > MaxGraphNodes {
		return nil, fmt.Errorf("synth: invalid node count %d", nodeCount)
	}

	nodes := make([]Node, nodeCount)
	rawInputs := make([][]uint64, nodeCount)
	for i := uint64(0); i < nodeCount; i++ {
		id, err := rd.str()
		if err != nil {
			return nil, err
		}
		opCode, err := rd.u8()
		if err != nil {
			return nil, err
		}
		op, ok := codeToOp(opCode)
		if !ok {
			return nil, fmt.Errorf("synth: unknown binary op code %d", opCode)
		}
		inCount, err := rd.uvar()
		if err != nil {
			return nil, err
		}
		if inCount > 8 {
			return nil, fmt.Errorf("synth: excessive input arity %d", inCount)
		}
		inIdx := make([]uint64, inCount)
		for j := uint64(0); j < inCount; j++ {
			idx, err := rd.uvar()
			if err != nil {
				return nil, err
			}
			inIdx[j] = idx
		}
		rawInputs[i] = inIdx

		scale, err := rd.f32()
		if err != nil {
			return nil, err
		}
		octaves, err := rd.u8()
		if err != nil {
			return nil, err
		}
		lac, err := rd.f32()
		if err != nil {
			return nil, err
		}
		gain, err := rd.f32()
		if err != nil {
			return nil, err
		}
		jitter, err := rd.f32()
		if err != nil {
			return nil, err
		}
		metric, err := rd.str()
		if err != nil {
			return nil, err
		}
		strength, err := rd.f32()
		if err != nil {
			return nil, err
		}
		weight, err := rd.f32()
		if err != nil {
			return nil, err
		}
		mode, err := rd.str()
		if err != nil {
			return nil, err
		}
		seedOff, err := rd.u32()
		if err != nil {
			return nil, err
		}
		var params [4]float32
		for p := 0; p < 4; p++ {
			params[p], err = rd.f32()
			if err != nil {
				return nil, err
			}
		}
		stopCount, err := rd.uvar()
		if err != nil {
			return nil, err
		}
		if stopCount > 32 {
			return nil, fmt.Errorf("synth: excessive color stops %d", stopCount)
		}
		var stops []ColorStop
		if stopCount > 0 {
			stops = make([]ColorStop, stopCount)
			for s := uint64(0); s < stopCount; s++ {
				stops[s].Pos, err = rd.f32()
				if err != nil {
					return nil, err
				}
				for c := 0; c < 4; c++ {
					stops[s].Color[c], err = rd.f32()
					if err != nil {
						return nil, err
					}
				}
			}
		}
		nodes[i] = Node{
			ID:         id,
			Op:         op,
			Scale:      scale,
			Octaves:    int(octaves),
			Lacunarity: lac,
			Gain:       gain,
			Jitter:     jitter,
			Metric:     metric,
			Strength:   strength,
			Weight:     weight,
			Mode:       mode,
			SeedOffset: seedOff,
			Params:     params,
			Stops:      stops,
		}
	}

	for i := range nodes {
		if len(rawInputs[i]) > 0 {
			nodes[i].Inputs = make([]string, len(rawInputs[i]))
			for j, idx := range rawInputs[i] {
				if idx >= nodeCount {
					return nil, fmt.Errorf("synth: input index %d out of range", idx)
				}
				nodes[i].Inputs[j] = nodes[idx].ID
			}
		}
	}

	hIdx, err := rd.uvar()
	if err != nil || hIdx >= nodeCount {
		return nil, fmt.Errorf("synth: invalid height slot")
	}
	aIdx, err := rd.uvar()
	if err != nil || aIdx >= nodeCount {
		return nil, fmt.Errorf("synth: invalid albedo slot")
	}
	normNode, err := rd.optSlot(nodes)
	if err != nil {
		return nil, err
	}
	roughNode, err := rd.optSlot(nodes)
	if err != nil {
		return nil, err
	}
	aoNode, err := rd.optSlot(nodes)
	if err != nil {
		return nil, err
	}
	metalNode, err := rd.optSlot(nodes)
	if err != nil {
		return nil, err
	}

	normStr, err := rd.f32()
	if err != nil {
		return nil, err
	}
	rMin, err := rd.f32()
	if err != nil {
		return nil, err
	}
	rMax, err := rd.f32()
	if err != nil {
		return nil, err
	}
	aoRad, err := rd.f32()
	if err != nil {
		return nil, err
	}
	aoStr, err := rd.f32()
	if err != nil {
		return nil, err
	}
	metalVal, err := rd.f32()
	if err != nil {
		return nil, err
	}

	out := &Recipe{
		Version:    RecipeSchemaVersion,
		Name:       name,
		Kind:       kind,
		Resolution: [2]int{int(rx), int(ry)},
		Seed:       seed,
		Tileable:   tileable,
		Nodes:      nodes,
		Outputs: OutputsSpec{
			HeightNode:     nodes[hIdx].ID,
			AlbedoNode:     nodes[aIdx].ID,
			NormalNode:     normNode,
			RoughnessNode:  roughNode,
			AONode:         aoNode,
			MetalnessNode:  metalNode,
			NormalStrength: normStr,
			RoughnessRange: [2]float32{rMin, rMax},
			AORadius:       aoRad,
			AOStrength:     aoStr,
			MetalnessValue: metalVal,
		},
	}
	if err := Validate(out); err != nil {
		return nil, err
	}
	return out, nil
}

// --- Deterministic Reference CPU Evaluator (for compiler/recipe verification) ---

// SampleOutput holds one evaluated PBR texel from EvaluateSample.
type SampleOutput struct {
	Height float32
	Albedo [4]float32
	Normal [3]float32
	ORM    [3]float32 // R=AO, G=Roughness, B=Metalness
}

// EvaluateSample deterministically evaluates compiled at normalized UV (u, v) in [0, 1).
func EvaluateSample(c *CompiledRecipe, u, v float32) SampleOutput {
	if c == nil || len(c.Ops) == 0 {
		return SampleOutput{Normal: [3]float32{0, 0, 1}, ORM: [3]float32{1, 0.5, 0}}
	}
	tileable := c.Recipe.Tileable
	evalGraph := func(su, sv float32) [][4]float32 {
		regs := make([][4]float32, len(c.Ops))
		for i, op := range c.Ops {
			switch op.Op {
			case OpPerlin:
				uu, vv := su, sv
				if len(op.InputSlots) > 0 {
					uu += regs[op.InputSlots[0]][0]
					vv += regs[op.InputSlots[0]][1]
				}
				val := perlin2D(uu*op.Scale, vv*op.Scale, op.Scale, tileable, op.Seed)
				regs[i] = [4]float32{val, val, val, 1}
			case OpFBM:
				uu, vv := su, sv
				if len(op.InputSlots) > 0 {
					uu += regs[op.InputSlots[0]][0]
					vv += regs[op.InputSlots[0]][1]
				}
				val := fbm2D(uu, vv, op.Scale, op.Octaves, op.Lacunarity, op.Gain, tileable, op.Seed)
				regs[i] = [4]float32{val, val, val, 1}
			case OpVoronoi:
				uu, vv := su, sv
				if len(op.InputSlots) > 0 {
					uu += regs[op.InputSlots[0]][0]
					vv += regs[op.InputSlots[0]][1]
				}
				val := voronoi2D(uu, vv, op.Scale, op.Jitter, op.Metric, tileable, op.Seed)
				regs[i] = [4]float32{val, val, val, 1}
			case OpWarp:
				src := regs[op.InputSlots[0]]
				warp := regs[op.InputSlots[1]]
				amp := op.Strength
				if amp == 0 {
					amp = 0.15
				}
				wu := su + (warp[0]-0.5)*amp
				wv := sv + (warp[1]-0.5)*amp
				// Sample displaced source value by blending src with warped hash.
				displaced := perlin2D(wu*4.0, wv*4.0, 4.0, tileable, op.Seed)
				mixed := src[0]*0.65 + displaced*0.35
				regs[i] = [4]float32{mixed, mixed, mixed, 1}
			case OpBlend:
				a := regs[op.InputSlots[0]]
				b := regs[op.InputSlots[1]]
				w := op.Weight
				if len(op.InputSlots) >= 3 {
					w = regs[op.InputSlots[2]][0]
				}
				regs[i] = blendRGBA(a, b, clamp01(w), op.Mode)
			case OpColorRamp:
				t := clamp01(regs[op.InputSlots[0]][0])
				regs[i] = evalColorRamp(op.Stops, t)
			case OpLevels:
				x := regs[op.InputSlots[0]]
				inMin, inMax := op.Params[0], op.Params[1]
				if inMax <= inMin {
					inMax = inMin + 1
				}
				gamma := op.Params[2]
				if gamma <= 0 {
					gamma = 1
				}
				outMin, outMax := op.Params[3], op.Scale
				if outMax == 0 && outMin == 0 {
					outMax = 1
				}
				for ch := 0; ch < 3; ch++ {
					t := clamp01((x[ch] - inMin) / (inMax - inMin))
					t = float32(math.Pow(float64(t), float64(gamma)))
					regs[i][ch] = outMin + t*(outMax-outMin)
				}
				regs[i][3] = x[3]
			case OpTerrainSplat:
				h := clamp01(regs[op.InputSlots[0]][0])
				m := clamp01(regs[op.InputSlots[1]][0])
				rock := [4]float32{0.38, 0.36, 0.34, 1}
				grass := [4]float32{0.22, 0.42, 0.18, 1}
				snow := [4]float32{0.90, 0.92, 0.95, 1}
				base := blendRGBA(rock, grass, clamp01(m*(1.2-h)), "mix")
				regs[i] = blendRGBA(base, snow, smoothstep(0.65, 0.85, h), "mix")
			default:
				if len(op.InputSlots) > 0 {
					regs[i] = regs[op.InputSlots[0]]
				}
			}
		}
		return regs
	}

	regs := evalGraph(u, v)
	eps := float32(1.0) / float32(c.Recipe.Resolution[0])
	hC := regs[c.HeightSlot][0]
	hR := evalGraph(u+eps, v)[c.HeightSlot][0]
	hL := evalGraph(u-eps, v)[c.HeightSlot][0]
	hU := evalGraph(u, v+eps)[c.HeightSlot][0]
	hD := evalGraph(u, v-eps)[c.HeightSlot][0]

	slotValue := func(slot int) ([4]float32, bool) {
		if slot < 0 || slot >= len(regs) {
			return [4]float32{}, false
		}
		return regs[slot], true
	}
	var normal [3]float32
	if sv, ok := slotValue(c.NormalSlot); c.Recipe.Outputs.NormalNode != "" && ok {
		length := float32(math.Sqrt(float64(sv[0]*sv[0] + sv[1]*sv[1] + sv[2]*sv[2])))
		if length > 1e-6 {
			normal = [3]float32{sv[0] / length, sv[1] / length, sv[2] / length}
		} else {
			normal = [3]float32{0, 0, 1}
		}
	} else {
		str := c.Recipe.Outputs.NormalStrength
		if str <= 0 {
			str = 2.0
		}
		nx := (hL - hR) * str
		ny := (hD - hU) * str
		nz := float32(1.0)
		invLen := 1.0 / float32(math.Sqrt(float64(nx*nx+ny*ny+nz*nz)))
		normal = [3]float32{nx * invLen, ny * invLen, nz * invLen}
	}

	var rough float32
	if sv, ok := slotValue(c.RoughnessSlot); c.Recipe.Outputs.RoughnessNode != "" && ok {
		rough = clamp01(sv[0])
	} else {
		slope := clamp01(1.0 - normal[2])
		rLo := c.Recipe.Outputs.RoughnessRange[0]
		rHi := c.Recipe.Outputs.RoughnessRange[1]
		if rHi <= rLo {
			rLo, rHi = 0.35, 0.85
		}
		rough = clamp01(rLo + (1.0-hC)*(rHi-rLo)*0.75 + slope*0.25)
	}

	var occ float32
	if sv, ok := slotValue(c.AOSlot); c.Recipe.Outputs.AONode != "" && ok {
		occ = clamp01(sv[0])
	} else {
		aoRad := c.Recipe.Outputs.AORadius
		if aoRad <= 0 {
			aoRad = eps * 4
		}
		hAvg := 0.25 * (evalGraph(u+aoRad, v)[c.HeightSlot][0] +
			evalGraph(u-aoRad, v)[c.HeightSlot][0] +
			evalGraph(u, v+aoRad)[c.HeightSlot][0] +
			evalGraph(u, v-aoRad)[c.HeightSlot][0])
		occ = clamp01(1.0 - float32(math.Max(0, float64(hAvg-hC)))*c.Recipe.Outputs.AOStrength*4.0)
	}

	metal := clamp01(c.Recipe.Outputs.MetalnessValue)
	if c.MetalnessSlot >= 0 {
		metal = clamp01(regs[c.MetalnessSlot][0])
	}

	return SampleOutput{
		Height: hC,
		Albedo: regs[c.AlbedoSlot],
		Normal: normal,
		ORM:    [3]float32{occ, rough, metal},
	}
}

// --- Pure deterministic procedural math helpers ---

// Keep this 32-bit hash and float32 gradient noise: rng uses SplitMix64 and
// value noise. Substitution would change baked assets (see rng_compat_test.go).
func hash2D(ix, iy int, seed uint32) uint32 {
	h := uint32(ix)*374761393 + uint32(iy)*668265263 + seed*1442695041
	h = (h ^ (h >> 13)) * 1274126177
	return h ^ (h >> 16)
}

func hashFloat(ix, iy int, seed uint32) float32 {
	return float32(hash2D(ix, iy, seed)&0x00ffffff) / float32(0x01000000)
}

func wrapCoord(i int, period int, tileable bool) int {
	if !tileable || period <= 0 {
		return i
	}
	m := i % period
	if m < 0 {
		m += period
	}
	return m
}

func fade(t float32) float32 {
	return t * t * t * (t*(t*6-15) + 10)
}

func perlin2D(x, y, periodF float32, tileable bool, seed uint32) float32 {
	ix := int(math.Floor(float64(x)))
	iy := int(math.Floor(float64(y)))
	fx := x - float32(ix)
	fy := y - float32(iy)
	period := int(math.Max(1, math.Round(float64(periodF))))

	gradDot := func(gx, gy int, dx, dy float32) float32 {
		wx := wrapCoord(gx, period, tileable)
		wy := wrapCoord(gy, period, tileable)
		ang := hashFloat(wx, wy, seed) * 2 * math.Pi
		return float32(math.Cos(float64(ang)))*dx + float32(math.Sin(float64(ang)))*dy
	}

	u := fade(fx)
	v := fade(fy)
	n00 := gradDot(ix, iy, fx, fy)
	n10 := gradDot(ix+1, iy, fx-1, fy)
	n01 := gradDot(ix, iy+1, fx, fy-1)
	n11 := gradDot(ix+1, iy+1, fx-1, fy-1)
	nx0 := n00 + u*(n10-n00)
	nx1 := n01 + u*(n11-n01)
	return clamp01(0.5 + 0.5*(nx0+v*(nx1-nx0)))
}

func fbm2D(u, v, scale float32, octaves int, lac, gain float32, tileable bool, seed uint32) float32 {
	amp := float32(0.5)
	freq := scale
	sum := float32(0)
	norm := float32(0)
	for o := 0; o < octaves; o++ {
		sum += amp * perlin2D(u*freq, v*freq, freq, tileable, seed+uint32(o)*97)
		norm += amp
		amp *= gain
		freq *= lac
	}
	if norm == 0 {
		return 0.5
	}
	return clamp01(sum / norm)
}

func voronoi2D(u, v, scale, jitter float32, metric string, tileable bool, seed uint32) float32 {
	px := u * scale
	py := v * scale
	ix := int(math.Floor(float64(px)))
	iy := int(math.Floor(float64(py)))
	period := int(math.Max(1, math.Round(float64(scale))))

	f1 := float32(1e9)
	f2 := float32(1e9)
	for dy := -1; dy <= 1; dy++ {
		for dx := -1; dx <= 1; dx++ {
			cx := ix + dx
			cy := iy + dy
			wx := wrapCoord(cx, period, tileable)
			wy := wrapCoord(cy, period, tileable)
			ox := 0.5 + (hashFloat(wx, wy, seed)-0.5)*jitter
			oy := 0.5 + (hashFloat(wx, wy, seed+17)-0.5)*jitter
			rx := float32(cx) + ox - px
			ry := float32(cy) + oy - py
			d := float32(math.Sqrt(float64(rx*rx + ry*ry)))
			if d < f1 {
				f2 = f1
				f1 = d
			} else if d < f2 {
				f2 = d
			}
		}
	}
	switch metric {
	case "f2":
		return clamp01(f2)
	case "f2_f1", "edge":
		return clamp01(f2 - f1)
	default:
		return clamp01(f1)
	}
}

func blendRGBA(a, b [4]float32, w float32, mode string) [4]float32 {
	var out [4]float32
	for c := 0; c < 4; c++ {
		switch mode {
		case "add":
			out[c] = clamp01(a[c] + b[c]*w)
		case "mul":
			out[c] = a[c] * (1 - w + w*b[c])
		case "overlay":
			ov := 2 * a[c] * b[c]
			if a[c] >= 0.5 {
				ov = 1 - 2*(1-a[c])*(1-b[c])
			}
			out[c] = a[c] + w*(ov-a[c])
		case "height_lerp":
			t := smoothstep(w-0.1, w+0.1, b[0])
			out[c] = a[c]*(1-t) + b[c]*t
		default:
			out[c] = a[c]*(1-w) + b[c]*w
		}
	}
	return out
}

func evalColorRamp(stops []ColorStop, t float32) [4]float32 {
	if len(stops) == 0 {
		return [4]float32{t, t, t, 1}
	}
	if len(stops) == 1 || t <= stops[0].Pos {
		return stops[0].Color
	}
	for i := 1; i < len(stops); i++ {
		if t <= stops[i].Pos {
			span := stops[i].Pos - stops[i-1].Pos
			k := float32(0)
			if span > 1e-6 {
				k = (t - stops[i-1].Pos) / span
			}
			var out [4]float32
			for c := 0; c < 4; c++ {
				out[c] = stops[i-1].Color[c]*(1-k) + stops[i].Color[c]*k
			}
			return out
		}
	}
	return stops[len(stops)-1].Color
}

func smoothstep(edge0, edge1, x float32) float32 {
	if edge1 <= edge0 {
		if x >= edge1 {
			return 1
		}
		return 0
	}
	t := clamp01((x - edge0) / (edge1 - edge0))
	return t * t * (3 - 2*t)
}

func isPowerOfTwo(n int) bool { return n > 0 && (n&(n-1)) == 0 }
func isFinite32(v float32) bool {
	return !math.IsNaN(float64(v)) && !math.IsInf(float64(v), 0)
}
func clamp01(v float32) float32 {
	if v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}
func defaultPos(v, def float32) float32 {
	if v <= 0 {
		return def
	}
	return v
}
func defaultVal(v, def float32) float32 {
	if v == 0 {
		return def
	}
	return v
}
func defaultInt(v, def int) int {
	if v <= 0 {
		return def
	}
	return v
}

// --- Binary encoding helpers ---

func opToCode(op NodeOp) byte {
	switch op {
	case OpPerlin:
		return 1
	case OpFBM:
		return 2
	case OpVoronoi:
		return 3
	case OpWarp:
		return 4
	case OpBlend:
		return 5
	case OpColorRamp:
		return 6
	case OpLevels:
		return 7
	case OpNormalFromHeight:
		return 8
	case OpRoughnessFromHeight:
		return 9
	case OpAOFromHeight:
		return 10
	case OpTerrainSplat:
		return 11
	default:
		return 0
	}
}

func codeToOp(code byte) (NodeOp, bool) {
	switch code {
	case 1:
		return OpPerlin, true
	case 2:
		return OpFBM, true
	case 3:
		return OpVoronoi, true
	case 4:
		return OpWarp, true
	case 5:
		return OpBlend, true
	case 6:
		return OpColorRamp, true
	case 7:
		return OpLevels, true
	case 8:
		return OpNormalFromHeight, true
	case 9:
		return OpRoughnessFromHeight, true
	case 10:
		return OpAOFromHeight, true
	case 11:
		return OpTerrainSplat, true
	default:
		return "", false
	}
}

func appendUvarint(dst []byte, v uint64) []byte {
	var tmp [binary.MaxVarintLen64]byte
	n := binary.PutUvarint(tmp[:], v)
	return append(dst, tmp[:n]...)
}

func appendUint32(dst []byte, v uint32) []byte {
	var tmp [4]byte
	binary.LittleEndian.PutUint32(tmp[:], v)
	return append(dst, tmp[:]...)
}

func appendFloat32(dst []byte, v float32) []byte {
	return appendUint32(dst, math.Float32bits(v))
}

func appendString(dst []byte, s string) []byte {
	dst = appendUvarint(dst, uint64(len(s)))
	return append(dst, s...)
}

func appendOptionalSlot(dst []byte, id string, slotByID map[string]int) []byte {
	if id == "" {
		return appendUvarint(dst, 0)
	}
	return appendUvarint(dst, uint64(slotByID[id]+1))
}

type binReader struct {
	buf []byte
	pos int
}

func (r *binReader) u8() (byte, error) {
	if r.pos >= len(r.buf) {
		return 0, fmt.Errorf("synth: truncated binary payload")
	}
	b := r.buf[r.pos]
	r.pos++
	return b, nil
}

func (r *binReader) uvar() (uint64, error) {
	v, n := binary.Uvarint(r.buf[r.pos:])
	if n <= 0 {
		return 0, fmt.Errorf("synth: invalid varint in binary payload")
	}
	r.pos += n
	return v, nil
}

func (r *binReader) u32() (uint32, error) {
	if r.pos+4 > len(r.buf) {
		return 0, fmt.Errorf("synth: truncated uint32")
	}
	v := binary.LittleEndian.Uint32(r.buf[r.pos:])
	r.pos += 4
	return v, nil
}

func (r *binReader) f32() (float32, error) {
	u, err := r.u32()
	if err != nil {
		return 0, err
	}
	return math.Float32frombits(u), nil
}

func (r *binReader) str() (string, error) {
	n, err := r.uvar()
	if err != nil {
		return "", err
	}
	if n > uint64(len(r.buf)-r.pos) {
		return "", fmt.Errorf("synth: string length %d exceeds payload", n)
	}
	s := string(r.buf[r.pos : r.pos+int(n)])
	r.pos += int(n)
	return s, nil
}

func (r *binReader) optSlot(nodes []Node) (string, error) {
	v, err := r.uvar()
	if err != nil {
		return "", err
	}
	if v == 0 {
		return "", nil
	}
	idx := int(v - 1)
	if idx < 0 || idx >= len(nodes) {
		return "", fmt.Errorf("synth: optional slot %d out of range", idx)
	}
	return nodes[idx].ID, nil
}
