package deformable

import (
	"encoding/json"
	"fmt"
	"math"
	"sync"

	_ "embed"

	"m31labs.dev/gosx/scene"
)

// studioIBLJSON is the prefiltered studio environment, generated separately
// (not by this file) and embedded so the demo carries no extra asset path.
//
//go:embed studio_ibl.json
var studioIBLJSON []byte

var studioIBLValue = sync.OnceValue(func() scene.EnvironmentIBL {
	var parsed scene.EnvironmentIBL
	if err := json.Unmarshal(studioIBLJSON, &parsed); err != nil {
		panic(fmt.Sprintf("corrupted embedded studio IBL JSON: %v", err))
	}
	return parsed
})

// studioIBL parses the embedded IBL document once and caches it for every
// configureStudio call. A corrupted embedded document panics rather than
// silently falling back to a zero environment.
func studioIBL() scene.EnvironmentIBL {
	return studioIBLValue()
}

// Cinematic studio treatment applied over the scene built by scene.go.
//
// scene.go owns geometry, colliders, animation and the base three-point
// rig. configureStudio only retunes values on the nodes and environment
// that already exist: it adds no geometry (so no collider, clipping or
// z-fighting surface), no post effects and no extra lights. The single
// shadow-casting light stays the studio key; the rim becomes a grazing
// edge light and the environment ground term becomes the bounce fill.

const (
	studioVerticalFOV    = 36.0 // degrees, matches scene.go
	studioMinFill        = 0.68 // silhouette height / frame height
	studioMaxFill        = 0.76
	studioDefaultFill    = 0.72
	studioFloorID        = "floor-deformables"
	studioKeyID          = "studio-key"
	studioRimID          = "studio-rim"
	studioShadowSize     = 2048
	studioShadowBias     = 0.00045
	studioShadowSoftness = 0.19
	studioEnvIntensity   = 0.7
	studioFloorRadius    = 16.0
	studioShadowDistPad  = 3.0
)

// studioFraming is the per-preset photographic plan. Height is the
// vertical extent of the silhouette that must read on screen (including
// the animated prop at the top of its travel); Width is its horizontal
// extent, used only to widen the portrait FOV so wide subjects keep
// their sides on a phone. Azimuth is measured from the front (+Z)
// toward +X; the three-quarter angles below swing the camera far enough
// around that the hero sphere and brass arm parallax away from the
// cloth instead of eclipsing it.
type studioFraming struct {
	Target   scene.Vector3
	Height   float64
	Width    float64
	Fill     float64 // silhouette height as a fraction of frame height
	Azimuth  float64 // degrees from +Z toward +X
	ElevDeg  float64 // degrees above the horizontal plane through the target
	Portrait float64 // vertical FOV (deg) served to portrait viewports
}

func studioFramingFor(preset string) studioFraming {
	switch preset {
	case PresetClothFold:
		// Low wide drape; the fold crest is the silhouette top.
		return studioFraming{Target: scene.Vector3{X: 0, Y: 0.66, Z: 0}, Height: 1.35, Width: 2.6, Fill: 0.70, Azimuth: 44, ElevDeg: 17, Portrait: 50}
	case PresetTrampolineDrop:
		// Cannonball apex to floor is the tall axis; rim is the wide axis.
		return studioFraming{Target: scene.Vector3{X: 0, Y: 0.98, Z: 0}, Height: 2.35, Width: 3.2, Fill: 0.72, Azimuth: 42, ElevDeg: 20, Portrait: 54}
	case PresetJellyDrop:
		// Cube top at rest height; keep headroom for the rebound squash.
		return studioFraming{Target: scene.Vector3{X: 0, Y: 0.92, Z: 0}, Height: 1.85, Width: 1.5, Fill: 0.70, Azimuth: 46, ElevDeg: 18, Portrait: 47}
	case PresetSquishyBar:
		// Horizontal bar: width is the constraint, so aim a touch looser
		// vertically and give portrait the widest safety margin.
		return studioFraming{Target: scene.Vector3{X: 0, Y: 1.02, Z: 0}, Height: 1.70, Width: 3.4, Fill: 0.68, Azimuth: 46, ElevDeg: 16, Portrait: 56}
	case PresetCrushShell:
		// Plate apex (top of travel) to floor.
		return studioFraming{Target: scene.Vector3{X: 0, Y: 0.86, Z: 0}, Height: 1.95, Width: 2.2, Fill: 0.71, Azimuth: 44, ElevDeg: 19, Portrait: 50}
	default: // PresetHeroCape and any unknown slug
		// Hanging cape with sphere/arm in front of it: the most oblique
		// three-quarter view, so the sphere and brass arm separate
		// laterally from the cloth rather than covering it.
		return studioFraming{Target: scene.Vector3{X: 0, Y: 1.15, Z: 0}, Height: 2.05, Width: 2.3, Fill: 0.73, Azimuth: 40, ElevDeg: 14, Portrait: 50}
	}
}

