package deformable

import (
	"math"
	"strings"

	"m31labs.dev/gosx/scene"
)

const (
	PresetHeroCape       = "hero-cape"
	PresetClothFold      = "cloth-fold"
	PresetTrampolineDrop = "trampoline-drop"
	PresetJellyDrop      = "jelly-drop"
	PresetSquishyBar     = "squishy-bar"
	PresetCrushShell     = "crush-shell"

	DefaultOptimizerModel = "eos-nedo-v4-96-q8.mll"
	DefaultWeightsURL     = "/models/" + DefaultOptimizerModel
	DefaultWeightsBadge   = "Eos NeDO v4 96 · 677 KB · Q8"
	LiteOptimizerModel    = "eos-nedo-v4-32-q8.mll"
	LiteWeightsURL        = "/models/" + LiteOptimizerModel
	LiteWeightsBadge      = "Eos NeDO v4 32 · 93 KB · Q8"

	MaterialVelvetSheen  = "velvet-sheen"
	MaterialBacklitSilk  = "backlit-silk"
	MaterialHeavyWool    = "heavy-wool"
	MaterialBrushedAlloy = "brushed-alloy"

	LightingAtelier     = "atelier"
	LightingChiaroscuro = "chiaroscuro"
	LightingCyberSilk   = "cyber-silk"
)

// LightingMoodButton describes one studio lighting mood preset in the control rail.
type LightingMoodButton struct {
	Slug        string `json:"slug"`
	Label       string `json:"label"`
	Subtitle    string `json:"subtitle"`
	SwatchColor string `json:"swatchColor"`
	Active      bool   `json:"active"`
}

// MaterialPresetButton describes one fabric or metallic surface preset in the
// Movie-Look studio control rail.
type MaterialPresetButton struct {
	Slug        string `json:"slug"`
	Label       string `json:"label"`
	Subtitle    string `json:"subtitle"`
	SwatchColor string `json:"swatchColor"`
	Active      bool   `json:"active"`
}

// PresetTab describes one of the six interactive NeDO deformable presets.
type PresetTab struct {
	Slug       string `json:"slug"`
	Title      string `json:"title"`
	ShortTitle string `json:"shortTitle"`
	Kind       string `json:"kind"`
	Subtitle   string `json:"subtitle"`
	Href       string `json:"href"`
	Active     bool   `json:"active"`
}

// QualityTierButton binds a QualityLadder rung name to its NeDO iteration count K.
type QualityTierButton struct {
	Tier       string `json:"tier"`
	Label      string `json:"label"`
	Iterations int    `json:"iterations"`
	Active     bool   `json:"active"`
}

// DemoOptions holds optional runtime overrides (typically parsed from query
// parameters or interactive controls).
type DemoOptions struct {
	Preset           string
	Iterations       int
	Solver           string // "nedo" or "gd"
	CollisionMode    scene.DeformableCollisionMode
	OptimizerModel   string
	WeightsURL       string
	Friction         float64
	HasFriction      bool
	Wind             float64
	HasWind          bool
	Material         string
	Lighting         string
	MicroWrinkles    bool
	HasMicroWrinkles bool
	MotionBlur       bool
	HasMotionBlur    bool
	NeuralPost       bool
	HasNeuralPost    bool
	RenderScale      float64
	HasRenderScale   bool
}

type PresetConfig struct {
	Preset      string
	Title       string
	Summary     string
	WeightsURL  string
	Iterations  int
	Scene       scene.Props
	Tabs        []PresetTab
	TierButtons []QualityTierButton
}

// DefaultTierIterations returns the canonical QualityLadder iteration table
// shared across all NeDO deformable showcase presets.
func DefaultTierIterations() map[string]int {
	return map[string]int{
		"low":    2,
		"medium": 5,
		"high":   10,
		"ultra":  20,
	}
}

// DefaultQualityLadder returns the work-based QualityLadder rungs paired with
// DefaultTierIterations.
func DefaultQualityLadder() []scene.QualityRung {
	return []scene.QualityRung{
		{Name: "low", ComputeBudgetScale: 0.25, PointBudgetScale: 0.5, ExpensivePassCadence: 1},
		{Name: "medium", ComputeBudgetScale: 0.50, PointBudgetScale: 0.75, ExpensivePassCadence: 1},
		{Name: "high", ComputeBudgetScale: 0.75, PointBudgetScale: 1.0, ExpensivePassCadence: 1},
		{Name: "ultra", ComputeBudgetScale: 1.00, PointBudgetScale: 1.0, ExpensivePassCadence: 1},
	}
}

// NormalizePreset maps user-supplied preset slugs or aliases to a canonical
// preset ID.
func NormalizePreset(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case PresetClothFold, "fold":
		return PresetClothFold
	case PresetTrampolineDrop, "trampoline", "cannonball", "drum":
		return PresetTrampolineDrop
	case PresetJellyDrop, "jelly", "jelly-cube", "cube", "drop":
		return PresetJellyDrop
	case PresetSquishyBar, "softbody", "soft-body", "bar":
		return PresetSquishyBar
	case PresetCrushShell, "shell", "crush", "elastoplastic":
		return PresetCrushShell
	default:
		return PresetHeroCape
	}
}

// PresetIDs returns all canonical preset identifiers in tab order.
func PresetIDs() []string {
	return []string{PresetHeroCape, PresetClothFold, PresetTrampolineDrop, PresetJellyDrop, PresetSquishyBar, PresetCrushShell}
}

// MaterialPresetIDs returns all canonical Movie-Look fabric/alloy material slugs.
func MaterialPresetIDs() []string {
	return []string{
		MaterialVelvetSheen,
		MaterialBacklitSilk,
		MaterialHeavyWool,
		MaterialBrushedAlloy,
	}
}

// DefaultMaterialForPreset picks the signature Movie-Look surface for a given
// geometry preset when no explicit material query override is provided.
func DefaultMaterialForPreset(preset string) string {
	switch NormalizePreset(preset) {
	case PresetCrushShell:
		return MaterialBrushedAlloy
	case PresetTrampolineDrop, PresetJellyDrop, PresetSquishyBar:
		return MaterialBacklitSilk
	default:
		return MaterialVelvetSheen
	}
}

// NormalizeMaterialPreset maps user-supplied material slugs or aliases to one
// of the four canonical Movie-Look surface presets.
func NormalizeMaterialPreset(raw, preset string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case MaterialVelvetSheen, "velvet", "crimson", "burgundy":
		return MaterialVelvetSheen
	case MaterialBacklitSilk, "silk", "champagne", "ivory":
		return MaterialBacklitSilk
	case MaterialHeavyWool, "wool", "twill", "indigo", "slate":
		return MaterialHeavyWool
	case MaterialBrushedAlloy, "alloy", "metal", "metallic", "copper":
		return MaterialBrushedAlloy
	default:
		return DefaultMaterialForPreset(preset)
	}
}

