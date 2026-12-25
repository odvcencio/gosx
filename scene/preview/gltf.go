package preview

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"path"
	"slices"
	"strconv"
	"strings"

	"m31labs.dev/gosx/assetpipe/gltfedit"
	"m31labs.dev/gosx/scene"
)

// This file reads a glTF or GLB file into the parts that model.go turns into
// scene records. It follows client/runtime/scene3d/gltf.ts, so a file gives the
// same parts, names and materials as in the browser.

// gltfPart is one triangle primitive of a node.
type gltfPart struct {
	name     string
	vertices *scene.MeshVertices
	// matrices holds one column-major matrix per copy, in the space of the file.
	// A node has one copy, unless it uses EXT_mesh_gpu_instancing.
	matrices  []float64
	instanced bool
	// material sets material fields only.
	material scene.ObjectIR
	// skinned parts follow joints. body marks the ones whose morph targets the
	// browser keeps, because it draws attached gear together with such a part.
	skinned, body bool
	// cloud holds a primitive of points and lines one of lines. Such a part has
	// no vertices.
	cloud *scene.PointsIR
	lines *scene.ObjectIR
}

type gltfAsset struct {
	parts  []gltfPart
	lights []scene.LightIR
	// lo and hi bound the vertices of all parts. They are valid when there are parts.
	lo, hi [3]float64
	// skipped counts what the file holds and the native renderer does not draw.
	skipped map[string]int
	// missingClip names a clip that the scene asks for and the file does not hold.
	missingClip string
	// reader answers where the joints stand.
	reader *gltfReader
}

// modelPose says how the nodes and vertices of a file stand.
type modelPose struct {
	// morphs sets morph weights by target name.
	morphs map[string]float64
	clip   modelClip
	// jointScales holds the factors of Model.JointScales by node name.
	jointScales map[string]float64
}

// gltfExtensions lists the extensions that a file may require.
var gltfExtensions = map[string]bool{
	"KHR_mesh_quantization": true, "EXT_mesh_gpu_instancing": true, "KHR_materials_emissive_strength": true,
	"KHR_materials_ior": true, "KHR_materials_volume": true, "KHR_materials_clearcoat": true,
	"KHR_materials_sheen": true, "KHR_materials_transmission": true, "KHR_materials_diffuse_transmission": true,
	"KHR_materials_iridescence": true, "KHR_materials_anisotropy": true, "KHR_materials_dispersion": true,
	"KHR_materials_unlit": true, "KHR_materials_specular": true, "KHR_texture_transform": true,
	"KHR_lights_punctual": true, "GOSX_texture_variants": true, gltfedit.MeshoptExtension: true,
}

type gltfReader struct {
	doc       *gltfedit.Document
	base      string // directory of the file, for image names
	pose      modelPose
	asset     *gltfAsset
	materials []gltfMaterial
	textures  []gltfTexture
	images    []gltfImage
	samplers  []gltfSampler
	lights    []gltfLight
	imageURLs map[int]string
	// worlds holds the matrix of each node that the scene reaches.
	worlds [][]float64
	// scaled holds the same matrices with the joint scales of the model.
	scaled [][]float64
	// moves marks the nodes that a clip of the file can move. The browser poses
	// those and the ones that keep their morph targets again with the joint
	// scales, and leaves the other rigid nodes alone.
	moves []bool
	// geometry keeps the vertices of primitives that several nodes share.
	geometry map[gltfPrimitiveKey]*scene.MeshVertices
	uses     map[int]int
	// clipWeights holds the morph weights that the clip gives a node.
	clipWeights map[int][]float64
	// weighted holds the nodes whose morph weights a clip of the file sets.
	weighted map[int]bool
}

type gltfPrimitiveKey struct{ mesh, primitive int }

