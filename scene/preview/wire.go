package preview

import (
	"math"
	"strings"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/geom"
)

// drawsAsWire reports whether an object is drawn as an outline. The browser
// runtime fills a textured plane even when its material asks for a wireframe.
func drawsAsWire(object scene.ObjectIR, vertices *engine.RenderMeshVertices) bool {
	kind := geom.NormalizeKind(object.Kind)
	return boolValue(object.Wireframe) && (kind != "" || vertices != nil) && (kind != geom.KindPlane || strings.TrimSpace(object.Texture) == "")
}

// appendWire adds the outline of an object to the world line stream. Lines hold
// a finished color per vertex, lit as in the browser runtime.
func appendWire(frame *engine.RenderBundle, object scene.ObjectIR, vertices *engine.RenderMeshVertices, materialIndex int) {
	params := geom.Normalize(geom.Params{
		Kind: object.Kind, Size: object.Size, Width: object.Width, Height: object.Height, Depth: object.Depth,
		Radius: object.Radius, RadiusTop: object.RadiusTop, RadiusBottom: object.RadiusBottom, Tube: object.Tube,
		Segments: object.Segments, RadialSegments: object.RadialSegments, TubularSegments: object.TubularSegments,
	})
	segments, normals := vertexWire(vertices)
	if vertices == nil {
		segments = geom.Wire(params)
	}
	matrix := objectMatrix(object)
	material := frame.Materials[materialIndex]
	first := len(frame.WorldPositions) / 3
	for i, segment := range segments {
		for end, local := range segment {
			normal := [3]float64{}
			if vertices != nil {
				normal = normals[i][end]
			} else {
				normal = wireNormal(params, local)
			}
			world := transformVec(matrix, local, 1)
			color := wireColor(material, frame.Lights, frame.Environment, world, normalMatrixApply(matrix, normal))
			frame.WorldPositions = append(frame.WorldPositions, world[:]...)
			frame.WorldColors = append(frame.WorldColors, color[:]...)
		}
	}
	frame.WorldVertexCount = len(frame.WorldPositions) / 3
	frame.Objects = append(frame.Objects, engine.RenderObject{
		ID: object.ID, Kind: object.Kind, MaterialIndex: materialIndex, VertexOffset: first, VertexCount: len(segments) * 2,
	})
}

// vertexWire returns the edges of every triangle and the normal at each end. The
// browser runtime draws them over the filled mesh.
func vertexWire(v *engine.RenderMeshVertices) (segments, normals []geom.Segment) {
	if v == nil {
		return nil, nil
	}
	source := len(v.Positions) / 3
	count := source - source%3
	if len(v.Indices) > 0 {
		count = len(v.Indices)
	}
	corner := func(i int) (at, normal [3]float64) {
		if len(v.Indices) > 0 {
			i = int(v.Indices[i])
		}
		return [3]float64(v.Positions[i*3 : i*3+3]), [3]float64(v.Normals[i*3 : i*3+3])
	}
	for i := 0; i < count; i += 3 {
		for edge := range 3 {
			from, fromNormal := corner(i + edge)
			to, toNormal := corner(i + (edge+1)%3)
			segments = append(segments, geom.Segment{from, to})
			normals = append(normals, geom.Segment{fromNormal, toNormal})
		}
	}
	return segments, normals
}

// wireNormal guesses a normal for a point of an outline, by the rules of
// sceneObjectLocalNormal in the browser runtime.
func wireNormal(params geom.Params, p [3]float64) [3]float64 {
	half := [3]float64{params.Width / 2, params.Height / 2, params.Depth / 2}
	switch params.Kind {
	case geom.KindPlane:
		return [3]float64{0, 1, 0}
	case geom.KindSphere:
		return unitVec(p)
	case geom.KindPyramid:
		return unitVec([3]float64{p[0] / half[0], p[1]/half[1] + 0.35, p[2] / half[2]})
	case geom.KindCube:
		half = [3]float64{params.Size / 2, params.Size / 2, params.Size / 2}
	case geom.KindCylinder, geom.KindCone, geom.KindTorus, geom.KindTorusKnot:
		// The browser runtime measures these against a box of the object's own
		// width, height and depth, which their geometry does not set.
		half = [3]float64{0.6, params.Height / 2, 0.6}
		if params.Height == 0 {
			half[1] = 0.6
		}
	}
	axis, most := 0, -1.0
	for i := range p {
		if reach := math.Abs(p[i] / half[i]); reach > most {
			axis, most = i, reach
		}
	}
	var out [3]float64
	out[axis] = math.Copysign(1, p[axis])
	return out
}

// wireColor lights one vertex by the rules of sceneLitColorRGBA in the browser
// runtime. The renderer applies the opacity and the tint of the material kind.
func wireColor(material engine.RenderMaterial, lights []engine.RenderLight, env engine.RenderEnvironment, at, normal [3]float64) [4]float64 {
	r, g, b, a := parseColor(material.Color)
	if len(lights) == 0 && env.AmbientIntensity <= 0 && env.SkyIntensity <= 0 && env.GroundIntensity <= 0 {
		return [4]float64{r, g, b, a}
	}
	if normal == ([3]float64{}) {
		normal = [3]float64{0, 1, 0}
	}
	upper := clampUnit(float64(normal[1]*0.5) + 0.5)
	var light [3]float64
	add := func(color [3]float64, amount float64) {
		for i := range light {
			light[i] += float64(color[i] * amount)
		}
	}
	add(colorOr(env.AmbientColor, [3]float64{1, 1, 1}), math.Max(env.AmbientIntensity, 0))
	add(colorOr(env.SkyColor, skyDefault), float64(math.Max(env.SkyIntensity, 0)*upper))
	add(colorOr(env.GroundColor, groundDefault), float64(math.Max(env.GroundIntensity, 0)*(1-upper)))
	for i := range lights {
		addWireLight(add, &lights[i], at, normal, upper)
	}
	exposure := env.Exposure
	if exposure == 0 {
		exposure = 1
	}
	out := [4]float64{r, g, b, a}
	for i := range light {
		out[i] = clampUnit(float64(out[i] * (clampUnit(material.Emissive) + 0.06 + float64(light[i]*exposure))))
	}
	return out
}

