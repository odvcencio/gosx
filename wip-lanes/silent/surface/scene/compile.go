package scene

import (
	"encoding"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"reflect"
	"strconv"
	"strings"
	"sync"

	"m31labs.dev/gosx/scene/capability"
)

// MaxSceneGraphDepth bounds the nesting depth Compile and WalkGraph will
// traverse. A graph deeper than this is reported as an error instead of
// being lowered by unbounded recursion.
const MaxSceneGraphDepth = 256

// GraphTransform is the transform accumulated from a node's ancestors
// (Group, Mesh and LODGroup containers) at the point the visitor reaches
// the node. It is the same parent transform the lowering walk passes to
// the node: a retained (spinning, or nested under a retained) Group resets
// it to identity with ParentNode set to that group's ID.
type GraphTransform struct {
	Position   Vector3
	Matrix     [16]float64
	ParentNode string
}

// GraphVisit describes one node encountered by WalkGraph.
type GraphVisit struct {
	// Node is the authored node, in its authored form (value or pointer,
	// exactly as stored in the graph). Typed nil pointers are skipped,
	// matching the lowering walk.
	Node Node
	// Parent is the authored parent node, or nil at the roots.
	Parent Node
	// Path is the authored path, for example "nodes[0].children[2]" or
	// "nodes[1].levels[0].node".
	Path string
	// Depth is the nesting depth; roots are depth 0.
	Depth int
	// World is the ancestor-accumulated transform for this node.
	World GraphTransform
}

// CompiledScene is the validated, lowered form of a Props. Compile is the
// checked counterpart of Props.SceneIR: it reports graph and serialization
// problems as errors instead of dropping scene content silently.
type CompiledScene struct {
	IR SceneIR
}

// Composition retains the compiler's namespace and anchor positions for
// appending declarative children. Neither is part of the scene wire format.
type Composition struct {
	base               SceneIR
	features           []capability.Feature
	required, excluded []capability.Backend
	ids                map[string]sceneIdentity
	anchors            map[string]worldTransform
}

// Reserved reports whether the typed graph claimed id, including IDs of
// flattened nodes that do not have their own serialized records.
func (c *Composition) Reserved(id string) bool {
	_, ok := c.ids[id]
	return ok
}

// AnchorPosition resolves a controls target using the same transforms and
// anchor kinds as graph lowering.
func (c *Composition) AnchorPosition(id string) (Vector3, bool) {
	position, _, ok := c.AnchorFrame(id)
	return position, ok
}

// AnchorFrame returns the target position and the retained parent in whose
// coordinates it is expressed. An empty parent denotes world space.
func (c *Composition) AnchorFrame(id string) (Vector3, string, bool) {
	anchor, ok := c.anchors[id]
	return anchor.Position, anchor.ParentNode, ok
}

// Compile validates p's graph and lowers it. It checks authored values while
// counting nodes, then validates the identities and references produced
// by lowering before serialization. Errors include the authored path:
//
//   - a node reachable from itself (active-path cycle through pointer
//     nodes sharing a subtree off the active path is allowed),
//   - nesting deeper than MaxSceneGraphDepth,
//   - two nodes carrying the same non-empty ID,
//   - a NaN or infinite number anywhere in a node's authored fields,
//     including geometry, material uniforms and camera values,
//   - a material uniform (or shader layout) value that is not finite or
//     not one of the JSON-carried shapes (numbers, strings, bools,
//     slices, arrays, maps and structs of those),
//   - a non-finite number anywhere in the authored Props outside the
//     graph (control speeds, frame pacing, nested walk/optics/camera
//     configuration, ...),
//   - a typed-nil geometry or material, including nested descriptors (lowering
//     would call value-receiver methods through the nil pointer),
//   - an invalid Text3D node (Text3D.Validate),
//   - two lowered records sharing an effective ID, including collisions
//     with generated IDs (scene-object-N, scene-group-N, ...),
//   - an unresolved reference, checked against what lowering actually
//     resolves: a label, sprite, HTML, HTML surface or text target must
//     name an anchored node (a mesh, model, group or LOD group — labels
//     and points are not anchors, and a model with no source is skipped
//     by lowering and anchors nothing); a transform-controls target must
//     name an anchor registered before the controls node, because
//     lowering resolves it in place; an animation channel must resolve
//     through the same root-ID lookup lowering uses, so a nil root, the
//     clip itself, an unnamed root, or a root with no emitted target is
//     unresolved.
//
// InstancedMesh.ParentNode and InstancedGLBMesh.ParentNode are deliberately
// not checked: an absent parent there is the documented world-space
// fallback, and the named node may be a vessel part outside the graph.
//
// After validation the lowered IR is serialized once; a serialization
// failure is returned as an error rather than dropping the scene.
func Compile(p Props) (CompiledScene, error) {
	compiled, _, err := compileScene(p, nil, false)
	return compiled, err
}

