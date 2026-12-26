//gosx:deterministic

// Package preview renders typed GoSX Scene3D scenes without a browser, WebGPU,
// or a platform graphics driver. It is intended for authoring previews,
// thumbnails, documentation images, and deterministic visual tests.
package preview

import (
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/png"
	"io"
	"math"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"time"

	"m31labs.dev/gosx/assetpipe/ibl"
	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/internal/csscolor"
	"m31labs.dev/gosx/render/bundle"
	"m31labs.dev/gosx/render/gpu/headless"
	"m31labs.dev/gosx/scene"
)

const (
	defaultWidth  = 1280
	defaultHeight = 720
)

// Options controls a single deterministic preview frame.
type Options struct {
	Width      int
	Height     int
	Time       float64
	Background string
	// Camera overrides the authored camera using native view-space rotations.
	Camera *scene.PerspectiveCamera
	// OrthographicCamera does the same with a parallel projection. It wins over
	// Camera when both are set.
	OrthographicCamera *scene.OrthographicCamera
	// DisableShadows skips CPU shadow-map rasterization. This is useful for
	// quick editor thumbnails; leave false for fuller visual-regression parity.
	DisableShadows bool
	// DisablePostFX skips the authored post-processing chain for fast, robust
	// thumbnails while keeping the scene's lighting and materials intact.
	DisablePostFX bool
	// MaxSegments caps curved primitive tessellation for fast thumbnails. Zero
	// preserves authored geometry. Values below 3 are promoted to 3.
	MaxSegments int
	// AssetRoots are directories that a base colour texture path resolves
	// against. The CPU rasterizer loads a texture by reading its source as a
	// filesystem path, so a web-root path such as "/textures/floor.png" needs a
	// root to become a real file. Without a root the frame keeps the authored
	// source and the rasterizer draws its placeholder checker.
	AssetRoots []string
	// Fonts are the faces that labels may name. Other families draw with the
	// built-in Go fonts.
	Fonts []bundle.Font
}

// Result contains both the pixels and the exact renderer-facing payload used
// to produce them, making authoring tools able to inspect draw counts and
// native fallback diagnostics alongside the image.
type Result struct {
	Image  *image.RGBA
	Bundle engine.RenderBundle
	Stats  bundle.FrameStats
	// Duration is the wall-clock time that this process spent inside the CPU
	// rasterizer for this frame. Read it as a measurement of this machine, not
	// as a property of the scene. Bundle.Stats.LastFrameMS is the renderer's
	// frame interval (0 on a renderer's first frame), not a render
	// measurement, so tools must not print it as a render time.
	Duration time.Duration
}

// Render lowers typed scene props to the native RenderBundle contract and
// rasterizes one frame entirely in Go.
func Render(props scene.Props, opts Options) (*Result, error) {
	opts = normalizeSize(opts)
	frame := Bundle(props, opts)
	return renderBundle(frame, opts)
}

// RenderIR renders a bare SceneIR document. Since SceneIR intentionally does
// not contain presentation-level camera/background props, Options supplies
// those values (with useful defaults when omitted).
func RenderIR(ir scene.SceneIR, opts Options) (*Result, error) {
	opts = normalizeOptions(opts)
	frame := BundleIR(ir, opts)
	return renderBundle(frame, opts)
}

// RenderJSON renders either a bare SceneIR document or the runtime props JSON
// emitted by scene.Props (where the SceneIR is nested under "scene"). This is
// the bridge used by CLI/editor tooling that receives serialized authoring
// artifacts instead of a live Go value.
func RenderJSON(data []byte, opts Options) (*Result, error) {
	var envelope struct {
		Scene         json.RawMessage `json:"scene"`
		Background    string          `json:"background"`
		Controls      string          `json:"controls"`
		ControlTarget scene.Vector3   `json:"controlTarget"`
		Camera        authoredCamera  `json:"camera"`
	}
	if err := json.Unmarshal(data, &envelope); err != nil {
		return nil, fmt.Errorf("scene preview: decode JSON: %w", err)
	}
	payload := data
	if len(envelope.Scene) > 0 && string(envelope.Scene) != "null" {
		payload = envelope.Scene
		if opts.Background == "" {
			opts.Background = envelope.Background
		}
		if opts.Camera == nil && opts.OrthographicCamera == nil && (envelope.Camera != authoredCamera{} ||
			envelope.Controls != "" || envelope.ControlTarget != scene.Vector3{}) {
			envelope.Camera.apply(&opts, envelope.Controls, envelope.ControlTarget)
		}
	}
	opts = normalizeOptions(opts)
	var ir scene.SceneIR
	var rawPostEffects []json.RawMessage
	if err := json.Unmarshal(payload, &ir); err != nil {
		if !errors.Is(err, scene.ErrUnknownPostEffectKind) {
			return nil, fmt.Errorf("scene preview: decode SceneIR: %w", err)
		}
		var obj map[string]json.RawMessage
		if mapErr := json.Unmarshal(payload, &obj); mapErr != nil {
			return nil, fmt.Errorf("scene preview: decode SceneIR: %w", err)
		}
		if rawFX, ok := obj["postEffects"]; ok && len(rawFX) > 0 && string(rawFX) != "null" {
			if fxErr := json.Unmarshal(rawFX, &rawPostEffects); fxErr != nil {
				return nil, fmt.Errorf("scene preview: decode SceneIR postEffects: %w", fxErr)
			}
			delete(obj, "postEffects")
		}
		stripped, marshalErr := json.Marshal(obj)
		if marshalErr != nil {
			return nil, fmt.Errorf("scene preview: encode SceneIR: %w", marshalErr)
		}
		if retryErr := json.Unmarshal(stripped, &ir); retryErr != nil {
			return nil, fmt.Errorf("scene preview: decode SceneIR: %w", retryErr)
		}
	}
	frame := BundleIR(ir, opts)
	frame.Diagnostics = append(frame.Diagnostics, envelopeDiagnostics(data)...)
	for _, raw := range rawPostEffects {
		if effect, ok := renderPostEffectJSON(raw); ok {
			frame.PostEffects = append(frame.PostEffects, effect)
		}
	}
	return renderBundle(frame, opts)
}

// authoredCamera is the camera record of serialized scene.Props.
type authoredCamera struct {
	Kind                            string
	X, Y, Z                         float64
	RotationX, RotationY, RotationZ float64
	FOV, Near, Far                  float64
	Left, Right, Top, Bottom, Zoom  float64
}

func (c authoredCamera) apply(opts *Options, controls string, target scene.Vector3) {
	position := scene.Vec3(c.X, c.Y, c.Z)
	rotation := authoredRotation(position, scene.Euler{X: c.RotationX, Y: c.RotationY, Z: c.RotationZ}, controls, target)
	if orthographicKind(c.Kind) {
		opts.OrthographicCamera = &scene.OrthographicCamera{Position: position, Rotation: rotation,
			Left: c.Left, Right: c.Right, Top: c.Top, Bottom: c.Bottom, Zoom: c.Zoom, Near: c.Near, Far: c.Far}
		return
	}
	opts.Camera = &scene.PerspectiveCamera{Position: position, Rotation: rotation, FOV: c.FOV, Near: c.Near, Far: c.Far}
}

// orthographicKind accepts the names that the browser runtime accepts.
func orthographicKind(kind string) bool {
	kind = strings.ToLower(strings.TrimSpace(kind))
	return kind == "orthographic" || kind == "ortho"
}

// WritePNG encodes a preview result without exposing the headless device.
func WritePNG(w io.Writer, result *Result) error {
	if result == nil || result.Image == nil {
		return fmt.Errorf("scene preview: nil image")
	}
	return png.Encode(w, result.Image)
}