// studioDistance returns the target-to-camera distance at which Height
// fills Fill of the vertical frame at the given vertical FOV.
func studioDistance(height, fill, fovDeg float64) float64 {
	if height <= 0 || fill <= 0 || fovDeg <= 0 || fovDeg >= 180 {
		return 0
	}
	return height / (2 * fill * math.Tan(fovDeg*math.Pi/360))
}

// studioPosition places the camera on the framing sphere around target.
func studioPosition(f studioFraming, distance float64) scene.Vector3 {
	az := f.Azimuth * math.Pi / 180
	el := f.ElevDeg * math.Pi / 180
	horizontal := distance * math.Cos(el)
	return scene.Vector3{
		X: f.Target.X + horizontal*math.Sin(az),
		Y: f.Target.Y + distance*math.Sin(el),
		Z: f.Target.Z + horizontal*math.Cos(az),
	}
}

// studioMood is one art-directed lighting look. Floor is shared with the
// sky horizon so the plinth edge dissolves into the backdrop instead of
// reading as a harsh charcoal disc; Bottom carries the falloff below it.
type studioMood struct {
	KeyColor   string
	KeyDir     scene.Vector3 // travel direction of the key light
	KeyLux     float64
	RimColor   string
	RimDir     scene.Vector3 // near-horizontal: grazing edge light
	RimLux     float64
	Ambient    string
	AmbientLux float64
	Bounce     string // environment ground term: floor bounce fill
	BounceLux  float64
	Floor      string
	SkyTop     string
	SkyHorizon string
	SkyBottom  string
	Exposure   float64
}

func studioMoodFor(lighting string) studioMood {
	switch NormalizeLightingMood(lighting) {
	case LightingChiaroscuro: // Amber
		return studioMood{
			KeyColor: "#ffd9a0", KeyDir: scene.Vector3{X: -0.62, Y: -0.74, Z: -0.28}, KeyLux: 1.65,
			RimColor: "#ff9448", RimDir: scene.Vector3{X: 0.88, Y: -0.16, Z: 0.45}, RimLux: 0.88,
			Ambient: "#8a6a4a", AmbientLux: 0.16,
			Bounce: "#6b4d33", BounceLux: 0.30,
			Floor: "#2b1d12", SkyTop: "#0a0605", SkyHorizon: "#2b1d12", SkyBottom: "#120b06",
			Exposure: 1.04,
		}
	case LightingCyberSilk: // Neon
		return studioMood{
			KeyColor: "#bfe2ff", KeyDir: scene.Vector3{X: -0.38, Y: -0.88, Z: -0.30}, KeyLux: 1.25,
			RimColor: "#ff5fa8", RimDir: scene.Vector3{X: 0.86, Y: -0.20, Z: 0.47}, RimLux: 1.13,
			Ambient: "#7186c4", AmbientLux: 0.24,
			Bounce: "#3d3a63", BounceLux: 0.34,
			Floor: "#191631", SkyTop: "#070512", SkyHorizon: "#191631", SkyBottom: "#0a0820",
			Exposure: 1.10,
		}
	default: // LightingAtelier — Daylight
		return studioMood{
			KeyColor: "#fff4e2", KeyDir: scene.Vector3{X: -0.44, Y: -0.85, Z: -0.28}, KeyLux: 1.45,
			RimColor: "#a8ccff", RimDir: scene.Vector3{X: 0.90, Y: -0.18, Z: 0.40}, RimLux: 0.60,
			Ambient: "#aebfd6", AmbientLux: 0.32,
			Bounce: "#8d99a8", BounceLux: 0.38,
			Floor: "#232c38", SkyTop: "#0b1220", SkyHorizon: "#232c38", SkyBottom: "#0e141d",
			Exposure: 1.07,
		}
	}
}