// MaterialButtonsForPreset returns the four Movie-Look fabric/alloy preset cards
// with Active marked for activeMaterial.
func MaterialButtonsForPreset(activeMaterial string) []MaterialPresetButton {
	active := NormalizeMaterialPreset(activeMaterial, PresetHeroCape)
	buttons := []MaterialPresetButton{
		{
			Slug:        MaterialVelvetSheen,
			Label:       "Velvet Sheen",
			Subtitle:    "Charlie sheen 0.95 · backlit glow",
			SwatchColor: "#9f1d3a",
		},
		{
			Slug:        MaterialBacklitSilk,
			Label:       "Backlit Silk",
			Subtitle:    "Anisotropic spec · SSS 0.85",
			SwatchColor: "#e6d2b5",
		},
		{
			Slug:        MaterialHeavyWool,
			Label:       "Heavy Wool",
			Subtitle:    "Twill weave · deep crease AO",
			SwatchColor: "#40557a",
		},
		{
			Slug:        MaterialBrushedAlloy,
			Label:       "Brushed Alloy",
			Subtitle:    "Clearcoat metal · plastic creases",
			SwatchColor: "#cf8156",
		},
	}
	for i := range buttons {
		buttons[i].Active = buttons[i].Slug == active
	}
	return buttons
}

func materialLabelForSlug(slug string) string {
	switch slug {
	case MaterialBacklitSilk:
		return "Backlit Silk"
	case MaterialHeavyWool:
		return "Heavy Wool"
	case MaterialBrushedAlloy:
		return "Brushed Alloy"
	default:
		return "Velvet Sheen"
	}
}

// LightingMoodIDs returns all canonical studio lighting mood slugs.
func LightingMoodIDs() []string {
	return []string{
		LightingAtelier,
		LightingChiaroscuro,
		LightingCyberSilk,
	}
}

// NormalizeLightingMood maps user-supplied lighting slugs or aliases to one of
// the three canonical studio lighting moods ("atelier", "chiaroscuro", "cyber-silk").
func NormalizeLightingMood(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case LightingChiaroscuro, "golden", "dramatic", "amber":
		return LightingChiaroscuro
	case LightingCyberSilk, "cybersilk", "cyber", "neon", "rim":
		return LightingCyberSilk
	default:
		return LightingAtelier
	}
}

// LightingButtonsForMood returns the three studio lighting mood controls with
// Active marked for activeMood.
func LightingButtonsForMood(activeMood string) []LightingMoodButton {
	active := NormalizeLightingMood(activeMood)
	buttons := []LightingMoodButton{
		{
			Slug:        LightingAtelier,
			Label:       "Atelier Daylight",
			Subtitle:    "Gallery key · cool fill",
			SwatchColor: "#e2e8f0",
		},
		{
			Slug:        LightingChiaroscuro,
			Label:       "Chiaroscuro Golden",
			Subtitle:    "Warm key · deep shade",
			SwatchColor: "#f59e0b",
		},
		{
			Slug:        LightingCyberSilk,
			Label:       "Cyber-Silk Rim",
			Subtitle:    "Magenta-cyan grazing rim",
			SwatchColor: "#e879f9",
		},
	}
	for i := range buttons {
		buttons[i].Active = buttons[i].Slug == active
	}
	return buttons
}

func lightingLabelForSlug(slug string) string {
	switch slug {
	case LightingChiaroscuro:
		return "Chiaroscuro Golden"
	case LightingCyberSilk:
		return "Cyber-Silk Rim"
	default:
		return "Atelier Daylight"
	}
}

func solverABLabelForMode(solverMode string) string {
	if solverMode == "gd" {
		return "Raw GD (stretchy baseline)"
	}
	return "Trained NeDO 100K (5.5e-5)"
}

func floatPtr(v float64) *float64 {
	return &v
}

func vec3Ptr(x, y, z float64) *[3]float64 {
	v := [3]float64{x, y, z}
	return &v
}

func standardMaterialForPreset(materialSlug string) scene.StandardMaterial {
	switch materialSlug {
	case MaterialBacklitSilk:
		return scene.StandardMaterial{
			Color:              "#e6d3b8",
			Roughness:          0.28,
			Metalness:          0.06,
			Anisotropy:         0.78,
			Sheen:              0.72,
			SheenColor:         vec3Ptr(1.0, 0.94, 0.84),
			SheenRoughness:     floatPtr(0.24),
			Clearcoat:          0.16,
			ClearcoatRoughness: 0.22,
		}
	case MaterialHeavyWool:
		return scene.StandardMaterial{
			Color:          "#3d5173",
			Roughness:      0.88,
			Metalness:      0.02,
			Sheen:          0.55,
			SheenColor:     vec3Ptr(0.68, 0.78, 0.95),
			SheenRoughness: floatPtr(0.68),
		}
	case MaterialBrushedAlloy:
		return scene.StandardMaterial{
			Color:              "#cf8156",
			Roughness:          0.26,
			Metalness:          0.90,
			Anisotropy:         0.65,
			Clearcoat:          0.52,
			ClearcoatRoughness: 0.16,
			Sheen:              0.12,
			SheenColor:         vec3Ptr(1.0, 0.82, 0.68),
			SheenRoughness:     floatPtr(0.45),
		}
	default:
		return scene.StandardMaterial{
			Color:          "#8e1c36",
			Roughness:      0.74,
			Metalness:      0.03,
			Sheen:          0.95,
			SheenColor:     vec3Ptr(1.0, 0.48, 0.58),
			SheenRoughness: floatPtr(0.36),
		}
	}
}

