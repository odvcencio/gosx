package schema

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strings"

	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/capability"
)

type Severity string

const (
	Info  Severity = "info"
	Warn  Severity = "warn"
	Error Severity = "error"
	Fatal Severity = "fatal"
)

type Diagnostic struct {
	Severity Severity       `json:"severity"`
	Code     string         `json:"code"`
	Message  string         `json:"message"`
	Path     string         `json:"path,omitempty"`
	ID       string         `json:"id,omitempty"`
	Data     map[string]any `json:"data,omitempty"`
}

type Options struct {
	Strict           bool
	MaxTexturePixels int
}

type Report struct {
	Schema      string       `json:"schema"`
	Strict      bool         `json:"strict,omitempty"`
	Valid       bool         `json:"valid"`
	Diagnostics []Diagnostic `json:"diagnostics,omitempty"`
}

type Document struct {
	Groups               []scene.GroupIR            `json:"groups,omitempty"`
	Schema               string                     `json:"schema,omitempty"`
	Objects              []scene.ObjectIR           `json:"objects,omitempty"`
	Models               []scene.ModelIR            `json:"models,omitempty"`
	Points               []scene.PointsIR           `json:"points,omitempty"`
	InstancedMeshes      []scene.InstancedMeshIR    `json:"instancedMeshes,omitempty"`
	InstancedGLBMeshes   []scene.InstancedGLBMeshIR `json:"instancedGLBMeshes,omitempty"`
	ComputeParticles     []scene.ComputeParticlesIR `json:"computeParticles,omitempty"`
	WaterSystems         []scene.WaterSystemIR      `json:"waterSystems,omitempty"`
	Animations           []scene.AnimationClipIR    `json:"animations,omitempty"`
	Labels               []scene.LabelIR            `json:"labels,omitempty"`
	Sprites              []scene.SpriteIR           `json:"sprites,omitempty"`
	HTML                 []scene.HTMLIR             `json:"html,omitempty"`
	Lights               []scene.LightIR            `json:"lights,omitempty"`
	Environment          scene.EnvironmentIR        `json:"environment,omitzero"`
	PostEffects          []json.RawMessage          `json:"postEffects,omitempty"`
	ComputeGraphs        []scene.ComputeGraphIR     `json:"computeGraphs,omitempty"`
	Deformables          []scene.DeformableIR       `json:"deformables,omitempty"`
	PostFXMaxPixels      int                        `json:"postFXMaxPixels,omitempty"`
	ShadowMaxPixels      int                        `json:"shadowMaxPixels,omitempty"`
	ShadowAtlas          bool                       `json:"shadowAtlas,omitempty"`
	ShadowAtlasSize      int                        `json:"shadowAtlasSize,omitempty"`
	ShadowAtlasMaxPixels int                        `json:"shadowAtlasMaxPixels,omitempty"`
	GPUDriven            json.RawMessage            `json:"gpuDriven,omitempty"`
	BackendCaps          *capability.BackendCaps    `json:"backendCaps,omitempty"`
}

const Schema = "gosx.scene3d.schema.validation.v1"

func ValidateJSON(data []byte, opts Options) Report {
	report := Report{Schema: Schema, Strict: opts.Strict, Valid: true}
	var doc Document
	if err := json.Unmarshal(data, &doc); err != nil {
		report.add(Fatal, "scene.schema.invalid_json", "SceneIR JSON could not be decoded", "", "", map[string]any{"error": err.Error()})
		report.Valid = false
		return report
	}
	validateSpecularRawDocument(&report, data)
	validateParentMatricesRawDocument(&report, data)
	validateDocument(&report, doc, opts)
	report.Valid = !hasError(report.Diagnostics)
	return report
}

func validateParentMatricesRawDocument(report *Report, data []byte) {
	var raw struct {
		Groups             []json.RawMessage `json:"groups"`
		Objects            []json.RawMessage `json:"objects"`
		Models             []json.RawMessage `json:"models"`
		Points             []json.RawMessage `json:"points"`
		InstancedGLBMeshes []struct {
			ID        string            `json:"id"`
			Instances []json.RawMessage `json:"instances"`
		} `json:"instancedGLBMeshes"`
	}
	if json.Unmarshal(data, &raw) != nil {
		return
	}
	validateRecords := func(records []json.RawMessage, family string) {
		for index, record := range records {
			validateParentMatrixRaw(report, record, fmt.Sprintf("%s[%d].parentMatrix", family, index), "")
		}
	}
	validateRecords(raw.Groups, "groups")
	validateRecords(raw.Objects, "objects")
	validateRecords(raw.Models, "models")
	validateRecords(raw.Points, "points")
	for batchIndex, batch := range raw.InstancedGLBMeshes {
		for instanceIndex, instance := range batch.Instances {
			validateParentMatrixRaw(report, instance, fmt.Sprintf("instancedGLBMeshes[%d].instances[%d].parentMatrix", batchIndex, instanceIndex), batch.ID)
		}
	}
}

// validateGPUDriven checks the optional gpuDriven renderer mode. The runtime
// reads two booleans. A value of the wrong type is an error, because the
// author asked for a mode that will not engage as written. An unknown key is
// a warning, and so is a mode on a scene with no instanced mesh, because the
// mode has nothing to act on there.
func validateGPUDriven(report *Report, raw json.RawMessage, instancedMeshes int) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(trimmed, &fields) != nil {
		report.add(Error, "scene.gpu_driven.invalid", "gpuDriven must be an object", "gpuDriven", "", nil)
		return
	}
	keys := make([]string, 0, len(fields))
	for key := range fields {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		switch key {
		case "occlusion", "shadowCulling":
			var value *bool
			if json.Unmarshal(fields[key], &value) != nil || value == nil {
				report.add(Error, "scene.gpu_driven.invalid_flag", "gpuDriven."+key+" must be a boolean", "gpuDriven."+key, "", nil)
			}
		default:
			report.add(Warn, "scene.gpu_driven.unknown_field", "gpuDriven field is not recognized", "gpuDriven."+key, "", map[string]any{"field": key})
		}
	}
	if instancedMeshes == 0 {
		report.add(Warn, "scene.gpu_driven.no_instanced_meshes", "gpuDriven has no effect: the scene declares no instancedMeshes", "gpuDriven", "", nil)
	}
}

func validateParentMatrixRaw(report *Report, record json.RawMessage, path, fallbackID string) {
	var fields map[string]json.RawMessage
	if json.Unmarshal(record, &fields) != nil {
		return
	}
	ownerID := fallbackID
	if rawID, ok := fields["id"]; ok {
		_ = json.Unmarshal(rawID, &ownerID)
	}
	raw, ok := fields["parentMatrix"]
	if !ok {
		return
	}
	var values []json.RawMessage
	if json.Unmarshal(raw, &values) != nil || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		report.add(Error, "scene.transform.invalid_parent_matrix", "parentMatrix must be an array of 16 finite numbers", path, ownerID, nil)
		return
	}
	for index, encoded := range values {
		var value any
		if json.Unmarshal(encoded, &value) != nil {
			continue
		}
		if _, ok := value.(float64); !ok {
			report.add(Error, "scene.transform.invalid_parent_matrix", "parentMatrix values must be numbers", fmt.Sprintf("%s[%d]", path, index), ownerID, nil)
		}
	}
}

func validateInteractiveNode(report *Report, interactive bool, label, id, path string) {
	if interactive && strings.TrimSpace(label) == "" {
		report.add(Error, "scene.interactive.label_required", "Interactive scene node requires a non-empty Label", path+".label", id, nil)
	}
}

