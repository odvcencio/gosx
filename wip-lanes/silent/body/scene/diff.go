package scene

import (
	"bytes"
	"encoding/json"
	"math"
	"reflect"
	"slices"
	"sort"
	"strings"
	"sync"
	"unicode/utf8"
)

// CommandKind mirrors the Scene3D client command protocol. The numeric values
// are intentionally stable because the browser runtime consumes them directly.
type CommandKind int

const (
	CommandCreateObject CommandKind = iota
	CommandRemoveObject
	CommandSetTransform
	CommandSetMaterial
	CommandSetLight
	CommandSetCamera
	CommandSetParticles
	CommandSetPostEffects
	CommandSetInstancedMeshes
	CommandSetMaterials
	CommandSetModels
	CommandSetInstancedGLBMeshes
	CommandSetAnimations
	CommandSetEnvironment
	CommandSetPostUniforms
	CommandSetGroups
	// CommandPatchModels changes mounted models in place (PatchModelsCommand).
	CommandPatchModels
	// CommandSetPostEffectParams changes built-in post effects' numbers in
	// place (SetPostEffectParamsCommand).
	CommandSetPostEffectParams
	// CommandSetRibbonPoints replaces the points of one existing ribbon
	// (SetRibbonPointsCommand). DiffScene emits it when only a ribbon's points changed.
	CommandSetRibbonPoints
	// CommandPatchUniforms patches uniform values in place (PatchUniformsCommand).
	CommandPatchUniforms
	CommandPatchSplat
	// commandKindCount is one past the last declared kind. It lets a test walk
	// every kind and prove each one is either emitted by a Diff function or
	// recorded as constructor-only. Keep it last.
	commandKindCount
)

// commandKindOrigin says which caller produces one CommandKind.
type commandKindOrigin int

const (
	// originDiffScene: DiffScene, and so DiffCommands, emits the kind.
	originDiffScene commandKindOrigin = iota
	// originDiffSceneOption: DiffScene emits the kind only when a DiffOptions
	// field turns it on. DiffCommands never emits it.
	originDiffSceneOption
	// originDiffIR: DiffIRCommands emits the kind.
	originDiffIR
	// originConstructorOnly: no Diff function emits the kind. The exported
	// constructor is the whole contract, for a caller that builds commands by
	// hand and knows the payload shape.
	originConstructorOnly
)

// commandKindOrigins records the origin of every declared CommandKind, with the
// reason for a kind no Diff function emits.
// TestCommandKindOriginsMatchDiffOutput proves the table matches the code: it
// walks every kind, fails when a kind has no entry, and compares the emitted
// set against the table instead of trusting the comment.
var commandKindOrigins = map[CommandKind]struct {
	origin commandKindOrigin
	reason string
}{
	CommandSetGroups:    {originDiffScene, ""},
	CommandCreateObject: {originDiffScene, ""},
	CommandRemoveObject: {originDiffScene, ""},
	CommandSetTransform: {originDiffSceneOption, "DiffOptions.PatchTransforms turns it on. " +
		"DiffCommands keeps emitting remove plus create for a moved object, because a consumer " +
		"folds that pair into a move and a silent switch to a patch would change its input shape."},
	CommandSetMaterial: {originConstructorOnly, "A material edit changes many record fields at once, " +
		"including fields the runtime resolves against the geometry, so a partial patch cannot express " +
		"a zero-value reset. DiffScene replaces the record instead."},
	CommandSetLight: {originConstructorOnly, "Same reason as CommandSetMaterial. A light record is small, " +
		"so replacing it costs about what a patch would cost."},
	CommandSetCamera:             {originDiffIR, ""},
	CommandSetParticles:          {originDiffScene, ""},
	CommandSetRibbonPoints:       {originDiffScene, ""},
	CommandSetPostEffects:        {originDiffScene, ""},
	CommandSetInstancedMeshes:    {originDiffScene, ""},
	CommandSetMaterials:          {originDiffIR, ""},
	CommandSetModels:             {originDiffScene, ""},
	CommandSetInstancedGLBMeshes: {originDiffScene, ""},
	CommandSetAnimations:         {originDiffScene, ""},
	CommandSetEnvironment:        {originDiffScene, ""},
	CommandSetPostUniforms: {originConstructorOnly, "A uniform patch keeps compiled shader pipeline " +
		"identity, which a diff of two whole post chains cannot prove. Only the caller knows that it " +
		"changed nothing but uniform values, so only the caller may claim it."},
	CommandPatchModels: {originConstructorOnly, "A model patch changes a mounted model without loading it " +
		"again. A diff of two scenes sees a new model record and cannot tell a reload from an in-place " +
		"change, so only the caller may claim one."},
	CommandPatchUniforms: {originConstructorOnly, "An in-place uniform patch preserves compiled shader pipelines and geometry buffers across scene targets; only the caller knows that nothing outside uniform values changed."},
	CommandSetPostEffectParams: {originConstructorOnly, "A parameter patch keeps the chain, its shader " +
		"modules and its targets. A diff of two whole post chains cannot prove that nothing but numbers " +
		"changed, so only the caller may claim it."},
	CommandPatchSplat: {originDiffIR, ""},
}

// Command is a server-authored Scene3D mutation. Send a JSON array of Commands
// to a mounted Scene3D surface's applyCommands bridge to update the scene
// without replacing the whole page or rehydrating an island.
type Command struct {
	Kind     CommandKind `json:"kind"`
	ObjectID string      `json:"objectId,omitempty"`
	Data     any         `json:"data,omitempty"`
}

// CommandPayload is the create payload shape accepted by the Scene3D runtime.
type CommandPayload struct {
	Kind     string `json:"kind,omitempty"`
	Geometry string `json:"geometry,omitempty"`
	Props    any    `json:"props,omitempty"`
}

// PostUniformPatch is one named CustomPost uniform patch. The browser runtime
// shallow-merges Uniforms into every installed post effect with the same name.
type PostUniformPatch struct {
	Name     string         `json:"name"`
	Uniforms map[string]any `json:"uniforms"`
}

// DiffOptions selects optional diff behavior. The zero value reproduces
// DiffCommands exactly, command for command.
type DiffOptions struct {
	// PatchTransforms emits one CommandSetTransform for an object whose record
	// changed only in position, rotation, or scale. It replaces the remove plus
	// create pair for that object, and it ships nine floats instead of the whole
	// record, including geometry. Turn it on for a drag or a physics step, where
	// most frames move an object and change nothing else.
	//
	// Leave it off when a consumer folds a remove plus create pair back into a
	// move. Such a consumer reads the pair, not the patch, and the fold exists
	// only because DiffCommands has no patch path. A consumer that understands
	// CommandSetTransform can drop the fold and turn this on.
	//
	// The option covers objects only. A label, a sprite, an HTML overlay, and a
	// light keep the pair, because their records carry no scale or rotation and
	// a position-only patch would save little.
	PatchTransforms bool
	// PatchObjectState also patches interaction, selection and visibility along
	// with the transform. Geometry and materials must remain unchanged. Explicit
	// defaults clear old state, and ambiguous picking resets fall back to a
	// complete replacement. This preserves mesh buffers across turn/selection
	// changes. The existing CommandSetTransform bridge accepts these object keys.
	PatchObjectState bool
}