// readGLTF reads a file. source is the name the scene gives it, which relative
// image names start from. read returns a buffer next to the file.
func readGLTF(data []byte, source string, read func(uri string) ([]byte, error), pose modelPose) (*gltfAsset, error) {
	doc, err := gltfedit.Parse(data, read)
	if err != nil {
		return nil, err
	}
	for _, name := range doc.ExtensionsRequired {
		if !gltfExtensions[name] {
			return nil, fmt.Errorf("the file requires the extension %s", name)
		}
	}
	if err := doc.DecodeCompressedViews(); err != nil {
		return nil, err
	}
	r := &gltfReader{
		doc: doc, base: path.Dir(stripTextureQuery(source)), pose: pose,
		asset: &gltfAsset{skipped: map[string]int{}}, imageURLs: map[int]string{},
		worlds: make([][]float64, len(doc.Nodes)), scaled: make([][]float64, len(doc.Nodes)), geometry: map[gltfPrimitiveKey]*scene.MeshVertices{}, uses: map[int]int{}, clipWeights: map[int][]float64{},
	}
	r.asset.reader = r
	r.moves, r.weighted = animatedNodes(doc)
	var root struct {
		Punctual struct {
			Lights []gltfLight `json:"lights"`
		} `json:"KHR_lights_punctual"`
	}
	current := 0
	section := func(name string, target any) error {
		_, err := doc.Section(name, target)
		return err
	}
	if err := errors.Join(section("materials", &r.materials), section("textures", &r.textures), section("images", &r.images),
		section("samplers", &r.samplers), section("extensions", &root), section("scene", &current)); err != nil {
		return nil, err
	}
	r.lights = root.Punctual.Lights
	if current < 0 || current >= len(doc.Scenes) {
		return r.asset, nil
	}
	if err := r.play(pose.clip); err != nil {
		return nil, fmt.Errorf("animation %q: %w", pose.clip.name, err)
	}
	roots := doc.Scenes[current].Nodes
	// The walk places every node before a skin asks for the matrix of a joint.
	var order []int
	for _, node := range roots {
		if order, err = r.place(node, -1, order); err != nil {
			return nil, err
		}
	}
	for _, node := range order {
		if err := r.node(node); err != nil {
			return nil, fmt.Errorf("node %d: %w", node, err)
		}
	}
	return r.asset, nil
}

// place sets the matrices of a node and its children, and appends them to order.
// A root has the parent -1.
func (r *gltfReader) place(index, parent int, order []int) ([]int, error) {
	if index < 0 || index >= len(r.doc.Nodes) {
		return nil, fmt.Errorf("%w: node %d does not exist", gltfedit.ErrFormat, index)
	}
	if r.worlds[index] != nil {
		return nil, fmt.Errorf("%w: node %d has two parents", gltfedit.ErrFormat, index)
	}
	node := r.doc.Nodes[index]
	local := nodeMatrix(node.Matrix, node.Translation, node.Rotation, node.Scale)
	r.worlds[index], r.scaled[index] = local, scaleFrame(local, r.pose.jointScales[node.Name])
	if parent >= 0 {
		r.worlds[index] = composeParentMatrix(r.worlds[parent], local)
		r.scaled[index] = composeParentMatrix(r.scaled[parent], r.scaled[index])
		r.moves[index] = r.moves[index] || r.moves[parent]
	}
	if node.Mesh != nil {
		r.uses[*node.Mesh]++
	}
	order = append(order, index)
	var err error
	for _, child := range node.Children {
		if order, err = r.place(child, index, order); err != nil {
			return nil, err
		}
	}
	return order, nil
}