// Keep the temporary wire bytes separate from the public, retainable IR.
func compileScene(p Props, composition *Composition, retainWire bool) (CompiledScene, json.RawMessage, error) {
	validation, err := validateGraph(p.Graph.Nodes)
	if err != nil {
		return CompiledScene{}, nil, err
	}
	// Validate the rest of the authored props contract in the same finite
	// walk, so Compile and CheckedSpreadProps agree on every field the
	// spread map can carry (control speeds, frame pacing and nested
	// configuration live outside SceneIR). The graph itself was already
	// walked node by node above, so it is excluded here to keep this to
	// one additional traversal of the non-graph fields.
	outsideGraph := p
	outsideGraph.Graph = Graph{}
	if err := validateFiniteReflect("props", outsideGraph); err != nil {
		return CompiledScene{}, nil, err
	}
	ir := p.Graph.lowerScene(validation.counts, validation)
	if validation.err != nil {
		return CompiledScene{}, nil, validation.err
	}
	if composition != nil {
		composition.ids = validation.ids
		composition.anchors = validation.anchors
	}
	ir = p.completeSceneIR(ir, composition)
	// Keep the checked IR available to callers while applying the same
	// delivery policy as Props.MarshalJSON to the serialized scene.
	delivery := ir
	if p.GeometryAssets != nil {
		delivery = p.GeometryAssets.externalize(ir)
	}
	var wire json.RawMessage
	if retainWire {
		wire, err = delivery.marshalWire()
	} else {
		err = validateWireDiscard(delivery)
	}
	if err != nil {
		return CompiledScene{}, nil, fmt.Errorf("scene: serialization failed: %w", err)
	}
	return CompiledScene{IR: ir}, wire, nil
}

func validateWireDiscard(ir SceneIR) error {
	type sceneIRAlias SceneIR
	if shaderLibNeedsHoist(&ir) {
		cloneShaderLibCollections(&ir)
		hoistShaderLib(&ir)
	}
	hoistModelTemplates(&ir)
	return json.NewEncoder(io.Discard).Encode(sceneIRAlias(ir))
}

// CheckedSpreadProps is the checked counterpart of GoSXSpreadProps: it
// compiles the props first and returns the spread map only when the scene
// validates and serializes cleanly. On failure it returns the compile
// error and no partial props, so a caller cannot mistake a missing scene
// for an empty one.
func (p Props) CheckedSpreadProps() (map[string]any, error) {
	return p.checkedSpreadProps(nil)
}

// CompileSpread produces the checked spread together with the information
// needed to compose it with additional scene nodes in the same render.
func CompileSpread(p Props) (map[string]any, *Composition, error) {
	c := new(Composition)
	values, err := p.checkedSpreadProps(c)
	if err != nil {
		return nil, nil, err
	}
	return values, c, nil
}