// TabsForPreset returns navigation tab descriptors with Active marked for preset.
func TabsForPreset(preset string) []PresetTab {
	active := NormalizePreset(preset)
	tabs := []PresetTab{
		{
			Slug:       PresetHeroCape,
			Title:      "Hero Cloth (DAT)",
			ShortTitle: "Hero Cloth",
			Kind:       string(scene.DeformableCloth),
			Subtitle:   "A draped cape swept by an animated capsule",
			Href:       "/demos/deformable?preset=" + PresetHeroCape,
		},
		{
			Slug:       PresetClothFold,
			Title:      "Cloth Self-Contact",
			ShortTitle: "Cloth Fold",
			Kind:       string(scene.DeformableCloth),
			Subtitle:   "A single strip folds back over its pinned end",
			Href:       "/demos/deformable?preset=" + PresetClothFold,
		},
		{
			Slug:       PresetTrampolineDrop,
			Title:      "Trampoline Impact",
			ShortTitle: "Trampoline",
			Kind:       string(scene.DeformableCloth),
			Subtitle:   "Taut circular silk drum catching a heavy falling chrome cannonball",
			Href:       "/demos/deformable?preset=" + PresetTrampolineDrop,
		},
		{
			Slug:       PresetJellyDrop,
			Title:      "Bouncing Jelly Cube",
			ShortTitle: "Jelly Drop",
			Kind:       string(scene.DeformableSoftBody),
			Subtitle:   "Free-falling 3D Neo-Hookean optical amber jelly cube squashing onto the studio floor",
			Href:       "/demos/deformable?preset=" + PresetJellyDrop,
		},
		{
			Slug:       PresetSquishyBar,
			Title:      "3D Volumetric Soft Body",
			ShortTitle: "Gel Bar",
			Kind:       string(scene.DeformableSoftBody),
			Subtitle:   "Tetrahedral Stable Neo-Hookean elastic bar (μ=5000, λ=10000)",
			Href:       "/demos/deformable?preset=" + PresetSquishyBar,
		},
		{
			Slug:       PresetCrushShell,
			Title:      "Elastoplastic Crush Shell",
			ShortTitle: "Crush Shell",
			Kind:       string(scene.DeformableShell),
			Subtitle:   "Thin metallic shell retaining permanent plastic creases under crush plate",
			Href:       "/demos/deformable?preset=" + PresetCrushShell,
		},
	}
	for i := range tabs {
		tabs[i].Active = tabs[i].Slug == active
	}
	return tabs
}