func validateDocument(report *Report, doc Document, opts Options) {
	if doc.Schema != "" && doc.Schema != scene.SceneIRSchema {
		severity := Warn
		if opts.Strict {
			severity = Error
		}
		report.add(severity, "scene.schema.version_mismatch", "SceneIR schema does not match the current runtime schema", "schema", "", map[string]any{
			"got":  doc.Schema,
			"want": scene.SceneIRSchema,
		})
	}
	if doc.PostFXMaxPixels < 0 {
		report.add(Error, "scene.postfx.invalid_max_pixels", "postFXMaxPixels must not be negative", "postFXMaxPixels", "", nil)
	}
	if doc.ShadowMaxPixels < 0 {
		report.add(Error, "scene.shadow.invalid_max_pixels", "shadowMaxPixels must not be negative", "shadowMaxPixels", "", nil)
	}
	if doc.ShadowAtlasSize < 0 {
		report.add(Error, "scene.shadow.invalid_atlas_size", "shadowAtlasSize must not be negative", "shadowAtlasSize", "", nil)
	}
	if doc.ShadowAtlasMaxPixels < 0 {
		report.add(Error, "scene.shadow.invalid_atlas_max_pixels", "shadowAtlasMaxPixels must not be negative", "shadowAtlasMaxPixels", "", nil)
	}
	validateGPUDriven(report, doc.GPUDriven, len(doc.InstancedMeshes)+len(doc.InstancedGLBMeshes))

	ids := map[string]string{}
	targetIDs := map[string]struct{}{}
	// animatableIDs collects the IDs a graph AnimationClip channel may target:
	// every renderable object-like record plus points layers. Channel TargetID
	// values are validated against this set; TargetNode stays a non-negative
	// index into the AUTHORED node list, which the IR does not ship, so no
	// range check against flattened record counts exists here.
	animatableIDs := map[string]struct{}{}
	addID := func(id, path string, required bool) {
		id = strings.TrimSpace(id)
		if id == "" {
			if required || opts.Strict {
				report.add(Error, "scene.id.missing", "Scene record requires a stable ID", path, "", nil)
			}
			return
		}
		if prev, ok := ids[id]; ok {
			report.add(Error, "scene.id.duplicate", "Scene record ID is duplicated", path, id, map[string]any{"firstPath": prev})
			return
		}
		ids[id] = path
	}
	addTargetID := func(id string) {
		if id = strings.TrimSpace(id); id != "" {
			targetIDs[id] = struct{}{}
		}
	}
	addOptionalID := func(id, path string) {
		if strings.TrimSpace(id) != "" {
			addID(id, path, false)
		}
	}

	if _, err := scene.GroupWorldMatrices(doc.Groups, 0); err != nil {
		report.add(Error, "scene.group.invalid", err.Error(), "groups", "", nil)
	}
	groupIDs := map[string]bool{}
	for i, group := range doc.Groups {
		path := fmt.Sprintf("groups[%d]", i)
		addID(group.ID, path+".id", true)
		addTargetID(group.ID)
		animatableIDs[group.ID] = struct{}{}
		groupIDs[group.ID] = true
	}
	checkParent := func(parent, id, path string) {
		if parent != "" && !groupIDs[parent] {
			report.add(Error, "scene.group.unknown_parent", "Scene record refers to an unknown retained group", path+".parentNode", id, nil)
		}
	}
	for i, r := range doc.Objects {
		checkParent(r.ParentNode, r.ID, fmt.Sprintf("objects[%d]", i))
	}
	for i, r := range doc.Models {
		checkParent(r.ParentNode, r.ID, fmt.Sprintf("models[%d]", i))
	}
	for i, r := range doc.Points {
		checkParent(r.ParentNode, r.ID, fmt.Sprintf("points[%d]", i))
	}
	for i, r := range doc.InstancedMeshes {
		if r.ParentNode == "" || groupIDs[r.ParentNode] {
			continue
		}
		known := false
		for _, object := range doc.Objects {
			known = known || object.ID == r.ParentNode || strings.HasPrefix(object.ID, r.ParentNode+"/")
		}
		for _, model := range doc.Models {
			known = known || model.ID == r.ParentNode || strings.HasPrefix(model.ID, r.ParentNode+"/")
		}
		if !known {
			severity := Warn
			if opts.Strict {
				severity = Error
			}
			report.add(severity, "scene.instance.unknown_parent", "Instanced batch parent is absent; live rendering uses world space until it appears", fmt.Sprintf("instancedMeshes[%d].parentNode", i), r.ID, nil)
		}
	}
	for i, r := range doc.ComputeParticles {
		checkParent(r.ParentNode, r.ID, fmt.Sprintf("computeParticles[%d]", i))
	}
	for i, r := range doc.Labels {
		checkParent(r.ParentNode, r.ID, fmt.Sprintf("labels[%d]", i))
	}
	for i, r := range doc.Sprites {
		checkParent(r.ParentNode, r.ID, fmt.Sprintf("sprites[%d]", i))
	}
	for i, r := range doc.HTML {
		checkParent(r.ParentNode, r.ID, fmt.Sprintf("html[%d]", i))
	}
	for i, r := range doc.Lights {
		checkParent(r.ParentNode, r.ID, fmt.Sprintf("lights[%d]", i))
	}
	for i, object := range doc.Objects {
		path := fmt.Sprintf("objects[%d]", i)
		addID(object.ID, path+".id", object.Pickable != nil && *object.Pickable)
		addTargetID(object.ID)
		animatableIDs[object.ID] = struct{}{}
		if strings.TrimSpace(object.Kind) == "" {
			report.add(Error, "scene.object.kind_missing", "Object scene record requires kind", path+".kind", object.ID, nil)
		}
		validateGeometryKind(report, object.Kind, object.ID, path)
		validateMaterialKind(report, object.MaterialKind, object.ID, path, opts.Strict)
		validateBlendMode(report, object.BlendMode, object.ID, path)
		validateInteractiveNode(report, object.Interactive, object.Label, object.ID, path)
		validateObject(report, object, path)
	}
	for i, model := range doc.Models {
		path := fmt.Sprintf("models[%d]", i)
		addID(model.ID, path+".id", model.Pickable != nil && *model.Pickable)
		addTargetID(model.ID)
		animatableIDs[model.ID] = struct{}{}
		validateInteractiveNode(report, model.Interactive, model.Label, model.ID, path)
		validateObject(report, model.ObjectIR, path)
		if !modelHasValidAssetSource(model) {
			report.add(Error, "scene.asset.missing", "Model scene record requires src", path+".src", model.ID, nil)
		}
		validateModel(report, model, path)
	}
	for i, points := range doc.Points {
		path := fmt.Sprintf("points[%d]", i)
		addID(points.ID, path+".id", true)
		animatableIDs[points.ID] = struct{}{}
		validatePoints(report, points, path)
	}
	for i, mesh := range doc.InstancedMeshes {
		path := fmt.Sprintf("instancedMeshes[%d]", i)
		addID(mesh.ID, path+".id", true)
		addTargetID(mesh.ID)
		animatableIDs[mesh.ID] = struct{}{}
		validateGeometryKind(report, mesh.Kind, mesh.ID, path)
		validateMaterialKind(report, mesh.MaterialKind, mesh.ID, path, opts.Strict)
		validateBlendMode(report, mesh.BlendMode, mesh.ID, path)
		validateInstancedMesh(report, mesh, path)
	}
	for i, mesh := range doc.InstancedGLBMeshes {
		path := fmt.Sprintf("instancedGLBMeshes[%d]", i)
		addID(mesh.ID, path+".id", true)
		addTargetID(mesh.ID)
		animatableIDs[mesh.ID] = struct{}{}
		if strings.TrimSpace(mesh.Src) == "" {
			report.add(Error, "scene.asset.missing", "Instanced GLB mesh requires src", path+".src", mesh.ID, nil)
		}
		if len(mesh.Instances) == 0 {
			report.add(Warn, "scene.instances.empty", "Instanced GLB mesh has no instances", path+".instances", mesh.ID, nil)
		}
		for j, color := range mesh.Palette {
			if strings.TrimSpace(color) == "" {
				report.add(Error, "scene.instance.empty_tint", "Instance palette colors must not be empty", fmt.Sprintf("%s.palette[%d]", path, j), mesh.ID, nil)
			}
		}
		for j, instance := range mesh.Instances {
			instancePath := fmt.Sprintf("%s.instances[%d]", path, j)
			if instance.Tint < 0 || instance.Tint > len(mesh.Palette) {
				report.add(Error, "scene.instance.tint_range", "Instance tint must be zero or a 1-based palette index", instancePath+".tint", mesh.ID, nil)
			}
			addOptionalID(instance.ID, instancePath+".id")
			validateMeshInstance(report, instance, instancePath, mesh.ID)
		}
		validateMaterialScalars(report, mesh.ID, path, mesh.Roughness, mesh.Metalness)
		validateIOR(report, mesh.ID, path+".ior", mesh.IOR)
		validateAlphaCutoff(report, mesh.ID, path+".alphaCutoff", mesh.AlphaCutoff)
		validateSpecular(report, mesh.ID, path, mesh.SpecularIntensity, mesh.SpecularColor)
	}
	for i, particles := range doc.ComputeParticles {
		path := fmt.Sprintf("computeParticles[%d]", i)
		addID(particles.ID, path+".id", true)
		animatableIDs[particles.ID] = struct{}{}
		validateComputeParticles(report, particles, path)
	}
	for i, water := range doc.WaterSystems {
		path := fmt.Sprintf("waterSystems[%d]", i)
		addID(water.ID, path+".id", true)
		animatableIDs[water.ID] = struct{}{}
		validateWaterSystem(report, water, path)
	}
	for i, label := range doc.Labels {
		path := fmt.Sprintf("labels[%d]", i)
		addID(label.ID, path+".id", true)
		validateLabel(report, label, path)
	}
	for i, sprite := range doc.Sprites {
		path := fmt.Sprintf("sprites[%d]", i)
		addID(sprite.ID, path+".id", true)
		if strings.TrimSpace(sprite.Src) == "" {
			report.add(Warn, "scene.asset.missing", "Sprite has no src", path+".src", sprite.ID, nil)
		}
		validateSprite(report, sprite, path)
	}
	for i, html := range doc.HTML {
		path := fmt.Sprintf("html[%d]", i)
		validateHTML(report, html, path, opts, targetIDs)
		addID(html.ID, path+".id", true)
	}
	for i, light := range doc.Lights {
		path := fmt.Sprintf("lights[%d]", i)
		addID(light.ID, path+".id", true)
		validateLight(report, light, path)
	}
	for i, animation := range doc.Animations {
		path := fmt.Sprintf("animations[%d]", i)
		addID(animation.Name, path+".name", true)
		validateAnimation(report, animation, path, animatableIDs)
	}
	validateEnvironment(report, doc.Environment)
	validateComputeGraphs(report, doc.ComputeGraphs, addID)
	validateDeformables(report, doc.Deformables, addID, targetIDs, opts)
	for i, raw := range doc.PostEffects {
		validatePostEffect(report, raw, fmt.Sprintf("postEffects[%d]", i))
	}
}

// validateAreaLights warns about area lights that the browser draws differently
// from what was asked.
func validateAreaLights(report *Report, lights []scene.AreaLight) {
	for i, light := range lights {
		switch strings.ToLower(strings.TrimSpace(string(light.Shape))) {
		case "", "rect", "disk", "disc", "tube", "line", "capsule":
		default:
			report.add(Warn, "scene.area_light.unknown_shape", fmt.Sprintf("area light shape %q is unknown and draws as a rectangle; use rect, disk or tube", light.Shape), fmt.Sprintf("environment.areaLights[%d].shape", i), light.ID, nil)
		}
	}
	if len(lights) > scene.MaxAreaLights {
		report.add(Warn, "scene.area_light.limit", fmt.Sprintf("%d area lights declared; the first %d are drawn", len(lights), scene.MaxAreaLights), "environment.areaLights", "", nil)
	}
}

func validateTerrain(report *Report, terrain *scene.TerrainIR) {
	if terrain == nil {
		return
	}
	validateNonNegativeFloat(report, terrain.ID, "environment.terrain.tileLoadRadius", terrain.TileLoadRadius)
	validateNonNegativeFloat(report, terrain.ID, "environment.terrain.tileUnloadRadius", terrain.TileUnloadRadius)
	if terrain.TileUnloadRadius > 0 && terrain.TileUnloadRadius < terrain.TileLoadRadius {
		report.add(Error, "scene.environment.invalid_terrain", "terrain.tileUnloadRadius must not be less than tileLoadRadius", "environment.terrain.tileUnloadRadius", terrain.ID, map[string]any{
			"tileLoadRadius":   terrain.TileLoadRadius,
			"tileUnloadRadius": terrain.TileUnloadRadius,
		})
	}
	seen := make(map[string]struct{}, len(terrain.Tiles))
	for i, tile := range terrain.Tiles {
		path := fmt.Sprintf("environment.terrain.tiles[%d]", i)
		id := strings.TrimSpace(tile.ID)
		if id == "" {
			id = fmt.Sprintf("tile-%d", i)
		}
		if _, dup := seen[id]; dup {
			report.add(Error, "scene.environment.invalid_terrain", fmt.Sprintf("duplicate terrain tile id %q", id), path+".id", id, nil)
		}
		seen[id] = struct{}{}
		if tile.Columns < 2 || tile.Rows < 2 {
			report.add(Error, "scene.environment.invalid_terrain", "terrain tile columns and rows must be at least 2", path, tile.ID, nil)
		}
		if tile.Levels < 1 {
			report.add(Error, "scene.environment.invalid_terrain", "terrain tile levels must be at least 1", path+".levels", tile.ID, nil)
		}
		validateFiniteFloat(report, tile.ID, path+".minX", tile.MinX)
		validateFiniteFloat(report, tile.ID, path+".minZ", tile.MinZ)
		validateNonNegativeFloat(report, tile.ID, path+".sizeX", tile.SizeX)
		validateNonNegativeFloat(report, tile.ID, path+".sizeZ", tile.SizeZ)
		validateFiniteFloat(report, tile.ID, path+".baseY", tile.BaseY)
		validateNonNegativeFloat(report, tile.ID, path+".heightScale", tile.HeightScale)
		validateFiniteFloat(report, tile.ID, path+".minHeight", tile.MinHeight)
		validateFiniteFloat(report, tile.ID, path+".maxHeight", tile.MaxHeight)
		validateNonNegativeFloat(report, tile.ID, path+".spacing", tile.Spacing)
		for j, lodErr := range tile.LODErrors {
			validateNonNegativeFloat(report, tile.ID, fmt.Sprintf("%s.lodErrors[%d]", path, j), lodErr)
		}
		if tile.Splat != nil && (tile.Splat.Columns < 1 || tile.Splat.Rows < 1) {
			report.add(Error, "scene.environment.invalid_terrain", "terrain tile splat columns and rows must be at least 1", path+".splat", tile.ID, nil)
		}
	}
}