func renderBundle(frame engine.RenderBundle, opts Options) (*Result, error) {
	if opts.DisableShadows {
		for index := range frame.InstancedMeshes {
			frame.InstancedMeshes[index].CastShadow = false
		}
	}
	if opts.DisablePostFX {
		frame.PostEffects = nil
	}
	frame.Diagnostics = withPostEffectDiagnostics(frame)
	if slices.ContainsFunc(frame.PostEffects, func(e engine.RenderPostEffect) bool { return normalizeKind(e.Kind) == "taa" }) {
		frame.Diagnostics = append(frame.Diagnostics, engine.RenderDiagnostic{Severity: "info", Code: "scene.preview.temporal_single_frame", Backend: "headless", Target: "taa",
			Message: "a preview is one frame, so temporal antialiasing has no earlier frames to blend and FXAA smooths the picture instead"})
	}
	if opts.MaxSegments != 0 {
		limit := max(opts.MaxSegments, 3)
		for index := range frame.InstancedMeshes {
			mesh := &frame.InstancedMeshes[index]
			if mesh.Segments == 0 || mesh.Segments > limit {
				mesh.Segments = limit
			}
			if mesh.RadialSegments > limit {
				mesh.RadialSegments = limit
			}
			if mesh.TubularSegments > limit {
				mesh.TubularSegments = limit
			}
		}
	}
	device, surface := headless.New(opts.Width, opts.Height)
	renderer, err := bundle.New(bundle.Config{Device: device, Surface: surface, Fonts: opts.Fonts})
	if err != nil {
		return nil, fmt.Errorf("scene preview: create renderer: %w", err)
	}
	defer renderer.Destroy()
	//gosx:allow wall-clock measures render duration for Result.Duration only; no output pixel reads it
	started := time.Now()
	if err := renderer.Frame(frame, opts.Width, opts.Height, opts.Time); err != nil {
		return nil, fmt.Errorf("scene preview: render frame: %w", err)
	}
	//gosx:allow wall-clock measures render duration for Result.Duration only; no output pixel reads it
	elapsed := time.Since(started)
	stats := renderer.Stats()
	for _, diagnostic := range stats.Unsupported {
		// textureResolver already named the sources that it rejected or missed.
		if diagnostic.Code == "scene.native.texture_placeholder" && !strings.HasPrefix(diagnostic.Target, "gosx-html://") &&
			!slices.ContainsFunc(frame.Diagnostics, func(d engine.RenderDiagnostic) bool {
				return d.Code == "scene.preview.unresolved_texture" && d.Target == diagnostic.Target
			}) {
			frame.Diagnostics = append(frame.Diagnostics, diagnostic)
		}
	}
	return &Result{Image: cloneRGBA(device.Framebuffer()), Bundle: frame, Stats: stats, Duration: elapsed}, nil
}

// withPostEffectDiagnostics returns the frame's diagnostics with the post
// effect findings recomputed from the effects the renderer will actually run.
// BundleIR cannot see effects that RenderJSON appends afterwards, and it still
// sees effects that Options.DisablePostFX removes, so both paths would report
// the wrong set without this step.
func withPostEffectDiagnostics(frame engine.RenderBundle) []engine.RenderDiagnostic {
	out := make([]engine.RenderDiagnostic, 0, len(frame.Diagnostics))
	for _, diagnostic := range frame.Diagnostics {
		if !strings.HasPrefix(diagnostic.Code, "scene.native.custom_post_") && !strings.HasPrefix(diagnostic.Code, "scene.native.post_effect_") && diagnostic.Code != "scene.native.specular_bloom_unsupported" && diagnostic.Code != "scene.native.decal_pools_unread" && diagnostic.Code != "scene.preview.post_effect_fields_ignored" {
			out = append(out, diagnostic)
		}
	}
	out = append(out, postEffectFieldDiagnostics(frame.PostEffects)...)
	return append(out, bundle.PostEffectDiagnostics(frame)...)
}

// Bundle lowers typed authoring props to the renderer-facing native contract.
func Bundle(props scene.Props, opts Options) engine.RenderBundle {
	opts = normalizeSize(opts)
	if opts.Background == "" {
		opts.Background = props.Background
	}
	if opts.Camera == nil && opts.OrthographicCamera == nil {
		camera := props.Camera
		camera.Rotation = authoredRotation(camera.Position, camera.Rotation, props.Controls, props.ControlTarget)
		opts.Camera = &camera
		if authored := props.OrthographicCamera; authored != nil {
			ortho := *authored
			ortho.Rotation = authoredRotation(ortho.Position, ortho.Rotation, props.Controls, props.ControlTarget)
			opts.OrthographicCamera = &ortho
		}
	}
	frame := BundleIR(withOwnHeights(props), opts)
	frame.Diagnostics = append(frame.Diagnostics, propsDiagnostics(props)...)
	return frame
}

// authoredRotation converts an authored camera rotation into the view-space
// rotation that Options carries. An orbit camera with no explicit rotation looks
// at its target.
func authoredRotation(position scene.Vector3, rotation scene.Euler, controls string, target scene.Vector3) scene.Euler {
	if rotation == (scene.Euler{}) && strings.EqualFold(controls, scene.ControlOrbit) {
		return lookAtRotation(position, target)
	}
	return viewRotation(rotation)
}

func lookAtRotation(eye, target scene.Vector3) scene.Euler {
	dx, dy, dz := eye.X-target.X, eye.Y-target.Y, eye.Z-target.Z
	horizontal := det.Hypot(dx, dz)
	return scene.Euler{X: det.Atan2(dy, horizontal), Y: -det.Atan2(dx, dz)}
}

func viewRotation(rotation scene.Euler) scene.Euler {
	return scene.Euler{X: -rotation.X, Y: -rotation.Y, Z: -rotation.Z}
}