// SceneConfigForOptions builds a PresetConfig with interactive solver,
// iteration, collision, friction, and wind overrides applied.
func SceneConfigForOptions(opts DemoOptions) PresetConfig {
	preset := NormalizePreset(opts.Preset)

	iters := opts.Iterations
	switch iters {
	case 2, 5, 10, 20:
	default:
		iters = 10
	}
	solverMode := strings.ToLower(strings.TrimSpace(opts.Solver))
	if solverMode != "gd" {
		solverMode = "nedo"
	}
	collisionMode := opts.CollisionMode
	if collisionMode != scene.DeformableCollisionAnalytical && collisionMode != scene.DeformableCollisionDAT {
		collisionMode = scene.DeformableCollisionDAT
	}
	optModel := strings.TrimSpace(opts.OptimizerModel)
	if optModel == "" {
		optModel = DefaultOptimizerModel
	}
	if solverMode == "gd" {
		optModel = "classical-gd"
	}
	weightsURL := DefaultWeightsURL
	switch optModel {
	case DefaultOptimizerModel:
		weightsURL = DefaultWeightsURL
	case LiteOptimizerModel:
		weightsURL = LiteWeightsURL
	}
	if override := strings.TrimSpace(opts.WeightsURL); override != "" {
		weightsURL = override
	}

	friction := 0.45
	if opts.HasFriction && opts.Friction >= 0 && opts.Friction <= 1.0 {
		friction = opts.Friction
	}
	wind := 0.12
	if preset != PresetHeroCape {
		wind = 0.0
	}
	if opts.HasWind && opts.Wind >= 0 && opts.Wind <= 2.0 {
		wind = opts.Wind
	}

	materialSlug := NormalizeMaterialPreset(opts.Material, preset)
	lightingSlug := NormalizeLightingMood(opts.Lighting)
	heroMat := standardMaterialForPreset(materialSlug)

	tiers := DefaultTierIterations()
	activeTier := tierForIterations(iters)
	startRung := rungIndexForTier(activeTier)

	var (
		title string

		summary string
		def     scene.Deformable
		nodes   []scene.Node

		camPos    scene.Vector3
		camTarget scene.Vector3
	)

	// Studio three-point lighting + matte charcoal cyclorama plinth tailored to lighting mood.
	keyColor, keyIntensity, keyDir := "#fff8ef", 2.25, scene.Vec3(-0.48, -0.82, -0.42)
	rimColor, rimIntensity, rimDir := "#8ec5ff", 0.95, scene.Vec3(0.62, -0.38, 0.74)
	envAmbientColor, envAmbientIntensity, envExposure := "#9fb8d4", 0.34, 1.06
	skyTop, skyHorizon, skyBottom := "#060b12", "#172436", "#090e16"
	switch lightingSlug {
	case LightingChiaroscuro:
		keyColor, keyIntensity, keyDir = "#ffd08a", 2.65, scene.Vec3(-0.72, -0.58, -0.36)
		rimColor, rimIntensity, rimDir = "#ff914d", 1.35, scene.Vec3(0.74, -0.34, 0.62)
		envAmbientColor, envAmbientIntensity, envExposure = "#7a5e44", 0.20, 1.02
		skyTop, skyHorizon, skyBottom = "#080504", "#24160e", "#0c0806"
	case LightingCyberSilk:
		keyColor, keyIntensity, keyDir = "#b3dcff", 1.95, scene.Vec3(-0.42, -0.78, -0.48)
		rimColor, rimIntensity, rimDir = "#f472b6", 1.75, scene.Vec3(0.68, -0.36, 0.70)
		envAmbientColor, envAmbientIntensity, envExposure = "#7892c8", 0.28, 1.08
		skyTop, skyHorizon, skyBottom = "#06040f", "#1d1230", "#080714"
	}

	studioNodes := []scene.Node{
		scene.DirectionalLight{
			ID:             "studio-key",
			Color:          keyColor,
			Intensity:      keyIntensity,
			Direction:      keyDir,
			CastShadow:     true,
			ShadowBias:     -0.0008,
			ShadowSize:     1024,
			ShadowCascades: 1,
			ShadowDistance: 12,
		},
		scene.DirectionalLight{
			ID:        "studio-rim",
			Color:     rimColor,
			Intensity: rimIntensity,
			Direction: rimDir,
		},
		scene.Mesh{
			ID:            "floor-deformables",
			Geometry:      scene.CylinderGeometry{RadiusTop: 4.6, RadiusBottom: 4.8, Height: 0.16, Segments: 64},
			Position:      scene.Vec3(0, -0.08, 0),
			Material:      scene.StandardMaterial{Color: "#10161e", Roughness: 0.72, Metalness: 0.12},
			ReceiveShadow: true,
		},
	}

	switch preset {
	case PresetClothFold:
		title = "Cloth fold"
		summary = "Watch the strip double back on its pinned section and settle without passing through itself."
		geom, pins := buildFoldGeometry()
		def = scene.Deformable{
			ID: "fold-sim", TargetObjectID: PresetClothFold, Kind: scene.DeformableCloth,
			Material: scene.DeformableMaterial{
				Density: 0.36, Mu: 1100, Lambda: 850, BendingStiffness: 0.035, Damping: 1.2, Friction: friction,
			},
			Solver: scene.DeformableSolverConfig{
				OptimizerModel: weightsURL, Substeps: 2, Iterations: iters, TierIterations: tiers,
				CollisionMode: collisionMode, ContactRadius: 0.015, QueryRadius: 0.045,
				DATRelaxation: 0.8, SelfContactRadius: 0.045,
			},
			UsePhysicsColliders: true,
			PinnedVertices:      pins,
		}
		nodes = append(studioNodes, scene.Mesh{
			ID: PresetClothFold, Geometry: geom, Material: heroMat, CastShadow: true, ReceiveShadow: true,
		})
		camPos = scene.Vec3(2.2, 1.65, 3.3)
		camTarget = scene.Vec3(0, 0.72, 0)

	case PresetTrampolineDrop:
		title = "Trampoline"

		summary = "Watch the ball drop, stretch the cloth, and rebound as ripples reach the rim."
		geom, pins := buildTrampolineGeometry(24)

		def = scene.Deformable{
			ID:             "trampoline-drop-sim",
			TargetObjectID: PresetTrampolineDrop,
			Kind:           scene.DeformableCloth,
			Material: scene.DeformableMaterial{
				Density:          0.26,
				Mu:               2800,
				Lambda:           1800,
				BendingStiffness: 0.06,
				Friction:         friction,
			},
			Solver: scene.DeformableSolverConfig{
				OptimizerModel: weightsURL,
				Substeps:       2,
				Iterations:     iters,
				TierIterations: tiers,
				CollisionMode:  collisionMode,
				ContactRadius:  0.018,
				QueryRadius:    0.055,
				DATRelaxation:  0.84,
			},
			UsePhysicsColliders: true,
			WindCoupling:        wind,
			PinnedVertices:      pins,
			Enabled:             scene.Bool(true),
		}
		nodes = append(studioNodes,
			scene.Mesh{
				ID:            PresetTrampolineDrop,
				Geometry:      geom,
				Position:      scene.Vec3(0, 0, 0),
				Material:      heroMat,
				CastShadow:    true,
				ReceiveShadow: true,
			},
			scene.Mesh{
				ID:            "trampoline-cannonball-mesh",
				Geometry:      scene.SphereGeometry{Radius: 0.30, Segments: 36},
				Position:      scene.Vec3(0, 2.05, 0),
				Material:      scene.StandardMaterial{Color: "#cbd5e1", Roughness: 0.08, Metalness: 0.98},
				CastShadow:    true,
				ReceiveShadow: true,
			},
		)
		nodes = append(nodes, verticalMotion(len(nodes)-1, [][2]float64{{0, 0}, {.45, 0}, {.7, -.09}, {.95, -.36}, {1.2, -.81}, {1.32, -.95}, {1.44, -.81}, {1.69, -.36}, {1.94, -.09}, {2.19, 0}, {2.7, 0}}))
		camPos = scene.Vec3(2.35, 2.25, 3.85)
		camTarget = scene.Vec3(0.0, 1.02, 0.0)

	case PresetJellyDrop:
		title = "Jelly drop"

		summary = "Watch the cube flatten on landing, then spring back into shape."
		geom, pins := buildJellyCubeGeometry(6)

		def = scene.Deformable{
			ID:             "jelly-drop-sim",
			TargetObjectID: PresetJellyDrop,
			Kind:           scene.DeformableSoftBody,
			Material: scene.DeformableMaterial{
				Density:          1.10,
				Mu:               2600,
				Lambda:           7200,
				BendingStiffness: 0.25,
				Friction:         friction,
			},
			Solver: scene.DeformableSolverConfig{
				OptimizerModel: weightsURL,
				Substeps:       2,
				Iterations:     iters,
				TierIterations: tiers,
				CollisionMode:  collisionMode,
				ContactRadius:  0.020,
				QueryRadius:    0.055,
				DATRelaxation:  0.84,
			},
			UsePhysicsColliders: true,
			WindCoupling:        wind,
			PinnedVertices:      pins,
			Enabled:             scene.Bool(true),
		}
		nodes = append(studioNodes,
			scene.Mesh{
				ID:            PresetJellyDrop,
				Geometry:      geom,
				Position:      scene.Vec3(0, 1.56, 0),
				Material:      heroMat,
				CastShadow:    true,
				ReceiveShadow: true,
			},
		)
		camPos = scene.Vec3(2.25, 1.75, 3.55)
		camTarget = scene.Vec3(0.0, 0.72, 0.0)

	case PresetSquishyBar:
		title = "Gel bar"

		summary = "Watch the rising sphere bend the bar's free end, then let it settle."
		geom, pins := buildSoftBodyBarGeometry(10, 4, 4)

		def = scene.Deformable{
			ID:             "squishy-bar-sim",
			TargetObjectID: PresetSquishyBar,
			Kind:           scene.DeformableSoftBody,
			Material: scene.DeformableMaterial{
				Density:          1.15,
				Mu:               5000,
				Lambda:           10000,
				BendingStiffness: 0.25,
				Friction:         friction,
			},
			Solver: scene.DeformableSolverConfig{
				OptimizerModel: weightsURL,
				Substeps:       2,
				Iterations:     iters,
				TierIterations: tiers,
				CollisionMode:  collisionMode,
				ContactRadius:  0.015,
				QueryRadius:    0.05,
				DATRelaxation:  0.82,
			},
			UsePhysicsColliders: true,
			WindCoupling:        wind,
			PinnedVertices:      pins,
			Enabled:             scene.Bool(true),
		}
		nodes = append(studioNodes,
			scene.Mesh{
				ID:            PresetSquishyBar,
				Geometry:      geom,
				Position:      scene.Vec3(0, 1.55, 0),
				Material:      heroMat,
				CastShadow:    true,
				ReceiveShadow: true,
			},
			scene.Mesh{
				ID:            "collision-sphere-mesh",
				Geometry:      scene.SphereGeometry{Radius: 0.42, Segments: 36},
				Position:      scene.Vec3(0.15, 0.78, 0.2),
				Material:      scene.StandardMaterial{Color: "#334155", Roughness: 0.22, Metalness: 0.85},
				CastShadow:    true,
				ReceiveShadow: true,
			},
		)
		nodes = append(nodes, verticalMotion(len(nodes)-1, [][2]float64{{0, 0}, {.45, 0}, {1.4, .36}, {1.7, .4}, {2, .4}, {2.9, 0}, {4, 0}}))
		camPos = scene.Vec3(2.45, 1.98, 4.18)
		camTarget = scene.Vec3(0.0, 1.06, 0.0)

	case PresetCrushShell:
		title = "Crush shell"

		summary = "Watch the plate press the arch, lift away, and leave creases behind."
		geom, pins := buildCrushShellGeometry(22, 12)

		def = scene.Deformable{
			ID:             "crush-shell-sim",
			TargetObjectID: PresetCrushShell,
			Kind:           scene.DeformableShell,
			Material: scene.DeformableMaterial{
				Density:           2.4,
				Mu:                8200,
				Lambda:            12400,
				BendingStiffness:  1.3,
				Friction:          friction,
				PlasticYieldAngle: 0.18,
				PlasticHardening:  0.35,
			},
			Solver: scene.DeformableSolverConfig{
				OptimizerModel: weightsURL,
				Substeps:       2,
				Iterations:     iters,
				TierIterations: tiers,
				CollisionMode:  collisionMode,
				ContactRadius:  0.012,
				QueryRadius:    0.04,
				DATRelaxation:  0.85,
			},
			UsePhysicsColliders: true,
			WindCoupling:        wind,
			PinnedVertices:      pins,
			Enabled:             scene.Bool(true),
		}
		nodes = append(studioNodes,
			scene.Mesh{
				ID:            PresetCrushShell,
				Geometry:      geom,
				Position:      scene.Vec3(0, 0.62, 0),
				Material:      heroMat,
				CastShadow:    true,
				ReceiveShadow: true,
			},
			scene.Mesh{
				ID:            "crush-plate-mesh",
				Geometry:      scene.BoxGeometry{Width: 1.45, Height: 0.18, Depth: 1.15},
				Position:      scene.Vec3(0, 1.78, 0),
				Material:      scene.StandardMaterial{Color: "#8693a1", Roughness: 0.32, Metalness: 0.9},
				CastShadow:    true,
				ReceiveShadow: true,
			},
		)
		nodes = append(nodes, verticalMotion(len(nodes)-1, [][2]float64{{0, 0}, {.3, 0}, {1.4, -.72}, {1.7, -.8}, {2.2, -.8}, {3.4, 0}, {4, 0}}))
		camPos = scene.Vec3(2.55, 1.85, 3.92)
		camTarget = scene.Vec3(0.0, 0.78, 0.0)

	default:
		preset = PresetHeroCape
		title = "Cloth and contact"

		summary = "Watch the brass arm catch the hanging cloth as the sphere pushes through it."
		geom, pins := buildClothCapeGeometry(15, 18)

		def = scene.Deformable{
			ID:             "hero-cape-sim",
			TargetObjectID: PresetHeroCape,
			Kind:           scene.DeformableCloth,
			Material: scene.DeformableMaterial{
				Density:          0.28,
				Mu:               1600,
				Lambda:           950,
				BendingStiffness: 0.09,
				Friction:         friction,
			},
			Solver: scene.DeformableSolverConfig{
				OptimizerModel: weightsURL,
				// Resolve the moving contacts in smaller steps.
				Substeps:       4,
				Iterations:     iters,
				TierIterations: tiers,
				CollisionMode:  collisionMode,
				ContactRadius:  0.015,
				QueryRadius:    0.045,
				DATRelaxation:  0.80,
			},
			UsePhysicsColliders: true,
			WindCoupling:        wind,
			PinnedVertices:      pins,
			Enabled:             scene.Bool(true),
		}
		nodes = append(studioNodes,
			scene.Mesh{
				ID:            PresetHeroCape,
				Geometry:      geom,
				Position:      scene.Vec3(0, 0, 0),
				Material:      heroMat,
				CastShadow:    true,
				ReceiveShadow: true,
			},
			scene.Mesh{
				ID:            "collision-sphere-mesh",
				Geometry:      scene.SphereGeometry{Radius: 0.42, Segments: 36},
				Position:      scene.Vec3(0.15, 1.08, 0.72),
				Material:      scene.StandardMaterial{Color: "#64748b", Roughness: 0.18, Metalness: 0.88},
				CastShadow:    true,
				ReceiveShadow: true,
			},
			scene.Mesh{
				ID:            "hero-capsule-mesh",
				Geometry:      scene.CylinderGeometry{RadiusTop: 0.15, RadiusBottom: 0.15, Height: 1.84, Segments: 28},
				Position:      scene.Vec3(-1.36, 1.12, 0.16),
				Rotation:      scene.Euler{Z: 0.3},
				Spin:          scene.Euler{Z: -0.72},
				Material:      scene.StandardMaterial{Color: "#d3a456", Roughness: 0.26, Metalness: 0.65},
				CastShadow:    true,
				ReceiveShadow: true,
			},
		)
		// Start clear of the drape and keep the sphere outside the arm’s sweep.
		contactTimes, contactValues := heroContactMotion()
		nodes = append(nodes, scene.AnimationClip{
			Name: "cloth-contact", Duration: 5,
			Channels: []scene.AnimationChannel{{
				TargetNode: len(nodes) - 2, Property: "translation",
				Times:  contactTimes,
				Values: contactValues,
			}},
		})
		camPos = scene.Vec3(2.25, 2.04, 5.35)
		camTarget = scene.Vec3(0.0, 1.14, 0.0)
	}

	var envWind *scene.Wind
	if preset == PresetHeroCape && opts.HasWind && wind > 0 {
		envWind = &scene.Wind{Direction: 20, Speed: 2 * wind, Gust: 0.35, GustScale: 3, Frequency: 1.3}
	}

	sceneProps := scene.Props{
		Width:            1200,
		Height:           720,
		Label:            "Scene3D — " + title,
		AriaLabel:        "Interactive GoSX NeDO deformable WebGPU simulation stage",
		Background:       "#070b11",
		Responsive:       scene.Bool(true),
		FillHeight:       scene.Bool(true),
		PreferWebGPU:     scene.Bool(true),
		Controls:         "orbit",
		Stats:            scene.Bool(false),
		QualityLadder:    DefaultQualityLadder(),
		QualityStartRung: startRung,
		Camera: scene.PerspectiveCamera{
			Position: camPos,
			FOV:      36,
			Near:     0.1,
			Far:      120,
		},
		ControlTarget: camTarget,
		Environment: scene.Environment{
			AmbientColor:     envAmbientColor,
			AmbientIntensity: envAmbientIntensity,
			Exposure:         envExposure,
			Wind:             envWind,
			ToneMapping:      "aces",
			Sky: &scene.Sky{
				Mode:         "gradient",
				TopColor:     skyTop,
				HorizonColor: skyHorizon,
				BottomColor:  skyBottom,
			},
		},
		Graph:       scene.NewGraph(nodes...),
		Deformables: []scene.Deformable{def},
	}

	tierButtons := []QualityTierButton{
		{Tier: "low", Label: "Mobile K=2", Iterations: tiers["low"], Active: activeTier == "low"},
		{Tier: "medium", Label: "Balanced K=5", Iterations: tiers["medium"], Active: activeTier == "medium"},
		{Tier: "high", Label: "Hero K=10", Iterations: tiers["high"], Active: activeTier == "high"},
		{Tier: "ultra", Label: "Ultra K=20", Iterations: tiers["ultra"], Active: activeTier == "ultra"},
	}

	return PresetConfig{
		Preset:      preset,
		Title:       title,
		Summary:     summary,
		WeightsURL:  weightsURL,
		Iterations:  iters,
		Scene:       sceneProps,
		Tabs:        TabsForPreset(preset),
		TierButtons: tierButtons,
	}
}

