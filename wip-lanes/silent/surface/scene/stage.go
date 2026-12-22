package scene

// StagePreset selects a ready-to-render lighting and presentation setup.
type StagePreset string

const (
	StageStudio       StagePreset = "studio"
	StageSunset       StagePreset = "sunset"
	StageDawn         StagePreset = "dawn"
	StageMidnight     StagePreset = "midnight"
	StageCyberNeon    StagePreset = "cyber-neon"
	StageGallery      StagePreset = "gallery"
	StageOceanHorizon StagePreset = "ocean-horizon"
	StageProductShot  StagePreset = "product-shot"
	StageShowroom     StagePreset = "showroom"
	StageDramaticRim  StagePreset = "dramatic-rim"
	StageGoldenHour   StagePreset = "golden-hour"
)

// StageConfig describes the authored palette and light balance for a preset.
// It is returned by StagePreset.Config so callers can inspect or adapt presets.
type StageConfig struct {
	Background       string
	Exposure         float64
	Sky              Sky
	AmbientColor     string
	AmbientIntensity float64
	HemisphereSky    string
	HemisphereGround string
	HemispherePower  float64
	KeyColor         string
	KeyPower         float64
	KeyDirection     Vector3
	FillColor        string
	FillPower        float64
	FillPosition     Vector3
	RimColor         string
	RimPower         float64
	RimDirection     Vector3
	GroundColor      string
	GroundSize       float64
}

// Config returns a copy of the presentation recipe for preset. Unknown values
// intentionally fall back to the neutral studio recipe.
func (preset StagePreset) Config() StageConfig {
	return stageConfig(preset)
}