func (p Props) checkedSpreadProps(composition *Composition) (map[string]any, error) {
	compiled, wire, err := compileScene(p, composition, true)
	if err != nil {
		return nil, err
	}
	values := p.legacyBaseProps()
	if ref := strings.TrimSpace(p.ProgramRef); ref != "" {
		values["programRef"] = ref
	}
	values["capabilities"] = p.EngineCapabilities()
	if required := p.EngineRequiredCapabilities(); len(required) > 0 {
		values["requiredCapabilities"] = required
	}
	if _, err := json.Marshal(values); err != nil {
		return nil, fmt.Errorf("scene: props serialization failed: %w", err)
	}
	// The IR bytes already passed marshalWire. Check only the remaining
	// props before attaching them, avoiding a second scan of large buffers.
	if !compiled.IR.isZero() {
		values["scene"] = wire
	}
	return values, nil
}

// WalkGraph visits non-nil nodes depth first in lowering order. LOD levels
// use stable distance order, but paths always name the authored indices.
func WalkGraph(nodes []Node, visit func(GraphVisit) error) error {
	if visit == nil {
		return fmt.Errorf("scene: WalkGraph requires a visitor")
	}
	return walkGraph(nodes, true, func(v graphVisit) error {
		return visit(GraphVisit{
			Node:   v.node,
			Parent: v.parent,
			Path:   v.path.String(),
			Depth:  v.depth,
			World: GraphTransform{
				Position:   v.world.Position,
				Matrix:     [16]float64(worldAffine(v.world)),
				ParentNode: v.world.ParentNode,
			},
		})
	})
}

// A path identifies an occurrence, not a node pointer. Shared subtrees can
// therefore have different origins. Format only for a visitor or diagnostic.
type graphPath struct {
	parent *graphPath
	index  int
	level  bool
}

func (p *graphPath) String() string {
	var b strings.Builder
	p.writeTo(&b)
	return b.String()
}

func (p *graphPath) writeTo(b *strings.Builder) {
	if p.parent == nil {
		b.WriteString("nodes")
	} else {
		p.parent.writeTo(b)
		if p.level {
			b.WriteString(".levels")
		} else {
			b.WriteString(".children")
		}
	}
	b.WriteByte('[')
	b.WriteString(strconv.Itoa(p.index))
	b.WriteByte(']')
	if p.level {
		b.WriteString(".node")
	}
}

type graphVisit struct {
	node, parent Node
	path         *graphPath
	depth        int
	world        worldTransform
}

type graphPointerKey struct {
	typ    reflect.Type
	ptr    uintptr
	length int // slice views with a common start may have different lengths
}

func nilNode(node Node) bool {
	v := reflect.ValueOf(node)
	return node == nil || v.Kind() == reflect.Pointer && v.IsNil()
}

// Compilation only needs paths and counts here. It computes transforms
// once, during lowering. Public visitors also need the ancestor transform.
func walkGraph(nodes []Node, transforms bool, visit func(graphVisit) error) error {
	active := make(map[graphPointerKey]*graphPath)
	var nextGroupID int
	var walk func(Node, Node, *graphPath, int, worldTransform) error
	walk = func(node, parent Node, path *graphPath, depth int, world worldTransform) error {
		if nilNode(node) {
			return nil
		}
		if depth > MaxSceneGraphDepth {
			return fmt.Errorf("scene: graph nesting at %s exceeds maximum depth %d", path, MaxSceneGraphDepth)
		}
		rv := reflect.ValueOf(node)
		if rv.Kind() == reflect.Pointer {
			key := graphPointerKey{typ: rv.Type(), ptr: rv.Pointer()}
			if first := active[key]; first != nil {
				return fmt.Errorf("scene: graph cycle at %s: node already reached at %s on the active path", path, first)
			}
			active[key] = path
			defer delete(active, key)
		}
		if err := visit(graphVisit{node, parent, path, depth, world}); err != nil {
			return err
		}
		var children []Node
		var levels []LODLevel
		switch current := node.(type) {
		case Group:
			children = current.Children
			if transforms {
				world = groupChildTransform(current, world, &nextGroupID)
			}
		case *Group:
			children = current.Children
			if transforms {
				world = groupChildTransform(*current, world, &nextGroupID)
			}
		case Mesh:
			children = current.Children
			if transforms {
				world = combineTransforms(world, localTransform(current.Position, current.Rotation))
			}
		case *Mesh:
			children = current.Children
			if transforms {
				world = combineTransforms(world, localTransform(current.Position, current.Rotation))
			}
		case LODGroup:
			levels = current.Levels
			if transforms {
				world = combineTransforms(world, localTransform(current.Position, current.Rotation))
			}
		case *LODGroup:
			levels = current.Levels
			if transforms {
				world = combineTransforms(world, localTransform(current.Position, current.Rotation))
			}
		}
		for i, child := range children {
			if err := walk(child, node, &graphPath{parent: path, index: i}, depth+1, world); err != nil {
				return err
			}
		}
		if len(levels) > 0 {
			for _, i := range lodOrder(levels) {
				if err := walk(levels[i].Node, node, &graphPath{parent: path, index: i, level: true}, depth+1, world); err != nil {
					return err
				}
			}
		}
		return nil
	}
	for i, node := range nodes {
		if err := walk(node, nil, &graphPath{index: i}, 0, identityTransform()); err != nil {
			return err
		}
	}
	return nil
}