// Diff is the full result of DiffScene: the commands that carry the change, plus
// the fields that no command can carry.
type Diff struct {
	// Commands turns previous into next for every field a command kind covers.
	Commands []Command
	// RemountFields names the SceneIR fields that changed and that the client
	// command protocol cannot express. The list is sorted and stable.
	//
	// A non-empty list means the commands alone do NOT reproduce next. Resend
	// the whole scene, or remount the surface, and do not treat the commands as
	// a complete update. Before this list existed, a change to one of these
	// fields produced zero commands and no diagnostic, so a collaborator's edit
	// to the quality ladder or the motion program vanished. See
	// sceneIRFieldPolicies for the field-by-field reason.
	RemountFields []string
}

// DiffCommands builds a conservative command list that turns previous into
// next for records the current client command bridge can mutate: objects,
// labels, sprites, HTML overlays, and lights. Changed records are replaced
// with remove+create instead of partial patches so zero-value resets and
// omitted JSON fields remain correct.
//
// DiffCommands reports nothing about the SceneIR fields no command kind carries.
// Call DiffScene instead when a lost change matters; its Diff.RemountFields
// names them.
func DiffCommands(previous, next SceneIR) []Command {
	return DiffScene(previous, next, DiffOptions{}).Commands
}

// DiffScene builds the commands that turn previous into next, and reports the
// changed fields the command protocol cannot carry.
func DiffScene(previous, next SceneIR, options DiffOptions) Diff {
	var commands []Command
	if sliceJSONChanged(previous.Groups, next.Groups) {
		commands = append(commands, SetGroupsCommand(next.Groups))
	}
	var objectPatch func(previous, next *ObjectIR) (Command, bool)
	if options.PatchObjectState {
		objectPatch = objectStatePatch
	} else if options.PatchTransforms {
		objectPatch = objectTransformPatch
	}
	diffSceneRecords(&commands, previous.Objects, next.Objects, func(record *ObjectIR) string {
		return record.ID
	}, func(record *ObjectIR) Command {
		return CreateObjectCommand(*record)
	}, objectPatch)
	diffSceneRecords(&commands, previous.Labels, next.Labels, func(record *LabelIR) string {
		return record.ID
	}, func(record *LabelIR) Command {
		return CreateLabelCommand(*record)
	}, nil)
	diffSceneRecords(&commands, previous.Sprites, next.Sprites, func(record *SpriteIR) string {
		return record.ID
	}, func(record *SpriteIR) Command {
		return CreateSpriteCommand(*record)
	}, nil)
	diffSceneRecords(&commands, previous.Splats, next.Splats, func(record *SplatIR) string {
		return record.ID
	}, func(record *SplatIR) Command {
		return CreateSplatCommand(*record)
	}, splatTransformPatch)
	diffSceneRecords(&commands, previous.Ribbons, next.Ribbons, func(record *RibbonIR) string {
		return record.ID
	}, func(record *RibbonIR) Command {
		return CreateRibbonCommand(*record)
	}, ribbonPatch)
	diffSceneRecords(&commands, previous.HTML, next.HTML, func(record *HTMLIR) string {
		return record.ID
	}, func(record *HTMLIR) Command {
		return CreateHTMLCommand(*record)
	}, nil)
	diffSceneRecords(&commands, previous.Lights, next.Lights, func(record *LightIR) string {
		return record.ID
	}, func(record *LightIR) Command {
		return CreateLightCommand(*record)
	}, nil)
	if environmentJSONChanged(previous.Environment, next.Environment) {
		commands = append(commands, SetSceneEnvironmentCommand(next.Environment))
	}
	if sliceJSONChanged(previous.Models, next.Models) {
		commands = append(commands, SetModelsCommand(next.Models))
	}
	if sliceJSONChanged(previous.Points, next.Points) || sliceJSONChanged(previous.ComputeParticles, next.ComputeParticles) || sliceJSONChanged(previous.WaterSystems, next.WaterSystems) {
		commands = append(commands, SetParticlesCommand(next.Points, next.ComputeParticles, next.WaterSystems))
	}
	if sliceJSONChanged(previous.InstancedMeshes, next.InstancedMeshes) {
		commands = append(commands, SetInstancedMeshesCommand(next.InstancedMeshes))
	}
	if sliceJSONChanged(previous.InstancedGLBMeshes, next.InstancedGLBMeshes) {
		commands = append(commands, SetInstancedGLBMeshesCommand(next.InstancedGLBMeshes))
	}
	if sliceJSONChanged(previous.Animations, next.Animations) {
		commands = append(commands, SetAnimationsCommand(next.Animations))
	}
	if sliceJSONChanged(previous.PostEffects, next.PostEffects) || previous.PostFXMaxPixels != next.PostFXMaxPixels {
		commands = append(commands, SetPostEffectsCommand(next.PostEffects, next.PostFXMaxPixels))
	}
	return Diff{Commands: commands, RemountFields: sceneIRRemountFieldsDirect(&previous, &next)}
}

// Keep null distinct from [] and {}. For populated fields use the full
// wire comparison, including custom encoders and non-finite numbers.
func sliceJSONChanged[T any](a, b []T) bool {
	if len(a) == 0 && len(b) == 0 {
		return (a == nil) != (b == nil)
	}
	return !sceneRecordJSONEqual(a, b)
}

func mapJSONChanged[K comparable, V any](a, b map[K]V) bool {
	if len(a) == 0 && len(b) == 0 {
		return (a == nil) != (b == nil)
	}
	return !sceneRecordJSONEqual(a, b)
}

func pointerJSONChanged[T any](a, b *T) bool {
	return (a != nil || b != nil) && !sceneRecordJSONEqual(a, b)
}

func environmentJSONChanged(a, b EnvironmentIR) bool {
	return (!a.IsZero() || !b.IsZero()) && !sceneRecordJSONEqual(a, b)
}