// verticalMotion moves the rendered collider and its contact bounds together.
// Each key contains elapsed seconds and a Y offset from the authored pose.
func verticalMotion(target int, keys [][2]float64) scene.AnimationClip {
	ch := scene.AnimationChannel{TargetNode: target, Property: "translation"}
	for _, key := range keys {
		ch.Times = append(ch.Times, key[0])
		ch.Values = append(ch.Values, 0, key[1], 0)
	}
	return scene.AnimationClip{Name: "load-cycle", Duration: keys[len(keys)-1][0], Channels: []scene.AnimationChannel{ch}}
}

func tierForIterations(k int) string {
	switch {
	case k <= 3:
		return "low"
	case k <= 7:
		return "medium"
	case k <= 14:
		return "high"
	default:
		return "ultra"
	}
}

func rungIndexForTier(tier string) int {
	switch tier {
	case "low":
		return 0
	case "medium":
		return 1
	case "high":
		return 2
	default:
		return 3
	}
}

func modelFileName(model string) string {
	name := strings.ToLower(strings.TrimSpace(model))
	if i := strings.LastIndex(name, "/"); i >= 0 {
		name = name[i+1:]
	}
	return name
}

func solverLabel(model string) string {
	switch modelFileName(model) {
	case DefaultOptimizerModel:
		return "v4 96-wide"
	case LiteOptimizerModel:
		return "v4 32-wide"
	case "classical-gd":
		return "classical GD"
	default:
		return modelFileName(model)
	}
}