func groupChildTransform(group Group, world worldTransform, next *int) worldTransform {
	if group.Spin != (Euler{}) || world.ParentNode != "" {
		child := identityTransform()
		child.ParentNode = retainedGroupID(group.ID, next)
		return child
	}
	return combineTransforms(world, localScaledTransform(group.Position, group.Rotation, group.Scale))
}

type sceneReference struct {
	target string
	path   *graphPath
}

type animationReference struct {
	sceneReference
	channel, root int
}

type sceneIdentity struct {
	origin     *graphPath
	emitted    bool
	animatable bool
}

// Reserve authored names (even for flattened or skipped nodes) during
// counting. Lowering then claims each actual ID at its point of allocation,
// including generated anchors that never produce a wire record.
type graphValidation struct {
	anchors    map[string]worldTransform
	counts     graphNodeCounts
	paths      []*graphPath
	ids        map[string]sceneIdentity
	pending    []sceneReference
	animations []animationReference
	err        error
}

func validateGraph(nodes []Node) (*graphValidation, error) {
	v := &graphValidation{paths: make([]*graphPath, 0, len(nodes)), ids: make(map[string]sceneIdentity, len(nodes))}
	var path finitePath
	active := make(map[graphPointerKey]struct{})
	err := walkGraph(nodes, false, func(visit graphVisit) error {
		node := visit.node
		v.counts.add(node)
		v.paths = append(v.paths, visit.path)
		path.node = visit.path
		if err := validateFiniteValue(reflect.ValueOf(node), &path, active, 0, false); err != nil {
			return err
		}
		switch n := node.(type) {
		case Text3D:
			if err := n.Validate(); err != nil {
				return fmt.Errorf("scene: invalid node at %s: %w", visit.path, err)
			}
		case *Text3D:
			if err := n.Validate(); err != nil {
				return fmt.Errorf("scene: invalid node at %s: %w", visit.path, err)
			}
		case HTMLSurface:
			if err := validateHTMLSurface(n); err != nil {
				return fmt.Errorf("scene: invalid node at %s: %w", visit.path, err)
			}
		case *HTMLSurface:
			if n != nil {
				if err := validateHTMLSurface(*n); err != nil {
					return fmt.Errorf("scene: invalid node at %s: %w", visit.path, err)
				}
			}
		}
		rv := reflect.Indirect(reflect.ValueOf(node))
		if rv.Kind() != reflect.Struct {
			return nil
		}
		fields := finiteFields(rv.Type())
		if id := stringFieldAt(rv, fields.id); id != "" {
			if first, ok := v.ids[id]; ok {
				return duplicateID(id, visit.path, first.origin)
			}
			v.ids[id] = sceneIdentity{origin: visit.path}
		}
		switch node.(type) {
		case TransformControls, *TransformControls:
			// Checked at the in-place anchor lookup.
		default:
			if target := stringFieldAt(rv, fields.target); target != "" {
				v.pending = append(v.pending, sceneReference{target, visit.path})
			}
		}
		return nil
	})
	return v, err
}