// BundleIR maps canonical SceneIR records onto the shared native renderer
// contract. Built-in objects become single-instance meshes, so ordinary and
// explicitly-instanced primitives exercise exactly the same geometry, PBR,
// shadow, culling, post-FX, and CPU-raster paths.
func BundleIR(ir scene.SceneIR, opts Options) engine.RenderBundle {
	opts = normalizeOptions(opts)
	frame := engine.RenderBundle{
		Background:      opts.Background,
		Camera:          renderCamera(opts),
		Environment:     lightEnvironment(ir.Environment, len(ir.Lights) > 0),
		PostFXMaxPixels: ir.PostFXMaxPixels,
		ShaderLib:       ir.ShaderLib,
	}
	if frame.Background == "" {
		frame.Background = "#0b0b0d"
	}
	groupMatrices, groupError := ir.ParentWorldMatrices(opts.Time)
	if groupError != nil {
		frame.Diagnostics = append(frame.Diagnostics, engine.RenderDiagnostic{Severity: "error", Code: "scene-group-invalid", Backend: "native", Message: groupError.Error()})
		return frame
	}
	ir = drawnRecords(ir, groupMatrices, frame.Camera)
	lights, unknownLights := lightsWithDefaults(ir.Lights)
	ir.Lights = lights
	frame.Diagnostics = append(frame.Diagnostics, unknownLights...)
	textures := newTextureResolver(opts.AssetRoots)
	ir, modelDiagnostics := expandModels(ir, textures, opts.Time)
	frame.Diagnostics = append(frame.Diagnostics, modelDiagnostics...)
	parentMatrix := func(id string, prefix []float64) []float64 {
		if matrix, ok := groupMatrices[id]; ok {
			if len(prefix) == 16 {
				return composeParentMatrix(matrix[:], prefix)
			}
			return matrix[:]
		}
		return prefix
	}
	for _, light := range ir.Lights {
		if m, ok := groupMatrices[light.ParentNode]; ok {
			x, y, z := light.X, light.Y, light.Z
			light.X = float64(m[0]*x) + float64(m[4]*y) + float64(m[8]*z) + m[12]
			light.Y = float64(m[1]*x) + float64(m[5]*y) + float64(m[9]*z) + m[13]
			light.Z = float64(m[2]*x) + float64(m[6]*y) + float64(m[10]*z) + m[14]
			x, y, z = light.DirectionX, light.DirectionY, light.DirectionZ
			light.DirectionX = float64(m[0]*x) + float64(m[4]*y) + float64(m[8]*z)
			light.DirectionY = float64(m[1]*x) + float64(m[5]*y) + float64(m[9]*z)
			light.DirectionZ = float64(m[2]*x) + float64(m[6]*y) + float64(m[10]*z)
		}
		frame.Lights = append(frame.Lights, engine.RenderLight{
			ID: light.ID, Kind: light.Kind, Color: light.Color,
			GroundColor: light.GroundColor, Intensity: light.Intensity,
			X: light.X, Y: light.Y, Z: light.Z,
			DirectionX: light.DirectionX, DirectionY: light.DirectionY, DirectionZ: light.DirectionZ,
			Angle: light.Angle, Penumbra: light.Penumbra, Range: light.Range, Decay: light.Decay,
			CastShadow: light.CastShadow && light.Kind != "rect-area", ShadowBias: light.ShadowBias, ShadowSize: light.ShadowSize, ShadowSoftness: light.ShadowSoftness,
			Width: light.Width, Height: light.Height,
			Coefficients: probeCoefficients(light.Coefficients),
		})
	}

	areas, notes := areaLights(ir.Environment)
	frame.Lights = append(frame.Lights, areas...)
	frame.Diagnostics = append(frame.Diagnostics, notes...)

	if diagnostic, ok := materialCoverageDiagnostic(ir); ok {
		frame.Diagnostics = append(frame.Diagnostics, diagnostic)
	}
	frame.Diagnostics = append(frame.Diagnostics, unsupportedRecordDiagnostics(ir)...)
	frame.Diagnostics = append(frame.Diagnostics, ignoredFieldDiagnostics(ir)...)

	materialIndexes := make(map[string]int)
	frame.Environment.EnvMap = textures.resolve(frame.Environment.EnvMap)
	ground, terrainNotes := renderTerrain(ir.Environment.Terrain, textures)
	world := frame.Environment.World
	world.Terrain = ground
	frame.Diagnostics = append(frame.Diagnostics, terrainNotes...)
	if own := ir.Environment.IBL.SphericalHarmonics; len(own) >= 9 {
		world.IBL.SphericalHarmonics = (*[9][3]float64)(own)
	}
	if baked, ok := bakedLight(ir.Environment.IBL); ok {
		world.IBL = engine.RenderIBL{
			Radiance: textures.resolve(baked.Radiance), Irradiance: textures.resolve(baked.Irradiance), BRDFLUT: textures.resolve(baked.BRDFLUT),
			SphericalHarmonics: world.IBL.SphericalHarmonics,
		}
	}
	probes, notes := environmentProbes(ir.Environment.Probes, textures.resolve)
	world.Probes = probes
	if reflect.ValueOf(world).Elem().IsZero() {
		frame.Environment.World = nil
	}
	frame.Diagnostics = append(frame.Diagnostics, notes...)
	for _, object := range ir.Objects {
		moveObject(&object, opts.Time)
		object.ParentMatrix = parentMatrix(object.ParentNode, object.ParentMatrix)
		vertices := objectVertices(object.Vertices)
		if diagnostic, ok := meshDiagnostic(vertices, object.Kind, object.ID, object.VerticesURL); ok {
			frame.Diagnostics = append(frame.Diagnostics, diagnostic)
		}
		material := textures.material(materialFromObject(object))
		outline, outlined := selectionOutline(&object)
		if object.Selected && !outlined && !isLines(object.Kind) && !boolValue(object.Wireframe) {
			material.Emissive += selectedGlow
			material = keyedMaterial(material)
		}
		if isLines(object.Kind) {
			material = lineMaterial(material)
		}
		materialIndex := ensureMaterial(&frame, materialIndexes, material)
		style := lineStyle{width: object.LineWidth, dash: object.DashSize, gap: object.GapSize, dashed: boolValue(object.LineDash)}
		if isLines(object.Kind) {
			path := linesPath(object.Points, object.LineSegments, [3]float64{object.Width, object.Height, object.Depth})
			frame.Diagnostics = append(frame.Diagnostics, noLines(path, object.ID)...)
			appendPath(&frame, object.ID, object.Kind, path, objectMatrix(object), material.Color, materialIndex, style)
			continue
		}
		if drawsAsWire(object, vertices) {
			appendPath(&frame, object.ID, object.Kind, wireOf(object, vertices), objectMatrix(object), material.Color, materialIndex, style)
			if vertices == nil {
				continue
			}
		} else if outlined {
			appendOutline(&frame, materialIndexes, &object, vertices, outline, material)
		}
		frame.InstancedMeshes = append(frame.InstancedMeshes, engine.RenderInstancedMesh{
			ID: object.ID, Kind: object.Kind, Size: object.Size,
			Width: object.Width, Height: object.Height, Depth: object.Depth,
			Radius: object.Radius, RadiusTop: object.RadiusTop, RadiusBottom: object.RadiusBottom,
			Tube: object.Tube, Segments: object.Segments,
			RadialSegments: object.RadialSegments, TubularSegments: object.TubularSegments,
			Vertices: vertices, MaterialIndex: materialIndex, InstanceCount: 1,
			Transforms: objectMatrix(object), CastShadow: object.CastShadow, StaticShadow: object.StaticShadow, ReceiveShadow: object.ReceiveShadow,
			DepthWrite: object.DepthWrite, Overlay: object.Overlay, OverlayOrder: object.OverlayOrder,
			PlanarReflection: object.PlanarReflection == nil || *object.PlanarReflection,
		})
	}
	for _, mesh := range ir.InstancedMeshes {
		transforms := decodedFloats(mesh.Transforms, mesh.CompressedTransforms, mesh.TransformStride)
		if matrix, ok := groupMatrices[mesh.ParentNode]; ok {
			parented := make([]float64, len(transforms))
			for i := 0; i+15 < len(parented); i += 16 {
				copy(parented[i:i+16], composeParentMatrix(matrix[:], transforms[i:i+16]))
			}
			transforms = parented
		}
		vertices := meshVertices(mesh.Vertices)
		if diagnostic, ok := meshDiagnostic(vertices, mesh.Kind, mesh.ID, mesh.VerticesURL); ok {
			frame.Diagnostics = append(frame.Diagnostics, diagnostic)
		}
		material := textures.material(materialFromInstance(mesh))
		if isLines(mesh.Kind) {
			material = lineMaterial(material)
		}
		materialIndex := ensureMaterial(&frame, materialIndexes, material)
		count := mesh.Count
		if matrixCount := len(transforms) / 16; count <= 0 || count > matrixCount {
			count = matrixCount
		}
		if isLines(mesh.Kind) || boolValue(mesh.Wireframe) && (vertices != nil || CanRasterizeKind(mesh.Kind)) {
			appendInstancedLines(&frame, mesh, vertices, transforms, count, materialIndex)
			continue
		}
		frame.InstancedMeshes = append(frame.InstancedMeshes, engine.RenderInstancedMesh{
			ID: mesh.ID, Kind: mesh.Kind, Size: mesh.Size,
			Width: mesh.Width, Height: mesh.Height, Depth: mesh.Depth,
			Radius: mesh.Radius, RadiusTop: mesh.RadiusTop, RadiusBottom: mesh.RadiusBottom,
			Tube: mesh.Tube, Segments: mesh.Segments,
			RadialSegments: mesh.RadialSegments, TubularSegments: mesh.TubularSegments,
			Vertices: vertices, MaterialIndex: materialIndex, InstanceCount: count,
			Transforms: append([]float64(nil), transforms...), Colors: instanceColors(mesh.Colors, count),
			Attributes: cloneAttributes(mesh.Attributes), CastShadow: mesh.CastShadow, ReceiveShadow: mesh.ReceiveShadow,
			DepthWrite: mesh.DepthWrite, Overlay: mesh.Overlay, OverlayOrder: mesh.OverlayOrder,
			Wind: renderInstancedWind(mesh.Wind),
			// The browser mirrors the copies of a model file, and no others.
			PlanarReflection: mesh.Kind == "gltf-mesh",
		})
	}
	for _, points := range ir.Points {
		points.Positions = decodedFloats(points.Positions, points.CompressedPositions, points.PositionStride)
		points.Sizes = decodedFloats(points.Sizes, points.CompressedSizes, 0)
		expandPoints(&points)
		if points.Count > 0 && len(points.Positions)/3 < points.Count {
			frame.Diagnostics = append(frame.Diagnostics, unsupported("points", points.ID,
				"this point cloud has fewer positions than its count, so it draws nothing"))
		}
		points.ParentMatrix = parentMatrix(points.ParentNode, points.ParentMatrix)
		frame.Points = append(frame.Points, engine.RenderPoints{
			ID: points.ID, Count: points.Count, Positions: transformPointPositions(points, opts.Time),
			Sizes: append([]float64(nil), points.Sizes...), Colors: colorsToFloats(points.Colors),
			Color: points.Color, Size: points.Size, Opacity: defaultOpacity(points.Opacity),
			BlendMode: points.BlendMode, DepthWrite: points.DepthWrite, Attenuation: points.Attenuation,
			Style: points.Style, MinPixelSize: points.MinPixelSize, MaxPixelSize: points.MaxPixelSize,
			CustomVertex: points.CustomVertex, CustomFragment: points.CustomFragment,
			CustomVertexWGSL:   resolveShader(points.CustomVertexWGSL, points.CustomVertexWGSLRef, ir.ShaderLib),
			CustomFragmentWGSL: resolveShader(points.CustomFragmentWGSL, points.CustomFragmentWGSLRef, ir.ShaderLib),
			CustomUniforms:     points.CustomUniforms, ShaderBackend: points.ShaderBackend, ShaderLayout: points.ShaderLayout,
		})
	}
	for _, particles := range ir.ComputeParticles {
		forces := make([]engine.RenderParticleForce, len(particles.Forces))
		for index, force := range particles.Forces {
			forces[index] = engine.RenderParticleForce{Kind: force.Kind, Strength: force.Strength,
				X: force.X, Y: force.Y, Z: force.Z, Frequency: force.Frequency}
		}
		frame.ComputeParticles = append(frame.ComputeParticles, engine.RenderComputeParticles{
			ID: particles.ID, Count: particles.Count,
			Emitter: engine.RenderParticleEmitter{Kind: particles.Emitter.Kind, X: particles.Emitter.X,
				Y: particles.Emitter.Y, Z: particles.Emitter.Z, Radius: particles.Emitter.Radius,
				Rate: particles.Emitter.Rate, Lifetime: particles.Emitter.Lifetime,
				Arms: particles.Emitter.Arms, Wind: particles.Emitter.Wind, Scatter: particles.Emitter.Scatter},
			Forces: forces,
			Material: engine.RenderParticleMaterial{Color: particles.Material.Color, ColorEnd: particles.Material.ColorEnd,
				Size: particles.Material.Size, SizeEnd: particles.Material.SizeEnd,
				Opacity: defaultOpacity(particles.Material.Opacity), OpacityEnd: defaultOpacity(particles.Material.OpacityEnd),
				BlendMode: particles.Material.BlendMode, Attenuation: particles.Material.Attenuation},
			Bounds:       particles.Bounds,
			ComputeWGSL:  resolveShader(particles.ComputeWGSL, particles.ComputeWGSLRef, ir.ShaderLib),
			ComputeEntry: particles.ComputeEntry, ComputeBackend: particles.ComputeBackend,
			RenderVertex: particles.RenderVertex, RenderFragment: particles.RenderFragment,
			RenderVertexWGSL:   resolveShader(particles.RenderVertexWGSL, particles.RenderVertexWGSLRef, ir.ShaderLib),
			RenderFragmentWGSL: resolveShader(particles.RenderFragmentWGSL, particles.RenderFragmentWGSLRef, ir.ShaderLib),
			RenderUniforms:     particles.RenderUniforms, RenderShaderBackend: particles.RenderShaderBackend,
			RenderShaderLayout: particles.RenderShaderLayout,
		})
	}
	for _, water := range ir.WaterSystems {
		appendNativeWaterPreview(&frame, materialIndexes, water, opts.Time)
	}
	for _, clip := range ir.Animations {
		converted := engine.RenderAnimation{Name: clip.Name, Duration: clip.Duration}
		for _, channel := range clip.Channels {
			targetID := channel.TargetID
			if targetID == "" {
				targetID = strconv.Itoa(channel.TargetNode)
			}
			converted.Channels = append(converted.Channels, engine.RenderAnimationChannel{
				TargetID: targetID, Property: channel.Property,
				Times:         append([]float64(nil), decodedFloats(channel.Times, channel.CompressedTimes, 0)...),
				Values:        append([]float64(nil), decodedFloats(channel.Values, channel.CompressedValues, 0)...),
				Interpolation: channel.Interpolation,
			})
		}
		frame.Animations = append(frame.Animations, converted)
	}
	for _, effect := range ir.PostEffects {
		if converted, ok := renderPostEffect(effect); ok {
			frame.PostEffects = append(frame.PostEffects, converted)
		}
	}
	// The native renderer draws no optics glare, so a bloom stands in for it
	// where the scene authors none. It has neither the glare's tint nor its
	// sideways stretch.
	if optics := ir.Environment.Optics; optics.IsEnabled() && optics.Glare && !slices.ContainsFunc(frame.PostEffects, func(e engine.RenderPostEffect) bool { return e.Kind == "bloom" }) {
		intensity := optics.GlareStrength
		if intensity == 0 {
			intensity = 0.16
		}
		frame.PostEffects = append(frame.PostEffects, engine.RenderPostEffect{Kind: "bloom", Threshold: 1, Intensity: max(intensity, 0), Radius: 4})
	}
	for _, label := range ir.Labels {
		if strings.TrimSpace(label.Text) == "" {
			frame.Diagnostics = append(frame.Diagnostics, unsupported("label", label.ID, "this label has no text, so it draws nothing"))
			continue
		}
		var matrix *[16]float64
		if m, ok := groupMatrices[label.ParentNode]; ok {
			matrix = &m
		}
		if converted, ok := renderLabel(label, matrix, frame.Camera, opts); ok {
			frame.Labels = append(frame.Labels, converted)
		}
	}
	for _, sprite := range ir.Sprites {
		if strings.TrimSpace(sprite.Src) == "" {
			frame.Diagnostics = append(frame.Diagnostics, unsupported("sprite", sprite.ID, "this sprite names no image, so it draws nothing"))
			continue
		}
		var matrix *[16]float64
		if m, ok := groupMatrices[sprite.ParentNode]; ok {
			matrix = &m
		}
		if converted, ok := renderSprite(sprite, matrix, frame.Camera, opts); ok {
			converted.Src = textures.resolve(sprite.Src)
			frame.Sprites = append(frame.Sprites, converted)
		}
	}
	for _, html := range ir.HTML {
		frame.Diagnostics = append(frame.Diagnostics, unsupported("html", html.ID, "native PNG previews do not rasterize HTML surfaces yet"))
	}
	frame.Diagnostics = append(frame.Diagnostics, textures.diagnostics()...)
	frame.Diagnostics = append(frame.Diagnostics, bundle.MaterialDiagnostics(frame)...)
	if diagnostic, ok := unlitDiagnostic(&frame); ok {
		frame.Diagnostics = append(frame.Diagnostics, diagnostic)
	}
	frame.ObjectCount = len(ir.Objects) + len(ir.InstancedMeshes)
	return frame
}