func modelSizeLabel(model string) string {
	lower := modelFileName(model)
	switch {
	case lower == DefaultOptimizerModel:
		return "677 KB · Q8"
	case lower == LiteOptimizerModel:
		return "93 KB · Q8"
	case lower == "classical-gd":
		return "0 KB (analytical)"
	case strings.Contains(lower, "q8"):
		return "123 KB · 100K A100 · 40× > PCG"
	case strings.Contains(lower, "32"):
		return "30 KB · 100K A100 · 32× > PCG"
	case strings.Contains(lower, "96"):
		return "~211 KB FP16"
	default:
		return "custom .mll"
	}
}

// heroContactMotion samples the 5s sphere contact envelope every 0.25s.
func heroContactMotion() (times, values []float64) {
	smoothstep := func(u float64) float64 {
		if u <= 0 {
			return 0
		}
		if u >= 1 {
			return 1
		}
		return u * u * (3 - 2*u)
	}
	envelope := func(t float64) float64 {
		switch {
		case t < 0.75:
			return 0
		case t < 2.0:
			return smoothstep((t - 0.75) / 1.25)
		case t < 3.0:
			return 1
		case t < 4.25:
			return 1 - smoothstep((t-3.0)/1.25)
		default:
			return 0
		}
	}
	for i := 0; i <= 20; i++ {
		t := float64(i) * 0.25
		e := envelope(t)
		times = append(times, t)
		values = append(values, 0, 0.15*e, -1.22*e)
	}
	return times, values
}

// buildClothCapeGeometry builds a subdivided multi-segment cape mesh with
// top-edge shoulder vertices returned as PinnedVertices.
func buildClothCapeGeometry(cols, rows int) (scene.BufferGeometry, []int) {
	vertCount := cols * rows
	positions := make([]float64, 0, vertCount*3)
	normals := make([]float64, vertCount*3)
	uvs := make([]float64, 0, vertCount*2)
	indices := make([]int, 0, (cols-1)*(rows-1)*6)
	pinned := make([]int, 0, cols)

	width := 1.54
	height := 1.90
	topY := 2.16

	for r := 0; r < rows; r++ {
		v := float64(r) / float64(rows-1)
		// Flared couture hemline with graceful organic S-wave drape.
		flare := 0.80 + 0.38*math.Pow(v, 0.92)
		sWaveZ := 0.22*math.Sin(v*math.Pi*0.95) - 0.08*math.Sin(v*math.Pi*1.85)*v
		for c := 0; c < cols; c++ {
			u := float64(c) / float64(cols-1)
			s := (u - 0.5) * 2.0
			// Tailored shoulder-yoke arch in Y/Z rather than a flat curtain rod.
			yArch := (0.085*(1.0-s*s) - 0.042*math.Pow(math.Abs(s), 2.4)) * (1.0 - 0.35*v)
			zYoke := -0.18 + 0.13*math.Cos(s*math.Pi*0.55)
			pleat := 0.032 * math.Sin(u*math.Pi*5.0+0.35) * math.Pow(v, 0.72)
			x := (u - 0.5) * width * flare
			y := topY + yArch - v*height
			zCurve := zYoke + sWaveZ + pleat
			positions = append(positions, x, y, zCurve)
			uvs = append(uvs, u, v)
			if r == 0 && (c == 0 || c == cols-1 || c%2 == 0) {
				pinned = append(pinned, r*cols+c)
			}
		}
	}

	for r := 0; r < rows-1; r++ {
		for c := 0; c < cols-1; c++ {
			i0 := r*cols + c
			i1 := i0 + 1
			i2 := i0 + cols
			i3 := i2 + 1
			indices = append(indices, i0, i2, i1, i1, i2, i3)
		}
	}

	for t := 0; t+2 < len(indices); t += 3 {
		a, b, c := indices[t]*3, indices[t+1]*3, indices[t+2]*3
		ux, uy, uz := positions[b]-positions[a], positions[b+1]-positions[a+1], positions[b+2]-positions[a+2]
		vx, vy, vz := positions[c]-positions[a], positions[c+1]-positions[a+1], positions[c+2]-positions[a+2]
		nx, ny, nz := uy*vz-uz*vy, uz*vx-ux*vz, ux*vy-uy*vx
		for _, vi := range []int{a, b, c} {
			normals[vi] += nx
			normals[vi+1] += ny
			normals[vi+2] += nz
		}
	}
	for i := 0; i < vertCount; i++ {
		j := i * 3
		length := math.Sqrt(normals[j]*normals[j] + normals[j+1]*normals[j+1] + normals[j+2]*normals[j+2])
		if length > 0 {
			normals[j] /= length
			normals[j+1] /= length
			normals[j+2] /= length
		}
	}

	return scene.BufferGeometry{
		Positions: positions,
		Normals:   normals,
		UVs:       uvs,
		Indices:   indices,
	}, pinned
}