func validateEnvironment(report *Report, env scene.EnvironmentIR) {
	validateNumericFields(report, "", "environment", map[string]float64{
		"ambientIntensity": env.AmbientIntensity,
		"skyIntensity":     env.SkyIntensity,
		"groundIntensity":  env.GroundIntensity,
		"envIntensity":     env.EnvIntensity,
		"envRotation":      env.EnvRotation,
		"exposure":         env.Exposure,
		"fogDensity":       env.FogDensity,
	})
	validateAreaLights(report, env.AreaLights)
	validateTerrain(report, env.Terrain)
	if env.Foliage != nil && env.Foliage.IsEnabled() && env.Terrain != nil && len(env.Terrain.Tiles) > 0 {
		report.add(Error, "scene.environment.invalid_terrain", "environment.foliage cannot be combined with tiled terrain yet", "environment.foliage", env.Terrain.ID, nil)
	}
	for _, msg := range scene.ValidateEnvironmentIBL(env.IBL, "environment.ibl") {
		report.add(Error, "scene.environment.invalid_ibl", msg, "environment.ibl", "", nil)
	}
	for _, msg := range scene.ValidateEnvironmentProbes(env.Probes, env.IBL) {
		report.add(Error, "scene.environment.invalid_probes", msg, "environment.probes", "", nil)
	}
	if env.AutoExposure != nil {
		ae := env.AutoExposure
		validateNumericFields(report, "", "environment.autoExposure", map[string]float64{
			"minExposure":  ae.MinExposure,
			"maxExposure":  ae.MaxExposure,
			"key":          ae.Key,
			"speedUp":      ae.SpeedUp,
			"speedDown":    ae.SpeedDown,
			"compensation": ae.Compensation,
		})
		validateNonNegativeNumericFields(report, "", "environment.autoExposure", map[string]float64{
			"minExposure": ae.MinExposure,
			"maxExposure": ae.MaxExposure,
			"key":         ae.Key,
			"speedUp":     ae.SpeedUp,
			"speedDown":   ae.SpeedDown,
		})
		if ae.MinExposure > 0 && ae.MaxExposure > 0 && ae.MinExposure > ae.MaxExposure {
			report.add(Error, "scene.environment.invalid_auto_exposure", "autoExposure.minExposure must not exceed maxExposure", "environment.autoExposure.minExposure", "", map[string]any{
				"minExposure": ae.MinExposure,
				"maxExposure": ae.MaxExposure,
			})
		}
	}
	if env.VolumetricFog != nil && env.VolumetricFog.Enabled {
		vf := env.VolumetricFog
		validateNumericFields(report, "", "environment.volumetricFog", map[string]float64{
			"near":              vf.Near,
			"far":               vf.Far,
			"depthDistribution": vf.DepthDistribution,
			"baseDensity":       vf.BaseDensity,
			"heightFalloff":     vf.HeightFalloff,
			"baseHeight":        vf.BaseHeight,
			"anisotropy":        vf.Anisotropy,
			"ambientIntensity":  vf.AmbientIntensity,
			"sunIntensity":      vf.SunIntensity,
			"temporalBlend":     vf.TemporalBlend,
			"extinctionScale":   vf.ExtinctionScale,
			"godRaysIntensity":  vf.GodRaysIntensity,
		})
		if err := vf.Validate(); err != nil {
			report.add(Error, "scene.environment.invalid_volumetric_fog", err.Error(), "environment.volumetricFog", "", nil)
		}
	}
}

func validateComputeGraphs(report *Report, graphs []scene.ComputeGraphIR, addID func(id, path string, required bool)) {
	for i, g := range graphs {
		path := fmt.Sprintf("computeGraphs[%d]", i)
		addID(g.ID, path+".id", true)
		if g.Tween != nil {
			validateFiniteFloat(report, g.ID, path+".tween", *g.Tween)
		}
		enabled := g.Enabled == nil || *g.Enabled
		if !enabled {
			continue
		}
		if len(g.Module) == 0 {
			report.add(Error, "scene.compute_graph.module_missing", "ComputeGraph requires a precompiled module", path+".module", g.ID, nil)
			continue
		}
		raw, err := json.Marshal(g.Module)
		if err != nil {
			report.add(Error, "scene.compute_graph.invalid_module", err.Error(), path+".module", g.ID, nil)
			continue
		}
		if _, err := scene.DecodeElioArtifact(raw); err != nil {
			report.add(Error, "scene.compute_graph.invalid_module", err.Error(), path+".module", g.ID, nil)
		}
	}
}

