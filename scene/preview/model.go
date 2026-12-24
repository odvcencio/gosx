package preview

import (
	"errors"
	"fmt"
	"math"
	"os"
	"path"
	"reflect"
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

// expandModels returns ir with the contents of its models added, and a
// diagnostic for each model that it could not load or not draw in full.
func expandModels(ir scene.SceneIR, files *textureResolver) (scene.SceneIR, []engine.RenderDiagnostic) {
	if len(ir.Models) == 0 && len(ir.InstancedGLBMeshes) == 0 {
		return ir, nil
	}
	loader := &modelLoader{files: files, cache: map[string]modelFile{}}
	// The caller keeps its records.
	ir.Objects, ir.InstancedMeshes = ir.Objects[:len(ir.Objects):len(ir.Objects)], ir.InstancedMeshes[:len(ir.InstancedMeshes):len(ir.InstancedMeshes)]
	ir.Lights = ir.Lights[:len(ir.Lights):len(ir.Lights)]
	var diagnostics []engine.RenderDiagnostic
	load := func(record, id, source string, morphs map[string]float64) *gltfAsset {
		asset, err := loader.load(source, morphs)
		if err != nil {
			diagnostics = append(diagnostics, unsupported(record, id, fmt.Sprintf("native preview could not load the model %q: %v", source, err)))
			return nil
		}
		if diagnostic, ok := partialModel(id, source, asset); ok {
			diagnostics = append(diagnostics, diagnostic)
		}
		return asset
	}
	for i, model := range ir.Models {
		if asset := load("model", model.ID, model.Src, model.MorphWeights); asset != nil {
			appendModel(&ir, model, i, asset)
		}
	}
	for i := range ir.InstancedGLBMeshes {
		batch := &ir.InstancedGLBMeshes[i]
		if asset := load("instanced-model", batch.ID, batch.Src, nil); asset != nil {
			appendModelBatch(&ir, batch, asset)
		}
	}
	return ir, diagnostics
}

func (l *modelLoader) load(source string, morphs map[string]float64) (*gltfAsset, error) {
	if extension := strings.ToLower(path.Ext(stripTextureQuery(source))); extension != ".glb" && extension != ".gltf" {
		return nil, errors.New("only .glb and .gltf files can be loaded")
	}
	data, err := l.read(source)
	if err != nil {
		return nil, err
	}
	base := path.Dir(stripTextureQuery(source))
	return readGLTF(data, source, func(uri string) ([]byte, error) { return l.read(relativeSource(base, uri)) }, morphs)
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

func appendModel(ir *scene.SceneIR, model scene.ModelIR, index int, asset *gltfAsset) {
	placement := modelMatrix(model, asset)
	prefix := model.ID
	if prefix == "" {
		prefix = "scene-model-" + strconv.Itoa(index)
	}
	// A part takes the shadow, material and other settings of the model. The
	// matrix already holds the placement.
	template := model.ObjectIR
	template.Kind, template.VerticesURL = "gltf-mesh", ""
	template.X, template.Y, template.Z = 0, 0, 0
	template.RotationX, template.RotationY, template.RotationZ = 0, 0, 0
	template.ScaleX, template.ScaleY, template.ScaleZ = 0, 0, 0
	for _, part := range asset.parts {
		object := template
		object.ID, object.Vertices = prefix+"/"+part.name, part.vertices
		fillUnset(&object, &part.material)
		if !part.instanced {
			object.ParentMatrix = composeParentMatrix(placement, part.matrices)
			ir.Objects = append(ir.Objects, object)
			continue
		}
		mesh := scene.InstancedMeshIR{Count: len(part.matrices) / 16}
		fillUnset(&mesh, &object)
		for m := 0; m+15 < len(part.matrices); m += 16 {
			mesh.Transforms = append(mesh.Transforms, composeParentMatrix(placement, part.matrices[m:m+16])...)
		}
		ir.InstancedMeshes = append(ir.InstancedMeshes, mesh)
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

// appendModelBatch adds one instanced mesh per part of the file.
func appendModelBatch(ir *scene.SceneIR, batch *scene.InstancedGLBMeshIR, asset *gltfAsset) {
	for _, part := range asset.parts {
		mesh := scene.InstancedMeshIR{ID: batch.ID + "/" + part.name, Kind: "gltf-mesh", Vertices: part.vertices, ReceiveShadow: true}
		fillUnset(&mesh, batch)
		fillUnset(&mesh, &part.material)
		tinted := false
		for _, instance := range batch.Instances {
			sx, sy, sz := resolvedScaleComponents(instance.ScaleX, instance.ScaleY, instance.ScaleZ)
			placement := composeParentMatrix(instance.ParentMatrix, trsMatrix(instance.X, instance.Y, instance.Z,
				instance.RotationX, instance.RotationY, instance.RotationZ, sx, sy, sz))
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
		ir.InstancedMeshes = append(ir.InstancedMeshes, mesh)
	}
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