func validateHTMLSurface(surface HTMLSurface) error {
	switch strings.ToLower(strings.TrimSpace(surface.RenderMode)) {
	case "", HTMLSurfaceRenderAuto, HTMLSurfaceRenderSVGForeignObject, HTMLSurfaceRenderGPUTextQuad:
	default:
		return fmt.Errorf("unknown HTMLSurface.RenderMode %q", surface.RenderMode)
	}
	if surface.TextQuad != nil {
		return surface.TextQuad.Validate()
	}
	return nil
}

func duplicateID(id string, path, first *graphPath) error {
	return fmt.Errorf("scene: duplicate node id %q at %s and %s", id, path, first)
}

func (v *graphValidation) record(path *graphPath, id string, animatable bool) {
	if v == nil || v.err != nil || id == "" {
		return
	}
	if first, ok := v.ids[id]; ok && (first.origin != path || first.emitted) {
		v.err = duplicateID(id, path, first.origin)
		return
	}
	v.ids[id] = sceneIdentity{origin: path, emitted: true, animatable: animatable}
}

func (v *graphValidation) finish(anchors map[string]worldTransform) error {
	v.anchors = anchors
	if v.err != nil {
		return v.err
	}
	if len(v.paths) != 0 {
		return fmt.Errorf("scene: graph changed during lowering at %s", v.paths[0])
	}
	for _, ref := range v.pending {
		if _, ok := anchors[ref.target]; !ok {
			return fmt.Errorf("scene: unresolved reference %q at %s: no anchored node with that id in the graph", ref.target, ref.path)
		}
	}
	for _, ref := range v.animations {
		if !v.ids[ref.target].animatable {
			return fmt.Errorf("scene: unresolved animation target at %s.channels[%d]: TargetNode %d does not resolve to an emitted named root", ref.path, ref.channel, ref.root)
		}
	}
	return nil
}

func validateFiniteReflect(path string, value any) error {
	return validateFiniteValue(reflect.ValueOf(value), &finitePath{root: path}, make(map[graphPointerKey]struct{}), 0, false)
}

const maxFiniteWalkDepth = 128

var (
	nodeType         = reflect.TypeFor[Node]()
	geometryType     = reflect.TypeFor[Geometry]()
	materialType     = reflect.TypeFor[Material]()
	finiteFieldCache sync.Map // reflect.Type -> *finiteStruct
)

// Cache reflection metadata, not field values. Scalar fields that cannot
// contain a float or a descriptor require no work on the common path.
type finiteStruct struct {
	id, target int
	fields     []finiteField
}

type finiteField struct {
	node    bool
	index   int
	name    string
	uniform bool
}

func finiteFields(t reflect.Type) *finiteStruct {
	if cached, ok := finiteFieldCache.Load(t); ok {
		return cached.(*finiteStruct)
	}
	info := &finiteStruct{id: -1, target: -1}
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		if !f.IsExported() {
			continue
		}
		if f.Type.Kind() == reflect.String {
			switch f.Name {
			case "ID":
				info.id = i
			case "Target":
				info.target = i
			}
		}
		switch f.Type.Kind() {
		case reflect.Bool, reflect.String, reflect.Uintptr,
			reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
			reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
			continue
		}
		node := f.Type == nodeType || (f.Type.Kind() == reflect.Slice && f.Type.Elem() == nodeType)
		uniform := (f.Name == "Uniforms" || f.Name == "ShaderLayout") && f.Type.Kind() == reflect.Map
		info.fields = append(info.fields, finiteField{index: i, name: f.Name, uniform: uniform, node: node})
	}
	finiteFieldCache.Store(t, info)
	return info
}

func stringFieldAt(rv reflect.Value, index int) string {
	if index < 0 {
		return ""
	}
	return strings.TrimSpace(rv.Field(index).String())
}

type finiteSegment struct {
	name  string
	index int // -1 for a field or map key
}