func validateDeformables(report *Report, items []scene.DeformableIR, addID func(id, path string, required bool), targetIDs map[string]struct{}, opts Options) {
	for i, d := range items {
		path := fmt.Sprintf("deformables[%d]", i)
		addID(d.ID, path+".id", true)

		target := strings.TrimSpace(d.TargetObjectID)
		if target == "" {
			report.add(Error, "scene.deformable.target_missing", "Deformable requires a non-empty targetObjectId", path+".targetObjectId", d.ID, nil)
		} else if _, ok := targetIDs[target]; !ok {
			severity := Warn
			if opts.Strict {
				severity = Error
			}
			report.add(severity, "scene.deformable.unknown_target", "Deformable targetObjectId does not match any object, model, or instanced mesh in this SceneIR", path+".targetObjectId", d.ID, map[string]any{"targetObjectId": target})
		}

		kind := strings.ToLower(strings.TrimSpace(string(d.Kind)))
		if kind != "" && kind != string(scene.DeformableCloth) && kind != string(scene.DeformableSoftBody) && kind != string(scene.DeformableShell) {
			report.add(Error, "scene.deformable.invalid_kind", "Deformable kind must be cloth, softbody, or shell", path+".kind", d.ID, map[string]any{"kind": d.Kind})
		}

		mode := strings.ToLower(strings.TrimSpace(string(d.Solver.CollisionMode)))
		if mode != "" && mode != string(scene.DeformableCollisionAnalytical) && mode != string(scene.DeformableCollisionDAT) {
			report.add(Error, "scene.deformable.invalid_collision_mode", "Deformable solver.collisionMode must be analytical or dat", path+".solver.collisionMode", d.ID, map[string]any{"collisionMode": d.Solver.CollisionMode})
		}

		histPolicy := strings.ToLower(strings.TrimSpace(d.Solver.HistoryAtStepStart))
		switch histPolicy {
		case "", "carry", "clear", "keep_scale", "reset_scale":
		default:
			report.add(Error, "scene.deformable.invalid_history_policy", "Deformable solver.historyAtStepStart must be carry, clear, keep_scale, or reset_scale", path+".solver.historyAtStepStart", d.ID, map[string]any{"historyAtStepStart": d.Solver.HistoryAtStepStart})
		}

		initPolicy := strings.ToLower(strings.TrimSpace(d.Solver.Initialization))
		switch initPolicy {
		case "", "inertia-adaptive", "inertia-velocity-only", "inertia-full":
		default:
			report.add(Error, "scene.deformable.invalid_initialization", "Deformable solver.initialization must be inertia-adaptive, inertia-velocity-only, or inertia-full", path+".solver.initialization", d.ID, map[string]any{"initialization": d.Solver.Initialization})
		}

		scaleResp := strings.ToLower(strings.TrimSpace(d.Solver.ScaleResponse))
		switch scaleResp {
		case "", "legacy", "original", "log_reciprocal":
		default:
			report.add(Error, "scene.deformable.invalid_scale_response", "Deformable solver.scaleResponse must be legacy, original, or log_reciprocal", path+".solver.scaleResponse", d.ID, map[string]any{"scaleResponse": d.Solver.ScaleResponse})
		}

		if d.Solver.Substeps < 0 {
			report.add(Error, "scene.deformable.invalid_substeps", "Deformable solver.substeps must not be negative", path+".solver.substeps", d.ID, map[string]any{"substeps": d.Solver.Substeps})
		}
		if d.Solver.Iterations < 0 {
			report.add(Error, "scene.deformable.invalid_iterations", "Deformable solver.iterations must not be negative", path+".solver.iterations", d.ID, map[string]any{"iterations": d.Solver.Iterations})
		}
		if len(d.Solver.TierIterations) > 0 {
			tiers := make([]string, 0, len(d.Solver.TierIterations))
			for tier := range d.Solver.TierIterations {
				tiers = append(tiers, tier)
			}
			sort.Strings(tiers)
			for _, tier := range tiers {
				if iters := d.Solver.TierIterations[tier]; iters < 0 {
					report.add(Error, "scene.deformable.invalid_tier_iterations", "Deformable solver.tierIterations entries must not be negative", path+".solver.tierIterations."+tier, d.ID, map[string]any{"tier": tier, "iterations": iters})
				}
			}
		}

		validateNumericFields(report, d.ID, path+".material", map[string]float64{
			"density":                  d.Material.Density,
			"mu":                       d.Material.Mu,
			"lambda":                   d.Material.Lambda,
			"thickness":                d.Material.Thickness,
			"bendingStiffness":         d.Material.BendingStiffness,
			"friction":                 d.Material.Friction,
			"damping":                  d.Material.Damping,
			"plasticYieldAngle":        d.Material.PlasticYieldAngle,
			"plasticHardening":         d.Material.PlasticHardening,
			"fractureStretchThreshold": d.Material.FractureStretchThreshold,
		})
		validateNonNegativeNumericFields(report, d.ID, path+".material", map[string]float64{
			"density":                  d.Material.Density,
			"mu":                       d.Material.Mu,
			"lambda":                   d.Material.Lambda,
			"thickness":                d.Material.Thickness,
			"bendingStiffness":         d.Material.BendingStiffness,
			"friction":                 d.Material.Friction,
			"damping":                  d.Material.Damping,
			"plasticYieldAngle":        d.Material.PlasticYieldAngle,
			"plasticHardening":         d.Material.PlasticHardening,
			"fractureStretchThreshold": d.Material.FractureStretchThreshold,
		})
		validateNumericFields(report, d.ID, path+".solver", map[string]float64{
			"contactRadius":     d.Solver.ContactRadius,
			"selfContactRadius": d.Solver.SelfContactRadius,
			"queryRadius":       d.Solver.QueryRadius,
			"datRelaxation":     d.Solver.DATRelaxation,
		})
		validateNonNegativeNumericFields(report, d.ID, path+".solver", map[string]float64{
			"contactRadius":     d.Solver.ContactRadius,
			"selfContactRadius": d.Solver.SelfContactRadius,
			"queryRadius":       d.Solver.QueryRadius,
			"datRelaxation":     d.Solver.DATRelaxation,
		})
		validateNumericFields(report, d.ID, path, map[string]float64{
			"windCoupling":  d.WindCoupling,
			"oceanCoupling": d.OceanCoupling,
		})
		validateNonNegativeNumericFields(report, d.ID, path, map[string]float64{
			"windCoupling":  d.WindCoupling,
			"oceanCoupling": d.OceanCoupling,
		})
		for j, v := range d.PinnedVertices {
			if v < 0 {
				report.add(Error, "scene.deformable.invalid_pinned_vertex", "Deformable pinnedVertices indices must not be negative", fmt.Sprintf("%s.pinnedVertices[%d]", path, j), d.ID, map[string]any{"index": v})
			}
		}
		if len(d.BonePins) > 0 || len(d.BoneCapsules) > 0 {
			skinnedBodyID := strings.TrimSpace(d.SkinnedBodyID)
			if skinnedBodyID == "" {
				if len(d.BoneCapsules) > 0 && len(d.BonePins) == 0 {
					report.add(Error, "scene.deformable.bone_capsule_missing_skinned_body", "Deformable boneCapsules require a non-empty skinnedBodyId", path+".skinnedBodyId", d.ID, nil)
				} else {
					report.add(Error, "scene.deformable.bone_pin_missing_skinned_body", "Deformable bonePins require a non-empty skinnedBodyId", path+".skinnedBodyId", d.ID, nil)
				}
			} else if _, ok := targetIDs[skinnedBodyID]; !ok {
				// A hydrated child (e.g. "model/primitive") is known when its
				// parent/root body is known.
				root := skinnedBodyID
				if slash := strings.Index(skinnedBodyID, "/"); slash >= 0 {
					root = strings.TrimSpace(skinnedBodyID[:slash])
				}
				if _, ok := targetIDs[root]; !ok {
					severity := Warn
					if opts.Strict {
						severity = Error
					}
					report.add(severity, "scene.deformable.unknown_skinned_body", "Deformable skinnedBodyId does not match any object, model, or instanced mesh in this SceneIR", path+".skinnedBodyId", d.ID, map[string]any{"skinnedBodyId": skinnedBodyID})
				}
			}
			seenBoneVertices := make(map[int]struct{}, len(d.BonePins))
			for j, pin := range d.BonePins {
				pinPath := fmt.Sprintf("%s.bonePins[%d]", path, j)
				if pin.Vertex < 0 {
					report.add(Error, "scene.deformable.bone_pin_invalid_vertex", "Deformable bonePins vertex indices must not be negative", pinPath+".vertex", d.ID, map[string]any{"vertex": pin.Vertex})
				}
				if pin.Joint < 0 {
					report.add(Error, "scene.deformable.bone_pin_invalid_joint", "Deformable bonePins joint indices must not be negative", pinPath+".joint", d.ID, map[string]any{"joint": pin.Joint})
				}
				for axis, coord := range pin.Bind {
					if math.IsNaN(coord) || math.IsInf(coord, 0) {
						report.add(Error, "scene.deformable.bone_pin_invalid_bind", "Deformable bonePins bind coordinates must be finite", fmt.Sprintf("%s.bind[%d]", pinPath, axis), d.ID, map[string]any{"vertex": pin.Vertex, "joint": pin.Joint, "axis": axis, "value": coord})
					}
				}
				if _, dup := seenBoneVertices[pin.Vertex]; dup {
					report.add(Error, "scene.deformable.bone_pin_duplicate_vertex", "Deformable bonePins must not bind the same vertex more than once", pinPath+".vertex", d.ID, map[string]any{"vertex": pin.Vertex})
				} else {
					seenBoneVertices[pin.Vertex] = struct{}{}
				}
				// A vertex may appear in both pinnedVertices and bonePins;
				// that static+bone coincidence is not an error.
			}
			if len(d.BoneCapsules) > 64 {
				report.add(Error, "scene.deformable.bone_capsule_too_many", "Deformable boneCapsules must not contain more than 64 capsules", path+".boneCapsules", d.ID, map[string]any{"count": len(d.BoneCapsules)})
			}
			for j, capsule := range d.BoneCapsules {
				capsulePath := fmt.Sprintf("%s.boneCapsules[%d]", path, j)
				if capsule.Joint < 0 {
					report.add(Error, "scene.deformable.bone_capsule_invalid_joint", "Deformable boneCapsules joint indices must not be negative", capsulePath+".joint", d.ID, map[string]any{"joint": capsule.Joint})
				}
				for axis, coord := range capsule.A {
					if math.IsNaN(coord) || math.IsInf(coord, 0) {
						report.add(Error, "scene.deformable.bone_capsule_invalid_a", "Deformable boneCapsules a coordinates must be finite", fmt.Sprintf("%s.a[%d]", capsulePath, axis), d.ID, map[string]any{"joint": capsule.Joint, "axis": axis, "value": coord})
					}
				}
				for axis, coord := range capsule.B {
					if math.IsNaN(coord) || math.IsInf(coord, 0) {
						report.add(Error, "scene.deformable.bone_capsule_invalid_b", "Deformable boneCapsules b coordinates must be finite", fmt.Sprintf("%s.b[%d]", capsulePath, axis), d.ID, map[string]any{"joint": capsule.Joint, "axis": axis, "value": coord})
					}
				}
				if math.IsNaN(capsule.Radius) || math.IsInf(capsule.Radius, 0) || capsule.Radius <= 0 {
					report.add(Error, "scene.deformable.bone_capsule_invalid_radius", "Deformable boneCapsules radius must be finite and positive", capsulePath+".radius", d.ID, map[string]any{"joint": capsule.Joint, "radius": capsule.Radius})
				}
			}
		}
	}
}

func modelHasValidAssetSource(model scene.ModelIR) bool {
	if strings.TrimSpace(model.Src) != "" {
		return true
	}
	return model.Progressive && strings.TrimSpace(model.PreviewSrc) != "" && strings.TrimSpace(model.FullSrc) != ""
}

func validateObject(report *Report, object scene.ObjectIR, path string) {
	validatePrimitiveParameters(report, object.Kind, object.ID, path, object.Size, object.Width, object.Height, object.Depth, object.Radius, object.RadiusTop, object.RadiusBottom, object.Tube, object.Segments, object.RadialSegments, object.TubularSegments)
	validateMaterialScalars(report, object.ID, path, object.Roughness, object.Metalness, object.Clearcoat, object.Sheen, object.Transmission, object.Iridescence, object.Anisotropy)
	validateIOR(report, object.ID, path+".ior", object.IOR)
	validateAlphaCutoff(report, object.ID, path+".alphaCutoff", object.AlphaCutoff)
	validateSpecular(report, object.ID, path, object.SpecularIntensity, object.SpecularColor)
	validateNumericFields(report, object.ID, path, map[string]float64{
		"lineWidth":      object.LineWidth,
		"dashSize":       object.DashSize,
		"gapSize":        object.GapSize,
		"outlineWidth":   object.OutlineWidth,
		"lodMinDistance": object.LODMinDistance,
		"lodMaxDistance": object.LODMaxDistance,
		"lodHysteresis":  object.LODHysteresis,
		"x":              object.X,
		"y":              object.Y,
		"z":              object.Z,
		"rotationX":      object.RotationX,
		"rotationY":      object.RotationY,
		"rotationZ":      object.RotationZ,
		"scaleX":         object.ScaleX,
		"scaleY":         object.ScaleY,
		"scaleZ":         object.ScaleZ,
		"spinX":          object.SpinX,
		"spinY":          object.SpinY,
		"spinZ":          object.SpinZ,
		"shiftX":         object.ShiftX,
		"shiftY":         object.ShiftY,
		"shiftZ":         object.ShiftZ,
		"driftSpeed":     object.DriftSpeed,
		"driftPhase":     object.DriftPhase,
	})
	validateParentMatrix(report, object.ID, path+".parentMatrix", object.ParentMatrix)
	validateNonNegativeNumericFields(report, object.ID, path, map[string]float64{
		"lineWidth":      object.LineWidth,
		"dashSize":       object.DashSize,
		"gapSize":        object.GapSize,
		"outlineWidth":   object.OutlineWidth,
		"lodMinDistance": object.LODMinDistance,
		"lodMaxDistance": object.LODMaxDistance,
		"lodHysteresis":  object.LODHysteresis,
	})
	if object.LODMaxDistance > 0 && object.LODMinDistance > object.LODMaxDistance {
		report.add(Error, "scene.lod.invalid_range", "LOD minimum distance must not exceed maximum distance", path+".lodMinDistance", object.ID, map[string]any{"lodMinDistance": object.LODMinDistance, "lodMaxDistance": object.LODMaxDistance})
	}
	if object.Opacity != nil {
		validateNonNegativeFloat(report, object.ID, path+".opacity", *object.Opacity)
	}
	if object.Emissive != nil {
		validateNonNegativeFloat(report, object.ID, path+".emissive", *object.Emissive)
	}
	for i, point := range object.Points {
		validateVector3(report, object.ID, fmt.Sprintf("%s.points[%d]", path, i), point)
	}
	for i, segment := range object.LineSegments {
		if segment[0] < 0 || segment[1] < 0 {
			report.add(Error, "scene.line.invalid_segment", "Line segment indices must not be negative", fmt.Sprintf("%s.lineSegments[%d]", path, i), object.ID, map[string]any{"from": segment[0], "to": segment[1]})
			continue
		}
		if len(object.Points) > 0 && (segment[0] >= len(object.Points) || segment[1] >= len(object.Points)) {
			report.add(Error, "scene.line.invalid_segment", "Line segment index is outside the points array", fmt.Sprintf("%s.lineSegments[%d]", path, i), object.ID, map[string]any{"from": segment[0], "to": segment[1], "points": len(object.Points)})
		}
	}
	validateLive(report, object.ID, path, object.Live)
}