// Compare fields directly in lexical order. Indirect calls through the test
// policy table would move both complete SceneIR values to the heap.
func sceneIRRemountFieldsDirect(previous, next *SceneIR) []string {
	var changed []string
	if previous.AdaptiveCooldownMS != next.AdaptiveCooldownMS {
		changed = append(changed, "AdaptiveCooldownMS")
	}
	if previous.AdaptiveSevereCooldownMS != next.AdaptiveSevereCooldownMS {
		changed = append(changed, "AdaptiveSevereCooldownMS")
	}
	if pointerJSONChanged(previous.AutoQualityGovernor, next.AutoQualityGovernor) {
		changed = append(changed, "AutoQualityGovernor")
	}
	if pointerJSONChanged(previous.BackendCaps, next.BackendCaps) {
		changed = append(changed, "BackendCaps")
	}
	if sliceJSONChanged(previous.ComputeGraphs, next.ComputeGraphs) {
		changed = append(changed, "ComputeGraphs")
	}
	if sliceJSONChanged(previous.Deformables, next.Deformables) {
		changed = append(changed, "Deformables")
	}
	if pointerJSONChanged(previous.GPUDriven, next.GPUDriven) {
		changed = append(changed, "GPUDriven")
	}
	if !bytes.Equal(previous.MaterialMotionProgram, next.MaterialMotionProgram) {
		changed = append(changed, "MaterialMotionProgram")
	}
	if mapJSONChanged(previous.ModelTemplates, next.ModelTemplates) {
		changed = append(changed, "ModelTemplates")
	}
	if !bytes.Equal(previous.MotionProgram, next.MotionProgram) {
		changed = append(changed, "MotionProgram")
	}
	if mapJSONChanged(previous.PointQualityGroups, next.PointQualityGroups) {
		changed = append(changed, "PointQualityGroups")
	}
	if sliceJSONChanged(previous.QualityLadder, next.QualityLadder) {
		changed = append(changed, "QualityLadder")
	}
	if previous.QualityStartRung != next.QualityStartRung {
		changed = append(changed, "QualityStartRung")
	}
	if previous.Schema != next.Schema {
		changed = append(changed, "Schema")
	}
	if mapJSONChanged(previous.ShaderLib, next.ShaderLib) {
		changed = append(changed, "ShaderLib")
	}
	if previous.ShadowAtlas != next.ShadowAtlas {
		changed = append(changed, "ShadowAtlas")
	}
	if previous.ShadowAtlasMaxPixels != next.ShadowAtlasMaxPixels {
		changed = append(changed, "ShadowAtlasMaxPixels")
	}
	if previous.ShadowAtlasSize != next.ShadowAtlasSize {
		changed = append(changed, "ShadowAtlasSize")
	}
	if previous.ShadowMaxPixels != next.ShadowMaxPixels {
		changed = append(changed, "ShadowMaxPixels")
	}
	return changed
}

// DiffPropsCommands lowers two typed Scene3D props values and diffs the
// resulting SceneIR payloads.
func DiffPropsCommands(previous, next Props) []Command {
	return DiffCommands(previous.SceneIR(), next.SceneIR())
}

// DiffIRCommands builds commands for canonical Scene3D IR fields that do not
// exist on the legacy SceneIR compatibility payload.
func DiffIRCommands(previous, next IR) []Command {
	var commands []Command
	if !sceneRecordJSONEqual(previous.Camera, next.Camera) {
		commands = append(commands, SetCameraCommand(next.Camera))
	}
	if !sceneRecordJSONEqual(previous.Environment, next.Environment) {
		commands = append(commands, SetIREnvironmentCommand(next.Environment))
	}
	if table := materialsByNode(next); !sceneRecordJSONEqual(materialsByNode(previous), table) {
		commands = append(commands, SetMaterialsCommand(table))
	}
	commands = append(commands, diffCanonicalSplatNodes(previous.Nodes, next.Nodes)...)
	return commands
}

// materialsByNode is the IR's material table, each entry with the meshes that
// use it.
func materialsByNode(ir IR) []IRMaterial {
	table := append([]IRMaterial(nil), ir.Materials...)
	for i := range table {
		table[i].Nodes = nil
	}
	for _, node := range ir.Nodes {
		if (node.Mesh != nil || node.InstancedMesh != nil) && node.ID != "" && node.MaterialIndex >= 0 && node.MaterialIndex < len(table) {
			table[node.MaterialIndex].Nodes = append(table[node.MaterialIndex].Nodes, node.ID)
		}
	}
	return table
}

func diffCanonicalSplatNodes(previous, next []IRNode) []Command {
	before, after := map[string]IRNode{}, map[string]IRNode{}
	ids, seen := make([]string, 0, len(previous)+len(next)), map[string]bool{}
	for _, node := range previous {
		if node.Kind == "splat" && node.Splat != nil && node.ID != "" {
			before[node.ID] = node
			if !seen[node.ID] {
				seen[node.ID] = true
				ids = append(ids, node.ID)
			}
		}
	}
	for _, node := range next {
		if node.Kind == "splat" && node.Splat != nil && node.ID != "" {
			after[node.ID] = node
			if !seen[node.ID] {
				seen[node.ID] = true
				ids = append(ids, node.ID)
			}
		}
	}
	sort.Strings(ids)
	var commands []Command
	for _, id := range ids {
		old, hadOld := before[id]
		current, hasCurrent := after[id]
		switch {
		case !hadOld && hasCurrent:
			commands = append(commands, CreateCanonicalSplatCommand(current))
		case hadOld && !hasCurrent:
			commands = append(commands, Command{Kind: CommandRemoveObject, ObjectID: id})
		case hadOld && hasCurrent:
			if !sceneRecordJSONEqual(old.Splat, current.Splat) {
				commands = append(commands, PatchSplatCommand(id, *current.Splat))
			}
			if !sceneRecordJSONEqual(old.Transform, current.Transform) {
				t := current.Transform
				commands = append(commands, SetTransformCommand(id, TransformPatch{X: t.X, Y: t.Y, Z: t.Z, RotationX: t.RotationX, RotationY: t.RotationY, RotationZ: t.RotationZ, ScaleX: t.ScaleX, ScaleY: t.ScaleY, ScaleZ: t.ScaleZ}))
			}
		}
	}
	return commands
}

// CreateCanonicalSplatCommand creates a renderer node from canonical IR.
func CreateCanonicalSplatCommand(node IRNode) Command {
	return Command{Kind: CommandCreateObject, ObjectID: node.ID, Data: CommandPayload{Kind: "splat", Props: map[string]any{"id": node.ID, "splat": node.Splat, "transform": node.Transform}}}
}

// PatchSplatCommand updates a mounted splat's properties without remounting it.
func PatchSplatCommand(id string, splat IRSplatNode) Command {
	return Command{Kind: CommandPatchSplat, ObjectID: id, Data: splat}
}

// CreateObjectCommand builds a create command for mesh-like Scene3D objects.
func CreateObjectCommand(record ObjectIR) Command {
	return Command{
		Kind:     CommandCreateObject,
		ObjectID: record.ID,
		Data: CommandPayload{
			Geometry: record.Kind,
			Props:    record,
		},
	}
}

// CreateLabelCommand builds a create command for a projected Scene3D label.
func CreateLabelCommand(record LabelIR) Command {
	return Command{
		Kind:     CommandCreateObject,
		ObjectID: record.ID,
		Data: CommandPayload{
			Kind:  "label",
			Props: record,
		},
	}
}