// decodedFloats returns the raw stream when present, otherwise decodes the
// compressed stream compressionSceneIR emitted in its place. A stride > 1
// marks a deinterleaved stream (per-lane/per-component quantization), which
// is reinterleaved back to record order; a length that is not a whole number
// of records is left as decoded.
func decodedFloats(raw []float64, compressed []scene.CompressedArray, stride int) []float64 {
	if len(raw) > 0 || len(compressed) == 0 {
		return raw
	}
	decoded := scene.DecompressFloat64Array(compressed)
	if stride > 1 && len(decoded)%stride == 0 {
		return reinterleaveFloats(decoded, stride)
	}
	return decoded
}

func reinterleaveFloats(data []float64, stride int) []float64 {
	n := len(data) / stride
	out := make([]float64, len(data))
	for c := 0; c < stride; c++ {
		for i := 0; i < n; i++ {
			out[i*stride+c] = data[c*n+i]
		}
	}
	return out
}

func normalizeOptions(opts Options) Options {
	opts = normalizeSize(opts)
	if opts.Camera == nil {
		opts.Camera = &scene.PerspectiveCamera{Position: scene.Vec3(0, 2.5, 7), FOV: 50, Near: 0.1, Far: 100}
	}
	return opts
}

func normalizeSize(opts Options) Options {
	if opts.Width <= 0 {
		opts.Width = defaultWidth
	}
	if opts.Height <= 0 {
		opts.Height = defaultHeight
	}
	return opts
}