type finitePath struct {
	root string
	node *graphPath
	segs []finiteSegment
}

func (path *finitePath) String() string {
	var b strings.Builder
	if path.node != nil {
		path.node.writeTo(&b)
	} else {
		b.WriteString(path.root)
	}
	for _, seg := range path.segs {
		if seg.index < 0 {
			b.WriteByte('.')
			b.WriteString(seg.name)
		} else {
			b.WriteByte('[')
			b.WriteString(strconv.Itoa(seg.index))
			b.WriteByte(']')
		}
	}
	return b.String()
}

func (path *finitePath) push(seg finiteSegment) int {
	path.segs = append(path.segs, seg)
	return len(path.segs) - 1
}

func (path *finitePath) pop(mark int) {
	path.segs = path.segs[:mark]
}

// JSON object keys must be strings, integers, or implement TextMarshaler.
func validUniformKey(t reflect.Type) bool {
	switch t.Kind() {
	case reflect.String, reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uintptr:
		return true
	}
	return t.Implements(reflect.TypeFor[encoding.TextMarshaler]())
}

// Check declared elements even when an empty container or nil pointer
// leaves the value walk with nothing to inspect.
func validateUniformContainer(t reflect.Type, hasValues bool, path *finitePath) error {
	// Follow nested types for absent values. A named recursive slice
	// or map can refer to itself, so bound this walk like the value walk.
	for i := 0; i < maxFiniteWalkDepth; i++ {
		if t.Kind() == reflect.Map && !validUniformKey(t.Key()) {
			return fmt.Errorf("scene: unsupported uniform map key at %s: %s", path, t.Key())
		}
		t = t.Elem()
		switch t.Kind() {
		case reflect.Func, reflect.Chan, reflect.Complex64, reflect.Complex128, reflect.UnsafePointer:
			return fmt.Errorf("scene: unsupported uniform element at %s: %s", path, t)
		case reflect.Slice, reflect.Array, reflect.Map, reflect.Pointer:
			if hasValues {
				return nil // descend by value for an indexed diagnostic
			}
		default:
			return nil
		}
	}
	return nil
}

