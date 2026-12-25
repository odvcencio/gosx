package preview

import (
	"errors"
	"fmt"
	"math"
	"os"
	"path"
	"reflect"
	"slices"
	"sort"
	"strconv"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

// This file turns each Model and InstancedGLBMesh into the mesh and light records of its file, as the
// browser runtime does when a file has loaded. The rest of the package then
// treats them like authored records.

// modelLoader reads each file once per frame.
type modelLoader struct {
	files *textureResolver
	cache map[string]modelFile
}

type modelFile struct {
	data []byte
	err  error
}

// expandModels returns ir with the contents of its models added, as they stand
// when the scene is time seconds old, and a diagnostic for each model that it
// could not load or not draw in full.
func expandModels(ir scene.SceneIR, files *textureResolver, time float64) (scene.SceneIR, []engine.RenderDiagnostic) {
	if len(ir.Models) == 0 && len(ir.InstancedGLBMeshes) == 0 {
		return ir, nil
	}
	loader := &modelLoader{files: files, cache: map[string]modelFile{}}
	// The caller keeps its records.
	ir.Objects, ir.InstancedMeshes = ir.Objects[:len(ir.Objects):len(ir.Objects)], ir.InstancedMeshes[:len(ir.InstancedMeshes):len(ir.InstancedMeshes)]
	ir.Lights, ir.Points = ir.Lights[:len(ir.Lights):len(ir.Lights)], ir.Points[:len(ir.Points):len(ir.Points)]
	var diagnostics []engine.RenderDiagnostic
	// The poses of one batch load the same file, which needs one report.
	reported := map[[2]string]bool{}
	report := func(diagnostic engine.RenderDiagnostic) {
		if key := [2]string{diagnostic.Target, diagnostic.Message}; !reported[key] {
			reported[key] = true
			diagnostics = append(diagnostics, diagnostic)
		}
	}
	load := func(record, id, source string, pose modelPose) *gltfAsset {
		asset, err := loader.load(source, pose)
		if err != nil {
			report(unsupported(record, id, fmt.Sprintf("native preview could not load the model %q: %v", source, err)))
			return nil
		}
		if diagnostic, ok := partialModel(id, source, asset); ok {
			report(diagnostic)
		}
		if asset.missingClip != "" {
			report(engine.RenderDiagnostic{Severity: "warning", Code: "scene.preview.model_clip_missing", Backend: "headless", Target: id,
				Message: fmt.Sprintf("%s has no animation clip %q, so the model stands in the pose of its file", source, asset.missingClip)})
		}
		return asset
	}
	for i, model := range ir.Models {
		clip := clipOf(&model, time)
		pose := modelPose{morphs: model.MorphWeights, clip: clip, jointScales: model.JointScales}
		asset := load("model", model.ID, model.Src, pose)
		if asset == nil {
			continue
		}
		if (clip.name != "" || len(model.JointScales) > 0) && fitsBounds(model.Fit) {
			// Fit measures the file at rest, so a clip or a joint scale does not
			// change the size.
			if rest, err := loader.load(model.Src, modelPose{morphs: model.MorphWeights}); err == nil {
				asset.lo, asset.hi = rest.lo, rest.hi
			}
		}
		appendModel(&ir, model, i, asset)
		for _, attachment := range model.Attachments {
			if attachment.Hidden {
				continue
			}
			joint := asset.joint(attachment.Joint)
			if joint == nil {
				report(engine.RenderDiagnostic{Severity: "warning", Code: "scene.preview.model_joint_missing", Backend: "headless", Target: model.ID,
					Message: fmt.Sprintf("no skin of %s has the joint %q, so the attachment %q is not drawn", model.Src, attachment.Joint, attachment.Name)})
				continue
			}
			if gear := load("model", modelPrefix(model, i)+"/"+attachment.Name, attachment.Src, modelPose{}); gear != nil {
				appendAttachment(&ir, model, i, asset, attachment, joint, gear)
			}
		}
	}
	for i := range ir.InstancedGLBMeshes {
		batch := &ir.InstancedGLBMeshes[i]
		for p, group := range posesOf(batch.Instances) {
			if asset := load("instanced-model", batch.ID, batch.Src, modelPose{clip: group.clip}); asset != nil {
				appendBatchStrokes(&ir, batch, p, group.instances, asset)
				appendModelBatch(&ir, batch, p, group.instances, asset)
			}
		}
	}
	return ir, diagnostics
}

func (l *modelLoader) load(source string, pose modelPose) (*gltfAsset, error) {
	if extension := strings.ToLower(path.Ext(stripTextureQuery(source))); extension != ".glb" && extension != ".gltf" {
		return nil, errors.New("only .glb and .gltf files can be loaded")
	}
	data, err := l.read(source)
	if err != nil {
		return nil, err
	}
	base := path.Dir(stripTextureQuery(source))
	return readGLTF(data, source, func(uri string) ([]byte, error) { return l.read(relativeSource(base, uri)) }, pose)
}

func (l *modelLoader) read(source string) ([]byte, error) {
	if file, ok := l.cache[source]; ok {
		return file.data, file.err
	}
	var file modelFile
	if name, err := l.files.file(source); err != nil {
		file.err = err
	} else {
		file.data, file.err = os.ReadFile(name)
	}
	l.cache[source] = file
	return file.data, file.err
}

// partialModel names what the file holds and the native renderer leaves out.
func partialModel(id, source string, asset *gltfAsset) (engine.RenderDiagnostic, bool) {
	if len(asset.skipped) == 0 {
		return engine.RenderDiagnostic{}, false
	}
	names := make([]string, 0, len(asset.skipped))
	//gosx:allow map-range names are sorted on the next lines
	for name := range asset.skipped {
		names = append(names, name)
	}
	sort.Strings(names)
	return engine.RenderDiagnostic{Severity: "warning", Code: "scene.preview.model_partial", Backend: "headless", Target: id,
		Message: "the native renderer does not draw these parts of " + source + ": " + strings.Join(names, ", ")}, true
}

func modelPrefix(model scene.ModelIR, index int) string {
	if model.ID == "" {
		return "scene-model-" + strconv.Itoa(index)
	}
	return model.ID
}

// modelTemplate returns the shadow, material and other settings that a part takes
// from its model. The matrix of a part holds the placement already.
func modelTemplate(model scene.ModelIR) scene.ObjectIR {
	template := model.ObjectIR
	template.Kind, template.VerticesURL = "gltf-mesh", ""
	template.X, template.Y, template.Z = 0, 0, 0
	template.RotationX, template.RotationY, template.RotationZ = 0, 0, 0
	template.ScaleX, template.ScaleY, template.ScaleZ = 0, 0, 0
	// The browser moves the lines of a file by the settings in the file only.
	template.SpinX, template.SpinY, template.SpinZ = 0, 0, 0
	template.ShiftX, template.ShiftY, template.ShiftZ = 0, 0, 0
	return template
}

func appendModel(ir *scene.SceneIR, model scene.ModelIR, index int, asset *gltfAsset) {
	placement, prefix, template := modelMatrix(model, asset), modelPrefix(model, index), modelTemplate(model)
	for _, part := range asset.parts {
		appendPart(ir, template, prefix, placement, part)
	}
	for _, light := range asset.lights {
		position := transformPoint(placement, [3]float64{light.X, light.Y, light.Z})
		direction := transformDirection(placement, [3]float64{light.DirectionX, light.DirectionY, light.DirectionZ})
		if light.Kind == "point" {
			direction = [3]float64{}
		}
		direction = unit(direction)
		light.ID, light.ParentNode = prefix+"/"+light.ID, model.ParentNode
		light.X, light.Y, light.Z = position[0], position[1], position[2]
		light.DirectionX, light.DirectionY, light.DirectionZ = direction[0], direction[1], direction[2]
		ir.Lights = append(ir.Lights, light)
	}
}

// appendPart adds one part of a file with the settings of template.
func appendPart(ir *scene.SceneIR, template scene.ObjectIR, prefix string, placement []float64, part gltfPart) {
	if part.vertices == nil {
		appendStrokes(ir, template, prefix, placement, part)
		return
	}
	object := template
	object.ID, object.Vertices = prefix+"/"+part.name, part.vertices
	fillUnset(&object, fileMaterial(&template, part.material))
	if !part.instanced {
		object.ParentMatrix = composeParentMatrix(placement, part.matrices)
		ir.Objects = append(ir.Objects, object)
		return
	}
	mesh := scene.InstancedMeshIR{Count: len(part.matrices) / 16}
	fillUnset(&mesh, &object)
	for m := 0; m+15 < len(part.matrices); m += 16 {
		mesh.Transforms = append(mesh.Transforms, composeParentMatrix(placement, part.matrices[m:m+16])...)
	}
	ir.InstancedMeshes = append(ir.InstancedMeshes, mesh)
}

// appendAttachment adds the meshes of gear, which ride the joint of a model. They
// cast no shadow, as in the browser. The browser joins gear without a material of
// its own to a body that keeps its morph targets, so there the gear takes the
// material and the shadow of the body.
func appendAttachment(ir *scene.SceneIR, model scene.ModelIR, index int, asset *gltfAsset, attachment scene.AttachmentIR, joint []float64, gear *gltfAsset) {
	template := modelTemplate(model)
	if attachment.Material != nil {
		template = *attachment.Material
		template.Kind, template.ParentNode, template.ReceiveShadow = "gltf-mesh", model.ParentNode, model.ReceiveShadow
	} else if body := slices.IndexFunc(asset.parts, func(part gltfPart) bool { return part.body }); body >= 0 {
		fillUnset(&template, fileMaterial(&template, asset.parts[body].material))
		gear = &gltfAsset{parts: slices.Clone(gear.parts)}
		for i := range gear.parts {
			gear.parts[i].material = scene.ObjectIR{}
		}
	} else {
		template.CastShadow = false
	}
	placement := composeParentMatrix(modelMatrix(model, asset), joint)
	for _, part := range gear.parts {
		if part.skinned || part.vertices == nil || attachment.Mesh != "" && !strings.HasPrefix(part.name, attachment.Mesh+"-prim-") {
			continue
		}
		appendPart(ir, template, modelPrefix(model, index)+"/"+attachment.Name, placement, part)
	}
}

// posedInstances holds the instances of a batch that share one pose.
type posedInstances struct {
	clip      modelClip
	instances []scene.MeshInstanceIR
}

// posesOf groups instances by clip and clip time, in the order they come. The
// scene sets the time of each instance, so its own clock does not count. A batch
// without instances gives one empty group, so that its file is still checked.
func posesOf(instances []scene.MeshInstanceIR) []posedInstances {
	if len(instances) == 0 {
		return []posedInstances{{}}
	}
	var groups []posedInstances
	index := map[modelClip]int{}
	for _, instance := range instances {
		clip := modelClip{}
		if instance.Animation != "" {
			clip = modelClip{name: instance.Animation, time: max(0, instance.AnimationTime), loop: instance.AnimationLoop}
		}
		at, ok := index[clip]
		if !ok {
			at = len(groups)
			index[clip], groups = at, append(groups, posedInstances{clip: clip})
		}
		groups[at].instances = append(groups[at].instances, instance)
	}
	return groups
}

func posePrefix(batch *scene.InstancedGLBMeshIR, pose int) string {
	if pose == 0 {
		return batch.ID
	}
	return batch.ID + "/pose-" + strconv.Itoa(pose)
}

// appendModelBatch adds one instanced mesh per part of the file for the
// instances that share a pose.
func appendModelBatch(ir *scene.SceneIR, batch *scene.InstancedGLBMeshIR, pose int, instances []scene.MeshInstanceIR, asset *gltfAsset) {
	prefix := posePrefix(batch, pose)
	for _, part := range asset.parts {
		mesh := scene.InstancedMeshIR{ID: prefix + "/" + part.name, Kind: "gltf-mesh", Vertices: part.vertices}
		fillUnset(&mesh, batch)
		fillUnset(&mesh, fileMaterial(batch, part.material))
		tinted := false
		for _, instance := range instances {
			placement := instancePlacement(&instance)
			tint := "#ffffff"
			if instance.Tint > 0 && instance.Tint <= len(batch.Palette) {
				tint, tinted = batch.Palette[instance.Tint-1], true
			}
			for m := 0; m+15 < len(part.matrices); m += 16 {
				mesh.Transforms = append(mesh.Transforms, composeParentMatrix(placement, part.matrices[m:m+16])...)
				mesh.Colors = append(mesh.Colors, tint)
			}
		}
		if !tinted {
			mesh.Colors = nil
		}
		mesh.Count = len(mesh.Transforms) / 16
		if mesh.Count > 1 && seeThrough(materialFromInstance(mesh)) {
			ir.InstancedMeshes = append(ir.InstancedMeshes, separateInstances(mesh)...)
			continue
		}
		ir.InstancedMeshes = append(ir.InstancedMeshes, mesh)
	}
}

// seeThrough reports whether a material may blend with what is behind it.
func seeThrough(m engine.RenderMaterial) bool {
	pass, blend := strings.ToLower(m.RenderPass), strings.ToLower(m.BlendMode)
	return pass != "opaque" && (pass != "" || blend != "" && blend != "opaque" || m.Opacity < 1 || m.Transmission > 0)
}

// separateInstances gives every instance a mesh of its own. The renderer sorts
// see-through meshes by distance, but keeps the order of the instances in one. The
// browser runtime draws each model of a batch by itself, so it sorts them all.
func separateInstances(mesh scene.InstancedMeshIR) []scene.InstancedMeshIR {
	out := make([]scene.InstancedMeshIR, mesh.Count)
	for i := range out {
		out[i] = mesh
		out[i].Count, out[i].Transforms = 1, mesh.Transforms[i*16:i*16+16]
		if i > 0 {
			out[i].ID = mesh.ID + "#" + strconv.Itoa(i)
		}
		if mesh.Colors != nil {
			out[i].Colors = mesh.Colors[i : i+1]
		}
	}
	return out
}

func instancePlacement(instance *scene.MeshInstanceIR) []float64 {
	sx, sy, sz := resolvedScaleComponents(instance.ScaleX, instance.ScaleY, instance.ScaleZ)
	return composeParentMatrix(instance.ParentMatrix, trsMatrix(instance.X, instance.Y, instance.Z,
		instance.RotationX, instance.RotationY, instance.RotationZ, sx, sy, sz))
}

// fillUnset copies each field of source into the field of the same name and type
// in target that still has its zero value. Both are pointers to structs.
func fillUnset(target, source any) {
	to, from := reflect.ValueOf(target).Elem(), reflect.ValueOf(source).Elem()
	for i := range to.NumField() {
		field := to.Type().Field(i)
		if value := from.FieldByName(field.Name); value.IsValid() && value.Type() == field.Type && to.Field(i).IsZero() {
			to.Field(i).Set(value)
		}
	}
}

// fileMaterial returns what the material of a file keeps under the settings of
// model, which points to the record of a model or a batch.
//
// The alpha mode of the file sets a render pass and a blend mode. A pass, a blend
// mode, or an opacity on an opaque file chooses them again, as on a mesh, but a
// cut-out file stays cut out. Glass, ghost and glow are see-through by themselves,
// so what they leave open comes from the kind. Only light that the file gives off
// itself stays under them, and the cutoff goes, because it would cut the faint
// surface away.
func fileMaterial(model any, file scene.ObjectIR) *scene.ObjectIR {
	var own scene.ObjectIR
	fillUnset(&own, model)
	switch strings.ToLower(strings.TrimSpace(own.MaterialKind)) {
	case "ghost", "glass", "glow":
		file.Opacity, file.RenderPass, file.BlendMode, file.AlphaCutoff = nil, "", "", scene.AlphaCutoff{}
		file.Transmission, file.TransmissionMap = 0, ""
		if light := file.EmissiveColor; light == nil || max(light[0], light[1], light[2]) <= 0 {
			file.Emissive, file.EmissiveColor, file.EmissiveMap = nil, nil, ""
		}
		return &file
	}
	cutoff := own.AlphaCutoff
	if cutoff.IsZero() {
		cutoff = file.AlphaCutoff
	}
	if value, ok := cutoff.Value(); ok && value > 0 {
		return &file
	}
	fades := own.Opacity != nil && !(*own.Opacity >= 1)
	if own.RenderPass != "" || own.BlendMode != "" || fades && file.RenderPass == "opaque" {
		file.RenderPass, file.BlendMode = "", ""
	}
	return &file
}

// modelMatrix places a model, after Fit scales the file to the size in Bounds.
func modelMatrix(model scene.ModelIR, asset *gltfAsset) []float64 {
	sx, sy, sz := resolvedScaleComponents(model.ScaleX, model.ScaleY, model.ScaleZ)
	matrix := trsMatrix(model.X, model.Y, model.Z, model.RotationX, model.RotationY, model.RotationZ, sx, sy, sz)
	size := 0.0
	for axis := range 3 {
		size = math.Max(size, asset.hi[axis]-asset.lo[axis])
	}
	if fitsBounds(model.Fit) && model.Bounds > 0 && size > 0 {
		scale := model.Bounds / size
		offset := fitOffset(model.FitAlign, asset.lo, asset.hi)
		matrix = composeParentMatrix(matrix, []float64{
			scale, 0, 0, 0, 0, scale, 0, 0, 0, 0, scale, 0,
			float64(offset[0] * scale), float64(offset[1] * scale), float64(offset[2] * scale), 1,
		})
	}
	return composeParentMatrix(model.ParentMatrix, matrix)
}

func fitsBounds(fit string) bool {
	switch strings.ToLower(strings.TrimSpace(fit)) {
	case "bounds", "bound", "contain", "fit", "max-dimension":
		return true
	}
	return false
}

// fitOffset returns how far the file moves, in its own units, before it scales.
func fitOffset(align string, lo, hi [3]float64) [3]float64 {
	x, y, z := -(lo[0]+hi[0])/2, -(lo[1]+hi[1])/2, -(lo[2]+hi[2])/2
	switch strings.ToLower(strings.TrimSpace(align)) {
	case "none":
		return [3]float64{}
	case "bottom", "center-bottom":
		y = -lo[1]
	case "center-min-y", "center-min", "water-center-min-y":
		y -= lo[1]
	}
	return [3]float64{x, y, z}
}

// file returns the path of a file that a model names.
func (r *textureResolver) file(source string) (string, error) {
	if strings.Contains(source, "://") && !strings.HasPrefix(strings.ToLower(source), "file://") {
		return "", errors.New("a preview reads local files only")
	}
	name := r.resolve(source)
	// The model has its own diagnostic, so the texture one stays quiet.
	missing := r.misses[strings.TrimSpace(source)] != ""
	delete(r.misses, strings.TrimSpace(source))
	if missing || strings.HasPrefix(name, "gosx-html://") {
		return "", errors.New("no asset root holds the file")
	}
	if len(r.roots) == 0 {
		return stripTextureQuery(name), nil
	}
	return name, nil
}