func validateModel(report *Report, model scene.ModelIR, path string) {
	validateNumericFields(report, model.ID, path, map[string]float64{
		"scaleX": model.ScaleX,
		"scaleY": model.ScaleY,
		"scaleZ": model.ScaleZ,
	})
	validateNonNegativeFloat(report, model.ID, path+".bounds", model.Bounds)
	if model.AnimationSpeed != nil {
		validateNonNegativeFloat(report, model.ID, path+".animationSpeed", *model.AnimationSpeed)
	}
	if model.AnimationWeight != nil {
		validateNonNegativeFloat(report, model.ID, path+".animationWeight", *model.AnimationWeight)
	}
	if model.AnimationFadeInMS != nil && *model.AnimationFadeInMS < 0 {
		report.add(Error, "scene.animation.invalid_fade", "Model animation fade duration must not be negative", path+".animationFadeInMS", model.ID, nil)
	}
	if model.AnimationFadeOutMS != nil && *model.AnimationFadeOutMS < 0 {
		report.add(Error, "scene.animation.invalid_fade", "Model animation fade duration must not be negative", path+".animationFadeOutMS", model.ID, nil)
	}
}

func validatePoints(report *Report, points scene.PointsIR, path string) {
	if points.Count < 0 {
		report.add(Error, "scene.points.invalid_count", "Point layer count must not be negative", path+".count", points.ID, nil)
	}
	if points.PositionStride != 0 && points.PositionStride != 3 {
		report.add(Error, "scene.points.invalid_stride", "Point positions must use stride 3", path+".positionStride", points.ID, map[string]any{"positionStride": points.PositionStride})
	}
	for i, value := range points.Positions {
		validateFiniteFloat(report, points.ID, fmt.Sprintf("%s.positions[%d]", path, i), value)
	}
	if len(points.Positions) > 0 {
		if len(points.Positions)%3 != 0 {
			report.add(Error, "scene.points.invalid_positions", "Point positions must contain x/y/z triples", path+".positions", points.ID, map[string]any{"values": len(points.Positions)})
		} else if points.Count >= 0 && len(points.Positions)/3 != points.Count {
			report.add(Error, "scene.points.count_mismatch", "Point count does not match positions", path+".positions", points.ID, map[string]any{"count": points.Count, "positions": len(points.Positions) / 3})
		}
	}
	for i, value := range points.Sizes {
		validateNonNegativeFloat(report, points.ID, fmt.Sprintf("%s.sizes[%d]", path, i), value)
	}
	if len(points.Sizes) > 0 && points.Count >= 0 && len(points.Sizes) != points.Count {
		report.add(Error, "scene.points.count_mismatch", "Point count does not match sizes", path+".sizes", points.ID, map[string]any{"count": points.Count, "sizes": len(points.Sizes)})
	}
	if len(points.Colors) > 0 && points.Count >= 0 && len(points.Colors) != points.Count {
		report.add(Error, "scene.points.count_mismatch", "Point count does not match colors", path+".colors", points.ID, map[string]any{"count": points.Count, "colors": len(points.Colors)})
	}
	validateNumericFields(report, points.ID, path, map[string]float64{
		"size":         points.Size,
		"minPixelSize": points.MinPixelSize,
		"maxPixelSize": points.MaxPixelSize,
		"opacity":      points.Opacity,
		"x":            points.X,
		"y":            points.Y,
		"z":            points.Z,
		"rotationX":    points.RotationX,
		"rotationY":    points.RotationY,
		"rotationZ":    points.RotationZ,
		"spinX":        points.SpinX,
		"spinY":        points.SpinY,
		"spinZ":        points.SpinZ,
	})
	validateParentMatrix(report, points.ID, path+".parentMatrix", points.ParentMatrix)
	validateNonNegativeNumericFields(report, points.ID, path, map[string]float64{
		"size":         points.Size,
		"minPixelSize": points.MinPixelSize,
		"maxPixelSize": points.MaxPixelSize,
	})
	if points.MaxPixelSize > 0 && points.MinPixelSize > points.MaxPixelSize {
		report.add(Error, "scene.points.invalid_pixel_size", "Point minPixelSize must not exceed maxPixelSize", path+".minPixelSize", points.ID, map[string]any{"minPixelSize": points.MinPixelSize, "maxPixelSize": points.MaxPixelSize})
	}
	if total, ok := validateCompressedArrays(report, points.ID, path+".compressedPositions", points.CompressedPositions); ok && total > 0 && points.Count >= 0 && total != points.Count*3 {
		report.add(Error, "scene.points.count_mismatch", "Point count does not match compressed positions", path+".compressedPositions", points.ID, map[string]any{"count": points.Count, "values": total})
	}
	if total, ok := validateCompressedArrays(report, points.ID, path+".compressedSizes", points.CompressedSizes); ok && total > 0 && points.Count >= 0 && total != points.Count {
		report.add(Error, "scene.points.count_mismatch", "Point count does not match compressed sizes", path+".compressedSizes", points.ID, map[string]any{"count": points.Count, "values": total})
	}
	validateCompressedArrays(report, points.ID, path+".previewPositions", points.PreviewPositions)
	validateCompressedArrays(report, points.ID, path+".previewSizes", points.PreviewSizes)
	validateLive(report, points.ID, path, points.Live)
}

func validateInstancedMesh(report *Report, mesh scene.InstancedMeshIR, path string) {
	switch strings.ToLower(strings.TrimSpace(mesh.CullBackend)) {
	case "", "webgpu", "elio", "cpu", "none":
	default:
		report.add(Error, "scene.instances.invalid_cull_backend", `Instanced mesh cull backend must be "webgpu", "cpu" or "none"`, path+".cullBackend", mesh.ID, map[string]any{"value": mesh.CullBackend})
	}
	if mesh.Count < 0 {
		report.add(Error, "scene.instances.invalid_count", "Instanced mesh count must not be negative", path+".count", mesh.ID, nil)
	}
	if strings.TrimSpace(mesh.Kind) == "" {
		report.add(Error, "scene.instances.kind_missing", "Instanced mesh requires kind", path+".kind", mesh.ID, nil)
	}
	for i, value := range mesh.Transforms {
		validateFiniteFloat(report, mesh.ID, fmt.Sprintf("%s.transforms[%d]", path, i), value)
	}
	if len(mesh.Transforms) > 0 && len(mesh.Transforms)%16 != 0 {
		report.add(Error, "scene.instances.invalid_transforms", "Instanced mesh transforms must be 4x4 matrices", path+".transforms", mesh.ID, map[string]any{"values": len(mesh.Transforms)})
	}
	if mesh.Count > 0 && len(mesh.Transforms) > 0 && len(mesh.Transforms)/16 != mesh.Count {
		report.add(Error, "scene.instances.count_mismatch", "Instanced mesh count does not match transform matrix count", path+".transforms", mesh.ID, map[string]any{"count": mesh.Count, "matrices": len(mesh.Transforms) / 16})
	}
	if len(mesh.Colors) > 0 && mesh.Count >= 0 && len(mesh.Colors) != mesh.Count {
		report.add(Error, "scene.instances.count_mismatch", "Instanced mesh count does not match colors", path+".colors", mesh.ID, map[string]any{"count": mesh.Count, "colors": len(mesh.Colors)})
	}
	for name, values := range mesh.Attributes {
		for i, value := range values {
			validateFiniteFloat(report, mesh.ID, fmt.Sprintf("%s.attributes.%s[%d]", path, name, i), value)
		}
		if mesh.Count > 0 && len(values)%mesh.Count != 0 {
			report.add(Error, "scene.instances.count_mismatch", "Instanced mesh attribute length is not aligned to instance count", path+".attributes."+name, mesh.ID, map[string]any{"count": mesh.Count, "values": len(values)})
		}
		if mesh.Count > 0 && len(values)%mesh.Count == 0 && len(values) > 4*mesh.Count {
			report.add(Error, "scene.instances.invalid_attribute", "Instanced mesh attributes hold 1 to 4 numbers per instance", path+".attributes."+name, mesh.ID, map[string]any{"count": mesh.Count, "values": len(values)})
		}
	}
	if total, ok := validateCompressedArrays(report, mesh.ID, path+".compressedTransforms", mesh.CompressedTransforms); ok && total > 0 && mesh.Count >= 0 && total != mesh.Count*16 {
		report.add(Error, "scene.instances.count_mismatch", "Instanced mesh count does not match compressed transforms", path+".compressedTransforms", mesh.ID, map[string]any{"count": mesh.Count, "values": total})
	}
	validateCompressedArrays(report, mesh.ID, path+".previewTransforms", mesh.PreviewTransforms)
	validateMaterialScalars(report, mesh.ID, path, mesh.Roughness, mesh.Metalness)
	validateIOR(report, mesh.ID, path+".ior", mesh.IOR)
	validateAlphaCutoff(report, mesh.ID, path+".alphaCutoff", mesh.AlphaCutoff)
	validateSpecular(report, mesh.ID, path, mesh.SpecularIntensity, mesh.SpecularColor)
	validatePrimitiveParameters(report, mesh.Kind, mesh.ID, path, mesh.Size, mesh.Width, mesh.Height, mesh.Depth, mesh.Radius, mesh.RadiusTop, mesh.RadiusBottom, mesh.Tube, mesh.Segments, mesh.RadialSegments, mesh.TubularSegments)
	validateLive(report, mesh.ID, path, mesh.Live)
}

func validateMeshInstance(report *Report, instance scene.MeshInstanceIR, path, parentID string) {
	validateNonNegativeFloat(report, parentID, path+".animationTime", instance.AnimationTime)
	validateNumericFields(report, parentID, path, map[string]float64{
		"x":         instance.X,
		"y":         instance.Y,
		"z":         instance.Z,
		"scaleX":    instance.ScaleX,
		"scaleY":    instance.ScaleY,
		"scaleZ":    instance.ScaleZ,
		"rotationX": instance.RotationX,
		"rotationY": instance.RotationY,
		"rotationZ": instance.RotationZ,
	})
	validateParentMatrix(report, parentID, path+".parentMatrix", instance.ParentMatrix)
}

func validateParentMatrix(report *Report, ownerID, path string, matrix []float64) {
	if matrix == nil {
		return
	}
	if !scene.ValidParentMatrix(matrix) {
		report.add(Error, "scene.transform.invalid_parent_matrix", "parentMatrix must be a finite, nonsingular affine 4x4 matrix", path, ownerID, map[string]any{"values": len(matrix)})
	}
}