// CreateSpriteCommand builds a create command for a projected Scene3D sprite.
func CreateSpriteCommand(record SpriteIR) Command {
	return Command{
		Kind:     CommandCreateObject,
		ObjectID: record.ID,
		Data: CommandPayload{
			Kind:  "sprite",
			Props: record,
		},
	}
}

// CreateHTMLCommand builds a create command for a projected Scene3D HTML
// overlay or texture-backed HTML surface fallback record.
func CreateHTMLCommand(record HTMLIR) Command {
	return Command{
		Kind:     CommandCreateObject,
		ObjectID: record.ID,
		Data: CommandPayload{
			Kind:  "html",
			Props: record,
		},
	}
}

// CreateRibbonCommand builds a create command for a Scene3D ribbon.
func CreateRibbonCommand(record RibbonIR) Command {
	return Command{
		Kind:     CommandCreateObject,
		ObjectID: record.ID,
		Data: CommandPayload{
			Kind:  "ribbon",
			Props: record,
		},
	}
}

// CreateLightCommand builds a create command for a Scene3D light.
func CreateLightCommand(record LightIR) Command {
	return Command{
		Kind:     CommandCreateObject,
		ObjectID: record.ID,
		Data: CommandPayload{
			Kind:  "light",
			Props: record,
		},
	}
}

// SetParticlesCommand replaces point layers and compute particle systems as a
// unit. Dense particle buffers are diffed by value on the server and swapped as
// whole normalized runtime records on the client.
func SetParticlesCommand(points []PointsIR, compute []ComputeParticlesIR, water []WaterSystemIR) Command {
	return Command{
		Kind: CommandSetParticles,
		Data: map[string]any{
			"points":           points,
			"computeParticles": compute,
			"waterSystems":     water,
		},
	}
}

// SetInstancedMeshesCommand replaces the instanced primitive batches.
func SetInstancedMeshesCommand(meshes []InstancedMeshIR) Command {
	return Command{
		Kind: CommandSetInstancedMeshes,
		Data: map[string]any{
			"instancedMeshes": instancedMeshReplacements(meshes),
		},
	}
}

// SetModelsCommand replaces GLB/glTF model instances as a collection. Model
// hydration is asynchronous on the browser side, so the runtime swaps the
// resolved model-owned objects/points/overlays after assets are loaded.
func SetModelsCommand(models []ModelIR) Command {
	return Command{
		Kind: CommandSetModels,
		Data: map[string]any{
			"models": models,
		},
	}
}

// SetInstancedGLBMeshesCommand replaces GLB-backed instanced model batches.
func SetInstancedGLBMeshesCommand(meshes []InstancedGLBMeshIR) Command {
	return Command{
		Kind: CommandSetInstancedGLBMeshes,
		Data: map[string]any{
			"instancedGLBMeshes": meshes,
		},
	}
}

// SetAnimationsCommand replaces top-level procedural/asset animation clips.
func SetAnimationsCommand(animations []AnimationClipIR) Command {
	return Command{
		Kind: CommandSetAnimations,
		Data: map[string]any{
			"animations": animations,
		},
	}
}

// SetCameraCommand replaces the active camera state.
func SetCameraCommand(camera any) Command {
	switch c := camera.(type) {
	case PerspectiveCamera:
		camera = completeCamera(CameraIR(c))
	case *PerspectiveCamera:
		if c != nil {
			camera = completeCamera(CameraIR(*c))
		}
	case OrthographicCamera:
		camera = completeCamera((Props{OrthographicCamera: &c}).cameraToIR())
	case *OrthographicCamera:
		if c != nil {
			camera = completeCamera((Props{OrthographicCamera: c}).cameraToIR())
		}
	case IRCamera:
		camera = completeCamera(c)
	case *IRCamera:
		if c != nil {
			camera = completeCamera(*c)
		}
	}
	return Command{
		Kind: CommandSetCamera,
		Data: camera,
	}
}

// Environment payload shapes. CommandSetEnvironment carries two different Go
// types: EnvironmentIR from the SceneIR compatibility payload, and IREnvironment
// from the canonical IR. The two share most keys and differ in the rest, and a
// receiver holding raw JSON cannot tell which one it has. The "shape" key names
// it, so a receiver decodes the right struct instead of guessing.
//
// A discriminator key, not a second command kind. Three reasons:
//   - The numeric CommandKind values are a wire contract the browser runtime
//     switches on directly. A new kind needs a matching runtime change.
//   - Both shapes drive the same runtime state. applySceneEnvironmentCommand
//     normalizes either one into state.environment, so two kinds would write one
//     slot and the second would silently win.
//   - The key is additive. The runtime reads data.environment and ignores every
//     other key, so an older runtime keeps working.
const (
	// EnvironmentShapeSceneIR marks a scene.EnvironmentIR payload.
	EnvironmentShapeSceneIR = "sceneIR"
	// EnvironmentShapeCanonicalIR marks a scene.IREnvironment payload.
	EnvironmentShapeCanonicalIR = "canonicalIR"
)

// SetSceneEnvironmentCommand replaces scene-wide lighting, atmosphere, and
// exposure from the SceneIR compatibility payload.
func SetSceneEnvironmentCommand(environment EnvironmentIR) Command {
	return environmentCommand(struct {
		EnvironmentIR
		Ocean *Ocean `json:"ocean"`
	}{environment, environment.Ocean}, EnvironmentShapeSceneIR)
}

// SetIREnvironmentCommand replaces scene-wide lighting, atmosphere, and exposure
// from the canonical IR.
func SetIREnvironmentCommand(environment IREnvironment) Command {
	return environmentCommand(struct {
		IREnvironment
		Ocean *Ocean `json:"ocean"`
	}{environment, environment.Ocean}, EnvironmentShapeCanonicalIR)
}

// SetEnvironmentCommand replaces scene-wide lighting, atmosphere, and exposure.
//
// It stamps the shape key when it recognizes the payload type. It stamps
// nothing for any other type, because it cannot name a shape it does not know;
// such a payload stays as ambiguous as it was before. Prefer
// SetSceneEnvironmentCommand or SetIREnvironmentCommand, which always stamp.
func SetEnvironmentCommand(environment any) Command {
	switch typed := environment.(type) {
	case EnvironmentIR:
		return SetSceneEnvironmentCommand(typed)
	case *EnvironmentIR:
		if typed != nil {
			return SetSceneEnvironmentCommand(*typed)
		}
	case IREnvironment:
		return SetIREnvironmentCommand(typed)
	case *IREnvironment:
		if typed != nil {
			return SetIREnvironmentCommand(*typed)
		}
	}
	return environmentCommand(environment, "")
}

func environmentCommand(environment any, shape string) Command {
	data := map[string]any{"environment": environment}
	if shape != "" {
		data["shape"] = shape
	}
	return Command{Kind: CommandSetEnvironment, Data: data}
}