func (r *gltfReader) node(index int) error {
	node := r.doc.Nodes[index]
	var extensions struct {
		Instancing *struct {
			Attributes map[string]int `json:"attributes"`
		} `json:"EXT_mesh_gpu_instancing"`
		Punctual *struct {
			Light int `json:"light"`
		} `json:"KHR_lights_punctual"`
	}
	if len(node.Extensions) > 0 {
		if err := json.Unmarshal(node.Extensions, &extensions); err != nil {
			return fmt.Errorf("%w: extensions: %v", gltfedit.ErrFormat, err)
		}
	}
	if ref := extensions.Punctual; ref != nil && ref.Light >= 0 && ref.Light < len(r.lights) {
		r.light(ref.Light, index)
	}
	if node.Mesh == nil {
		return nil
	}
	if *node.Mesh < 0 || *node.Mesh >= len(r.doc.Meshes) {
		return fmt.Errorf("%w: mesh %d does not exist", gltfedit.ErrFormat, *node.Mesh)
	}
	mesh := r.doc.Meshes[*node.Mesh]
	matrices, instanced := r.worlds[index], extensions.Instancing != nil
	if r.moves[index] || r.keepsMorphs(index, mesh.Primitives...) {
		matrices = r.scaled[index]
	}
	if instanced {
		var err error
		if matrices, err = r.instances(extensions.Instancing.Attributes, matrices); err != nil {
			return err
		}
	}
	for p, primitive := range mesh.Primitives {
		part, ok, err := r.primitive(index, *node.Mesh, p, primitive)
		if err != nil {
			return fmt.Errorf("mesh %d primitive %d: %w", *node.Mesh, p, err)
		}
		if !ok {
			continue
		}
		part.name = mesh.Name
		if part.name == "" {
			part.name = "mesh-" + strconv.Itoa(*node.Mesh)
		}
		part.name += part.channel() + strconv.Itoa(p)
		if r.uses[*node.Mesh] > 1 {
			part.name += "-n" + strconv.Itoa(index)
		}
		if part.matrices == nil {
			part.matrices, part.instanced = matrices, instanced
		}
		r.bound(part)
		r.asset.parts = append(r.asset.parts, part)
	}
	return nil
}

// keepsMorphs reports whether the browser keeps the morph targets of a mesh, which
// it does when the model sets weights or a clip of the file does.
func (r *gltfReader) keepsMorphs(node int, primitives ...gltfedit.Primitive) bool {
	return (len(r.pose.morphs) > 0 || r.weighted[node]) &&
		slices.ContainsFunc(primitives, func(primitive gltfedit.Primitive) bool { return len(primitive.Targets) > 0 })
}

// instances returns the matrix of each copy that EXT_mesh_gpu_instancing lists.
func (r *gltfReader) instances(attributes map[string]int, world []float64) ([]float64, error) {
	var streams [3][]float64
	count := -1
	for i, name := range [...]string{"TRANSLATION", "ROTATION", "SCALE"} {
		accessor, ok := attributes[name]
		if !ok {
			continue
		}
		width := 3
		if name == "ROTATION" {
			width = 4
		}
		values, err := r.stream(accessor, width)
		if err != nil {
			return nil, err
		}
		if count >= 0 && len(values)/width != count {
			return nil, fmt.Errorf("%w: the instance attributes differ in length", gltfedit.ErrFormat)
		}
		streams[i], count = values, len(values)/width
	}
	if has(attributes, "_COLOR_0") || has(attributes, "COLOR_0") {
		r.asset.skipped["instance colors"]++
	}
	at := func(values []float64, i, width int) []float64 {
		if values == nil {
			return nil
		}
		return values[i*width : (i+1)*width]
	}
	out := make([]float64, 0, max(count, 0)*16)
	for i := range max(count, 0) {
		local := nodeMatrix(nil, at(streams[0], i, 3), at(streams[1], i, 4), at(streams[2], i, 3))
		out = append(out, composeParentMatrix(world, local)...)
	}
	return out, nil
}