func stageConfig(preset StagePreset) StageConfig {
	base := StageConfig{
		Background:       "#18202b",
		Exposure:         1.0,
		Sky:              Sky{Mode: "physical", SunDirection: Vec3(-0.35, 0.72, 0.60), Turbidity: 5.5, Rayleigh: 2.2, MieCoefficient: 0.004, MieDirectionalG: 0.78, SunDiskRadius: 0.45},
		AmbientColor:     "#dce5ff",
		AmbientIntensity: 0.18,
		HemisphereSky:    "#c8ddff",
		HemisphereGround: "#34313a",
		HemispherePower:  0.48,
		KeyColor:         "#fff1df",
		KeyPower:         2.8,
		KeyDirection:     Vec3(-0.45, -0.82, -0.35),
		FillColor:        "#a9c7ff",
		FillPower:        18,
		FillPosition:     Vec3(-3.5, 2.6, 3.2),
		RimColor:         "#d8e4ff",
		RimPower:         1.2,
		RimDirection:     Vec3(0.55, -0.42, 0.72),
		GroundColor:      "#303039",
		GroundSize:       80,
	}

	switch preset {
	case StageSunset:
		base.Background = "#321b26"
		base.Exposure = 1.08
		base.Sky = Sky{Mode: "physical", SunDirection: Vec3(-0.62, 0.34, 0.71), Turbidity: 7, Rayleigh: 2.1, MieCoefficient: 0.009, MieDirectionalG: 0.84, SunDiskRadius: 0.5, HorizonTint: "#ff8c68", HorizonTintStrength: 0.42, ZenithDarken: 0.16}
		base.KeyColor, base.KeyPower = "#ffb17c", 2.5
		base.FillColor, base.FillPower = "#879ce8", 15
		base.RimColor, base.RimPower = "#ff647c", 1.5
		base.HemisphereSky, base.GroundColor = "#f2a17f", "#38242d"
		base.HemisphereGround = "#30232c"
	case StageDawn:
		base.Background = "#24394f"
		base.Exposure = 1.12
		base.Sky = Sky{Mode: "physical", SunDirection: Vec3(-0.58, 0.28, 0.76), Turbidity: 8, Rayleigh: 2.6, MieCoefficient: 0.007, MieDirectionalG: 0.8, HorizonTint: "#ffb4a0", HorizonTintStrength: 0.3, ZenithDarken: 0.12}
		base.KeyColor, base.KeyPower = "#ffd6b1", 2.25
		base.FillColor, base.FillPower = "#a8c6ff", 17
		base.RimColor, base.RimPower = "#f3a8bd", 1.05
		base.GroundColor = "#39404b"
	case StageMidnight:
		base.Background = "#080d20"
		base.Exposure = 0.9
		base.Sky = Sky{Mode: "physical", SunDirection: Vec3(0.22, -0.88, 0.42), Turbidity: 3, Rayleigh: 1.3, MieCoefficient: 0.002, MieDirectionalG: 0.72, SunDiskRadius: -1, ZenithDarken: 0.28}
		base.AmbientColor, base.AmbientIntensity = "#6477ba", 0.1
		base.HemisphereSky, base.HemisphereGround, base.HemispherePower = "#526ab3", "#15182b", 0.28
		base.KeyColor, base.KeyPower = "#a9bdff", 1.6
		base.FillColor, base.FillPower = "#8297ff", 12
		base.RimColor, base.RimPower = "#667eff", 1.4
		base.GroundColor = "#121629"
	case StageCyberNeon:
		base.Background = "#090817"
		base.Exposure = 1.06
		base.Sky = Sky{Mode: "gradient", TopColor: "#08071b", HorizonColor: "#31154a", BottomColor: "#101020", Intensity: 0.8}
		base.AmbientColor, base.AmbientIntensity = "#b137e8", 0.1
		base.HemisphereSky, base.HemisphereGround, base.HemispherePower = "#8a39ff", "#16152a", 0.36
		base.KeyColor, base.KeyPower = "#d63aff", 2.4
		base.FillColor, base.FillPower = "#20d9ff", 20
		base.RimColor, base.RimPower = "#ff3b93", 1.8
		base.GroundColor = "#171324"
	case StageGallery:
		base.Background = "#191a1b"
		base.Exposure = 1.0
		base.Sky = Sky{Mode: "gradient", TopColor: "#85878b", HorizonColor: "#d0cbc0", BottomColor: "#b8b4ad", Intensity: 0.65}
		base.AmbientColor, base.AmbientIntensity = "#fff4e5", 0.16
		base.HemisphereSky, base.HemisphereGround, base.HemispherePower = "#f7efe1", "#55504a", 0.42
		base.KeyColor, base.KeyPower = "#fff2df", 3.1
		base.FillColor, base.FillPower = "#d7e2f4", 14
		base.RimColor, base.RimPower = "#fff7e9", 0.9
		base.GroundColor = "#3a3937"
	case StageOceanHorizon:
		base.Background = "#16334a"
		base.Exposure = 1.04
		base.Sky = Sky{Mode: "physical", SunDirection: Vec3(-0.55, 0.35, 0.76), Turbidity: 6.5, Rayleigh: 2.5, MieCoefficient: 0.006, MieDirectionalG: 0.82, HorizonTint: "#f5b991", HorizonTintStrength: 0.22, ZenithDarken: 0.14}
		base.KeyColor, base.KeyPower = "#ffe0bd", 2.1
		base.FillColor, base.FillPower = "#75bde3", 18
		base.RimColor, base.RimPower = "#9be5f0", 1.3
		base.HemisphereSky, base.GroundColor = "#80c9ed", "#173341"
		base.HemisphereGround = "#16313e"
	case StageShowroom:
		base.Background = "#e6e4df"
		base.Exposure = 1.02
		base.Sky = Sky{Mode: "gradient", TopColor: "#c4d0dc", HorizonColor: "#f1eee6", BottomColor: "#aaa9a5", Intensity: .78}
		base.AmbientColor, base.AmbientIntensity = "#f5f0e7", .14
		base.HemisphereSky, base.HemisphereGround, base.HemispherePower = "#e9edf0", "#5a5149", .44
		base.KeyColor, base.KeyPower = "#fff2dc", 3.0
		base.FillColor, base.FillPower = "#cfddf3", 16
		base.RimColor, base.RimPower = "#fff5e8", 1.15
		base.GroundColor, base.GroundSize = "#777775", 64
	case StageDramaticRim:
		base.Background = "#080b16"
		base.Exposure = .92
		base.Sky = Sky{Mode: "gradient", TopColor: "#050812", HorizonColor: "#263044", BottomColor: "#101522", Intensity: .72}
		base.AmbientColor, base.AmbientIntensity = "#8292bb", .08
		base.HemisphereSky, base.HemisphereGround, base.HemispherePower = "#687ba8", "#11131d", .25
		base.KeyColor, base.KeyPower = "#b7c9ff", 1.8
		base.FillColor, base.FillPower = "#526887", 9
		base.RimColor, base.RimPower = "#70b9ff", 2.4
		base.GroundColor = "#151923"
	case StageGoldenHour:
		base.Background = "#503027"
		base.Exposure = 1.12
		base.Sky = Sky{Mode: "physical", SunDirection: Vec3(-.7, .2, .69), Turbidity: 8, Rayleigh: 2.2, MieCoefficient: .009, MieDirectionalG: .83, SunDiskRadius: .5, HorizonTint: "#ff9b5f", HorizonTintStrength: .44, ZenithDarken: .12}
		base.AmbientColor, base.AmbientIntensity = "#d98966", .13
		base.HemisphereSky, base.HemisphereGround, base.HemispherePower = "#ffc18a", "#38252a", .4
		base.KeyColor, base.KeyPower = "#ffbd79", 2.7
		base.FillColor, base.FillPower = "#8ea5df", 14
		base.RimColor, base.RimPower = "#ff7450", 1.7
		base.GroundColor = "#3e2b2a"
	case StageProductShot:
		base.Background = "#202329"
		base.Exposure = 1.05
		base.Sky = Sky{Mode: "gradient", TopColor: "#171b24", HorizonColor: "#5b5c60", BottomColor: "#26282b", Intensity: 0.72}
		base.AmbientColor, base.AmbientIntensity = "#e6e9f0", 0.12
		base.HemisphereSky, base.HemisphereGround, base.HemispherePower = "#e6eaff", "#343237", 0.38
		base.KeyColor, base.KeyPower = "#fff3df", 3.2
		base.FillColor, base.FillPower = "#b9d5ff", 20
		base.RimColor, base.RimPower = "#fff0db", 1.4
		base.GroundColor = "#28292d"
	}
	return base
}