var (
	skyDefault    = [3]float64{0.88, 0.94, 1}
	groundDefault = [3]float64{0.12, 0.16, 0.22}
)

func addWireLight(add func([3]float64, float64), light *engine.RenderLight, at, normal [3]float64, upper float64) {
	kind := strings.ToLower(strings.TrimSpace(light.Kind))
	color := colorOr(light.Color, [3]float64{0.953, 0.984, 1})
	intensity := light.Intensity
	if intensity == 0 {
		intensity = wireLightIntensity(kind)
	}
	direction := [3]float64{light.DirectionX, light.DirectionY, light.DirectionZ}
	switch kind {
	case "ambient", "light-probe":
		add(color, intensity)
	case "hemisphere":
		add(color, float64(intensity*upper))
		add(colorOr(light.GroundColor, groundDefault), float64(intensity*(1-upper)))
	case "directional":
		if direction == ([3]float64{}) {
			direction = [3]float64{0.35, -1, -0.4}
		}
		add(color, float64(intensity*math.Max(-dotVec(normal, unitVec(direction)), 0)))
	case "point", "spot", "rect-area":
		offset := [3]float64{light.X - at[0], light.Y - at[1], light.Z - at[2]}
		distance := math.Max(math.Sqrt(dotVec(offset, offset)), 0.0001)
		toLight := unitVec(offset)
		amount := float64(intensity * math.Max(dotVec(normal, toLight), 0))
		amount = float64(amount * wireFalloff(light, distance))
		if kind == "spot" {
			if direction == ([3]float64{}) {
				direction[1] = -1
			}
			angle := light.Angle
			if angle <= 0 {
				angle = math.Pi / 6
			}
			outer := det.Cos(angle)
			width := math.Max(0.001, det.Cos(float64(angle*(1-clampUnit(light.Penumbra))))-outer)
			amount = float64(amount * clampUnit((-dotVec(toLight, unitVec(direction))-outer)/width))
		}
		add(color, amount)
	}
}

// wireLightIntensity is sceneDefaultLightIntensity in the browser runtime.
func wireLightIntensity(kind string) float64 {
	switch kind {
	case "ambient":
		return 0.28
	case "point":
		return 1.1
	case "rect-area":
		return 1.4
	case "light-probe":
		return 0.25
	}
	return 1
}

// wireFalloff fades a light to nothing at its range. The browser runtime gives a
// light without a range 6.5 units, and a light without a decay 1.35.
func wireFalloff(light *engine.RenderLight, distance float64) float64 {
	reach, decay := light.Range, light.Decay
	if reach <= 0 {
		reach = 6.5
	}
	if decay == 0 {
		decay = 1.35
	}
	return det.Pow(clampUnit(1-distance/reach), math.Max(decay, 0.1))
}

func colorOr(value string, fallback [3]float64) [3]float64 {
	if strings.TrimSpace(value) == "" {
		return fallback
	}
	r, g, b, _ := parseColor(value)
	return [3]float64{r, g, b}
}

func clampUnit(v float64) float64 { return math.Min(math.Max(v, 0), 1) }

func dotVec(a, b [3]float64) float64 {
	return float64(a[0]*b[0]) + float64(a[1]*b[1]) + float64(a[2]*b[2])
}

func unitVec(v [3]float64) [3]float64 {
	length := math.Sqrt(dotVec(v, v))
	if length == 0 {
		return [3]float64{}
	}
	return [3]float64{v[0] / length, v[1] / length, v[2] / length}
}

// transformVec applies a column-major matrix. Pass 1 for a point and 0 for a
// direction.
func transformVec(m []float64, v [3]float64, w float64) [3]float64 {
	var out [3]float64
	for row := range out {
		out[row] = float64(m[row]*v[0]) + float64(m[4+row]*v[1]) + float64(m[8+row]*v[2]) + float64(m[12+row]*w)
	}
	return out
}

// normalMatrixApply turns a normal with the inverse transpose of the matrix, so
// that it stays at a right angle to a stretched surface.
func normalMatrixApply(m []float64, n [3]float64) [3]float64 {
	x, y, z := [3]float64{m[0], m[1], m[2]}, [3]float64{m[4], m[5], m[6]}, [3]float64{m[8], m[9], m[10]}
	yz, zx, xy := crossVec(y, z), crossVec(z, x), crossVec(x, y)
	sign := math.Copysign(1, dotVec(x, yz))
	var out [3]float64
	for i := range out {
		out[i] = float64(sign * (float64(yz[i]*n[0]) + float64(zx[i]*n[1]) + float64(xy[i]*n[2])))
	}
	return unitVec(out)
}

func crossVec(a, b [3]float64) [3]float64 {
	return [3]float64{
		float64(a[1]*b[2]) - float64(a[2]*b[1]),
		float64(a[2]*b[0]) - float64(a[0]*b[2]),
		float64(a[0]*b[1]) - float64(a[1]*b[0]),
	}
}