// SetMaterialsCommand replaces the material table of a mounted scene. A node
// takes the entry it names, or else the entry that lists its ID in Nodes.
func SetMaterialsCommand(materials []IRMaterial) Command {
	return Command{
		Kind: CommandSetMaterials,
		Data: map[string]any{
			"materials": materials,
		},
	}
}

// SetPostEffectsCommand replaces the ordered post-FX chain and memory cap.
// Post-FX order is semantic, so the diff protocol treats the chain as one
// collection rather than trying to patch individual effects in place.
func SetPostEffectsCommand(effects []PostEffectIR, maxPixels int) Command {
	return Command{
		Kind: CommandSetPostEffects,
		Data: map[string]any{
			"postEffects":     effects,
			"postFXMaxPixels": maxPixels,
		},
	}
}

// SetPostUniformsCommand patches named CustomPost uniforms without replacing
// the post-FX chain or invalidating compiled shader pipeline identity.
func SetPostUniformsCommand(effects []PostUniformPatch) Command {
	return Command{
		Kind: CommandSetPostUniforms,
		Data: map[string]any{
			"effects": effects,
		},
	}
}

// TransformPatch is a whole-transform patch for one object: position, rotation
// in radians, and scale. The runtime shallow-merges it over the live object, so
// no field carries omitempty. An omitted key would keep the old value, and a
// reset to zero has to replicate.
//
// Scale is resolved, not raw. A zero scale component in ObjectIR means "unset",
// and both the browser runtime and the native renderer read it as 1. A patch
// merges over an object whose scale the runtime already resolved, so it must
// send the resolved 1. Sending 0 would collapse the object to a point.
type TransformPatch struct {
	X            float64      `json:"x"`
	Y            float64      `json:"y"`
	Z            float64      `json:"z"`
	RotationX    float64      `json:"rotationX"`
	RotationY    float64      `json:"rotationY"`
	RotationZ    float64      `json:"rotationZ"`
	ScaleX       float64      `json:"scaleX"`
	ScaleY       float64      `json:"scaleY"`
	ScaleZ       float64      `json:"scaleZ"`
	ParentMatrix *[16]float64 `json:"parentMatrix"`
}

// SetTransformCommand patches one object's position, rotation, and scale without
// replacing the record. Dragging an object through remove plus create ships the
// whole record every frame, including geometry; this ships ten transform fields.
//
// DiffScene emits it when DiffOptions.PatchTransforms is on. Any caller may
// build it by hand for an object the runtime already holds.
// A Model root ID transforms all imported primitives; retained rigid models
// update their parent matrices without replacing geometry or materials.
func SetTransformCommand(id string, patch TransformPatch) Command {
	return Command{Kind: CommandSetTransform, ObjectID: id, Data: patch}
}

// objectTransformPatch proves that a compact patch can replace the whole edit.
// The common proof compares typed fields without copying the mesh record; the
// reference path still decides values whose JSON equivalence is not proven.
func objectTransformPatch(previous, next *ObjectIR) (Command, bool) {
	if !objectPatchFieldsEqual(previous, next, objectProofOmitTransform) {
		return Command{}, false
	}
	patch, ok := objectTransformPatchData(next)
	if !ok {
		return Command{}, false
	}
	return SetTransformCommand(next.ID, patch), true
}

func objectTransformPatchData(next *ObjectIR) (TransformPatch, bool) {
	parentMatrix, ok := transformPatchParentMatrix(next.ParentMatrix)
	if !ok {
		return TransformPatch{}, false
	}
	return TransformPatch{
		X:            next.X,
		Y:            next.Y,
		Z:            next.Z,
		RotationX:    next.RotationX,
		RotationY:    next.RotationY,
		RotationZ:    next.RotationZ,
		ScaleX:       resolveIRScale(next.ScaleX),
		ScaleY:       resolveIRScale(next.ScaleY),
		ScaleZ:       resolveIRScale(next.ScaleZ),
		ParentMatrix: parentMatrix,
	}, true
}

// ObjectStatePatch extends the transform patch with explicit interaction and
// presentation state. Pickable remains optional because nil means an unauthored
// picking policy, rather than false. DiffScene declines a patch that cannot
// safely restore that policy through the existing shallow-merge bridge.
//
// PlanarReflection is set only when the object's participation in the ocean's
// planar mirror changed, and then to the new value. Nil and true both mean the
// object participates, so a reset to the default is an explicit true.
type ObjectStatePatch struct {
	TransformPatch
	Interactive      bool   `json:"interactive"`
	Label            string `json:"label"`
	InteractiveOrder int    `json:"interactiveOrder"`
	Pickable         *bool  `json:"pickable,omitempty"`
	Visible          bool   `json:"visible"`
	Selected         bool   `json:"selected"`
	PlanarReflection *bool  `json:"planarReflection,omitempty"`
}

func objectStatePatch(previous, next *ObjectIR) (Command, bool) {
	// Fresh noninteractive records with no pickable property normalize to an
	// unspecified policy. A merge cannot remove a prior explicit/interactive
	// policy, so replace the record in that case.
	if next.Pickable == nil && !next.Interactive && (previous.Pickable != nil || previous.Interactive) {
		return Command{}, false
	}
	if !objectPatchFieldsEqual(previous, next, objectProofOmitTransform|objectProofOmitState) {
		return Command{}, false
	}
	transform, ok := objectTransformPatchData(next)
	if !ok {
		return Command{}, false
	}
	visible := next.Visible == nil || *next.Visible
	var reflection *bool
	if planarParticipates(previous.PlanarReflection) != planarParticipates(next.PlanarReflection) {
		reflection = Bool(planarParticipates(next.PlanarReflection))
	}
	return Command{Kind: CommandSetTransform, ObjectID: next.ID, Data: ObjectStatePatch{
		TransformPatch: transform,
		Interactive:    next.Interactive, Label: next.Label, InteractiveOrder: next.InteractiveOrder,
		Pickable: next.Pickable, Visible: visible, Selected: next.Selected, PlanarReflection: reflection,
	}}, true
}

// planarParticipates reads a PlanarReflection field: nil is the default, which
// participates.
func planarParticipates(policy *bool) bool {
	return policy == nil || *policy
}

func transformPatchParentMatrix(values []float64) (*[16]float64, bool) {
	if values == nil {
		return nil, true
	}
	affine, ok := affineFromValues(values)
	if !ok {
		return nil, false
	}
	matrix := [16]float64(affine)
	return &matrix, true
}

// resolveIRScale maps one ObjectIR scale component to an explicit factor. See
// TransformPatch for why a patch may not send the raw zero.
func resolveIRScale(value float64) float64 {
	if value == 0 {
		return 1
	}
	return value
}