// primitive reads one primitive. ok is false for one that draws nothing here.
func (r *gltfReader) primitive(nodeIndex, meshIndex, index int, primitive gltfedit.Primitive) (part gltfPart, ok bool, err error) {
	mode := 4
	if primitive.Mode != nil {
		mode = *primitive.Mode
	}
	position, hasPosition := primitive.Attributes["POSITION"]
	switch {
	case !hasPosition || mode < 0 || mode > 6:
		return part, false, nil
	case mode < 4:
		return r.strokes(nodeIndex, meshIndex, position, mode, primitive)
	}
	if strings.Contains(string(primitive.Extensions), "KHR_draco_mesh_compression") {
		return part, false, errors.New("the vertices use Draco compression")
	}
	material, uvs := r.material(primitive.Material)
	part.material = material

	node, mesh := r.doc.Nodes[nodeIndex], r.doc.Meshes[meshIndex]
	weights := r.morphWeights(nodeIndex, mesh, len(primitive.Targets))
	skinned := node.Skin != nil && has(primitive.Attributes, "JOINTS_0") && has(primitive.Attributes, "WEIGHTS_0")
	if skinned {
		// A skin places the vertices in the space of the file.
		part.matrices, part.skinned = identityMatrix(), true
		part.body = r.keepsMorphs(nodeIndex, primitive)
	}
	key := gltfPrimitiveKey{meshIndex, index}
	shared := !skinned && len(node.Weights) == 0 && r.clipWeights[nodeIndex] == nil
	if shared && r.geometry[key] != nil {
		part.vertices = r.geometry[key]
		return part, true, nil
	}
	v := &scene.MeshVertices{}
	if v.Positions, err = r.stream(position, 3); err != nil {
		return part, false, err
	}
	v.Count = len(v.Positions) / 3
	optional := func(name string, width int) []float64 {
		accessor, ok := primitive.Attributes[name]
		if !ok || err != nil {
			return nil
		}
		var values []float64
		if values, err = r.stream(accessor, width); err == nil && len(values)/width != v.Count {
			err = fmt.Errorf("%w: %s and POSITION differ in length", gltfedit.ErrFormat, name)
		}
		return values
	}
	v.Normals = optional("NORMAL", 3)
	if v.UVs = optional("TEXCOORD_"+strconv.Itoa(uvs.set), 2); v.UVs == nil && uvs.set != 0 {
		v.UVs = optional("TEXCOORD_0", 2)
	}
	if err == nil {
		err = r.vertexColors(primitive, v)
	}
	var joints, jointWeights []float64
	if skinned {
		joints, jointWeights = optional("JOINTS_0", 4), optional("WEIGHTS_0", 4)
	}
	if err != nil {
		return part, false, err
	}
	for t, target := range primitive.Targets {
		if weights[t] == 0 {
			continue
		}
		if err := errors.Join(r.morph(v.Positions, target, "POSITION", weights[t]), r.morph(v.Normals, target, "NORMAL", weights[t])); err != nil {
			return part, false, err
		}
	}
	var mirrored []bool
	if skinned {
		if mirrored, err = r.skin(*node.Skin, v, joints, jointWeights); err != nil {
			return part, false, err
		}
	}
	var indices []uint32
	if primitive.Indices != nil {
		if indices, err = r.doc.ReadIndices(*primitive.Indices); err != nil {
			return part, false, err
		}
		for _, i := range indices {
			if int64(i) >= int64(v.Count) {
				return part, false, fmt.Errorf("%w: index %d is past the last vertex", gltfedit.ErrFormat, i)
			}
		}
	}
	v.Indices = turnTriangles(triangleIndices(mode, indices, v.Count), mirrored)
	if v.Count == 0 || len(v.Indices) == 0 && (mode != 4 || primitive.Indices != nil) {
		return part, false, nil
	}
	if v.Normals == nil {
		flatNormals(v)
	}
	uvs.transform.apply(v.UVs)
	part.vertices = v
	if shared {
		r.geometry[key] = v
	}
	return part, true, nil
}