// ApplyStagePreset installs a calibrated, procedural studio setup on props.
// Existing scene graph nodes and authored camera position are retained.
func ApplyStagePreset(props *Props, preset StagePreset) {
	if props == nil {
		return
	}
	config := stageConfig(preset)
	target := Vec3(0, 0.35, 0)
	if props.Camera.Orbit != nil {
		target = props.Camera.Orbit.Target
	} else if props.ControlTarget != (Vector3{}) {
		target = props.ControlTarget
	}
	props.Background = config.Background
	props.Responsive = Bool(true)
	props.FillHeight = Bool(true)
	props.Controls = ControlOrbit
	props.ControlTarget = target
	props.ControlRotateSpeed = 0.72
	props.ControlZoom = Bool(true)
	props.ControlMinDistance = 2.4
	props.ControlMaxDistance = 18
	props.ControlPitchLimit = 1.25
	props.AutoRotate = Bool(false)
	if props.Camera.Position == (Vector3{}) {
		props.Camera.Position = Vec3(4, 3, 6)
	}
	if props.Camera.FOV == 0 {
		props.Camera.FOV = 38
	}
	if props.Camera.Near == 0 {
		props.Camera.Near = 0.1
	}
	if props.Camera.Far == 0 {
		props.Camera.Far = 1000
	}
	props.Camera.Orbit = &Orbit{Target: target, MinDistance: props.ControlMinDistance, MaxDistance: props.ControlMaxDistance, PitchLimit: props.ControlPitchLimit}

	props.Environment.LightModel = "physical"
	props.Environment.ToneMapping = "agx"
	props.Environment.Exposure = config.Exposure
	props.Environment.AmbientColor = config.AmbientColor
	props.Environment.AmbientIntensity = config.AmbientIntensity
	props.Environment.Sky = &config.Sky
	if len(props.Environment.AreaLights) == 0 && (preset == StageStudio || preset == StageProductShot || preset == StageShowroom) {
		props.Environment.AreaLights = studioSoftboxLights()
	}
	if props.Environment.EnvironmentMap == "" {
		light := string(preset)
		if preset == StageProductShot {
			light = "product-softbox"
		}
		props.Environment.StudioIBL = &StudioIBLConfig{Enabled: true, Preset: light}
	}

	// Replacing only our reserved stage nodes makes repeated preset application
	// deterministic while preserving application-authored scene content.
	const prefix = "__gosx_stage_"
	nodes := props.Graph.Nodes[:0]
	for _, node := range props.Graph.Nodes {
		if id, ok := stageNodeID(node); !ok || len(id) < len(prefix) || id[:len(prefix)] != prefix {
			nodes = append(nodes, node)
		}
	}
	props.Graph.Nodes = append(nodes,
		HemisphereLight{ID: prefix + "hemisphere", SkyColor: config.HemisphereSky, GroundColor: config.HemisphereGround, Intensity: config.HemispherePower},
		AmbientLight{ID: prefix + "ambient", Color: config.AmbientColor, Intensity: config.AmbientIntensity},
		DirectionalLight{ID: prefix + "key", Color: config.KeyColor, Intensity: config.KeyPower, Direction: config.KeyDirection, CastShadow: true, ShadowSize: 1024, ShadowSoftness: 0.72, ShadowDistance: 24},
		PointLight{ID: prefix + "fill", Color: config.FillColor, Intensity: config.FillPower, Position: config.FillPosition, Range: 18, Decay: 2},
		DirectionalLight{ID: prefix + "rim", Color: config.RimColor, Intensity: config.RimPower, Direction: config.RimDirection},
		Mesh{ID: prefix + "ground", Geometry: PlaneGeometry{Width: config.GroundSize, Height: config.GroundSize}, Material: StandardMaterial{Color: config.GroundColor, Roughness: 0.92}, Position: Vec3(0, -0.08, 0), ReceiveShadow: true},
	)
	props.PostFX.Effects = []PostEffect{
		Bloom{Threshold: 1.15, Strength: 0.14, Radius: 4},
		ContactShadows{Distance: 0.8, Thickness: 0.12, Intensity: 0.2},
	}
}