// RemoveObjectCommand removes any renderable record with the given ID from the
// client runtime maps.
func RemoveObjectCommand(id string) Command {
	return Command{Kind: CommandRemoveObject, ObjectID: id}
}

// MarshalCommands returns the compact JSON payload a hub/server route should
// send to the browser.
func MarshalCommands(commands []Command) ([]byte, error) {
	if commands == nil {
		commands = []Command{}
	}
	return json.Marshal(commands)
}

// appendRecordChange emits nothing for an equal matched record, a patch
// command when patch proves one suffices, otherwise remove (if matched) +
// create. Callbacks take pointers: records are large structs (ObjectIR alone
// carries about a hundred fields), so passing by value would copy them.
func appendRecordChange[T any](commands *[]Command, previousRecord, record *T, recordID string, create func(*T) Command, patch func(previous, next *T) (Command, bool)) {
	if previousRecord != nil {
		if sceneRecordPointerJSONEqual(previousRecord, record) {
			return
		}
		if patch != nil {
			if command, ok := patch(previousRecord, record); ok {
				*commands = append(*commands, command)
				return
			}
		}
		*commands = append(*commands, RemoveObjectCommand(recordID))
	}
	*commands = append(*commands, create(record))
}

// alignedSceneRecords reports whether previous and next have the same length,
// nonempty IDs, strictly increasing IDs, and pairwise identical IDs. Strict
// increase proves uniqueness, so pairing by index matches pairing by ID. It
// emits nothing; callers must complete this proof before emitting commands.
func alignedSceneRecords[T any](previous, next []T, id func(*T) string) bool {
	if len(previous) == 0 || len(previous) != len(next) {
		return false
	}
	lastID := ""
	for i := range next {
		key := id(&next[i])
		if key <= lastID || key != id(&previous[i]) {
			return false
		}
		lastID = key
	}
	return true
}

// diffSceneRecords compares two record collections by ID. It delegates to the
// aligned fast path when alignedSceneRecords proves both sides share identical,
// unique IDs; otherwise it uses the ID-map path (duplicate/reorder/empty-ID
// semantics).
//
// patch is optional. When it returns a command, that command replaces the
// remove plus create pair for one record. Pass nil to keep the pair.
//
// In the map path, one table holds next identities and their last matching
// previous records; nil entries denote creations. Missing identities are
// sorted and deduplicated before visiting next records in input order,
// including repeated IDs.
func diffSceneRecords[T any](commands *[]Command, previous, next []T, id func(*T) string, create func(*T) Command, patch func(previous, next *T) (Command, bool)) {
	if len(previous) == 0 {
		// Reserve once at the first real creation. Empty IDs still produce
		// no commands and an entirely empty diff keeps its nil slice.
		reserved := false
		for i := range next {
			if id(&next[i]) == "" {
				continue
			}
			if !reserved {
				*commands = slices.Grow(*commands, len(next)-i)
				reserved = true
			}
			*commands = append(*commands, create(&next[i]))
		}
		return
	}
	if alignedSceneRecords(previous, next, id) {
		for i := range next {
			appendRecordChange(commands, &previous[i], &next[i], id(&next[i]), create, patch)
		}
		return
	}
	// Seed next identities, then retain the last matching previous record.
	// A nil value denotes a new identity. No table is needed for creation only.
	matchingPrevious := make(map[string]*T, len(next))
	for index := range next {
		if recordID := id(&next[index]); recordID != "" {
			matchingPrevious[recordID] = nil
		}
	}
	var removed []string
	for index := range previous {
		recordID := id(&previous[index])
		if recordID == "" {
			continue
		}
		if _, exists := matchingPrevious[recordID]; exists {
			matchingPrevious[recordID] = &previous[index]
		} else {
			if removed == nil && len(previous) > len(next) {
				removed = make([]string, 0, len(previous)-len(next))
			}
			removed = append(removed, recordID)
		}
	}
	sort.Strings(removed)
	removed = slices.Compact(removed)
	// Extra distinct IDs must be creations. Avoid reserving space for
	// unchanged entries, duplicates, or an ordinary reorder.
	extra := len(removed) + max(0, len(matchingPrevious)-len(previous))
	*commands = slices.Grow(*commands, extra)
	for _, recordID := range removed {
		*commands = append(*commands, RemoveObjectCommand(recordID))
	}
	for index := range next {
		record := &next[index]
		recordID := id(record)
		if recordID == "" {
			continue
		}
		previousRecord := matchingPrevious[recordID]
		appendRecordChange(commands, previousRecord, record, recordID, create, patch)
	}
}

// sceneRecordJSONEqual reports whether two values encode to identical JSON.
func sceneRecordJSONEqual[T any](a, b T) bool {
	return sceneRecordPointerJSONEqual(&a, &b)
}

// sceneRecordPointerJSONEqual answers the same question as sceneRecordJSONEqual
// without copying either value.
//
// It rejects unequal plain object transforms, uses a schema-checked typed
// ObjectIR proof when available (the reflective proof otherwise), and rejects
// known scalar/vertex differences before resorting to marshaling.
//
// provenJSONEqual is one-way on purpose: true means the two values
// must encode to identical JSON, and false means "not proven", never "different".
// So the answer is always the answer the marshal comparison gives, and the
// marshal comparison still decides differences the fast paths cannot settle.
//
// Why this shape: DiffCommands used to marshal both records for every record in
// the scene, so an edit that moved 10 percent of a scene paid the full encode
// cost for 100 percent of it. That made the diff cost ten times the whole CRDT
// write path it feeds. A real edit leaves most records untouched, and an
// untouched record is exactly the case provenJSONEqual settles without encoding.
func sceneRecordPointerJSONEqual[T any](a, b *T) bool {
	if object, ok := any(a).(*ObjectIR); ok {
		other := any(b).(*ObjectIR)
		// These plain float64 fields encode directly with omitempty. Unequal
		// finite values have distinct JSON; non-finite values cannot encode.
		// Signed zeros compare equal here and retain the existing fallback.
		if object.X != other.X || object.Y != other.Y || object.Z != other.Z ||
			object.RotationX != other.RotationX || object.RotationY != other.RotationY || object.RotationZ != other.RotationZ ||
			object.ScaleX != other.ScaleX || object.ScaleY != other.ScaleY || object.ScaleZ != other.ScaleZ {
			return false
		}
	}
	if object, ok := any(a).(*ObjectIR); ok {
		other := any(b).(*ObjectIR)
		if objectProofEnabled() && provenObjectFieldsEqual(object, other, 0) {
			return true
		}
		if objectRecordJSONDifferent(object, other) {
			return false
		}
		return sceneRecordMarshalEqual(*a, *b)
	}
	switch compareProvenJSON(reflect.ValueOf(a).Elem(), reflect.ValueOf(b).Elem()) {
	case jsonEqEqual:
		return true
	case jsonEqDifferent:
		return false
	default:
		return sceneRecordMarshalEqual(*a, *b)
	}
}