func renderCamera(opts Options) engine.RenderCamera {
	if opts.OrthographicCamera != nil {
		return renderOrthographicCamera(*opts.OrthographicCamera)
	}
	camera := *opts.Camera
	fov := camera.FOV
	if fov == 0 {
		fov = 50
	}
	// Public Scene3D FOV is authored in degrees; RenderBundle uses radians.
	fov = float64(fov * (math.Pi / 180))
	near, far := camera.Near, camera.Far
	if near <= 0 {
		near = 0.1
	}
	if far <= near {
		far = 100
	}
	return engine.RenderCamera{X: camera.Position.X, Y: camera.Position.Y, Z: camera.Position.Z,
		RotationX: camera.Rotation.X, RotationY: camera.Rotation.Y, RotationZ: camera.Rotation.Z,
		FOV: fov, Near: near, Far: far}
}

// renderOrthographicCamera fills in the browser runtime's clip planes. The
// renderer resolves missing edges and a zoom of zero, because they depend on the
// frame size.
func renderOrthographicCamera(camera scene.OrthographicCamera) engine.RenderCamera {
	near, far := camera.Near, camera.Far
	if near == 0 {
		near = 0.05
	}
	if far <= near {
		far = max(128, near+1)
	}
	return engine.RenderCamera{Mode: "orthographic", X: camera.Position.X, Y: camera.Position.Y, Z: camera.Position.Z,
		RotationX: camera.Rotation.X, RotationY: camera.Rotation.Y, RotationZ: camera.Rotation.Z,
		Left: camera.Left, Right: camera.Right, Top: camera.Top, Bottom: camera.Bottom, Zoom: camera.Zoom,
		Near: near, Far: far}
}

func renderEnvironment(env scene.EnvironmentIR) engine.RenderEnvironment {
	return engine.RenderEnvironment{AmbientColor: env.AmbientColor, AmbientIntensity: env.AmbientIntensity,
		SkyColor: env.SkyColor, SkyIntensity: env.SkyIntensity, GroundColor: env.GroundColor,
		GroundIntensity: env.GroundIntensity, Exposure: env.Exposure, ToneMapping: env.ToneMapping,
		EnvMap: env.EnvMap, EnvIntensity: env.EnvIntensity, EnvRotation: env.EnvRotation,
		FogColor: env.FogColor, FogDensity: env.FogDensity,
		World: &engine.RenderWorld{Sky: renderSky(env.Sky), Ocean: renderOcean(env.Ocean), Subsurface: renderSubsurface(env.HairSSS), Wind: renderWind(env.Wind),
			ClusteredLighting: env.ClusteredLighting}}
}

func renderWind(w *scene.WindIR) *engine.RenderWind {
	if w == nil {
		return nil
	}
	return &engine.RenderWind{DirectionX: w.DirectionX, DirectionZ: w.DirectionZ, Speed: w.Speed,
		Gust: w.Gust, GustScale: w.GustScale, GustSpeed: w.GustSpeed, Frequency: w.Frequency}
}

func renderInstancedWind(w *scene.InstancedWindIR) *engine.RenderInstancedWind {
	if w == nil {
		return nil
	}
	return &engine.RenderInstancedWind{Sway: w.Sway, Height: w.Height}
}

// renderSubsurface follows scene.HairSSSConfig: with no effect set, all of them run.
func renderSubsurface(c *scene.HairSSSConfig) *engine.RenderSubsurface {
	if !c.IsEnabled() || !c.Subsurface && (c.HairMarschner || c.LTCAreaLights) {
		return nil
	}
	return &engine.RenderSubsurface{ScatterRadius: c.ScatterRadius, Samples: c.SampleCount}
}

func renderOcean(o *scene.Ocean) *engine.RenderOcean {
	if o == nil {
		return nil
	}
	drawn := &engine.RenderOcean{Level: o.Level, WindDirection: o.WindDirection, WaveHeight: o.WaveHeight, WaveLength: o.WaveLength,
		Choppiness: o.Choppiness, Speed: o.Speed, DeepColor: o.DeepColor, ShallowColor: o.ShallowColor, ScatterColor: o.ScatterColor,
		FoamColor: o.FoamColor, Clarity: o.Clarity, Roughness: o.Roughness, Foam: o.Foam, Surf: o.Surf, Extent: o.Extent}
	if o.Bathymetry != nil {
		seabed := engine.RenderOceanBathymetry(*o.Bathymetry)
		drawn.Bathymetry = &seabed
	}
	if o.Reflections != nil {
		mirror := engine.RenderOceanReflections(*o.Reflections)
		drawn.Reflections = &mirror
	}
	if s := o.Spectrum; s != nil {
		waves := &engine.RenderOceanSpectrum{WindSpeed: s.WindSpeed, Fetch: s.Fetch, PeakEnhancement: s.PeakEnhancement, Spread: s.Spread,
			Swell: s.Swell, SwellDirection: s.SwellDirection, Seed: s.Seed, FoamThreshold: o.GraphParams["foamThreshold"]}
		if p := o.Presentation; p != nil {
			waves.TimeScale, waves.DriftX, waves.DriftZ, waves.TransitionSeconds = p.TimeScale, p.WaterDriftX, p.WaterDriftZ, p.TransitionSeconds
		}
		drawn.Spectrum = waves
	}
	return drawn
}