// buildFoldGeometry makes a connected strip with a pinned lower leaf and
// a raised free end. The 17x35 grid interpolates the authored rows as
// knots (Catmull-Rom midpoints between them, columns likewise at the
// original width), so every original knot is preserved exactly while
// the drape around the fold is smooth instead of sharply angular.
// Matching row spacing keeps triangle sizes comparable around the fold
// and across the two leaves.
func buildFoldGeometry() (scene.BufferGeometry, []int) {
	const columns = 17
	type row struct{ x, y float64 }
	knots := []row{
		{-1.02, .56}, {-.77, .56}, {-.52, .56}, {-.27, .56}, {-.02, .56},
		{.23, .56}, {.48, .56}, {.73, .57}, {.94, .66}, {1.01, .86},
		{.85, 1.02}, {.62, 1.03}, {.38, 1.04}, {.14, 1.06}, {-.1, 1.1},
		{-.34, 1.18}, {-.58, 1.29}, {-.81, 1.44},
	}
	// Twice the knots minus one: even rows are the exact authored knots,
	// odd rows are Catmull-Rom midpoints between consecutive knots
	// (endpoint knots are duplicated for the first/last spans).
	rows := make([]row, 0, 2*len(knots)-1)
	at := func(i int) row {
		if i < 0 {
			return knots[0]
		}
		if i >= len(knots) {
			return knots[len(knots)-1]
		}
		return knots[i]
	}
	catmullRomMid := func(p0, p1, p2, p3 row) row {
		const t = 0.5
		t2, t3 := t*t, t*t*t
		interp := func(a, b, c, d float64) float64 {
			return 0.5 * ((2 * b) + (-a+c)*t + (2*a-5*b+4*c-d)*t2 + (-a+3*b-3*c+d)*t3)
		}
		return row{interp(p0.x, p1.x, p2.x, p3.x), interp(p0.y, p1.y, p2.y, p3.y)}
	}
	for i, k := range knots {
		rows = append(rows, k)
		if i+1 < len(knots) {
			rows = append(rows, catmullRomMid(at(i-1), k, knots[i+1], at(i+2)))
		}
	}
	vertCount := columns * len(rows)
	var geo scene.BufferGeometry
	geo.Normals = make([]float64, vertCount*3)
	var pins []int
	for r, p := range rows {
		for c := range columns {
			u := float64(c) / (columns - 1)
			geo.Positions = append(geo.Positions, p.x, p.y, (u-.5)*1.15)
			geo.UVs = append(geo.UVs, u, float64(r)/float64(len(rows)-1))
			// Pinned through authored knot row 6 inclusive (new row 12).
			if r <= 12 {
				pins = append(pins, r*columns+c)
			}
			if r+1 < len(rows) && c+1 < columns {
				i := r*columns + c
				geo.Indices = append(geo.Indices, i, i+1, i+columns, i+1, i+columns+1, i+columns)
			}
		}
	}
	// Smooth vertex normals, accumulated per triangle as in
	// buildClothCapeGeometry.
	for t := 0; t+2 < len(geo.Indices); t += 3 {
		a, b, c := geo.Indices[t]*3, geo.Indices[t+1]*3, geo.Indices[t+2]*3
		ux, uy, uz := geo.Positions[b]-geo.Positions[a], geo.Positions[b+1]-geo.Positions[a+1], geo.Positions[b+2]-geo.Positions[a+2]
		vx, vy, vz := geo.Positions[c]-geo.Positions[a], geo.Positions[c+1]-geo.Positions[a+1], geo.Positions[c+2]-geo.Positions[a+2]
		nx, ny, nz := uy*vz-uz*vy, uz*vx-ux*vz, ux*vy-uy*vx
		for _, vi := range []int{a, b, c} {
			geo.Normals[vi] += nx
			geo.Normals[vi+1] += ny
			geo.Normals[vi+2] += nz
		}
	}
	for i := 0; i < vertCount; i++ {
		j := i * 3
		length := math.Sqrt(geo.Normals[j]*geo.Normals[j] + geo.Normals[j+1]*geo.Normals[j+1] + geo.Normals[j+2]*geo.Normals[j+2])
		if length > 0 {
			geo.Normals[j] /= length
			geo.Normals[j+1] /= length
			geo.Normals[j+2] /= length
		}
	}
	return geo, pins
}

// buildTrampolineGeometry builds a taut circular cloth drum mapped via
// concentric square-to-disc coordinates at y = 1.08 with all outer rim
// vertices pinned to the brass frame ring.
func buildTrampolineGeometry(gridN int) (scene.BufferGeometry, []int) {
	radius := 0.94
	drumY := 1.08
	stride := gridN + 1
	vertCount := stride * stride
	positions := make([]float64, 0, vertCount*3)
	normals := make([]float64, 0, vertCount*3)
	uvs := make([]float64, 0, vertCount*2)
	indices := make([]int, 0, gridN*gridN*6)
	pinned := make([]int, 0, gridN*4)

	for j := 0; j <= gridN; j++ {
		v := float64(j) / float64(gridN)
		sv := v*2.0 - 1.0
		for i := 0; i <= gridN; i++ {
			u := float64(i) / float64(gridN)
			su := u*2.0 - 1.0
			var x, z float64
			if su != 0 || sv != 0 {
				var r, theta float64
				if math.Abs(su) > math.Abs(sv) {
					r = su
					theta = (math.Pi / 4.0) * (sv / su)
				} else {
					r = sv
					theta = (math.Pi / 2.0) - (math.Pi/4.0)*(su/sv)
				}
				x = radius * r * math.Cos(theta)
				z = radius * r * math.Sin(theta)
			}
			positions = append(positions, x, drumY, z)
			normals = append(normals, 0, 1, 0)
			uvs = append(uvs, u, v)
			if i == 0 || i == gridN || j == 0 || j == gridN {
				pinned = append(pinned, j*stride+i)
			}
		}
	}
	for j := 0; j < gridN; j++ {
		for i := 0; i < gridN; i++ {
			i0 := j*stride + i
			i1 := i0 + 1
			i2 := i0 + stride
			i3 := i2 + 1
			indices = append(indices, i0, i2, i1, i1, i2, i3)
		}
	}
	return scene.BufferGeometry{
		Positions: positions,
		Normals:   normals,
		UVs:       uvs,
		Indices:   indices,
	}, pinned
}