// sceneRecordMarshalEqual is the reference comparison: encode both values and
// compare the bytes. A value that cannot encode, such as a record holding NaN,
// compares unequal to everything, including itself.
func sceneRecordMarshalEqual(a, b any) bool {
	aj, err := json.Marshal(a)
	if err != nil {
		return false
	}
	bj, err := json.Marshal(b)
	if err != nil {
		return false
	}
	return bytes.Equal(aj, bj)
}

// provenJSONEqual reports whether two values of the same type are certain to
// encode to identical JSON. It returns false whenever it cannot prove that, so a
// false answer means "ask the encoder", not "the values differ". Every rule below
// exists to keep that guarantee, because a wrong true is a lost edit:
//
//   - A float must match bit for bit. Negative zero and positive zero compare
//     equal under ==, and encode as "-0" and "0", so bit equality is the test. A
//     NaN or an infinity is never proven equal, because the encoder rejects both
//     and sceneRecordMarshalEqual then reports unequal.
//   - A nil slice and an empty slice must not compare equal. They encode as null
//     and [] unless the field carries omitempty, so only the encoder knows.
//   - An interface must hold the same dynamic type on both sides. Two different
//     types can hold equal fields and still write different keys.
//   - An unexported field is compared too. The encoder ignores it, so comparing
//     it can only make this function stricter, never wrong. The walk never calls
//     Interface(), which is what an unexported field would reject.
//   - A kind this walk does not model, a channel or a function for example,
//     returns false.
//
// The walk assumes one thing: a MarshalJSON method is a pure function of the
// value it receives. Every marshaler in this package builds its output from its
// own fields, so two structurally identical values produce identical bytes.
type jsonEqResult uint8

const (
	jsonEqUnknown jsonEqResult = iota
	jsonEqEqual
	jsonEqDifferent
)

func provenJSONEqual(a, b reflect.Value) bool {
	return compareProvenJSON(a, b) == jsonEqEqual
}

func compareProvenJSON(a, b reflect.Value) jsonEqResult {
	if a.Kind() != b.Kind() || a.Type() != b.Type() {
		return jsonEqUnknown
	}
	switch a.Kind() {
	case reflect.Bool:
		if a.Bool() == b.Bool() {
			return jsonEqEqual
		}
		return jsonEqDifferent
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		if a.Int() == b.Int() {
			return jsonEqEqual
		}
		return jsonEqDifferent
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uintptr:
		if a.Uint() == b.Uint() {
			return jsonEqEqual
		}
		return jsonEqDifferent
	case reflect.Float32, reflect.Float64:
		left, right := a.Float(), b.Float()
		if math.IsNaN(left) || math.IsNaN(right) || math.IsInf(left, 0) || math.IsInf(right, 0) {
			return jsonEqUnknown
		}
		if math.Float64bits(left) == math.Float64bits(right) {
			return jsonEqEqual
		}
		if left != right {
			return jsonEqDifferent
		}
		return jsonEqUnknown
	case reflect.String:
		ls, rs := a.String(), b.String()
		if ls == rs {
			return jsonEqEqual
		}
		if utf8.ValidString(ls) && utf8.ValidString(rs) {
			return jsonEqDifferent
		}
		return jsonEqUnknown
	case reflect.Struct:
		// Omitted alpha cutoffs have no standalone wire form. Only a carrying
		// omitzero field may prove them equal without invoking the encoder.
		if a.Type() == reflect.TypeFor[AlphaCutoff]() {
			left, right := alphaCutoffProofValue(a), alphaCutoffProofValue(b)
			if !left.IsZero() && !right.IsZero() && left.state == right.state && provenFloatEqual(left.value, right.value) && provenAlphaCutoffFieldEqual(left, right) {
				return jsonEqEqual
			}
			return jsonEqUnknown
		}
		// Model and aggregate records embed ObjectIR. Reuse its typed proof
		// when reflection can expose the actual record without copying it.
		if a.Type() == reflect.TypeFor[ObjectIR]() && a.CanAddr() && b.CanAddr() && a.CanInterface() && b.CanInterface() && objectProofEnabled() {
			ao, bo := a.Addr().Interface().(*ObjectIR), b.Addr().Interface().(*ObjectIR)
			if provenObjectFieldsEqual(ao, bo, 0) {
				return jsonEqEqual
			}
			if objectRecordJSONDifferent(ao, bo) {
				return jsonEqDifferent
			}
			return jsonEqUnknown
		}
		customMarshaler := sceneRecordHasJSONMarshaler(a.Type())
		allEqual := true
		typ := a.Type()
		for index := range a.NumField() {
			left, right := a.Field(index), b.Field(index)
			if left.Kind() == reflect.Struct && left.Type() == reflect.TypeFor[AlphaCutoff]() && alphaCutoffFieldOmitsZero(typ, index) {
				x, y := alphaCutoffProofValue(left), alphaCutoffProofValue(right)
				if !provenAlphaCutoffFieldEqual(x, y) {
					allEqual = false
				}
				continue
			}
			res := compareProvenJSON(left, right)
			if res == jsonEqEqual {
				continue
			}
			allEqual = false
			if res == jsonEqDifferent && !customMarshaler {
				field := typ.Field(index)
				tag := field.Tag.Get("json")
				if field.IsExported() && tag != "-" && !strings.Contains(tag, "omitzero") {
					return jsonEqDifferent
				}
			}
		}
		if allEqual {
			return jsonEqEqual
		}
		return jsonEqUnknown
	case reflect.Slice:
		if a.Len() != b.Len() {
			return jsonEqDifferent
		}
		if a.IsNil() != b.IsNil() {
			return jsonEqUnknown
		}
		if a.Len() == 0 {
			return jsonEqEqual
		}
		if equal, decided := provenNumericSliceEqual(a, b); decided {
			if equal {
				return jsonEqEqual
			}
			elemKind := a.Type().Elem().Kind()
			if elemKind != reflect.Float32 && elemKind != reflect.Float64 && !sceneRecordHasJSONMarshaler(a.Type()) {
				return jsonEqDifferent
			}
			return jsonEqUnknown
		}
		allEqual := true
		for index := range a.Len() {
			res := compareProvenJSON(a.Index(index), b.Index(index))
			if res == jsonEqEqual {
				continue
			}
			allEqual = false
			if res == jsonEqDifferent && !sceneRecordHasJSONMarshaler(a.Type()) {
				return jsonEqDifferent
			}
		}
		if allEqual {
			return jsonEqEqual
		}
		return jsonEqUnknown
	case reflect.Array:
		allEqual := true
		for index := range a.Len() {
			res := compareProvenJSON(a.Index(index), b.Index(index))
			if res == jsonEqEqual {
				continue
			}
			allEqual = false
			if res == jsonEqDifferent {
				return jsonEqDifferent
			}
		}
		if allEqual {
			return jsonEqEqual
		}
		return jsonEqUnknown
	case reflect.Map:
		if a.Len() != b.Len() {
			return jsonEqDifferent
		}
		if a.IsNil() != b.IsNil() {
			return jsonEqUnknown
		}
		if a.Len() == 0 {
			return jsonEqEqual
		}
		allEqual := true
		entries := a.MapRange()
		keyValid := a.Type().Key().Kind() == reflect.String
		for entries.Next() {
			other := b.MapIndex(entries.Key())
			if !other.IsValid() {
				if keyValid && utf8.ValidString(entries.Key().String()) {
					return jsonEqDifferent
				}
				allEqual = false
				continue
			}
			res := compareProvenJSON(entries.Value(), other)
			if res == jsonEqEqual {
				continue
			}
			allEqual = false
			if res == jsonEqDifferent {
				return jsonEqDifferent
			}
		}
		if allEqual {
			return jsonEqEqual
		}
		return jsonEqUnknown
	case reflect.Pointer:
		if a.IsNil() != b.IsNil() {
			return jsonEqDifferent
		}
		if a.IsNil() {
			return jsonEqEqual
		}
		return compareProvenJSON(a.Elem(), b.Elem())
	case reflect.Interface:
		if a.IsNil() != b.IsNil() {
			return jsonEqDifferent
		}
		if a.IsNil() {
			return jsonEqEqual
		}
		if a.Elem().Type() != b.Elem().Type() {
			return jsonEqUnknown
		}
		return compareProvenJSON(a.Elem(), b.Elem())
	default:
		return jsonEqUnknown
	}
}