func renderSky(sky *scene.Sky) *engine.RenderSky {
	if sky == nil {
		return nil
	}
	mode := strings.ToLower(strings.TrimSpace(sky.Mode))
	if mode == "" && sky.TopColor+sky.HorizonColor+sky.BottomColor != "" {
		mode = "gradient"
	}
	if mode != "gradient" && mode != "environment" && mode != "physical" {
		return nil
	}
	out := &engine.RenderSky{Mode: mode, TopColor: sky.TopColor, HorizonColor: sky.HorizonColor, BottomColor: sky.BottomColor,
		Blur: sky.Blur, Intensity: sky.Intensity}
	if mode == "physical" {
		out.SunDirection = [3]float64{sky.SunDirection.X, sky.SunDirection.Y, sky.SunDirection.Z}
		out.Turbidity, out.Rayleigh = sky.Turbidity, sky.Rayleigh
		out.MieCoefficient, out.MieDirectionalG = sky.MieCoefficient, sky.MieDirectionalG
		out.SunDiskRadius, out.ZenithDarken = sky.SunDiskRadius, sky.ZenithDarken
		out.HorizonTint, out.HorizonTintStrength = sky.HorizonTint, sky.HorizonTintStrength
		if night := sky.Night; night != nil {
			out.Night = &engine.RenderSkyNight{StarDensity: night.StarDensity, StarBrightness: night.StarBrightness, StarSeed: night.StarSeed,
				MoonDirection: [3]float64{night.MoonDirection.X, night.MoonDirection.Y, night.MoonDirection.Z},
				MoonPhase:     night.MoonPhase, MoonRadius: night.MoonRadius, MoonIntensity: night.MoonIntensity}
		}
		if clouds := sky.Clouds; clouds != nil {
			drawn := engine.RenderSkyClouds(*clouds)
			out.Clouds = &drawn
		}
	}
	return out
}

// probeCoefficients fills missing bands with zero, as the browser does.
func probeCoefficients(authored []scene.Vector3) *[9][3]float64 {
	if len(authored) == 0 {
		return nil
	}
	var out [9][3]float64
	for i, c := range authored[:min(len(authored), len(out))] {
		out[i] = [3]float64{c.X, c.Y, c.Z}
	}
	return &out
}

// ignoresBakedLight reports authored baked light that lights nothing: textures
// that bakedLight refuses, or harmonics without all nine coefficients.
func ignoresBakedLight(light scene.EnvironmentIBL) bool {
	if light.IsZero() {
		return false
	}
	if light.Radiance.IsZero() && light.Irradiance.IsZero() && light.BRDFLUT.IsZero() {
		return len(light.SphericalHarmonics) < 9
	}
	_, ok := bakedLight(light)
	return !ok
}

// bakedLight returns the three textures of baked image light. Like the browser it
// takes them only with the BRDF model and the mip levels that the shader expects.
func bakedLight(light scene.EnvironmentIBL) (engine.RenderIBL, bool) {
	baked := engine.RenderIBL{Radiance: light.Radiance.URI, Irradiance: light.Irradiance.URI, BRDFLUT: light.BRDFLUT.URI}
	levels := len(light.RoughnessPerLevel)
	if baked.Radiance == "" || baked.Irradiance == "" || baked.BRDFLUT == "" || strings.TrimSpace(light.BRDFModel) != ibl.BRDFModel || levels == 0 || levels != light.Radiance.MipLevels {
		return engine.RenderIBL{}, false
	}
	for level, roughness := range light.RoughnessPerLevel {
		if !(math.Abs(roughness-ibl.RoughnessForLevel(level, levels)) <= 1e-6) {
			return engine.RenderIBL{}, false
		}
	}
	return baked, true
}

func materialFromObject(o scene.ObjectIR) engine.RenderMaterial {
	return newMaterial(withSpecularAA(o.SpecularAA, engine.RenderMaterial{
		Kind: o.MaterialKind, Color: o.Color, Texture: o.Texture, Wireframe: boolValue(o.Wireframe),
		BlendMode: o.BlendMode, RenderPass: o.RenderPass, Roughness: o.Roughness, Metalness: o.Metalness,
		Clearcoat: o.Clearcoat, ClearcoatRoughness: o.ClearcoatRoughness, Sheen: o.Sheen, SheenColor: o.SheenColor, SheenRoughness: o.SheenRoughness, Transmission: o.Transmission,
		Thickness: o.Thickness, AttenuationDistance: o.AttenuationDistance, AttenuationColor: o.AttenuationColor, Dispersion: o.Dispersion,
		Iridescence: o.Iridescence, IridescenceIOR: o.IridescenceIOR, IridescenceThicknessMax: o.IridescenceThicknessMax, Anisotropy: o.Anisotropy, AnisotropyRotation: o.AnisotropyRotation,
		ClearcoatRoughnessMap: o.ClearcoatRoughnessMap, ClearcoatNormalMap: o.ClearcoatNormalMap, ClearcoatNormalScale: o.ClearcoatNormalScale,
		SheenColorMap: o.SheenColorMap, SheenRoughnessMap: o.SheenRoughnessMap,
		IridescenceThicknessMin: o.IridescenceThicknessMin, IridescenceThicknessMap: o.IridescenceThicknessMap,
		AnisotropyMap: o.AnisotropyMap, TransmissionMap: o.TransmissionMap, ThicknessMap: o.ThicknessMap,
		IOR: o.IOR, SpecularIntensity: o.SpecularIntensity, SpecularColor: o.SpecularColor,
		NormalMap: o.NormalMap, RoughnessMap: o.RoughnessMap, MetalnessMap: o.MetalnessMap, EmissiveMap: o.EmissiveMap,
		ORMMap: o.ORMMap, HeightMap: o.HeightMap, ParallaxScale: o.ParallaxScale,
		OcclusionMap: o.OcclusionMap, OcclusionStrength: o.OcclusionStrength,
		SpecularIntensityMap: o.SpecularIntensityMap, SpecularColorMap: o.SpecularColorMap,
		Subsurface: o.Subsurface, DiffuseTransmission: o.DiffuseTransmission, DiffuseTransmissionColor: o.DiffuseTransmissionColor,
		DiffuseTransmissionMap: o.DiffuseTransmissionMap, DiffuseTransmissionColorMap: o.DiffuseTransmissionColorMap,
		CustomVertex: o.CustomVertex, CustomFragment: o.CustomFragment, CustomVertexWGSL: o.CustomVertexWGSL,
		CustomFragmentWGSL: o.CustomFragmentWGSL, CustomUniforms: o.CustomUniforms,
		ShaderBackend: o.ShaderBackend, ShaderLayout: o.ShaderLayout,
		DoubleSided: boolValue(o.DoubleSided), EmissiveColor: o.EmissiveColor, NormalScale: o.NormalScale,
		RimColor: o.RimColor, RimPower: o.RimPower, RimStrength: o.RimStrength,
	}), o.Opacity, o.Emissive, o.AlphaCutoff)
}