// validateFiniteValue walks an authored value checking that every number
// is finite. In uniform mode (material Uniforms / ShaderLayout values) it
// also rejects value shapes JSON cannot carry. Nested authored nodes
// reached through interface fields are skipped: the graph walk validates
// each of them at its own path. Func and channel fields outside uniform
// mode are ignored (some authored structs carry callbacks).
func validateFiniteValue(rv reflect.Value, path *finitePath, active map[graphPointerKey]struct{}, depth int, uniform bool) error {
	if !rv.IsValid() {
		return nil
	}
	if depth > maxFiniteWalkDepth {
		return fmt.Errorf("scene: value nesting at %s exceeds %d levels", path, maxFiniteWalkDepth)
	}
	if uniform {
		switch rv.Kind() {
		case reflect.Map, reflect.Slice, reflect.Array:
			if err := validateUniformContainer(rv.Type(), rv.Len() != 0, path); err != nil {
				return err
			}
		case reflect.Pointer:
			if rv.IsNil() {
				return validateUniformContainer(rv.Type(), false, path)
			}
		}
	}
	switch rv.Kind() {
	case reflect.Pointer, reflect.Map, reflect.Slice:
		if rv.IsNil() {
			return nil
		}
		// Geometry buffers never contain references. Only track slices
		// in uniform mode, where an active reference is a validation error.
		if rv.Kind() != reflect.Slice || uniform {
			key := graphPointerKey{typ: rv.Type(), ptr: rv.Pointer()}
			if rv.Kind() == reflect.Slice {
				key.length = rv.Len()
			}
			if _, ok := active[key]; ok {
				if uniform {
					return fmt.Errorf("scene: uniform cycle at %s", path)
				}
				return nil
			}
			active[key] = struct{}{}
			defer delete(active, key)
		}
	}
	switch rv.Kind() {
	case reflect.Interface:
		if rv.IsNil() {
			return nil
		}
		// Value-receiver methods panic on typed nil pointers. Inspect the
		// declared interface so this also covers attachments and scatter LODs.
		if rv.Elem().Kind() == reflect.Pointer && rv.Elem().IsNil() {
			switch rv.Type() {
			case geometryType:
				return fmt.Errorf("scene: typed nil geometry at %s", path)
			case materialType:
				return fmt.Errorf("scene: typed nil material at %s", path)
			}
		}
		return validateFiniteValue(rv.Elem(), path, active, depth+1, uniform)
	case reflect.Pointer:
		return validateFiniteValue(rv.Elem(), path, active, depth+1, uniform)
	case reflect.Float32, reflect.Float64:
		if f := rv.Float(); math.IsNaN(f) || math.IsInf(f, 0) {
			return fmt.Errorf("scene: non-finite number at %s: %v", path, f)
		}
		return nil
	case reflect.Struct:
		for _, field := range finiteFields(rv.Type()).fields {
			if field.node && !uniform {
				continue // the graph walk visits children at their authored paths
			}
			mark := path.push(finiteSegment{name: field.name, index: -1})
			err := validateFiniteValue(rv.Field(field.index), path, active, depth+1, uniform || field.uniform)
			path.pop(mark)
			if err != nil {
				return err
			}
		}
		return nil
	case reflect.Slice, reflect.Array:
		return validateFiniteSlice(rv, path, active, depth, uniform)
	case reflect.Map:
		iter := rv.MapRange()
		for iter.Next() {
			k := iter.Key()
			mark := len(path.segs)
			if k.Kind() == reflect.String {
				path.push(finiteSegment{name: k.String(), index: -1})
			}
			if k.Kind() == reflect.Float32 || k.Kind() == reflect.Float64 {
				if f := k.Float(); math.IsNaN(f) || math.IsInf(f, 0) {
					return fmt.Errorf("scene: non-finite map key at %s: %v", path, f)
				}
			}
			err := validateFiniteValue(iter.Value(), path, active, depth+1, uniform)
			path.pop(mark)
			if err != nil {
				return err
			}
		}
		return nil
	case reflect.Func, reflect.Chan, reflect.Complex64, reflect.Complex128, reflect.UnsafePointer:
		if uniform {
			return fmt.Errorf("scene: unsupported uniform value at %s: %s", path, rv.Kind())
		}
		return nil
	default:
		return nil
	}
}

func validateFiniteSlice(rv reflect.Value, path *finitePath, active map[graphPointerKey]struct{}, depth int, uniform bool) error {
	elemKind := rv.Type().Elem().Kind()
	switch elemKind {
	case reflect.Float32, reflect.Float64:
		// Fast path for the common concrete slices (geometry buffers).
		if rv.CanInterface() {
			switch values := rv.Interface().(type) {
			case []float64:
				for i, f := range values {
					if math.IsNaN(f) || math.IsInf(f, 0) {
						return fmt.Errorf("scene: non-finite number at %s[%d]: %v", path, i, f)
					}
				}
				return nil
			case []float32:
				for i, f := range values {
					if math.IsNaN(float64(f)) || math.IsInf(float64(f), 0) {
						return fmt.Errorf("scene: non-finite number at %s[%d]: %v", path, i, f)
					}
				}
				return nil
			}
		}
		for i := 0; i < rv.Len(); i++ {
			if f := rv.Index(i).Float(); math.IsNaN(f) || math.IsInf(f, 0) {
				return fmt.Errorf("scene: non-finite number at %s[%d]: %v", path, i, f)
			}
		}
		return nil
	case reflect.Interface, reflect.Pointer, reflect.Struct, reflect.Map, reflect.Slice, reflect.Array:
		for i := 0; i < rv.Len(); i++ {
			mark := path.push(finiteSegment{index: i})
			err := validateFiniteValue(rv.Index(i), path, active, depth+1, uniform)
			path.pop(mark)
			if err != nil {
				return err
			}
		}
	}
	return nil
}