// vertexColors reads COLOR_0, which holds linear colors with or without an opacity.
func (r *gltfReader) vertexColors(primitive gltfedit.Primitive, v *scene.MeshVertices) error {
	accessor, ok := primitive.Attributes["COLOR_0"]
	if !ok {
		return nil
	}
	_, width, err := r.doc.ReadAccessor(accessor)
	if err != nil {
		return err
	}
	if width != 3 && width != 4 {
		return fmt.Errorf("%w: COLOR_0 holds %d numbers per vertex, want 3 or 4", gltfedit.ErrFormat, width)
	}
	values, err := r.stream(accessor, width)
	if err != nil {
		return err
	}
	if len(values) != v.Count*width {
		return fmt.Errorf("%w: COLOR_0 and POSITION differ in length", gltfedit.ErrFormat)
	}
	colors := make([]float64, 0, v.Count*4)
	for i := 0; i < len(values); i += width {
		opacity := 1.0
		if width == 4 {
			opacity = values[i+3]
		}
		colors = append(colors, values[i], values[i+1], values[i+2], opacity)
	}
	v.Attributes = map[string]scene.MeshAttribute{modelColors: {ItemSize: 4, Data: colors}}
	return nil
}

// morph adds one stream of a morph target to the vertices.
func (r *gltfReader) morph(base []float64, target map[string]int, name string, weight float64) error {
	accessor, ok := target[name]
	if !ok || base == nil {
		return nil
	}
	deltas, err := r.stream(accessor, 3)
	for i := range min(len(base), len(deltas)) {
		base[i] += float64(weight * deltas[i])
	}
	return err
}

func has(attributes map[string]int, name string) bool {
	_, ok := attributes[name]
	return ok
}

// stream reads an accessor that must hold width numbers per element. The result
// belongs to the caller.
func (r *gltfReader) stream(accessor, width int) ([]float64, error) {
	values, components, err := r.doc.ReadAccessor(accessor)
	if err != nil {
		return nil, err
	}
	if components != width {
		return nil, fmt.Errorf("%w: accessor %d holds %d numbers per element, want %d", gltfedit.ErrFormat, accessor, components, width)
	}
	for _, value := range values {
		if math.IsNaN(value) || math.IsInf(value, 0) {
			return nil, fmt.Errorf("%w: accessor %d holds a number that is not finite", gltfedit.ErrFormat, accessor)
		}
	}
	return values, nil
}

// morphWeights returns one weight per target. The clip wins over a weight that
// the scene sets by name, which wins over the node, which wins over the mesh.
func (r *gltfReader) morphWeights(index int, mesh gltfedit.Mesh, targets int) []float64 {
	weights := make([]float64, targets)
	if node := r.doc.Nodes[index]; node.Weights != nil {
		copy(weights, node.Weights)
	} else {
		copy(weights, mesh.Weights)
	}
	if len(r.pose.morphs) > 0 && len(mesh.Extras) > 0 {
		var extras struct {
			TargetNames []string `json:"targetNames"`
		}
		if json.Unmarshal(mesh.Extras, &extras) == nil {
			for i, name := range extras.TargetNames[:min(targets, len(extras.TargetNames))] {
				if weight, ok := r.pose.morphs[name]; ok {
					weights[i] = weight
				}
			}
		}
	}
	copy(weights, r.clipWeights[index])
	return weights
}

// palette returns the matrix of each joint of a skin, from the vertices of the
// file to the space of the file.
func (r *gltfReader) palette(index int) (palette [][]float64, err error) {
	if index < 0 || index >= len(r.doc.Skins) {
		return nil, fmt.Errorf("%w: skin %d does not exist", gltfedit.ErrFormat, index)
	}
	skin := r.doc.Skins[index]
	var inverse []float64
	if skin.InverseBindMatrices != nil {
		if inverse, err = r.stream(*skin.InverseBindMatrices, 16); err != nil {
			return nil, err
		}
		if len(inverse) < len(skin.Joints)*16 {
			return nil, fmt.Errorf("%w: skin %d has too few bind matrices", gltfedit.ErrFormat, index)
		}
	}
	palette = make([][]float64, len(skin.Joints))
	for i, joint := range skin.Joints {
		if joint < 0 || joint >= len(r.worlds) || r.worlds[joint] == nil {
			return nil, fmt.Errorf("%w: skin %d uses node %d, which the scene does not hold", gltfedit.ErrFormat, index, joint)
		}
		palette[i] = r.scaled[joint]
		if inverse != nil {
			palette[i] = composeParentMatrix(palette[i], inverse[i*16:(i+1)*16])
		}
	}
	return palette, nil
}