func materialFromInstance(m scene.InstancedMeshIR) engine.RenderMaterial {
	return newMaterial(withSpecularAA(m.SpecularAA, engine.RenderMaterial{
		Kind: m.MaterialKind, Color: m.Color, Texture: m.Texture, Wireframe: boolValue(m.Wireframe),
		BlendMode: m.BlendMode, RenderPass: m.RenderPass, Roughness: m.Roughness, Metalness: m.Metalness,
		Clearcoat: m.Clearcoat, ClearcoatRoughness: m.ClearcoatRoughness, Sheen: m.Sheen, SheenColor: m.SheenColor, SheenRoughness: m.SheenRoughness, Transmission: m.Transmission,
		Thickness: m.Thickness, AttenuationDistance: m.AttenuationDistance, AttenuationColor: m.AttenuationColor, Dispersion: m.Dispersion,
		Iridescence: m.Iridescence, IridescenceIOR: m.IridescenceIOR, IridescenceThicknessMax: m.IridescenceThicknessMax, Anisotropy: m.Anisotropy, AnisotropyRotation: m.AnisotropyRotation,
		ClearcoatRoughnessMap: m.ClearcoatRoughnessMap, ClearcoatNormalMap: m.ClearcoatNormalMap, ClearcoatNormalScale: m.ClearcoatNormalScale,
		SheenColorMap: m.SheenColorMap, SheenRoughnessMap: m.SheenRoughnessMap,
		IridescenceThicknessMin: m.IridescenceThicknessMin, IridescenceThicknessMap: m.IridescenceThicknessMap,
		AnisotropyMap: m.AnisotropyMap, TransmissionMap: m.TransmissionMap, ThicknessMap: m.ThicknessMap,
		IOR: m.IOR, SpecularIntensity: m.SpecularIntensity, SpecularColor: m.SpecularColor,
		NormalMap: m.NormalMap, RoughnessMap: m.RoughnessMap, MetalnessMap: m.MetalnessMap, EmissiveMap: m.EmissiveMap,
		ORMMap: m.ORMMap, HeightMap: m.HeightMap, ParallaxScale: m.ParallaxScale,
		OcclusionMap: m.OcclusionMap, OcclusionStrength: m.OcclusionStrength,
		SpecularIntensityMap: m.SpecularIntensityMap, SpecularColorMap: m.SpecularColorMap,
		DiffuseTransmission: m.DiffuseTransmission, DiffuseTransmissionColor: m.DiffuseTransmissionColor,
		DiffuseTransmissionMap: m.DiffuseTransmissionMap, DiffuseTransmissionColorMap: m.DiffuseTransmissionColorMap,
		CustomVertex: m.CustomVertex, CustomFragment: m.CustomFragment, CustomVertexWGSL: m.CustomVertexWGSL,
		CustomFragmentWGSL: m.CustomFragmentWGSL, CustomUniforms: m.CustomUniforms,
		ShaderBackend: m.ShaderBackend, ShaderLayout: m.ShaderLayout,
		DoubleSided: boolValue(m.DoubleSided), EmissiveColor: m.EmissiveColor, NormalScale: m.NormalScale,
	}), m.Opacity, m.Emissive, m.AlphaCutoff)
}

func withSpecularAA(aa *scene.GeometricSpecularAA, material engine.RenderMaterial) engine.RenderMaterial {
	if aa != nil {
		material.SpecularAAVariance, material.SpecularAAThreshold = aa.Variance, aa.Threshold
	}
	return material
}

// previewUnitFactor passes an authored occlusion or specular strength through only
// when the native runtime can honour it verbatim: finite and within [0, 1],
// with an explicit zero preserved. Anything else is dropped so the renderer
// falls back to its own default of 1, and the JSON material key stays
// marshallable and stable. The value is snapshotted into a fresh pointer so
// later mutation of the IR field cannot retroactively invalidate a material
// that was already keyed.
func previewUnitFactor(v *float64) *float64 {
	if v == nil {
		return nil
	}
	f := *v
	if math.IsNaN(f) || math.IsInf(f, 0) || f < 0 || f > 1 {
		return nil
	}
	return &f
}

// previewSpecularColor passes an authored linear RGB specular colour through
// only when every channel is finite and non-negative; zero and HDR values
// above 1 are honoured. Any invalid channel drops the whole pointer so the
// renderer falls back to linear white. Like previewUnitFactor the
// array is snapshotted, so later mutation of the IR cannot change a material
// after its key was minted.
func previewSpecularColor(c *[3]float64) *[3]float64 {
	if c == nil {
		return nil
	}
	out := [3]float64{}
	for i, ch := range c {
		if math.IsNaN(ch) || math.IsInf(ch, 0) || ch < 0 {
			return nil
		}
		out[i] = ch
	}
	return &out
}

// previewIOR passes an authored IOR through only when the native runtime can
// honor it verbatim. Non-finite, negative, or strictly sub-unity values
// normalize to the default at the shader boundary; dropping them here keeps
// the JSON material key marshallable and stable instead of letting a NaN
// empty it. An explicit zero is honored (it derives F0 = 1), and absence is
// preserved so an override boundary never synthesizes a default over an
// asset's own authored IOR.
func previewIOR(ior *float64) *float64 {
	if ior == nil {
		return nil
	}
	v := *ior
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return nil
	}
	if v < 1 && v != 0 {
		return nil
	}
	return ior
}

func newMaterial(m engine.RenderMaterial, opacity, emissive *float64, cutoff scene.AlphaCutoff) engine.RenderMaterial {
	if m.Kind == "" {
		m.Kind = "standard"
	}
	if m.Color == "" {
		m.Color = "#ffffff"
	}
	// The kinds that the browser runtime gives an opacity and a glow of their own.
	m.Opacity = 1
	switch strings.ToLower(strings.TrimSpace(m.Kind)) {
	case "ghost":
		m.Opacity, m.Emissive = 0.42, 0.12
	case "glass":
		m.Opacity, m.Emissive = 0.28, 0.08
	case "glow":
		m.Opacity, m.Emissive = 0.92, 0.42
	}
	if opacity != nil {
		m.Opacity = *opacity
		// The bundle reads an opacity of zero as unset, unless a blend mode says
		// that the mesh is see-through.
		if m.Opacity <= 0 && m.BlendMode == "" && m.RenderPass == "" {
			m.BlendMode = "alpha"
		}
	}
	if emissive != nil {
		m.Emissive = *emissive
	}
	m.IOR = previewIOR(m.IOR)
	m.SpecularIntensity = previewUnitFactor(m.SpecularIntensity)
	m.SpecularColor = previewSpecularColor(m.SpecularColor)
	m.OcclusionStrength = previewUnitFactor(m.OcclusionStrength)
	if !(m.ParallaxScale > 0) || math.IsInf(m.ParallaxScale, 0) {
		m.ParallaxScale = 0
	} else if m.ParallaxScale > 0.15 {
		m.ParallaxScale = 0.15
	}
	if m.ORMMap != "" {
		m.OcclusionMap, m.RoughnessMap, m.MetalnessMap = "", "", ""
	}
	m.AlphaCutoff, _ = cutoff.Value()
	return keyedMaterial(m)
}

// Resolve all sources against the same roots before caching the material.
// Packed ORM overrides the individual channel maps, so skip those files.
func (r *textureResolver) material(m engine.RenderMaterial) engine.RenderMaterial {
	if len(r.roots) == 0 {
		return m
	}
	changed := false
	for _, source := range [...]*string{&m.Texture, &m.NormalMap, &m.RoughnessMap, &m.MetalnessMap, &m.EmissiveMap, &m.ORMMap, &m.HeightMap, &m.OcclusionMap, &m.SpecularColorMap, &m.SpecularIntensityMap, &m.DiffuseTransmissionMap, &m.DiffuseTransmissionColorMap} {
		if *source == "" {
			continue
		}
		if resolved := r.resolve(*source); resolved != *source {
			*source = resolved
			changed = true
		}
	}
	if !changed {
		return m
	}
	return keyedMaterial(m)
}

func keyedMaterial(m engine.RenderMaterial) engine.RenderMaterial {
	m.Key = ""
	keyBytes, _ := json.Marshal(m)
	m.Key = string(keyBytes)
	return m
}

func ensureMaterial(frame *engine.RenderBundle, indexes map[string]int, material engine.RenderMaterial) int {
	if index, ok := indexes[material.Key]; ok {
		return index
	}
	index := len(frame.Materials)
	frame.Materials = append(frame.Materials, material)
	indexes[material.Key] = index
	return index
}