// Omission is a field property, not permission to encode the zero value as a
// standalone uniform. Keep that context when proving tri-state cutoff fields.
var alphaCutoffOmissionPlans sync.Map // reflect.Type -> []bool; lazy per carrying type

func sceneRecordHasJSONMarshaler(typ reflect.Type) bool {
	marshaler := reflect.TypeFor[json.Marshaler]()
	return typ.Implements(marshaler) || reflect.PointerTo(typ).Implements(marshaler)
}

func alphaCutoffFieldOmitsZero(typ reflect.Type, index int) bool {
	if cached, ok := alphaCutoffOmissionPlans.Load(typ); ok {
		return cached.([]bool)[index]
	}
	fields := make([]bool, typ.NumField())
	if sceneRecordHasJSONMarshaler(typ) {
		cached, _ := alphaCutoffOmissionPlans.LoadOrStore(typ, fields)
		return cached.([]bool)[index]
	}
	for i := range fields {
		field := typ.Field(i)
		if field.Type != reflect.TypeFor[AlphaCutoff]() {
			continue
		}
		_, options, _ := strings.Cut(field.Tag.Get("json"), ",")
		for options != "" {
			var option string
			option, options, _ = strings.Cut(options, ",")
			if option == "omitzero" {
				fields[i] = true
				break
			}
		}
	}
	cached, _ := alphaCutoffOmissionPlans.LoadOrStore(typ, fields)
	return cached.([]bool)[index]
}

func alphaCutoffProofValue(value reflect.Value) AlphaCutoff {
	// Private nested fields can be read by kind without Interface. This preserves
	// the structural walk's proof for identical records without unsafe access.
	if !value.CanInterface() {
		return AlphaCutoff{state: alphaCutoffState(value.FieldByName("state").Uint()), value: value.FieldByName("value").Float()}
	}
	if value.CanAddr() {
		return *value.Addr().Interface().(*AlphaCutoff)
	}
	return value.Interface().(AlphaCutoff)
}

// A carrying omitzero field drops the omitted state, even if internal unused
// numeric bits differ. Disabled values encode null; authored numbers must be
// finite/non-negative and retain the sign of zero in their encoding.
func provenAlphaCutoffFieldEqual(a, b AlphaCutoff) bool {
	if a.state != b.state {
		return false
	}
	switch a.state {
	case alphaCutoffOmitted, alphaCutoffDisabled:
		return true
	case alphaCutoffNumeric:
		return validAlphaCutoff(a.value) && validAlphaCutoff(b.value) && provenFloatEqual(a.value, b.value)
	default:
		return false
	}
}

// provenNumericSliceEqual compares the dense numeric slices a lowered scene
// carries in bulk: point positions, instance transforms, and packed quantized
// bytes. One typed loop replaces one reflect call per element, which matters
// when a single points layer holds a hundred thousand floats.
//
// The second result says whether this function decided. It declines for any
// other element type, and for a slice it cannot read as a plain Go value, and
// the caller then walks the elements.
func provenNumericSliceEqual(a, b reflect.Value) (equal, decided bool) {
	// Check the element kind before reading the slice as a Go value. Reading it
	// boxes the slice header into an interface, which allocates, and most slice
	// fields on a lowered record hold structs this function would decline anyway.
	switch a.Type().Elem().Kind() {
	case reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Int, reflect.Int32, reflect.Int64, reflect.Float32, reflect.Float64:
	default:
		return false, false
	}
	if !a.CanInterface() || !b.CanInterface() {
		return false, false
	}
	switch left := a.Interface().(type) {
	case []byte:
		return bytes.Equal(left, b.Interface().([]byte)), true
	case []uint32:
		return slices.Equal(left, b.Interface().([]uint32)), true
	case []uint16:
		return slices.Equal(left, b.Interface().([]uint16)), true
	case []int:
		return slices.Equal(left, b.Interface().([]int)), true
	case []int32:
		return slices.Equal(left, b.Interface().([]int32)), true
	case []int64:
		return slices.Equal(left, b.Interface().([]int64)), true
	case []float64:
		right := b.Interface().([]float64)
		for index, value := range left {
			if !provenFloatEqual(value, right[index]) {
				return false, true
			}
		}
		return true, true
	case []float32:
		right := b.Interface().([]float32)
		for index, value := range left {
			if !provenFloatEqual(float64(value), float64(right[index])) {
				return false, true
			}
		}
		return true, true
	default:
		return false, false
	}
}

// provenFloatEqual reports bit equality for two finite floats. See
// provenJSONEqual for why a NaN, an infinity, and a signed zero each need care.
func provenFloatEqual(left, right float64) bool {
	if math.IsNaN(left) || math.IsNaN(right) || math.IsInf(left, 0) || math.IsInf(right, 0) {
		return false
	}
	return math.Float64bits(left) == math.Float64bits(right)
}

// SetGroupsCommand replaces retained transform boundaries, including clearing
// them. Descendant geometry and its local transforms remain unchanged.
func SetGroupsCommand(groups []GroupIR) Command {
	copyGroups := append([]GroupIR(nil), groups...)
	for i := range copyGroups {
		copyGroups[i].ParentMatrix = append([]float64(nil), groups[i].ParentMatrix...)
	}
	return Command{Kind: CommandSetGroups, Data: map[string]any{"groups": copyGroups}}
}