// buildJellyCubeGeometry builds a free-falling subdivided 3D cube surface
// geometry for the Neo-Hookean bouncing jelly cube preset (zero pinned vertices).
func buildJellyCubeGeometry(segs int) (scene.BufferGeometry, []int) {
	half := 0.38
	var positions, normals, uvs []float64
	var indices []int
	addFace := func(n [3]float64, pt func(u, v float64) (float64, float64, float64)) {
		base := len(positions) / 3
		for j := 0; j <= segs; j++ {
			v := float64(j) / float64(segs)
			for i := 0; i <= segs; i++ {
				u := float64(i) / float64(segs)
				x, y, z := pt(u, v)
				positions = append(positions, x, y, z)
				normals = append(normals, n[0], n[1], n[2])
				uvs = append(uvs, u, v)
			}
		}
		stride := segs + 1
		for j := 0; j < segs; j++ {
			for i := 0; i < segs; i++ {
				i0 := base + j*stride + i
				i1 := i0 + 1
				i2 := i0 + stride
				i3 := i2 + 1
				indices = append(indices, i0, i1, i2, i1, i3, i2)
			}
		}
	}
	addFace([3]float64{0, 0, 1}, func(u, v float64) (float64, float64, float64) { return -half + 2*half*u, -half + 2*half*v, half })
	addFace([3]float64{0, 0, -1}, func(u, v float64) (float64, float64, float64) { return half - 2*half*u, -half + 2*half*v, -half })
	addFace([3]float64{0, 1, 0}, func(u, v float64) (float64, float64, float64) { return -half + 2*half*u, half, half - 2*half*v })
	addFace([3]float64{0, -1, 0}, func(u, v float64) (float64, float64, float64) { return -half + 2*half*u, -half, -half + 2*half*v })
	addFace([3]float64{1, 0, 0}, func(u, v float64) (float64, float64, float64) { return half, -half + 2*half*v, half - 2*half*u })
	addFace([3]float64{-1, 0, 0}, func(u, v float64) (float64, float64, float64) { return -half, -half + 2*half*v, -half + 2*half*u })
	return scene.BufferGeometry{
		Positions: positions,
		Normals:   normals,
		UVs:       uvs,
		Indices:   indices,
	}, nil
}

// buildSoftBodyBarGeometry builds a subdivided 3D rectangular bar surface
// geometry suitable for tetrahedral Stable Neo-Hookean soft-body simulation.
func buildSoftBodyBarGeometry(nx, ny, nz int) (scene.BufferGeometry, []int) {
	halfX, halfY, halfZ := 0.95, 0.28, 0.30
	var positions, normals, uvs []float64
	var indices []int
	// The WebGPU tet fallback subdivides each axis into five cells.
	// Pins index that volume (X fastest), not the duplicated render faces.
	const side = 6
	pinned := make([]int, side*side)
	for row := range pinned {
		pinned[row] = row * side
	}

	addFace := func(
		uSteps, vSteps int,
		n [3]float64,
		pointAt func(u, v float64) (float64, float64, float64),
	) {
		base := len(positions) / 3
		for j := 0; j <= vSteps; j++ {
			v := float64(j) / float64(vSteps)
			for i := 0; i <= uSteps; i++ {
				u := float64(i) / float64(uSteps)
				x, y, z := pointAt(u, v)
				positions = append(positions, x, y, z)
				normals = append(normals, n[0], n[1], n[2])
				uvs = append(uvs, u, v)

			}
		}
		stride := uSteps + 1
		for j := 0; j < vSteps; j++ {
			for i := 0; i < uSteps; i++ {
				i0 := base + j*stride + i
				i1 := i0 + 1
				i2 := i0 + stride
				i3 := i2 + 1
				indices = append(indices, i0, i1, i2, i1, i3, i2)
			}
		}
	}

	// +Z front
	addFace(nx, ny, [3]float64{0, 0, 1}, func(u, v float64) (float64, float64, float64) {
		return -halfX + 2*halfX*u, -halfY + 2*halfY*v, halfZ
	})
	// -Z back
	addFace(nx, ny, [3]float64{0, 0, -1}, func(u, v float64) (float64, float64, float64) {
		return halfX - 2*halfX*u, -halfY + 2*halfY*v, -halfZ
	})
	// +Y top
	addFace(nx, nz, [3]float64{0, 1, 0}, func(u, v float64) (float64, float64, float64) {
		return -halfX + 2*halfX*u, halfY, halfZ - 2*halfZ*v
	})
	// -Y bottom
	addFace(nx, nz, [3]float64{0, -1, 0}, func(u, v float64) (float64, float64, float64) {
		return -halfX + 2*halfX*u, -halfY, -halfZ + 2*halfZ*v
	})
	// +X right cap
	addFace(nz, ny, [3]float64{1, 0, 0}, func(u, v float64) (float64, float64, float64) {
		return halfX, -halfY + 2*halfY*v, halfZ - 2*halfZ*u
	})
	// -X left cap (pinned cantilever clamp)
	addFace(nz, ny, [3]float64{-1, 0, 0}, func(u, v float64) (float64, float64, float64) {
		return -halfX, -halfY + 2*halfY*v, -halfZ + 2*halfZ*u
	})

	return scene.BufferGeometry{
		Positions: positions,
		Normals:   normals,
		UVs:       uvs,
		Indices:   indices,
	}, pinned
}

// buildCrushShellGeometry builds an arched thin metallic cylinder/shell mesh
// resting on the floor pedestal beneath the kinematic crush plate.
func buildCrushShellGeometry(radialSegs, lengthSegs int) (scene.BufferGeometry, []int) {
	radius := 0.56
	length := 1.08
	vertCount := (radialSegs + 1) * (lengthSegs + 1)
	positions := make([]float64, 0, vertCount*3)
	normals := make([]float64, 0, vertCount*3)
	uvs := make([]float64, 0, vertCount*2)
	indices := make([]int, 0, radialSegs*lengthSegs*6)
	pinned := make([]int, 0, (lengthSegs+1)*2)

	for j := 0; j <= lengthSegs; j++ {
		v := float64(j) / float64(lengthSegs)
		z := (v - 0.5) * length
		for i := 0; i <= radialSegs; i++ {
			u := float64(i) / float64(radialSegs)
			// Semicircular arch spanning [-0.9*pi/2 .. +0.9*pi/2] above the pedestal.
			theta := (u - 0.5) * math.Pi * 1.15
			nx := math.Sin(theta)
			ny := math.Cos(theta)
			x := radius * nx
			y := radius * ny
			positions = append(positions, x, y, z)
			normals = append(normals, nx, ny, 0)
			uvs = append(uvs, u, v)
			if i == 0 || i == radialSegs {
				pinned = append(pinned, j*(radialSegs+1)+i)
			}
		}
	}

	stride := radialSegs + 1
	for j := 0; j < lengthSegs; j++ {
		for i := 0; i < radialSegs; i++ {
			i0 := j*stride + i
			i1 := i0 + 1
			i2 := i0 + stride
			i3 := i2 + 1
			indices = append(indices, i0, i2, i1, i1, i2, i3)
		}
	}

	return scene.BufferGeometry{
		Positions: positions,
		Normals:   normals,
		UVs:       uvs,
		Indices:   indices,
	}, pinned
}