// joint returns the matrix that moves gear with the joint of that name, or nil
// when no skin of the file has it.
func (a *gltfAsset) joint(name string) []float64 {
	r := a.reader
	for s, skin := range r.doc.Skins {
		for slot, node := range skin.Joints {
			if node >= 0 && node < len(r.doc.Nodes) && r.doc.Nodes[node].Name == name {
				if palette, err := r.palette(s); err == nil {
					return palette[slot]
				}
			}
		}
	}
	return nil
}

// skin poses the vertices with the joints as the file or the clip places them. It
// reports which vertices a joint mirrors, or nil when it mirrors none.
func (r *gltfReader) skin(index int, v *scene.MeshVertices, joints, weights []float64) (mirrored []bool, err error) {
	palette, err := r.palette(index)
	if err != nil {
		return nil, err
	}
	for i := range v.Count {
		blended, total := make([]float64, 16), 0.0
		for k := i * 4; k < i*4+4; k++ {
			if weights[k] == 0 {
				continue
			}
			if joints[k] < 0 || joints[k] >= float64(len(palette)) {
				return nil, fmt.Errorf("%w: a vertex uses joint %g of skin %d", gltfedit.ErrFormat, joints[k], index)
			}
			total += weights[k]
			for m, value := range palette[int(joints[k])] {
				blended[m] += float64(weights[k] * value)
			}
		}
		if total == 0 {
			continue // The vertex belongs to no joint and stays where it is.
		}
		for m := range blended {
			blended[m] /= total
		}
		p := transformPoint(blended, [3]float64(v.Positions[i*3:]))
		copy(v.Positions[i*3:], p[:])
		if v.Normals != nil {
			n := transformNormal(blended, [3]float64(v.Normals[i*3:]))
			copy(v.Normals[i*3:], n[:])
		}
		if mirrors(blended) {
			if mirrored == nil {
				mirrored = make([]bool, v.Count)
			}
			mirrored[i] = true
		}
	}
	return mirrored, nil
}

// bound grows the bounds of the asset by every copy of a part.
func (r *gltfReader) bound(part gltfPart) {
	first, offset := len(r.asset.parts) == 0, part.offset()
	for m := 0; m+15 < len(part.matrices); m += 16 {
		for local := range part.corners() {
			p := transformPoint(part.matrices[m:m+16], local)
			for axis := range p {
				p[axis] += offset[axis]
			}
			if first {
				r.asset.lo, r.asset.hi, first = p, p, false
			}
			for axis := range 3 {
				r.asset.lo[axis] = math.Min(r.asset.lo[axis], p[axis])
				r.asset.hi[axis] = math.Max(r.asset.hi[axis], p[axis])
			}
		}
	}
}

// triangleIndices returns the triangle list of a strip or fan. It returns the
// indices of a triangle list unchanged.
func triangleIndices(mode int, indices []uint32, count int) []uint32 {
	if mode == 4 {
		return indices[:len(indices)-len(indices)%3]
	}
	if indices != nil {
		count = len(indices)
	}
	at := func(i int) uint32 {
		if indices != nil {
			return indices[i]
		}
		return uint32(i)
	}
	out := make([]uint32, 0, max(count-2, 0)*3)
	for i := range max(count-2, 0) {
		switch {
		case mode == 6:
			out = append(out, at(0), at(i+1), at(i+2))
		case i%2 == 1:
			out = append(out, at(i+2), at(i+1), at(i))
		default:
			out = append(out, at(i), at(i+1), at(i+2))
		}
	}
	return out
}

// turnTriangles swaps two corners of each triangle whose first vertex is
// mirrored. The vertices already stand in their pose, so the renderer cannot see
// that the front of such a triangle now winds the other way.
func turnTriangles(indices []uint32, mirrored []bool) []uint32 {
	if mirrored == nil {
		return indices
	}
	if indices == nil {
		indices = make([]uint32, len(mirrored)-len(mirrored)%3)
		for i := range indices {
			indices[i] = uint32(i)
		}
	}
	for i := 0; i+2 < len(indices); i += 3 {
		if mirrored[indices[i]] {
			indices[i+1], indices[i+2] = indices[i+2], indices[i+1]
		}
	}
	return indices
}