func studioSoftboxLights() []AreaLight {
	return []AreaLight{
		{ID: "__gosx_stage_softbox", Shape: AreaLightShapeRect, Position: Vec3(0, 4.5, 0), Direction: Vec3(0, -1, 0), Width: 5, Height: 3.5, Color: "#fff0dc", Intensity: 18},
		{ID: "__gosx_stage_rim_tube", Shape: AreaLightShapeTube, Position: Vec3(3, 2.4, -1), Direction: Vec3(-1, -.15, 0), Tangent: Vec3(0, 0, 1), Width: 3, Radius: .12, Color: "#d8e5ff", Intensity: 9},
	}
}

// stageNodeID returns the ID of a reserved stage graph node when available.
func stageNodeID(node Node) (string, bool) {
	switch value := node.(type) {
	case Mesh:
		return value.ID, true
	case AmbientLight:
		return value.ID, true
	case DirectionalLight:
		return value.ID, true
	case HemisphereLight:
		return value.ID, true
	case PointLight:
		return value.ID, true
	default:
		return "", false
	}
}

// PostFXPreset chooses a compact post-processing recipe.
type PostFXPreset string

const (
	PostFXPresetCinematic     PostFXPreset = "cinematic"
	PostFXPresetCrispProduct  PostFXPreset = "crisp-product"
	PostFXPresetDreamyBloom   PostFXPreset = "dreamy-bloom"
	PostFXPresetNoir          PostFXPreset = "noir"
	PostFXPresetRetroCRT      PostFXPreset = "retro-crt"
	PostFXPresetWarmFilm      PostFXPreset = "warm-film"
	PostFXPresetProductStudio PostFXPreset = "product-studio"
)

// PostFXEffects returns a fresh set of effects for preset. An unknown preset
// returns no effects.
func PostFXEffects(preset PostFXPreset) []PostEffect {
	switch preset {
	case PostFXPresetCinematic:
		return []PostEffect{Tonemap{Mode: TonemapAgX, Exposure: 1}, Bloom{Threshold: 1.05, Strength: 0.2, Radius: 5}, Vignette{Intensity: 0.16}}
	case PostFXPresetCrispProduct:
		return []PostEffect{Sharpen{Strength: 0.24, Clamp: 0.2}, FXAA{}}
	case PostFXPresetDreamyBloom:
		return []PostEffect{Bloom{Threshold: 0.72, Strength: 0.42, Radius: 8}, ColorGrade{Exposure: 1.02, Contrast: 0.94, Saturation: 1.08}, Vignette{Intensity: 0.1}}
	case PostFXPresetNoir:
		return []PostEffect{ColorGrade{Exposure: 0.98, Contrast: 1.14, Saturation: 0.08}, Vignette{Intensity: 0.32}}
	case PostFXPresetWarmFilm:
		return []PostEffect{Tonemap{Mode: TonemapAgX, Exposure: 1.02}, ColorGrade{Exposure: 1.03, Contrast: 1.04, Saturation: 1.08}, Bloom{Threshold: 1.25, Strength: .12, Radius: 4}, Vignette{Intensity: .12}}
	case PostFXPresetProductStudio:
		return []PostEffect{Tonemap{Mode: TonemapAgX, Exposure: 1}, ColorGrade{Exposure: 1, Contrast: 1.06, Saturation: .96}, Sharpen{Strength: .18, Clamp: .15}, FXAA{}}
	case PostFXPresetRetroCRT:
		return []PostEffect{Tonemap{Mode: TonemapFilmic, Exposure: 0.96}, Grain{}, Vignette{Intensity: 0.28}, FXAA{}}
	default:
		return nil
	}
}