func normalizeVec3(v scene.Vector3) scene.Vector3 {
	l := math.Sqrt(v.X*v.X + v.Y*v.Y + v.Z*v.Z)
	if l == 0 {
		return v
	}
	return scene.Vector3{X: v.X / l, Y: v.Y / l, Z: v.Z / l}
}

// configureStudio applies the cinematic framing and mood to an already
// built scene. Lighting is the normalized (or raw) mood slug; unknown
// values fall back to Atelier Daylight.
func configureStudio(props *scene.Props, preset, lighting string) {
	if props == nil {
		return
	}
	mood := studioMoodFor(lighting)
	frame := studioFramingFor(preset)

	// --- Camera: three-quarter product-film framing -------------------
	fov := props.Camera.FOV
	if fov <= 0 || fov >= 180 {
		fov = studioVerticalFOV
	}
	fill := frame.Fill
	if fill < studioMinFill {
		fill = studioMinFill
	}
	if fill > studioMaxFill {
		fill = studioMaxFill
	}
	distance := studioDistance(frame.Height, fill, fov)
	props.Camera.FOV = fov
	props.Camera.PortraitFOV = frame.Portrait // wider portrait view protects the sides on mobile
	props.Camera.Near = 0.1
	props.Camera.Far = 120
	props.Camera.Position = studioPosition(frame, distance)
	props.ControlTarget = frame.Target
	props.Background = mood.SkyHorizon

	// --- Environment: sky falloff meets the floor, bounce fill --------
	props.Environment.AmbientColor = mood.Ambient
	props.Environment.AmbientIntensity = mood.AmbientLux
	props.Environment.GroundColor = mood.Bounce
	props.Environment.GroundIntensity = mood.BounceLux
	props.Environment.Exposure = mood.Exposure
	props.Environment.EnvIntensity = studioEnvIntensity
	props.Environment.IBL = studioIBL()
	props.Environment.ToneMapping = "aces"
	props.Environment.Sky = &scene.Sky{
		Mode:         "gradient",
		TopColor:     mood.SkyTop,
		HorizonColor: mood.SkyHorizon,
		BottomColor:  mood.SkyBottom,
	}

	// --- Existing nodes only: retune key, grazing rim, floor ----------
	for i, node := range props.Graph.Nodes {
		switch n := node.(type) {
		case scene.DirectionalLight:
			switch n.ID {
			case studioKeyID:
				n.Color = mood.KeyColor
				n.Intensity = mood.KeyLux
				n.Direction = normalizeVec3(mood.KeyDir)
				n.CastShadow = true // the single shadow key
				n.ShadowBias = studioShadowBias
				n.ShadowSoftness = studioShadowSoftness
				n.ShadowSize = studioShadowSize
				n.ShadowCascades = 1
				n.ShadowDistance = distance + studioShadowDistPad
				props.Graph.Nodes[i] = n
			case studioRimID:
				n.Color = mood.RimColor
				n.Intensity = mood.RimLux
				n.Direction = normalizeVec3(mood.RimDir)
				n.CastShadow = false
				props.Graph.Nodes[i] = n
			}
		case scene.Mesh:
			if n.ID == studioFloorID {
				// Same disc, same transform: only the finish changes, so
				// its colour now meets the sky at the horizon.
				n.Material = scene.StandardMaterial{
					Color:     mood.Floor,
					Roughness: 0.92,
					Metalness: 0,
				}
				n.CastShadow = false
				n.ReceiveShadow = true // protect floor shadows: receive, never cast
				if cyl, ok := n.Geometry.(scene.CylinderGeometry); ok {
					// Same disc and Y: only widen it so its edge reaches
					// the sky horizon instead of reading as a plinth.
					cyl.RadiusTop = studioFloorRadius
					cyl.RadiusBottom = studioFloorRadius
					n.Geometry = cyl
				}
				props.Graph.Nodes[i] = n
			}
		}
	}
}