// flatNormals gives every triangle corners of its own and the normal of its plane.
func flatNormals(v *scene.MeshVertices) {
	corners := v.Indices
	if corners == nil {
		corners = make([]uint32, v.Count-v.Count%3)
		for i := range corners {
			corners[i] = uint32(i)
		}
	}
	gather := func(source []float64, width int) []float64 {
		if source == nil {
			return nil
		}
		out := make([]float64, 0, len(corners)*width)
		for _, i := range corners {
			out = append(out, source[int(i)*width:(int(i)+1)*width]...)
		}
		return out
	}
	v.Positions, v.UVs, v.Indices, v.Count = gather(v.Positions, 3), gather(v.UVs, 2), nil, len(corners)
	if colors, ok := v.Attributes[modelColors]; ok {
		colors.Data = gather(colors.Data, 4)
		v.Attributes[modelColors] = colors
	}
	v.Normals = make([]float64, 0, len(v.Positions))
	for i := 0; i+8 < len(v.Positions); i += 9 {
		p := v.Positions[i : i+9]
		n := unit(cross([3]float64{p[3] - p[0], p[4] - p[1], p[5] - p[2]}, [3]float64{p[6] - p[0], p[7] - p[1], p[8] - p[2]}))
		v.Normals = append(v.Normals, n[0], n[1], n[2], n[0], n[1], n[2], n[0], n[1], n[2])
	}
}

func identityMatrix() []float64 {
	return []float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1}
}

// nodeMatrix returns matrix when the node has one, and builds it from the other
// properties when not.
func nodeMatrix(matrix, translation, rotation, scale []float64) []float64 {
	if len(matrix) == 16 {
		return matrix
	}
	t, q, s := [3]float64{}, [4]float64{0, 0, 0, 1}, [3]float64{1, 1, 1}
	copy(t[:], translation)
	copy(q[:], rotation)
	copy(s[:], scale)
	x, y, z, w := q[0], q[1], q[2], q[3]
	xx, yy, zz := float64(x*x), float64(y*y), float64(z*z)
	xy, xz, yz := float64(x*y), float64(x*z), float64(y*z)
	wx, wy, wz := float64(w*x), float64(w*y), float64(w*z)
	return []float64{
		float64((1 - float64(2*(yy+zz))) * s[0]), float64(2 * (xy + wz) * s[0]), float64(2 * (xz - wy) * s[0]), 0,
		float64(2 * (xy - wz) * s[1]), float64((1 - float64(2*(xx+zz))) * s[1]), float64(2 * (yz + wx) * s[1]), 0,
		float64(2 * (xz + wy) * s[2]), float64(2 * (yz - wx) * s[2]), float64((1 - float64(2*(xx+yy))) * s[2]), 0,
		t[0], t[1], t[2], 1,
	}
}

// scaleFrame scales the axes of a matrix, and with them everything below its
// node. A factor that is not above zero counts as one.
func scaleFrame(matrix []float64, factor float64) []float64 {
	if !(factor > 0) || factor == 1 || math.IsInf(factor, 1) {
		return matrix
	}
	out := append([]float64(nil), matrix...)
	for i := range 11 {
		if i%4 != 3 {
			out[i] = float64(out[i] * factor)
		}
	}
	return out
}

func transformPoint(m []float64, p [3]float64) [3]float64 {
	d := transformDirection(m, p)
	return [3]float64{d[0] + m[12], d[1] + m[13], d[2] + m[14]}
}

func transformDirection(m []float64, p [3]float64) (out [3]float64) {
	for row := range out {
		out[row] = float64(m[row]*p[0]) + float64(m[4+row]*p[1]) + float64(m[8+row]*p[2])
	}
	return out
}