func validateComputeParticles(report *Report, particles scene.ComputeParticlesIR, path string) {
	if particles.Count < 0 {
		report.add(Error, "scene.particles.invalid_count", "Compute particle count must not be negative", path+".count", particles.ID, nil)
	}
	validateNonNegativeFloat(report, particles.ID, path+".bounds", particles.Bounds)
	validateNumericFields(report, particles.ID, path+".emitter", map[string]float64{
		"x":         particles.Emitter.X,
		"y":         particles.Emitter.Y,
		"z":         particles.Emitter.Z,
		"rotationX": particles.Emitter.RotationX,
		"rotationY": particles.Emitter.RotationY,
		"rotationZ": particles.Emitter.RotationZ,
		"spinX":     particles.Emitter.SpinX,
		"spinY":     particles.Emitter.SpinY,
		"spinZ":     particles.Emitter.SpinZ,
		"radius":    particles.Emitter.Radius,
		"rate":      particles.Emitter.Rate,
		"lifetime":  particles.Emitter.Lifetime,
		"wind":      particles.Emitter.Wind,
		"scatter":   particles.Emitter.Scatter,
	})
	validateNonNegativeNumericFields(report, particles.ID, path+".emitter", map[string]float64{
		"radius":   particles.Emitter.Radius,
		"rate":     particles.Emitter.Rate,
		"lifetime": particles.Emitter.Lifetime,
		"scatter":  particles.Emitter.Scatter,
	})
	if particles.Emitter.Arms < 0 {
		report.add(Error, "scene.particles.invalid_emitter", "Compute particle emitter arms must not be negative", path+".emitter.arms", particles.ID, nil)
	}
	for i, force := range particles.Forces {
		validateNumericFields(report, particles.ID, fmt.Sprintf("%s.forces[%d]", path, i), map[string]float64{
			"strength":  force.Strength,
			"x":         force.X,
			"y":         force.Y,
			"z":         force.Z,
			"frequency": force.Frequency,
		})
	}
	validateNumericFields(report, particles.ID, path+".material", map[string]float64{
		"size":       particles.Material.Size,
		"sizeEnd":    particles.Material.SizeEnd,
		"opacity":    particles.Material.Opacity,
		"opacityEnd": particles.Material.OpacityEnd,
	})
	validateNonNegativeNumericFields(report, particles.ID, path+".material", map[string]float64{
		"size":       particles.Material.Size,
		"sizeEnd":    particles.Material.SizeEnd,
		"opacity":    particles.Material.Opacity,
		"opacityEnd": particles.Material.OpacityEnd,
	})
	validateLive(report, particles.ID, path, particles.Live)
}

func validateWaterSystem(report *Report, water scene.WaterSystemIR, path string) {
	switch strings.TrimSpace(water.InteractionProfile) {
	case "", "water-object-drop-orbit":
	default:
		report.add(Warn, "scene.water.unknown_interaction_profile", "Water simulation interactionProfile is not recognized", path+".interactionProfile", water.ID, map[string]any{"profile": water.InteractionProfile})
	}
	if water.Resolution < 0 {
		report.add(Error, "scene.water.invalid_resolution", "Water simulation resolution must not be negative", path+".resolution", water.ID, nil)
	}
	if water.SeedDrops < 0 {
		report.add(Error, "scene.water.invalid_seed_drops", "Water simulation seedDrops must not be negative", path+".seedDrops", water.ID, nil)
	}
	if water.DropEventID < 0 {
		report.add(Error, "scene.water.invalid_drop_event_id", "Water simulation dropEventID must not be negative", path+".dropEventID", water.ID, nil)
	}
	for field, value := range map[string]int{
		"surfaceResolution":        water.SurfaceResolution,
		"causticsResolution":       water.CausticsResolution,
		"objectTextureResolution":  water.ObjectTextureResolution,
		"objectTexturePixelBudget": water.ObjectTexturePixelBudget,
		"objectShadowResolution":   water.ObjectShadowResolution,
	} {
		if value < 0 {
			report.add(Error, "scene.water.invalid_texture_resolution", "Water texture target resolution must not be negative", path+"."+field, water.ID, nil)
		}
	}
	switch strings.ToLower(strings.TrimSpace(water.ObjectTextureResolutionMode)) {
	case "", "fixed", "viewport", "auto", "upstream":
	default:
		report.add(Warn, "scene.water.unknown_object_texture_resolution_mode", "Water object texture resolution mode is not recognized", path+".objectTextureResolutionMode", water.ID, map[string]any{"mode": water.ObjectTextureResolutionMode})
	}
	validateNumericFields(report, water.ID, path, map[string]float64{
		"poolWidth":         water.PoolWidth,
		"poolHeight":        water.PoolHeight,
		"poolLength":        water.PoolLength,
		"cornerRadius":      water.CornerRadius,
		"waveSpeed":         water.WaveSpeed,
		"damping":           water.Damping,
		"normalScale":       water.NormalScale,
		"dropRadius":        water.DropRadius,
		"dropStrength":      water.DropStrength,
		"dropX":             water.DropX,
		"dropZ":             water.DropZ,
		"dropEventRadius":   water.DropEventRadius,
		"dropEventStrength": water.DropEventStrength,
		"lightDirectionX":   water.LightDirectionX,
		"lightDirectionY":   water.LightDirectionY,
		"lightDirectionZ":   water.LightDirectionZ,
		"aboveWaterColorR":  water.AboveWaterColorR,
		"aboveWaterColorG":  water.AboveWaterColorG,
		"aboveWaterColorB":  water.AboveWaterColorB,
		"objectX":           water.ObjectX,
		"objectY":           water.ObjectY,
		"objectZ":           water.ObjectZ,
		"objectPreviousX":   water.ObjectPreviousX,
		"objectPreviousY":   water.ObjectPreviousY,
		"objectPreviousZ":   water.ObjectPreviousZ,
		"objectDriftX":      water.ObjectDriftX,
		"objectDriftY":      water.ObjectDriftY,
		"objectDriftZ":      water.ObjectDriftZ,
	})
	validateNonNegativeNumericFields(report, water.ID, path, map[string]float64{
		"poolWidth":               water.PoolWidth,
		"poolHeight":              water.PoolHeight,
		"poolLength":              water.PoolLength,
		"cornerRadius":            water.CornerRadius,
		"normalScale":             water.NormalScale,
		"aboveWaterColorR":        water.AboveWaterColorR,
		"aboveWaterColorG":        water.AboveWaterColorG,
		"aboveWaterColorB":        water.AboveWaterColorB,
		"dropRadius":              water.DropRadius,
		"dropEventRadius":         water.DropEventRadius,
		"objectRadius":            water.ObjectRadius,
		"objectHalfSizeX":         water.ObjectHalfSizeX,
		"objectHalfSizeY":         water.ObjectHalfSizeY,
		"objectHalfSizeZ":         water.ObjectHalfSizeZ,
		"objectBobAmplitude":      water.ObjectBobAmplitude,
		"objectBobSpeed":          water.ObjectBobSpeed,
		"objectDisplacementScale": water.ObjectDisplacementScale,
	})
	for i, sphere := range water.ObjectDisplacementSpheres {
		spherePath := fmt.Sprintf("%s.objectDisplacementSpheres[%d]", path, i)
		validateNumericFields(report, water.ID, spherePath, map[string]float64{
			"offsetX": sphere.OffsetX,
			"offsetY": sphere.OffsetY,
			"offsetZ": sphere.OffsetZ,
		})
		validateNonNegativeNumericFields(report, water.ID, spherePath, map[string]float64{
			"radius": sphere.Radius,
		})
	}
}

func validatePrimitiveParameters(report *Report, kind, id, path string, size, width, height, depth, radius, radiusTop, radiusBottom, tube float64, segments, radialSegments, tubularSegments int) {
	for _, field := range []struct {
		name  string
		value float64
	}{
		{"size", size},
		{"width", width},
		{"height", height},
		{"depth", depth},
		{"radius", radius},
		{"radiusTop", radiusTop},
		{"radiusBottom", radiusBottom},
		{"tube", tube},
	} {
		if !finite(field.value) {
			report.add(Error, "scene.primitive.non_finite", "Primitive parameter must be finite", path+"."+field.name, id, nil)
		}
		if field.value < 0 {
			report.add(Error, "scene.primitive.invalid_parameter", "Primitive parameter must not be negative", path+"."+field.name, id, map[string]any{"value": field.value})
		}
	}
	for _, field := range []struct {
		name  string
		value int
	}{
		{"segments", segments},
		{"radialSegments", radialSegments},
		{"tubularSegments", tubularSegments},
	} {
		if field.value < 0 {
			report.add(Error, "scene.primitive.invalid_segments", "Primitive segment count must not be negative", path+"."+field.name, id, map[string]any{"value": field.value})
		}
	}
	if strings.Contains(strings.ToLower(kind), "torus") && tube > 0 && radius > 0 && tube >= radius {
		report.add(Warn, "scene.primitive.torus_tube_large", "Torus tube is greater than or equal to radius; mesh may self-intersect", path+".tube", id, map[string]any{"radius": radius, "tube": tube})
	}
}

func validateLabel(report *Report, label scene.LabelIR, path string) {
	if strings.TrimSpace(label.Text) == "" {
		report.add(Error, "scene.label.text_missing", "Label scene record requires text", path+".text", label.ID, nil)
	}
	validateNumericFields(report, label.ID, path, map[string]float64{
		"x":          label.X,
		"y":          label.Y,
		"z":          label.Z,
		"priority":   label.Priority,
		"shiftX":     label.ShiftX,
		"shiftY":     label.ShiftY,
		"shiftZ":     label.ShiftZ,
		"driftSpeed": label.DriftSpeed,
		"driftPhase": label.DriftPhase,
		"maxWidth":   label.MaxWidth,
		"lineHeight": label.LineHeight,
		"offsetX":    label.OffsetX,
		"offsetY":    label.OffsetY,
		"anchorX":    label.AnchorX,
		"anchorY":    label.AnchorY,
	})
	validateNonNegativeNumericFields(report, label.ID, path, map[string]float64{
		"maxWidth":   label.MaxWidth,
		"lineHeight": label.LineHeight,
	})
	if label.MaxLines < 0 {
		report.add(Error, "scene.label.invalid_layout", "Label maxLines must not be negative", path+".maxLines", label.ID, nil)
	}
	validateLive(report, label.ID, path, label.Live)
}

func validateSprite(report *Report, sprite scene.SpriteIR, path string) {
	validateNumericFields(report, sprite.ID, path, map[string]float64{
		"x":          sprite.X,
		"y":          sprite.Y,
		"z":          sprite.Z,
		"priority":   sprite.Priority,
		"shiftX":     sprite.ShiftX,
		"shiftY":     sprite.ShiftY,
		"shiftZ":     sprite.ShiftZ,
		"driftSpeed": sprite.DriftSpeed,
		"driftPhase": sprite.DriftPhase,
		"width":      sprite.Width,
		"height":     sprite.Height,
		"scale":      sprite.Scale,
		"opacity":    sprite.Opacity,
		"offsetX":    sprite.OffsetX,
		"offsetY":    sprite.OffsetY,
		"anchorX":    sprite.AnchorX,
		"anchorY":    sprite.AnchorY,
	})
	validateNonNegativeNumericFields(report, sprite.ID, path, map[string]float64{
		"width":   sprite.Width,
		"height":  sprite.Height,
		"scale":   sprite.Scale,
		"opacity": sprite.Opacity,
	})
	validateLive(report, sprite.ID, path, sprite.Live)
}