func objectMatrix(o scene.ObjectIR) []float64 {
	sx, sy, sz := resolvedScaleComponents(o.ScaleX, o.ScaleY, o.ScaleZ)
	return composeParentMatrix(o.ParentMatrix, trsMatrix(o.X, o.Y, o.Z, o.RotationX, o.RotationY, o.RotationZ, sx, sy, sz))
}

func resolvedScaleComponents(x, y, z float64) (float64, float64, float64) {
	if x == 0 {
		x = 1
	}
	if y == 0 {
		y = 1
	}
	if z == 0 {
		z = 1
	}
	return x, y, z
}

func composeParentMatrix(parent, local []float64) []float64 {
	if len(parent) != 16 {
		return local
	}
	out := make([]float64, 16)
	for column := 0; column < 4; column++ {
		for row := 0; row < 4; row++ {
			out[column*4+row] = float64(parent[row]*local[column*4]) +
				float64(parent[4+row]*local[column*4+1]) +
				float64(parent[8+row]*local[column*4+2]) +
				float64(parent[12+row]*local[column*4+3])
		}
	}
	return out
}

func trsMatrix(x, y, z, rx, ry, rz, sx, sy, sz float64) []float64 {
	cx, sxn := det.Cos(rx), det.Sin(rx)
	cy, syn := det.Cos(ry), det.Sin(ry)
	cz, szn := det.Cos(rz), det.Sin(rz)
	// Column-major Rz*Ry*Rx with scale applied to each basis column.
	return []float64{
		float64((cz * cy) * sx), float64((szn * cy) * sx), float64((-syn) * sx), 0,
		float64((float64(cz*syn*sxn) - float64(szn*cx)) * sy), float64((float64(szn*syn*sxn) + float64(cz*cx)) * sy), float64((cy * sxn) * sy), 0,
		float64((float64(cz*syn*cx) + float64(szn*sxn)) * sz), float64((float64(szn*syn*cx) - float64(cz*sxn)) * sz), float64((cy * cx) * sz), 0,
		x, y, z, 1,
	}
}

// maxGeneratedPoints is the budget of the browser runtime for a procedural cloud.
const maxGeneratedPoints = 1000000

// expandPoints fills what a record leaves out: the count, and the points of a
// procedural cloud.
func expandPoints(points *scene.PointsIR) {
	if g := points.Generator; g != nil && len(points.Positions) == 0 && points.Count <= maxGeneratedPoints {
		positions, sizes := scene.PointsGenerator{
			Kind: g.Kind, Seed: g.Seed, Stride: g.Stride,
			OffsetX: g.OffsetX, OffsetY: g.OffsetY, OffsetZ: g.OffsetZ, OffsetSize: g.OffsetSize,
			Center: scene.Vec3(g.CenterX, g.CenterY, g.CenterZ), Extent: scene.Vec3(g.ExtentX, g.ExtentY, g.ExtentZ),
			SizeMin: g.SizeMin, SizeMax: g.SizeMax, SizeExponent: g.SizeExp,
		}.Generate(points.Count)
		points.Positions = make([]float64, 0, len(positions)*3)
		for _, p := range positions {
			points.Positions = append(points.Positions, p.X, p.Y, p.Z)
		}
		if len(points.Sizes) == 0 {
			points.Sizes = sizes
		}
	}
	if points.Count == 0 {
		points.Count = len(points.Positions) / 3
	}
}

// transformPointPositions moves the points into the world. The spin turns the
// cloud around its own axes before the other transforms.
func transformPointPositions(points scene.PointsIR, seconds float64) []float64 {
	if len(points.Positions) == 0 {
		return nil
	}
	matrix := composeParentMatrix(points.ParentMatrix, trsMatrix(points.X, points.Y, points.Z, points.RotationX, points.RotationY, points.RotationZ, 1, 1, 1))
	if points.SpinX != 0 || points.SpinY != 0 || points.SpinZ != 0 {
		matrix = composeParentMatrix(matrix, trsMatrix(0, 0, 0, float64(points.SpinX*seconds), float64(points.SpinY*seconds), float64(points.SpinZ*seconds), 1, 1, 1))
	}
	out := make([]float64, len(points.Positions))
	copy(out, points.Positions)
	for index := 0; index+2 < len(out); index += 3 {
		x, y, z := out[index], out[index+1], out[index+2]
		out[index] = float64(matrix[0]*x) + float64(matrix[4]*y) + float64(matrix[8]*z) + matrix[12]
		out[index+1] = float64(matrix[1]*x) + float64(matrix[5]*y) + float64(matrix[9]*z) + matrix[13]
		out[index+2] = float64(matrix[2]*x) + float64(matrix[6]*y) + float64(matrix[10]*z) + matrix[14]
	}
	return out
}

// instanceColors gives every instance a color. A short list repeats its last
// color, as in the browser.
func instanceColors(colors []string, count int) []float64 {
	if len(colors) == 0 || count <= 0 {
		return nil
	}
	out := colorsToFloats(colors[:min(len(colors), count)])
	last := out[len(out)-4:]
	for len(out) < count*4 {
		out = append(out, last...)
	}
	return out
}

func colorsToFloats(colors []string) []float64 {
	if len(colors) == 0 {
		return nil
	}
	out := make([]float64, 0, len(colors)*4)
	for _, value := range colors {
		r, g, b, a := parseColor(value)
		out = append(out, r, g, b, a)
	}
	return out
}

// parseColor reads any CSS color, also hex digits without "#". Anything else is white.
func parseColor(value string) (r, g, b, a float64) {
	rgba, ok := csscolor.Parse(value)
	if !ok {
		rgba, ok = csscolor.Parse("#" + strings.TrimSpace(value))
	}
	if !ok {
		return 1, 1, 1, 1
	}
	return rgba[0], rgba[1], rgba[2], rgba[3]
}

func renderPostEffect(effect scene.PostEffectIR) (engine.RenderPostEffect, bool) {
	data, err := json.Marshal(effect)
	if err != nil {
		return engine.RenderPostEffect{}, false
	}
	return renderPostEffectJSON(data)
}

func renderPostEffectJSON(data []byte) (engine.RenderPostEffect, bool) {
	var out engine.RenderPostEffect
	if err := json.Unmarshal(data, &out); err != nil || out.Kind == "" {
		return engine.RenderPostEffect{}, false
	}
	// Preserve effect-specific numeric fields in Params as the native post-FX
	// implementations read those for DOF, vignette, SSAO, and color grading.
	var raw map[string]any
	if json.Unmarshal(data, &raw) == nil {
		out.Params = make(map[string]float64)
		//gosx:allow map-range copies each parameter independently into a map
		for key, value := range raw {
			if n, ok := value.(float64); ok {
				out.Params[key] = n
			}
			if value == true {
				out.Params[key] = 1
			}
		}
		if len(out.Params) == 0 {
			out.Params = nil
		}
	}
	return out, true
}

func unsupported(feature, id, message string) engine.RenderDiagnostic {
	return engine.RenderDiagnostic{Severity: "warning", Code: "scene.preview.unsupported_" + feature,
		Message: message, Backend: "headless", Target: id}
}

func resolveShader(inline, ref string, library map[string]string) string {
	if inline != "" {
		return inline
	}
	return library[ref]
}

func cloneAttributes(in map[string][]float64) map[string][]float64 {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string][]float64, len(in))
	//gosx:allow map-range copies each entry independently into a map
	for key, value := range in {
		out[key] = append([]float64(nil), value...)
	}
	return out
}

func boolValue(value *bool) bool { return value != nil && *value }

func defaultOpacity(value float64) float64 {
	if value == 0 {
		return 1
	}
	return value
}

func cloneRGBA(src *image.RGBA) *image.RGBA {
	if src == nil {
		return nil
	}
	out := image.NewRGBA(src.Rect)
	copy(out.Pix, src.Pix)
	return out
}