// transformNormal keeps a normal at a right angle to its surface under a scale
// that differs by axis.
func transformNormal(m []float64, n [3]float64) [3]float64 {
	a, b, c := [3]float64(m[0:3]), [3]float64(m[4:7]), [3]float64(m[8:11])
	x, y, z := cross(b, c), cross(c, a), cross(a, b)
	out := transformDirection([]float64{x[0], x[1], x[2], 0, y[0], y[1], y[2], 0, z[0], z[1], z[2], 0}, n)
	if mirrors(m) {
		out = [3]float64{-out[0], -out[1], -out[2]}
	}
	return unit(out)
}

// mirrors reports whether a matrix turns a left hand into a right one.
func mirrors(m []float64) bool {
	x := cross([3]float64(m[4:7]), [3]float64(m[8:11]))
	return float64(m[0]*x[0])+float64(m[1]*x[1])+float64(m[2]*x[2]) < 0
}

func cross(a, b [3]float64) [3]float64 {
	return [3]float64{
		float64(a[1]*b[2]) - float64(a[2]*b[1]),
		float64(a[2]*b[0]) - float64(a[0]*b[2]),
		float64(a[0]*b[1]) - float64(a[1]*b[0]),
	}
}

func unit(v [3]float64) [3]float64 {
	length := math.Sqrt(float64(v[0]*v[0]) + float64(v[1]*v[1]) + float64(v[2]*v[2]))
	if length == 0 {
		return v
	}
	return [3]float64{v[0] / length, v[1] / length, v[2] / length}
}

// gltfLight is one light of KHR_lights_punctual.
type gltfLight struct {
	Name      string      `json:"name"`
	Type      string      `json:"type"`
	Color     *[3]float64 `json:"color"`
	Intensity *float64    `json:"intensity"`
	Range     float64     `json:"range"`
	Spot      struct {
		Inner float64  `json:"innerConeAngle"`
		Outer *float64 `json:"outerConeAngle"`
	} `json:"spot"`
	Extras json.RawMessage `json:"extras"`
}

// light adds the light of a node. A light shines down the -Z axis of its node.
func (r *gltfReader) light(index, node int) {
	source, world := r.lights[index], r.worlds[node]
	if source.Type != "directional" && source.Type != "point" && source.Type != "spot" {
		return
	}
	// glTF counts light in lumens. Dividing by 683 lumens per watt gives the
	// intensity of a scene light.
	intensity := factorOr(source.Intensity, 1) / 683
	var extras struct {
		Scale float64 `json:"gosxIntensityScale"`
	}
	if json.Unmarshal(source.Extras, &extras) == nil && extras.Scale > 0 {
		intensity = float64(intensity * extras.Scale)
	}
	intensity = max(intensity, scene.Zero)
	name := source.Name
	if name == "" {
		name = strconv.Itoa(index)
	}
	light := scene.LightIR{ID: "gltf-light-" + name + "-n" + strconv.Itoa(node), Kind: source.Type, Color: "#ffffff", Intensity: intensity}
	if c := source.Color; c != nil {
		light.Color = fmt.Sprintf("#%02x%02x%02x", unitByte(c[0]), unitByte(c[1]), unitByte(c[2]))
	}
	if source.Type != "point" {
		direction := unit(transformDirection(world, [3]float64{0, 0, -1}))
		light.DirectionX, light.DirectionY, light.DirectionZ = direction[0], direction[1], direction[2]
	}
	if source.Type != "directional" {
		light.X, light.Y, light.Z = world[12], world[13], world[14]
		light.Range, light.Decay = max(source.Range, 0), 2
	}
	if source.Type == "spot" {
		light.Angle = max(0.001, min(math.Pi/2, factorOr(source.Spot.Outer, math.Pi/4)))
		light.Penumbra = 1 - max(0, min(light.Angle, source.Spot.Inner))/light.Angle
	}
	r.asset.lights = append(r.asset.lights, light)
}

func unitByte(value float64) int { return int(math.Round(float64(max(0, min(1, value)) * 255))) }