func validateHTML(report *Report, html scene.HTMLIR, path string, opts Options, targetIDs map[string]struct{}) {
	mode := strings.ToLower(strings.TrimSpace(html.Mode))
	if mode == "" {
		mode = "dom"
	}
	if mode != "dom" && mode != "texture" && mode != "portal" && mode != "world" && mode != "screen" {
		report.add(Warn, "scene.html.unknown_mode", "HTML surface mode is not part of the formal mode set", path+".mode", html.ID, map[string]any{"mode": html.Mode})
	}
	if html.Perspective {
		if mode != "dom" {
			report.add(Warn, "scene.html.perspective_ignored_mode", "Perspective HTML positioning applies only to DOM mode", path+".perspective", html.ID, map[string]any{"mode": mode})
		} else if html.SurfaceWidth <= 0 || html.SurfaceHeight <= 0 {
			report.add(Error, "scene.html.perspective_size_missing", "Perspective DOM HTML requires positive surfaceWidth and surfaceHeight", path, html.ID, map[string]any{"surfaceWidth": html.SurfaceWidth, "surfaceHeight": html.SurfaceHeight})
		}
	}
	if mode == "texture" {
		severity := Warn
		if opts.Strict {
			severity = Error
		}
		if strings.TrimSpace(html.Fallback) == "" {
			report.add(severity, "scene.html.texture_fallback", "Texture-backed HTML must include accessible fallback DOM", path+".fallback", html.ID, nil)
		}
		if html.TextureWidth <= 0 || html.TextureHeight <= 0 {
			report.add(severity, "scene.html.texture_size_missing", "Texture-backed HTML should declare texture dimensions", path, html.ID, nil)
		}
	}
	if html.TextureWidth < 0 || html.TextureHeight < 0 || html.MaxTexturePixels < 0 {
		report.add(Error, "scene.html.invalid_texture_size", "HTML texture dimensions and caps must not be negative", path, html.ID, nil)
	}
	validateNumericFields(report, html.ID, path, map[string]float64{
		"surfaceWidth":  html.SurfaceWidth,
		"surfaceHeight": html.SurfaceHeight,
		"x":             html.X,
		"y":             html.Y,
		"z":             html.Z,
		"rotationX":     html.RotationX,
		"rotationY":     html.RotationY,
		"rotationZ":     html.RotationZ,
		"spinX":         html.SpinX,
		"spinY":         html.SpinY,
		"spinZ":         html.SpinZ,
		"priority":      html.Priority,
		"shiftX":        html.ShiftX,
		"shiftY":        html.ShiftY,
		"shiftZ":        html.ShiftZ,
		"driftSpeed":    html.DriftSpeed,
		"driftPhase":    html.DriftPhase,
		"width":         html.Width,
		"height":        html.Height,
		"scale":         html.Scale,
		"opacity":       html.Opacity,
		"offsetX":       html.OffsetX,
		"offsetY":       html.OffsetY,
		"anchorX":       html.AnchorX,
		"anchorY":       html.AnchorY,
	})
	validateNonNegativeNumericFields(report, html.ID, path, map[string]float64{
		"surfaceWidth":  html.SurfaceWidth,
		"surfaceHeight": html.SurfaceHeight,
		"width":         html.Width,
		"height":        html.Height,
		"scale":         html.Scale,
		"opacity":       html.Opacity,
	})
	if target := strings.TrimSpace(html.Target); target != "" {
		if _, ok := targetIDs[target]; !ok {
			report.add(Error, "scene.html.invalid_target", "HTML target must resolve to an object, model, instanced mesh, or instanced GLB mesh", path+".target", html.ID, map[string]any{"target": target})
		}
	}
	pixels := html.TextureWidth * html.TextureHeight
	capPixels := opts.MaxTexturePixels
	if html.MaxTexturePixels > 0 {
		capPixels = html.MaxTexturePixels
	}
	if capPixels > 0 && pixels > capPixels {
		report.add(Error, "scene.texture.over_budget", "HTML texture dimensions exceed pixel budget", path, html.ID, map[string]any{"pixels": pixels, "maxTexturePixels": capPixels})
	}
	validateLive(report, html.ID, path, html.Live)
}

func validateLight(report *Report, light scene.LightIR, path string) {
	if strings.TrimSpace(light.Kind) == "" {
		report.add(Error, "scene.light.kind_missing", "Light scene record requires kind", path+".kind", light.ID, nil)
	}
	validateLightKind(report, light.Kind, light.ID, path)
	validateNumericFields(report, light.ID, path, map[string]float64{
		"intensity":      light.Intensity,
		"x":              light.X,
		"y":              light.Y,
		"z":              light.Z,
		"directionX":     light.DirectionX,
		"directionY":     light.DirectionY,
		"directionZ":     light.DirectionZ,
		"angle":          light.Angle,
		"penumbra":       light.Penumbra,
		"range":          light.Range,
		"decay":          light.Decay,
		"width":          light.Width,
		"height":         light.Height,
		"shadowBias":     light.ShadowBias,
		"shadowSoftness": light.ShadowSoftness,
		"shadowDistance": light.ShadowDistance,
	})
	validateNonNegativeNumericFields(report, light.ID, path, map[string]float64{
		"intensity":      light.Intensity,
		"angle":          light.Angle,
		"penumbra":       light.Penumbra,
		"range":          light.Range,
		"decay":          light.Decay,
		"width":          light.Width,
		"height":         light.Height,
		"shadowSoftness": light.ShadowSoftness,
		"shadowDistance": light.ShadowDistance,
	})
	if light.ShadowSize < 0 {
		report.add(Error, "scene.shadow.invalid_size", "Light shadowSize must not be negative", path+".shadowSize", light.ID, nil)
	}
	if light.ShadowCascades < 0 {
		report.add(Error, "scene.shadow.invalid_size", "Light shadowCascades must not be negative", path+".shadowCascades", light.ID, nil)
	}
	if strings.EqualFold(strings.TrimSpace(light.Kind), "spot") && light.CastShadow {
		if !math.IsNaN(light.Angle) && !math.IsInf(light.Angle, 0) && light.Angle >= math.Pi/2 {
			report.add(Error, "scene.shadow.spot_angle_unsupported", "Spot-light shadow angle must be less than pi/2 for one perspective map", path+".angle", light.ID, map[string]any{"angle": light.Angle})
		}
		if light.ShadowCascades > 1 {
			report.add(Error, "scene.shadow.spot_cascades_unsupported", "Spot-light shadows use one perspective map and do not support cascades", path+".shadowCascades", light.ID, map[string]any{"shadowCascades": light.ShadowCascades})
		}
	}
	for i, coefficient := range light.Coefficients {
		validateVector3(report, light.ID, fmt.Sprintf("%s.coefficients[%d]", path, i), coefficient)
	}
	validateLive(report, light.ID, path, light.Live)
}

func validateAnimation(report *Report, animation scene.AnimationClipIR, path string, animatableIDs map[string]struct{}) {
	validateNonNegativeFloat(report, animation.Name, path+".duration", animation.Duration)
	if len(animation.Channels) == 0 {
		report.add(Error, "scene.animation.channels_missing", "Animation clip requires at least one channel", path+".channels", animation.Name, nil)
	}
	for i, channel := range animation.Channels {
		validateAnimationChannel(report, animation.Name, channel, fmt.Sprintf("%s.channels[%d]", path, i), animatableIDs)
	}
}

func validateAnimationChannel(report *Report, id string, channel scene.AnimationChannelIR, path string, animatableIDs map[string]struct{}) {
	if channel.TargetNode < 0 {
		report.add(Error, "scene.animation.invalid_target", "Animation targetNode must not be negative", path+".targetNode", id, nil)
	}
	// TargetNode indexes the AUTHORED node list (which interleaves lights,
	// points, clips, and helpers). The IR does not ship that list, so no
	// range check against flattened record counts exists here — consumers
	// resolve targets through the lowering-time TargetID instead.
	if targetID := strings.TrimSpace(channel.TargetID); targetID != "" {
		if _, ok := animatableIDs[targetID]; !ok {
			report.add(Error, "scene.animation.unknown_target", "Animation targetID does not match any known scene record", path+".targetID", id, map[string]any{"targetID": targetID})
		}
	}
	if strings.TrimSpace(channel.Property) == "" {
		report.add(Error, "scene.animation.property_missing", "Animation channel requires property", path+".property", id, nil)
	}
	for i, value := range channel.Times {
		validateFiniteFloat(report, id, fmt.Sprintf("%s.times[%d]", path, i), value)
		if value < 0 {
			report.add(Error, "scene.animation.invalid_time", "Animation keyframe times must not be negative", fmt.Sprintf("%s.times[%d]", path, i), id, map[string]any{"value": value})
		}
		if i > 0 && value < channel.Times[i-1] {
			report.add(Error, "scene.animation.invalid_time", "Animation keyframe times must be non-decreasing", fmt.Sprintf("%s.times[%d]", path, i), id, map[string]any{"previous": channel.Times[i-1], "value": value})
		}
	}
	for i, value := range channel.Values {
		validateFiniteFloat(report, id, fmt.Sprintf("%s.values[%d]", path, i), value)
	}
	hasTimes := len(channel.Times) > 0 || len(channel.CompressedTimes) > 0
	hasValues := len(channel.Values) > 0 || len(channel.CompressedValues) > 0
	if !hasTimes {
		report.add(Error, "scene.animation.times_missing", "Animation channel requires times or compressedTimes", path+".times", id, nil)
	}
	if !hasValues {
		report.add(Error, "scene.animation.values_missing", "Animation channel requires values or compressedValues", path+".values", id, nil)
	}
	if len(channel.Times) > 0 && len(channel.Values) > 0 && len(channel.Values)%len(channel.Times) != 0 {
		report.add(Error, "scene.animation.values_mismatch", "Animation values must be aligned to keyframe times", path+".values", id, map[string]any{"times": len(channel.Times), "values": len(channel.Values)})
	}
	validateCompressedArrays(report, id, path+".compressedTimes", channel.CompressedTimes)
	validateCompressedArrays(report, id, path+".compressedValues", channel.CompressedValues)
	validateCompressedArrays(report, id, path+".previewTimes", channel.PreviewTimes)
	validateCompressedArrays(report, id, path+".previewValues", channel.PreviewValues)
}

func validatePostEffect(report *Report, raw json.RawMessage, path string) {
	var record map[string]any
	if err := json.Unmarshal(raw, &record); err != nil {
		report.add(Error, "scene.post_effect.invalid", "Post effect record must be a JSON object", path, "", map[string]any{"error": err.Error()})
		return
	}
	kind, hasKind := stringField(record, "kind")
	typ, hasType := stringField(record, "type")
	if (!hasKind || strings.TrimSpace(kind) == "") && (!hasType || strings.TrimSpace(typ) == "") {
		report.add(Error, "scene.post_effect.kind_missing", "Post effect record requires kind or type", path, "", nil)
	}
	if rawUpscale, ok := record["upscale"]; ok && rawUpscale != nil {
		if _, ok := rawUpscale.(bool); !ok {
			report.add(Error, "scene.post_effect.invalid_upscale", "Post effect upscale flag must be a boolean", path+".upscale", "", nil)
		}
	}
	validateCustomPostDOMRegions(report, record, path)
}

func validateCustomPostDOMRegions(report *Report, record map[string]any, path string) {
	raw, ok := record["domRegions"]
	if !ok || raw == nil {
		return
	}
	dom, ok := raw.(map[string]any)
	if !ok {
		report.add(Error, "scene.post_effect.dom_regions.invalid", "CustomPost domRegions must be an object", path+".domRegions", "", nil)
		return
	}
	selector, ok := dom["selector"].(string)
	if !ok || strings.TrimSpace(selector) == "" {
		report.add(Error, "scene.post_effect.dom_regions.selector", "CustomPost domRegions selector is required", path+".domRegions.selector", "", nil)
	}
	if rawMax, ok := dom["max"]; ok {
		max, ok := rawMax.(float64)
		if !ok || max < 0 || max > 16 || math.Trunc(max) != max {
			report.add(Error, "scene.post_effect.dom_regions.max", "CustomPost domRegions max must be an integer from 0 to 16", path+".domRegions.max", "", nil)
		}
	}
	if rawUniforms, ok := dom["uniforms"]; ok && rawUniforms != nil {
		uniforms, ok := rawUniforms.(map[string]any)
		if !ok {
			report.add(Error, "scene.post_effect.dom_regions.uniforms", "CustomPost domRegions uniforms must be an object", path+".domRegions.uniforms", "", nil)
			return
		}
		for _, name := range []string{"count", "aspect"} {
			if rawName, ok := uniforms[name]; ok && rawName != nil {
				value, ok := rawName.(string)
				if !ok || strings.TrimSpace(value) == "" || !validCustomPostUniformName(value) {
					report.add(Error, "scene.post_effect.dom_regions.uniform", "CustomPost domRegions uniform name is invalid", path+".domRegions.uniforms."+name, "", nil)
				}
			}
		}
		for _, name := range []string{"rect", "meta"} {
			if rawName, ok := uniforms[name]; ok && rawName != nil {
				value, ok := rawName.(string)
				if !ok || strings.TrimSpace(value) == "" || !validCustomPostUniformPattern(value) {
					report.add(Error, "scene.post_effect.dom_regions.uniform", "CustomPost domRegions uniform pattern is invalid", path+".domRegions.uniforms."+name, "", nil)
				}
			}
		}
	}
	if rawBounds, ok := dom["bounds"]; ok && rawBounds != nil {
		bounds, ok := rawBounds.(map[string]any)
		if !ok {
			report.add(Error, "scene.post_effect.dom_regions.bounds", "CustomPost domRegions bounds must be an object", path+".domRegions.bounds", "", nil)
			return
		}
		if rawMode, ok := bounds["mode"]; ok && rawMode != nil {
			mode, ok := rawMode.(string)
			if !ok || !validCustomPostDOMRegionBoundsMode(mode) {
				report.add(Error, "scene.post_effect.dom_regions.bounds_mode", "CustomPost domRegions bounds mode is invalid", path+".domRegions.bounds.mode", "", nil)
			}
		}
		if rawPadding, ok := bounds["paddingPx"]; ok && rawPadding != nil {
			padding, ok := rawPadding.(float64)
			if !ok || math.IsNaN(padding) || math.IsInf(padding, 0) || padding < 0 || padding > 2048 {
				report.add(Error, "scene.post_effect.dom_regions.bounds_padding", "CustomPost domRegions bounds paddingPx must be finite and between 0 and 2048", path+".domRegions.bounds.paddingPx", "", nil)
			}
		}
	}
}

func validCustomPostDOMRegionBoundsMode(value string) bool {
	mode := strings.TrimSpace(value)
	return mode == "" || mode == "union"
}

func validCustomPostUniformName(value string) bool {
	for _, r := range strings.TrimSpace(value) {
		if !(r == '_' || r == '[' || r == ']' || r == '.' || r >= '0' && r <= '9' || r >= 'A' && r <= 'Z' || r >= 'a' && r <= 'z') {
			return false
		}
	}
	return strings.TrimSpace(value) != ""
}

func validCustomPostUniformPattern(value string) bool {
	pattern := strings.TrimSpace(value)
	if pattern == "" || strings.Count(pattern, "%d") != 1 {
		return false
	}
	for i := 0; i < len(pattern); i++ {
		c := pattern[i]
		if c == '%' {
			if i+1 >= len(pattern) || pattern[i+1] != 'd' {
				return false
			}
			i++
			continue
		}
		if !(c == '_' || c == '[' || c == ']' || c == '.' || c >= '0' && c <= '9' || c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z') {
			return false
		}
	}
	return true
}

func validateMaterialScalars(report *Report, id, path string, values ...float64) {
	names := []string{"roughness", "metalness", "clearcoat", "sheen", "transmission", "iridescence", "anisotropy"}
	for i, value := range values {
		name := "scalar"
		if i < len(names) {
			name = names[i]
		}
		if !finite(value) {
			report.add(Error, "scene.material.non_finite", "Material scalar must be finite", path+"."+name, id, nil)
		}
	}
}

// validateIOR diagnoses an explicitly authored index of refraction. Absent
// (nil) is valid and means the renderer default. Zero is valid and selects the
// special 1-reflectance case. Any value in (0, 1), any negative value, and any
// non-finite value violates the authored material contract, which requires 0
// or a finite value of at least 1.
func validateIOR(report *Report, id, path string, ior *float64) string {
	if ior == nil {
		return ""
	}
	value := *ior
	if !finite(value) {
		report.add(Error, "scene.material.ior_non_finite", "Material ior must be finite", path, id, nil)
		return "scene.material.ior_non_finite"
	}
	if value < 0 {
		report.add(Error, "scene.material.ior_negative", "Material ior must not be negative; use 0 or a value of at least 1", path, id, map[string]any{"ior": value})
		return "scene.material.ior_negative"
	}
	if value > 0 && value < 1 {
		report.add(Error, "scene.material.ior_out_of_range", "Material ior must be 0 or at least 1", path, id, map[string]any{"ior": value})
		return "scene.material.ior_out_of_range"
	}
	return ""
}

func validateNumericFields(report *Report, id, path string, fields map[string]float64) {
	for name, value := range fields {
		validateFiniteFloat(report, id, path+"."+name, value)
	}
}

// validateAlphaCutoff diagnoses an explicitly authored alpha cutoff. Omitted
// and explicitly disabled cutoffs are valid and diagnose nothing. A numeric
// cutoff must be finite and non-negative; zero and values above 1 are legal.
// The authored value is retained by the scene constructors precisely so this
// validator can report it instead of a sanitized substitute.
func validateAlphaCutoff(report *Report, id, path string, cutoff scene.AlphaCutoff) string {
	if cutoff.IsZero() {
		return ""
	}
	value, ok := cutoff.Value()
	if !ok {
		return ""
	}
	if !finite(value) {
		report.add(Error, "scene.material.alpha_cutoff_non_finite", "Material alphaCutoff must be finite", path, id, nil)
		return "scene.material.alpha_cutoff_non_finite"
	}
	if value < 0 {
		report.add(Error, "scene.material.alpha_cutoff_negative", "Material alphaCutoff must not be negative", path, id, map[string]any{"alphaCutoff": value})
		return "scene.material.alpha_cutoff_negative"
	}
	return ""
}

func validateNonNegativeNumericFields(report *Report, id, path string, fields map[string]float64) {
	for name, value := range fields {
		validateNonNegativeFloat(report, id, path+"."+name, value)
	}
}

func validateFiniteFloat(report *Report, id, path string, value float64) {
	if !finite(value) {
		report.add(Error, "scene.numeric.non_finite", "Scene numeric field must be finite", path, id, nil)
	}
}

func validateNonNegativeFloat(report *Report, id, path string, value float64) {
	validateFiniteFloat(report, id, path, value)
	if value < 0 {
		report.add(Error, "scene.numeric.negative", "Scene numeric field must not be negative", path, id, map[string]any{"value": value})
	}
}

func validateVector3(report *Report, id, path string, value scene.Vector3) {
	validateNumericFields(report, id, path, map[string]float64{
		"x": value.X,
		"y": value.Y,
		"z": value.Z,
	})
}

func validateLive(report *Report, id, path string, liveFields []string) {
	for i, live := range liveFields {
		if strings.TrimSpace(live) == "" {
			report.add(Error, "scene.live.invalid", "Live field name must not be empty", fmt.Sprintf("%s.live[%d]", path, i), id, nil)
		}
	}
}

func validateCompressedArrays(report *Report, id, path string, chunks []scene.CompressedArray) (int, bool) {
	total := 0
	validCounts := true
	for i, chunk := range chunks {
		chunkPath := fmt.Sprintf("%s[%d]", path, i)
		if math.IsNaN(float64(chunk.Norm)) || math.IsInf(float64(chunk.Norm), 0) {
			report.add(Error, "scene.compressed.non_finite", "Compressed array norm must be finite", chunkPath+".norm", id, nil)
		}
		if math.IsNaN(float64(chunk.MaxVal)) || math.IsInf(float64(chunk.MaxVal), 0) {
			report.add(Error, "scene.compressed.non_finite", "Compressed array maxVal must be finite", chunkPath+".maxVal", id, nil)
		}
		if chunk.Dim < 0 {
			report.add(Error, "scene.compressed.invalid_metadata", "Compressed array dim must not be negative", chunkPath+".dim", id, map[string]any{"dim": chunk.Dim})
			validCounts = false
		}
		if chunk.Count < 0 {
			report.add(Error, "scene.compressed.invalid_metadata", "Compressed array count must not be negative", chunkPath+".count", id, map[string]any{"count": chunk.Count})
			validCounts = false
		} else {
			total += chunk.Count
		}
		if chunk.BitWidth < 0 {
			report.add(Error, "scene.compressed.invalid_metadata", "Compressed array bitWidth must not be negative", chunkPath+".bitWidth", id, map[string]any{"bitWidth": chunk.BitWidth})
		}
	}
	return total, validCounts
}

func stringField(record map[string]any, name string) (string, bool) {
	value, ok := record[name]
	if !ok {
		return "", false
	}
	text, ok := value.(string)
	return text, ok
}

func (r *Report) add(severity Severity, code, message, path, id string, data map[string]any) {
	r.Diagnostics = append(r.Diagnostics, Diagnostic{
		Severity: severity,
		Code:     code,
		Message:  message,
		Path:     path,
		ID:       id,
		Data:     data,
	})
}

func hasError(diags []Diagnostic) bool {
	for _, diag := range diags {
		if diag.Severity == Error || diag.Severity == Fatal {
			return true
		}
	}
	return false
}

func finite(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0)
}
