package engine

// RenderPoint is a 2D point in screen space.
type RenderPoint struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
}

// RenderLine is a single screen-space line segment.
type RenderLine struct {
	From      RenderPoint `json:"from"`
	To        RenderPoint `json:"to"`
	Color     string      `json:"color,omitempty"`
	LineWidth float64     `json:"lineWidth,omitempty"`
}

// RenderLabel is a screen-space text overlay anchored to a scene position.
// Position, the sizes and the offsets are pixels of the frame. As in the browser
// runtime, zero means 180 for MaxWidth, 18 for LineHeight, -14 for OffsetY, 0.5
// for AnchorX and 1 for AnchorY; scene.Zero asks for an anchor of 0.
type RenderLabel struct {
	ID          string      `json:"id,omitempty"`
	Text        string      `json:"text,omitempty"`
	ClassName   string      `json:"className,omitempty"`
	Position    RenderPoint `json:"position"`
	Depth       float64     `json:"depth,omitempty"`
	Priority    float64     `json:"priority,omitempty"`
	MaxWidth    float64     `json:"maxWidth,omitempty"`
	MaxLines    int         `json:"maxLines,omitempty"`
	Overflow    string      `json:"overflow,omitempty"`
	Font        string      `json:"font,omitempty"`
	LineHeight  float64     `json:"lineHeight,omitempty"`
	Color       string      `json:"color,omitempty"`
	Background  string      `json:"background,omitempty"`
	BorderColor string      `json:"borderColor,omitempty"`
	OffsetX     float64     `json:"offsetX,omitempty"`
	OffsetY     float64     `json:"offsetY,omitempty"`
	AnchorX     float64     `json:"anchorX,omitempty"`
	AnchorY     float64     `json:"anchorY,omitempty"`
	Collision   string      `json:"collision,omitempty"`
	Occlude     bool        `json:"occlude,omitempty"`
	WhiteSpace  string      `json:"whiteSpace,omitempty"`
	TextAlign   string      `json:"textAlign,omitempty"`
}

// RenderSprite is a projected image overlay anchored to a scene position.
// Position, Width, Height and the offsets are pixels of the frame. A zero
// Opacity means 1, and a zero AnchorX or AnchorY means 0.5, as in the browser
// runtime; scene.Zero asks for 0.
type RenderSprite struct {
	ID        string      `json:"id,omitempty"`
	Src       string      `json:"src,omitempty"`
	ClassName string      `json:"className,omitempty"`
	Position  RenderPoint `json:"position"`
	Depth     float64     `json:"depth,omitempty"`
	Priority  float64     `json:"priority,omitempty"`
	Width     float64     `json:"width,omitempty"`
	Height    float64     `json:"height,omitempty"`
	Opacity   float64     `json:"opacity,omitempty"`
	OffsetX   float64     `json:"offsetX,omitempty"`
	OffsetY   float64     `json:"offsetY,omitempty"`
	AnchorX   float64     `json:"anchorX,omitempty"`
	AnchorY   float64     `json:"anchorY,omitempty"`
	Occlude   bool        `json:"occlude,omitempty"`
	Fit       string      `json:"fit,omitempty"`
}

// RenderHTML is a dom-mode HTML surface placed in world space on the canvas
// board. X/Y are world units (the client projects them via the ortho camera);
// Width/Height are page pixels. Markup is trusted host-authored HTML.
type RenderHTML struct {
	ID            string  `json:"id"`
	Markup        string  `json:"markup"`
	X             float64 `json:"x"`
	Y             float64 `json:"y"`
	Width         float64 `json:"width"`
	Height        float64 `json:"height"`
	PointerEvents string  `json:"pointerEvents,omitempty"`
}

// RenderCamera describes the camera used for world-space rendering.
//
// Mode selects the projection pipeline. The empty string is the default
// (perspective 3D, Scene3D's path). The constant bundle.OrthoCamera2DMode
// switches to the 2D pipeline (orthographic projection, depth + lighting
// + post-FX disabled). For ortho2d cameras, X/Y are reused
// as pan offsets and Z is the zoom factor (1 = 1 world unit per pixel).
type RenderCamera struct {
	Mode      string  `json:"mode,omitempty"`
	X         float64 `json:"x,omitempty"`
	Y         float64 `json:"y,omitempty"`
	Z         float64 `json:"z,omitempty"`
	RotationX float64 `json:"rotationX,omitempty"`
	RotationY float64 `json:"rotationY,omitempty"`
	RotationZ float64 `json:"rotationZ,omitempty"`
	FOV       float64 `json:"fov,omitempty"`
	Near      float64 `json:"near,omitempty"`
	Far       float64 `json:"far,omitempty"`
	// Orthographic projection bounds; meaningful when Mode is "orthographic".
	Left   float64 `json:"left,omitempty"`
	Right  float64 `json:"right,omitempty"`
	Top    float64 `json:"top,omitempty"`
	Bottom float64 `json:"bottom,omitempty"`
	Zoom   float64 `json:"zoom,omitempty"`
}

// RenderLight is a resolved scene light record.
type RenderLight struct {
	ID          string  `json:"id,omitempty"`
	Kind        string  `json:"kind,omitempty"`
	Color       string  `json:"color,omitempty"`
	GroundColor string  `json:"groundColor,omitempty"`
	Intensity   float64 `json:"intensity,omitempty"`
	X           float64 `json:"x,omitempty"`
	Y           float64 `json:"y,omitempty"`
	Z           float64 `json:"z,omitempty"`
	DirectionX  float64 `json:"directionX,omitempty"`
	DirectionY  float64 `json:"directionY,omitempty"`
	DirectionZ  float64 `json:"directionZ,omitempty"`
	Angle       float64 `json:"angle,omitempty"`
	Penumbra    float64 `json:"penumbra,omitempty"`
	Range       float64 `json:"range,omitempty"`
	Decay       float64 `json:"decay,omitempty"`
	CastShadow  bool    `json:"castShadow,omitempty"`
	ShadowBias  float64 `json:"shadowBias,omitempty"`
	ShadowSize  int     `json:"shadowSize,omitempty"`
	// ShadowSoftness widens the edge of the shadow with the distance from the
	// caster. Zero gives a hard edge.
	ShadowSoftness float64 `json:"shadowSoftness,omitempty"`
	// Width and Height are the edges of a "rect-area" light. Zero means 1. A
	// "tube-area" light has the length Width and the radius Height.
	Width  float64 `json:"width,omitempty"`
	Height float64 `json:"height,omitempty"`
	// Tangent is the width axis of a "rect-area" light or the axis of a
	// "tube-area" light. Without one the renderer picks it from the direction.
	Tangent [3]float64 `json:"tangent,omitzero"`
	// TwoSided lights both sides of a "rect-area" light.
	TwoSided bool `json:"twoSided,omitempty"`
	// Coefficients are the spherical harmonics of a light probe, as nine linear
	// RGB values in the order of scene.LightProbe.Coefficients. They take the
	// place of its flat light.
	Coefficients *[9][3]float64 `json:"coefficients,omitempty"`
}

// RenderEnvironment describes scene-wide lighting state.
type RenderEnvironment struct {
	AmbientColor     string  `json:"ambientColor,omitempty"`
	AmbientIntensity float64 `json:"ambientIntensity,omitempty"`
	SkyColor         string  `json:"skyColor,omitempty"`
	SkyIntensity     float64 `json:"skyIntensity,omitempty"`
	GroundColor      string  `json:"groundColor,omitempty"`
	GroundIntensity  float64 `json:"groundIntensity,omitempty"`
	Exposure         float64 `json:"exposure,omitempty"`
	ToneMapping      string  `json:"toneMapping,omitempty"`
	EnvMap           string  `json:"envMap,omitempty"`
	EnvIntensity     float64 `json:"envIntensity,omitempty"`
	EnvRotation      float64 `json:"envRotation,omitempty"`
	FogColor         string  `json:"fogColor,omitempty"`
	FogDensity       float64 `json:"fogDensity,omitempty"`
	// NoDefaultLight takes a color strength of zero as no light, and a frame without
	// lights as unlit. Without it, the native renderer puts a soft sky and a lamp
	// in their place.
	NoDefaultLight bool `json:"noDefaultLight,omitempty"`
	// World holds the newer parts of a scene. Most scenes leave it nil.
	World *RenderWorld `json:"world,omitempty"`
}

// RenderWorld holds the parts of a scene that most scenes leave out. A frame passes
// its RenderBundle by value, so a new part belongs here and not in RenderBundle or
// RenderEnvironment. TestRenderBundleStaysSmall limits their size.
type RenderWorld struct {
	// ClusteredLighting shades a pixel only with the lights near it. It draws scenes
	// of 16 to 256 lights faster and changes no picture. A light without a Range
	// reaches every pixel.
	ClusteredLighting bool `json:"clusteredLighting,omitempty"`
	// IBL lights the scene in place of EnvMap and the ambient, sky and ground
	// colors of its RenderEnvironment.
	IBL RenderIBL `json:"ibl,omitzero"`
	// Probes replace the light from around inside their boxes.
	Probes []RenderEnvironmentProbe `json:"probes,omitempty"`
	// Sky replaces the background color.
	Sky *RenderSky `json:"sky,omitempty"`
	// Ocean draws a sea.
	Ocean *RenderOcean `json:"ocean,omitempty"`
	// Terrain draws the ground of a height map.
	Terrain *RenderTerrain `json:"terrain,omitempty"`
	// Subsurface spreads the light under materials with a Subsurface strength.
	Subsurface *RenderSubsurface `json:"subsurface,omitempty"`
	// Wind bends the instanced meshes that have a Wind of their own.
	Wind *RenderWind `json:"wind,omitempty"`
}

// RenderWind is the wind of a scene. It has no defaults: a Speed of zero is calm.
// See scene.Wind.
type RenderWind struct {
	// DirectionX and DirectionZ are a unit vector that points where the wind blows.
	DirectionX float64 `json:"directionX,omitempty"`
	DirectionZ float64 `json:"directionZ,omitempty"`
	Speed      float64 `json:"speed,omitempty"`
	Gust       float64 `json:"gust,omitempty"`
	GustScale  float64 `json:"gustScale,omitempty"` // at least 1
	GustSpeed  float64 `json:"gustSpeed,omitempty"`
	Frequency  float64 `json:"frequency,omitempty"`
}

// RenderInstancedWind says how much the wind of a scene bends a mesh. Sway goes from
// 0 to 1. A vertex at Height above the origin of its instance bends the full way, and
// one at the origin stays. The shadow stays too.
type RenderInstancedWind struct {
	Sway   float64 `json:"sway,omitempty"`
	Height float64 `json:"height,omitempty"`
}

// RenderEnvironmentProbe is image light captured at Position, for the surfaces inside
// Influence. All probes of a frame, and the IBL of the scene, need cubes of the same
// size with the same mip levels. A frame can have four probes.
type RenderEnvironmentProbe struct {
	ID        string     `json:"id,omitempty"`
	Position  [3]float64 `json:"position,omitzero"`
	Influence RenderBox  `json:"influence,omitzero"`
	// Projection is the box of walls that the reflections show. Nil means Influence.
	Projection *RenderBox `json:"projection,omitempty"`
	// BlendDistance is how far inside Influence the light reaches full strength. Zero
	// means 0.5.
	BlendDistance float64 `json:"blendDistance,omitempty"`
	// Intensity multiplies the light. Zero means 1.
	Intensity float64 `json:"intensity,omitempty"`
	// IBL needs all three textures, as files or data URLs of half floats.
	IBL RenderIBL `json:"ibl,omitzero"`
}

// RenderBox is a box along the axes of the world.
type RenderBox struct {
	Min [3]float64 `json:"min,omitzero"`
	Max [3]float64 `json:"max,omitzero"`
}

// RenderSubsurface holds the settings of the light that spreads under skin or wax.
type RenderSubsurface struct {
	// ScatterRadius is how far the light spreads. Zero means 1.5.
	ScatterRadius float64 `json:"scatterRadius,omitempty"`
	// Samples is how many colors a pixel mixes in each direction, an odd number from
	// 3 to 15. Zero means 11.
	Samples int `json:"samples,omitempty"`
}

// RenderSky is the background of a scene. In "gradient" mode it blends the three
// colors by height. In "environment" mode it shows the radiance of IBL or else
// EnvMap, or HorizonColor when there is neither. In "physical" mode it computes
// daylight from the fields after Intensity, which mean the same as in scene.Sky.
// Any other mode draws nothing.
type RenderSky struct {
	Mode         string `json:"mode"`
	TopColor     string `json:"topColor,omitempty"`
	HorizonColor string `json:"horizonColor,omitempty"`
	BottomColor  string `json:"bottomColor,omitempty"`
	// Blur picks a mip level of the environment, from 0 for the first to 1 for
	// the last.
	Blur float64 `json:"blur,omitempty"`
	// Intensity scales the light of the sky. Zero means 1.
	Intensity float64 `json:"intensity,omitempty"`

	SunDirection        [3]float64 `json:"sunDirection,omitzero"`
	Turbidity           float64    `json:"turbidity,omitempty"`
	Rayleigh            float64    `json:"rayleigh,omitempty"`
	MieCoefficient      float64    `json:"mieCoefficient,omitempty"`
	MieDirectionalG     float64    `json:"mieDirectionalG,omitempty"`
	SunDiskRadius       float64    `json:"sunDiskRadius,omitempty"`
	HorizonTint         string     `json:"horizonTint,omitempty"`
	HorizonTintStrength float64    `json:"horizonTintStrength,omitempty"`
	ZenithDarken        float64    `json:"zenithDarken,omitempty"`

	Night *RenderSkyNight `json:"night,omitempty"`

	Clouds *RenderSkyClouds `json:"clouds,omitempty"`
}

// RenderOcean draws a sea to the horizon. The fields, their units and their
// defaults are those of scene.Ocean.
type RenderOcean struct {
	Level         float64 `json:"level,omitempty"`
	WindDirection float64 `json:"windDirection,omitempty"` // degrees
	WaveHeight    float64 `json:"waveHeight,omitempty"`
	WaveLength    float64 `json:"waveLength,omitempty"`
	Choppiness    float64 `json:"choppiness,omitempty"`
	Speed         float64 `json:"speed,omitempty"`
	DeepColor     string  `json:"deepColor,omitempty"`
	ShallowColor  string  `json:"shallowColor,omitempty"`
	ScatterColor  string  `json:"scatterColor,omitempty"`
	FoamColor     string  `json:"foamColor,omitempty"`
	Clarity       float64 `json:"clarity,omitempty"`
	Roughness     float64 `json:"roughness,omitempty"`
	Foam          float64 `json:"foam,omitempty"`
	Surf          float64 `json:"surf,omitempty"`
	Extent        float64 `json:"extent,omitempty"`
	// Bathymetry is the seabed. Without one the sea is deep everywhere.
	Bathymetry *RenderOceanBathymetry `json:"bathymetry,omitempty"`
	// Spectrum draws the waves of a wind sea instead of the six waves that WaveHeight,
	// WaveLength and Speed describe.
	Spectrum *RenderOceanSpectrum `json:"spectrum,omitempty"`
	// Reflections shows the scene in the water, not only the sky.
	Reflections *RenderOceanReflections `json:"reflections,omitempty"`
}

// RenderOceanReflections has the fields of scene.OceanReflections. The "ssr" part of Mode
// finds in the picture what the water reflects. The "planar" part draws the opaque meshes
// with PlanarReflection once more, as seen from below the water.
type RenderOceanReflections struct {
	Mode       string  `json:"mode"`
	Resolution float64 `json:"resolution,omitempty"` // of the copies, from 0.125 to 1; zero means 0.5
	Strength   float64 `json:"strength,omitempty"`   // from 0 to 1; zero means 1
}

// RenderOceanSpectrum is the state of a wind sea. The fields are those of
// scene.OceanSpectrum and scene.OceanPresentation, and zero means the same default. The
// wind blows along WindDirection of RenderOcean, and Choppiness sharpens the crests.
type RenderOceanSpectrum struct {
	WindSpeed       float64 `json:"windSpeed,omitempty"` // m/s
	Fetch           float64 `json:"fetch,omitempty"`     // km
	PeakEnhancement float64 `json:"peakEnhancement,omitempty"`
	Spread          float64 `json:"spread,omitempty"`
	Swell           float64 `json:"swell,omitempty"`
	SwellDirection  float64 `json:"swellDirection,omitempty"` // degrees
	Seed            uint32  `json:"seed,omitempty"`
	// FoamThreshold is how far a crest is pressed together before it breaks: 1 is not at
	// all. Zero draws no foam at sea.
	FoamThreshold     float64 `json:"foamThreshold,omitempty"`
	TimeScale         float64 `json:"timeScale,omitempty"`
	DriftX            float64 `json:"driftX,omitempty"` // m/s of the water
	DriftZ            float64 `json:"driftZ,omitempty"`
	TransitionSeconds float64 `json:"transitionSeconds,omitempty"`
}

// RenderOceanBathymetry is an image of the seabed and the shore. The fields are those
// of scene.OceanBathymetry.
type RenderOceanBathymetry struct {
	Src            string  `json:"src"`
	MinX           float64 `json:"minX,omitempty"`
	MinZ           float64 `json:"minZ,omitempty"`
	MaxX           float64 `json:"maxX,omitempty"`
	MaxZ           float64 `json:"maxZ,omitempty"`
	MinHeight      float64 `json:"minHeight,omitempty"`
	MaxHeight      float64 `json:"maxHeight,omitempty"`
	Encoding       string  `json:"encoding,omitempty"`
	ShoreDistance  float64 `json:"shoreDistance,omitempty"`
	ShoreFoam      float64 `json:"shoreFoam,omitempty"`
	ShoreTurbidity float64 `json:"shoreTurbidity,omitempty"`
}

// RenderTerrain draws the ground of a height map. scene.Terrain lowers to these values
// and works out Levels, Spacing and LODErrors. Zero means the default of scene.Terrain,
// except for the position.
type RenderTerrain struct {
	Columns int `json:"columns"`
	Rows    int `json:"rows"`
	// Heights holds the samples as little-endian 16-bit numbers, row by row. To change
	// them put another slice here: the renderer doesn't look for changes inside of one.
	Heights []byte `json:"heights"`
	// MinX and MinZ are the corner of the first sample, and BaseY the height of a
	// sample of zero.
	MinX        float64 `json:"minX"`
	MinZ        float64 `json:"minZ"`
	BaseY       float64 `json:"baseY,omitempty"`
	SizeX       float64 `json:"sizeX,omitempty"`
	SizeZ       float64 `json:"sizeZ,omitempty"`
	HeightScale float64 `json:"heightScale,omitempty"`
	// Levels is how many levels of detail there are, and Spacing the distance of the
	// vertices of the finest. LODErrors is how far each level may lie off the samples.
	Levels         int                  `json:"levels,omitempty"`
	Spacing        float64              `json:"spacing,omitempty"`
	LODErrors      []float64            `json:"lodErrors,omitempty"`
	PixelError     float64              `json:"pixelError,omitempty"`
	TriplanarSlope float64              `json:"triplanarSlope,omitempty"` // degrees
	Layers         []RenderTerrainLayer `json:"layers,omitempty"`         // four at most
	Splat          *RenderTerrainSplat  `json:"splat,omitempty"`
	CastShadow     bool                 `json:"castShadow,omitempty"`
	ReceiveShadow  bool                 `json:"receiveShadow,omitempty"`
}

// RenderTerrainLayer is one material of the ground. See scene.TerrainLayer. A layer with
// a MinHeight and a MaxHeight of zero has no limits in height.
type RenderTerrainLayer struct {
	Color       string  `json:"color,omitempty"`
	Albedo      string  `json:"albedo,omitempty"`
	Normal      string  `json:"normal,omitempty"`
	Roughness   float64 `json:"roughness,omitempty"`
	Scale       float64 `json:"scale,omitempty"`
	MinHeight   float64 `json:"minHeight,omitempty"`
	MaxHeight   float64 `json:"maxHeight,omitempty"`
	MinSlope    float64 `json:"minSlope,omitempty"` // degrees
	MaxSlope    float64 `json:"maxSlope,omitempty"`
	HeightBlend float64 `json:"heightBlend,omitempty"`
	SlopeBlend  float64 `json:"slopeBlend,omitempty"`
}

// RenderTerrainSplat paints layers 1, 2 and 3 with the red, green and blue of an RGBA8
// image over the whole ground. Data follows the rule of RenderTerrain.Heights.
type RenderTerrainSplat struct {
	Columns int    `json:"columns"`
	Rows    int    `json:"rows"`
	Data    []byte `json:"data"`
}

// RenderSkyClouds draws a layer of clouds in a physical sky. The fields, their units
// and their defaults are those of scene.SkyClouds.
type RenderSkyClouds struct {
	Coverage  float64 `json:"coverage"`
	Altitude  float64 `json:"altitude,omitempty"`
	Scale     float64 `json:"scale,omitempty"`
	Speed     float64 `json:"speed,omitempty"`
	Direction float64 `json:"direction,omitempty"`
	Opacity   float64 `json:"opacity,omitempty"`
}

// RenderSkyNight is the night layer of a physical sky. Its fields and their
// defaults are those of scene.SkyNight.
type RenderSkyNight struct {
	StarDensity    float64    `json:"starDensity,omitempty"`
	StarBrightness float64    `json:"starBrightness,omitempty"`
	StarSeed       uint32     `json:"starSeed,omitempty"`
	MoonDirection  [3]float64 `json:"moonDirection,omitzero"`
	MoonPhase      float64    `json:"moonPhase,omitempty"`
	MoonRadius     float64    `json:"moonRadius,omitempty"`
	MoonIntensity  float64    `json:"moonIntensity,omitempty"`
}

// RenderIBL names the three KTX2 textures of baked image light, as
// assetpipe/ibl writes them: a cube of radiance with one roughness per mip
// level, a cube of irradiance, and the BRDF table. All three are needed. A scene
// can have SphericalHarmonics without them.
type RenderIBL struct {
	Radiance   string `json:"radiance,omitempty"`
	Irradiance string `json:"irradiance,omitempty"`
	BRDFLUT    string `json:"brdfLUT,omitempty"`
	// SphericalHarmonics light diffuse surfaces while neither these textures nor
	// EnvMap do. The order is that of RenderLight.Coefficients.
	SphericalHarmonics *[9][3]float64 `json:"sphericalHarmonics,omitempty"`
}

// RenderPoints is a GPU-ready particle system entry for the render bundle.
type RenderPoints struct {
	ID          string    `json:"id,omitempty"`
	Count       int       `json:"count"`
	Positions   []float64 `json:"positions,omitempty"`
	Sizes       []float64 `json:"sizes,omitempty"`
	Colors      []float64 `json:"colors,omitempty"`
	Color       string    `json:"color,omitempty"`
	Size        float64   `json:"size,omitempty"`
	Opacity     float64   `json:"opacity,omitempty"`
	BlendMode   string    `json:"blendMode,omitempty"`
	DepthWrite  *bool     `json:"depthWrite,omitempty"`
	Attenuation bool      `json:"attenuation,omitempty"`
	// Style is "square", "focus" or "glow". The pixel sizes bound the drawn
	// size of a point; zero means no bound.
	Style        string  `json:"style,omitempty"`
	MinPixelSize float64 `json:"minPixelSize,omitempty"`
	MaxPixelSize float64 `json:"maxPixelSize,omitempty"`
	// Optional authored shader fields forwarded from the scene payload.
	CustomVertex       string         `json:"customVertex,omitempty"`
	CustomFragment     string         `json:"customFragment,omitempty"`
	CustomVertexWGSL   string         `json:"customVertexWGSL,omitempty"`
	CustomFragmentWGSL string         `json:"customFragmentWGSL,omitempty"`
	CustomUniforms     map[string]any `json:"customUniforms,omitempty"`
	ShaderBackend      string         `json:"shaderBackend,omitempty"`
	ShaderLayout       map[string]any `json:"shaderLayout,omitempty"`
}

// RenderMaterial is a resolved material profile for a draw bundle.
type RenderMaterial struct {
	Key     string `json:"key,omitempty"`
	Kind    string `json:"kind,omitempty"`
	Color   string `json:"color,omitempty"`
	Texture string `json:"texture,omitempty"`
	// AlphaCutoff discards a surface or shadow fragment when texture alpha
	// times opacity falls below the threshold. Zero disables the test.
	AlphaCutoff float64   `json:"alphaCutoff,omitempty"`
	Opacity     float64   `json:"opacity,omitempty"`
	Wireframe   bool      `json:"wireframe,omitempty"`
	BlendMode   string    `json:"blendMode,omitempty"`
	RenderPass  string    `json:"renderPass,omitempty"`
	ShaderData  []float64 `json:"shaderData,omitempty"`
	Emissive    float64   `json:"emissive,omitempty"`
	Roughness   float64   `json:"roughness,omitempty"`
	Metalness   float64   `json:"metalness,omitempty"`
	Clearcoat   float64   `json:"clearcoat,omitempty"`
	Sheen       float64   `json:"sheen,omitempty"`
	// SheenColor is linear and white by default. SheenRoughness is 0.5 by default.
	SheenColor     *[3]float64 `json:"sheenColor,omitempty"`
	SheenRoughness *float64    `json:"sheenRoughness,omitempty"`
	Transmission   float64     `json:"transmission,omitempty"`
	// Thickness is the length of the way through the glass, before the scale of the
	// mesh. Over AttenuationDistance white light takes AttenuationColor, which is
	// linear. Dispersion splits the colors.
	Thickness           float64     `json:"thickness,omitempty"`
	AttenuationDistance float64     `json:"attenuationDistance,omitempty"`
	AttenuationColor    *[3]float64 `json:"attenuationColor,omitempty"`
	Dispersion          float64     `json:"dispersion,omitempty"`
	Iridescence         float64     `json:"iridescence,omitempty"`
	// IridescenceIOR is the refractive index of the film, 1.3 by default.
	// IridescenceThicknessMax is its thickness in nanometers, 400 by default.
	IridescenceIOR          *float64 `json:"iridescenceIOR,omitempty"`
	IridescenceThicknessMax *float64 `json:"iridescenceThicknessMax,omitempty"`
	Anisotropy              float64  `json:"anisotropy,omitempty"`
	// IridescenceThicknessMin is the thickness where IridescenceThicknessMap is
	// black, 100 nanometers by default.
	IridescenceThicknessMin *float64 `json:"iridescenceThicknessMin,omitempty"`
	// AnisotropyRotation turns the stretched highlight, in radians.
	AnisotropyRotation float64     `json:"anisotropyRotation,omitempty"`
	SpecularIntensity  *float64    `json:"specularIntensity,omitempty"`
	SpecularColor      *[3]float64 `json:"specularColor,omitempty"`
	IOR                *float64    `json:"ior,omitempty"`
	NormalMap          string      `json:"normalMap,omitempty"`
	RoughnessMap       string      `json:"roughnessMap,omitempty"`
	MetalnessMap       string      `json:"metalnessMap,omitempty"`
	EmissiveMap        string      `json:"emissiveMap,omitempty"`
	// ORMMap supplies linear occlusion, roughness and metalness in RGB.
	// Parallax reads HeightMap.r or, if omitted, ORMMap.a. White is the top.
	ORMMap               string `json:"ormMap,omitempty"`
	HeightMap            string `json:"heightMap,omitempty"`
	OcclusionMap         string `json:"occlusionMap,omitempty"`
	SpecularIntensityMap string `json:"specularIntensityMap,omitempty"`
	SpecularColorMap     string `json:"specularColorMap,omitempty"`
	// Subsurface is how strongly light spreads under the surface, from 0 to 1. It
	// takes effect with RenderWorld.Subsurface.
	Subsurface                  float64        `json:"subsurface,omitempty"`
	DiffuseTransmission         float64        `json:"diffuseTransmission,omitempty"`
	DiffuseTransmissionColor    *[3]float64    `json:"diffuseTransmissionColor,omitempty"`
	DiffuseTransmissionMap      string         `json:"diffuseTransmissionMap,omitempty"`
	DiffuseTransmissionColorMap string         `json:"diffuseTransmissionColorMap,omitempty"`
	OcclusionStrength           *float64       `json:"occlusionStrength,omitempty"`
	ParallaxScale               float64        `json:"parallaxScale,omitempty"`
	CustomVertex                string         `json:"customVertex,omitempty"`
	CustomFragment              string         `json:"customFragment,omitempty"`
	CustomVertexWGSL            string         `json:"customVertexWGSL,omitempty"`
	CustomFragmentWGSL          string         `json:"customFragmentWGSL,omitempty"`
	CustomUniforms              map[string]any `json:"customUniforms,omitempty"`
	ShaderBackend               string         `json:"shaderBackend,omitempty"`
	ShaderLayout                map[string]any `json:"shaderLayout,omitempty"`
	Unlit                       bool           `json:"unlit,omitempty"`
	// DoubleSided draws the back faces too.
	DoubleSided bool `json:"doubleSided,omitempty"`
	// EmissiveColor is the linear RGB color that Emissive scales, and it tints
	// EmissiveMap. Without it the material emits the map or its own color.
	EmissiveColor *[3]float64 `json:"emissiveColor,omitempty"`
	// NormalScale scales the tilt of NormalMap. Nil means 1.
	NormalScale *float64 `json:"normalScale,omitempty"`
	// RimStrength adds light at the silhouette, in the linear RGB of RimColor or in
	// white. RimPower narrows it; zero means 2.
	RimColor    *[3]float64 `json:"rimColor,omitempty"`
	RimPower    float64     `json:"rimPower,omitempty"`
	RimStrength float64     `json:"rimStrength,omitempty"`
	// SpecularAAVariance and SpecularAAThreshold, both from 0 to 1, make the surface
	// rougher where its normal turns fast, so that highlights don't flicker. Either
	// zero turns the filter off.
	SpecularAAVariance  float64 `json:"specularAAVariance,omitempty"`
	SpecularAAThreshold float64 `json:"specularAAThreshold,omitempty"`
	// ClearcoatRoughness is the roughness of the layer that Clearcoat adds.
	ClearcoatRoughness float64 `json:"clearcoatRoughness,omitempty"`
	// These maps scale the fields above for each pixel, in the channels that glTF
	// gives them: the roughness and the thickness maps in green, the sheen roughness
	// in alpha, the transmission in red. ClearcoatNormalMap bends the clear coat only,
	// SheenColorMap holds sRGB colors, and AnisotropyMap a direction in red and green
	// and the strength in blue.
	ClearcoatRoughnessMap   string   `json:"clearcoatRoughnessMap,omitempty"`
	ClearcoatNormalMap      string   `json:"clearcoatNormalMap,omitempty"`
	ClearcoatNormalScale    *float64 `json:"clearcoatNormalScale,omitempty"`
	SheenColorMap           string   `json:"sheenColorMap,omitempty"`
	SheenRoughnessMap       string   `json:"sheenRoughnessMap,omitempty"`
	IridescenceThicknessMap string   `json:"iridescenceThicknessMap,omitempty"`
	AnisotropyMap           string   `json:"anisotropyMap,omitempty"`
	TransmissionMap         string   `json:"transmissionMap,omitempty"`
	ThicknessMap            string   `json:"thicknessMap,omitempty"`
}

// RenderSurface is a textured world-space quad emitted alongside line geometry.
type RenderSurface struct {
	ID              string       `json:"id,omitempty"`
	Kind            string       `json:"kind,omitempty"`
	SourceKind      string       `json:"sourceKind,omitempty"`
	SourceID        string       `json:"sourceID,omitempty"`
	TextureKey      string       `json:"textureKey,omitempty"`
	TextureWidth    int          `json:"textureWidth,omitempty"`
	TextureHeight   int          `json:"textureHeight,omitempty"`
	TextureBytes    int          `json:"textureBytes,omitempty"`
	TextureMaxBytes int          `json:"textureMaxBytes,omitempty"`
	TextureReady    bool         `json:"textureReady,omitempty"`
	Fallback        string       `json:"fallback,omitempty"`
	FallbackReason  string       `json:"fallbackReason,omitempty"`
	MaterialIndex   int          `json:"materialIndex,omitempty"`
	RenderPass      string       `json:"renderPass,omitempty"`
	Static          bool         `json:"static,omitempty"`
	Positions       []float64    `json:"positions,omitempty"`
	UV              []float64    `json:"uv,omitempty"`
	VertexCount     int          `json:"vertexCount,omitempty"`
	Bounds          RenderBounds `json:"bounds,omitempty"`
	DepthNear       float64      `json:"depthNear,omitempty"`
	DepthFar        float64      `json:"depthFar,omitempty"`
	DepthCenter     float64      `json:"depthCenter,omitempty"`
	ViewCulled      bool         `json:"viewCulled,omitempty"`
}

// RenderBounds is a world-space axis-aligned bounds record for a render object.
type RenderBounds struct {
	MinX float64 `json:"minX,omitempty"`
	MinY float64 `json:"minY,omitempty"`
	MinZ float64 `json:"minZ,omitempty"`
	MaxX float64 `json:"maxX,omitempty"`
	MaxY float64 `json:"maxY,omitempty"`
	MaxZ float64 `json:"maxZ,omitempty"`
}

// RenderObject maps a resolved scene object onto a slice of the world-space
// vertex buffers.
type RenderObject struct {
	ID         string `json:"id,omitempty"`
	Kind       string `json:"kind,omitempty"`
	Pickable   *bool  `json:"pickable,omitempty"`
	CastShadow bool   `json:"castShadow,omitempty"`
	// StaticShadow draws this caster into the static shadow layer instead of
	// the cascades. See scene.Mesh.StaticShadow.
	StaticShadow  bool         `json:"staticShadow,omitempty"`
	ReceiveShadow bool         `json:"receiveShadow,omitempty"`
	DepthWrite    *bool        `json:"depthWrite,omitempty"`
	MaterialIndex int          `json:"materialIndex,omitempty"`
	RenderPass    string       `json:"renderPass,omitempty"`
	VertexOffset  int          `json:"vertexOffset,omitempty"`
	VertexCount   int          `json:"vertexCount,omitempty"`
	Static        bool         `json:"static,omitempty"`
	Bounds        RenderBounds `json:"bounds,omitempty"`
	DepthNear     float64      `json:"depthNear,omitempty"`
	DepthFar      float64      `json:"depthFar,omitempty"`
	DepthCenter   float64      `json:"depthCenter,omitempty"`
	ViewCulled    bool         `json:"viewCulled,omitempty"`
	// LineWidth, DashSize and GapSize are pixels of the frame, for an object
	// whose vertices are lines. A width of one or less draws a hairline. A zero
	// DashSize is 2.5 widths, and a zero GapSize equals the dash.
	LineWidth float64 `json:"lineWidth,omitempty"`
	LineDash  bool    `json:"lineDash,omitempty"`
	DashSize  float64 `json:"dashSize,omitempty"`
	GapSize   float64 `json:"gapSize,omitempty"`
}

// RenderPassBundle is a prebatched GPU upload payload for a single render pass.
type RenderPassBundle struct {
	Name        string    `json:"name,omitempty"`
	Blend       string    `json:"blend,omitempty"`
	Depth       string    `json:"depth,omitempty"`
	Static      bool      `json:"static,omitempty"`
	CacheKey    string    `json:"cacheKey,omitempty"`
	Positions   []float64 `json:"positions,omitempty"`
	Colors      []float64 `json:"colors,omitempty"`
	Materials   []float64 `json:"materials,omitempty"`
	VertexCount int       `json:"vertexCount,omitempty"`
	Normals     []float64 `json:"normals,omitempty"`
	UVs         []float64 `json:"uvs,omitempty"`
	Tangents    []float64 `json:"tangents,omitempty"`
}

// RenderAnimation describes a resolved animation clip for the render bundle.
type RenderAnimation struct {
	Name     string                   `json:"name"`
	Channels []RenderAnimationChannel `json:"channels"`
	Duration float64                  `json:"duration"`
}

// RenderAnimationChannel is a single property track within an animation clip.
type RenderAnimationChannel struct {
	TargetID      string    `json:"targetID"`
	Property      string    `json:"property"`
	Times         []float64 `json:"times"`
	Values        []float64 `json:"values"`
	Interpolation string    `json:"interpolation,omitempty"`
}

// RenderPostEffect describes a post-processing effect applied after scene rendering.
type RenderPostEffect struct {
	Kind      string             `json:"kind"`
	Mode      string             `json:"mode,omitempty"`
	Source    string             `json:"source,omitempty"`
	Intensity float64            `json:"intensity,omitempty"`
	Threshold float64            `json:"threshold,omitempty"`
	Radius    float64            `json:"radius,omitempty"`
	Scale     float64            `json:"scale,omitempty"`
	Params    map[string]float64 `json:"params,omitempty"`
	// Fields used by the "customPost" kind only.
	Name          string         `json:"name,omitempty"`
	Stage         string         `json:"stage,omitempty"`
	FragmentWGSL  string         `json:"fragmentWGSL,omitempty"`
	VertexWGSL    string         `json:"vertexWGSL,omitempty"`
	FragmentGLSL  string         `json:"fragmentGLSL,omitempty"`
	VertexGLSL    string         `json:"vertexGLSL,omitempty"`
	ShaderBackend string         `json:"shaderBackend,omitempty"`
	ShaderLayout  map[string]any `json:"shaderLayout,omitempty"`
	Uniforms      map[string]any `json:"uniforms,omitempty"`
	// Fields used by the "decals" kind only. Records holds
	// scene.DecalRecordStride numbers for each decal, as in scene.DecalsIR. A
	// native program appends the records of its own decal pools, because the
	// renderer cannot look up a pool by its name in Pools.
	Materials []RenderDecalMaterial `json:"materials,omitempty"`
	Records   []float32             `json:"records,omitempty"`
	Pools     []string              `json:"pools,omitempty"`
	// Direction is the way the light travels, for the "contactShadows" kind only.
	// Nil or zero takes that of the first directional light.
	Direction *RenderDirection `json:"direction,omitempty"`
}

// RenderDirection is a direction in the world, of any length.
type RenderDirection struct {
	X float64 `json:"x,omitempty"`
	Y float64 `json:"y,omitempty"`
	Z float64 `json:"z,omitempty"`
}

// RenderDecalMaterial is the look of a projected decal. The fields mean the same
// as in scene.DecalMaterial.
type RenderDecalMaterial struct {
	Name              string  `json:"name"`
	Albedo            string  `json:"albedo,omitempty"`
	NormalMap         string  `json:"normalMap,omitempty"`
	RoughnessMap      string  `json:"roughnessMap,omitempty"`
	EmissiveMap       string  `json:"emissiveMap,omitempty"`
	Columns           int     `json:"columns,omitempty"`
	Rows              int     `json:"rows,omitempty"`
	Color             string  `json:"color,omitempty"`
	Roughness         float64 `json:"roughness,omitempty"`
	EmissiveColor     string  `json:"emissiveColor,omitempty"`
	EmissiveIntensity float64 `json:"emissiveIntensity,omitempty"`
	NormalStrength    float64 `json:"normalStrength,omitempty"`
	AngleFadeStart    float64 `json:"angleFadeStart,omitempty"`
	AngleFadeEnd      float64 `json:"angleFadeEnd,omitempty"`
	EdgeFade          float64 `json:"edgeFade,omitempty"`
	Blend             string  `json:"blend,omitempty"`
}

// RenderDiagnostic describes an explicit renderer/backend decision surfaced to
// development tools and headless tests.
type RenderDiagnostic struct {
	Severity string `json:"severity"`
	Code     string `json:"code"`
	Message  string `json:"message"`
	Backend  string `json:"backend,omitempty"`
	Target   string `json:"target,omitempty"`
}

// RenderInstancedMesh is a GPU-ready instanced mesh entry for the render bundle.
type RenderInstancedMesh struct {
	ID              string               `json:"id,omitempty"`
	Kind            string               `json:"kind"`
	Size            float64              `json:"size,omitempty"`
	Width           float64              `json:"width,omitempty"`
	Height          float64              `json:"height,omitempty"`
	Depth           float64              `json:"depth,omitempty"`
	Radius          float64              `json:"radius,omitempty"`
	RadiusTop       float64              `json:"radiusTop,omitempty"`
	RadiusBottom    float64              `json:"radiusBottom,omitempty"`
	Tube            float64              `json:"tube,omitempty"`
	Segments        int                  `json:"segments,omitempty"`
	RadialSegments  int                  `json:"radialSegments,omitempty"`
	TubularSegments int                  `json:"tubularSegments,omitempty"`
	MaterialIndex   int                  `json:"materialIndex"`
	VertexCount     int                  `json:"vertexCount"`
	InstanceCount   int                  `json:"instanceCount"`
	Transforms      []float64            `json:"transforms"`
	Colors          []float64            `json:"colors,omitempty"`
	Attributes      map[string][]float64 `json:"attributes,omitempty"`
	SkinID          string               `json:"skinID,omitempty"`
	JointIndices    []uint32             `json:"jointIndices,omitempty"`
	Weights         []float64            `json:"weights,omitempty"`
	BindPose        []float64            `json:"bindPose,omitempty"`
	CastShadow      bool                 `json:"castShadow,omitempty"`
	// StaticShadow draws this caster into the static shadow layer instead of
	// the cascades. See scene.Mesh.StaticShadow.
	StaticShadow  bool `json:"staticShadow,omitempty"`
	ReceiveShadow bool `json:"receiveShadow,omitempty"`
	// DepthWrite overrides whether the mesh hides what draws later behind it. By
	// default an opaque one does and a see-through one does not.
	DepthWrite *bool `json:"depthWrite,omitempty"`
	// Overlay is "always" or "bias" for a mesh that draws over the rest of the
	// scene, by OverlayOrder. See scene.OverlayMode.
	Overlay      string `json:"overlay,omitempty"`
	OverlayOrder int    `json:"overlayOrder,omitempty"`
	// Vertices replaces the built-in shape that Kind and the sizes name.
	Vertices *RenderMeshVertices `json:"vertices,omitempty"`
	// Wind bends the mesh in the wind of RenderEnvironment. A skinned mesh ignores it.
	Wind *RenderInstancedWind `json:"wind,omitempty"`
	// PlanarReflection draws the mesh in the mirror of a sea with "planar" reflections.
	// scene/preview sets it for every mesh and model without PlanarReflection: false, and
	// not for an InstancedMesh, as in the browser.
	PlanarReflection bool `json:"planarReflection,omitempty"`
}

// RenderParticleEmitter describes an emitter for the render bundle particle system.
type RenderParticleEmitter struct {
	Kind     string  `json:"kind"`
	X        float64 `json:"x,omitempty"`
	Y        float64 `json:"y,omitempty"`
	Z        float64 `json:"z,omitempty"`
	Radius   float64 `json:"radius,omitempty"`
	Rate     float64 `json:"rate,omitempty"`
	Lifetime float64 `json:"lifetime,omitempty"`
	Arms     int     `json:"arms,omitempty"`
	Wind     float64 `json:"wind,omitempty"`
	Scatter  float64 `json:"scatter,omitempty"`
}

// RenderParticleForce describes a force acting on render bundle particles.
type RenderParticleForce struct {
	Kind      string  `json:"kind"`
	Strength  float64 `json:"strength,omitempty"`
	X         float64 `json:"x,omitempty"`
	Y         float64 `json:"y,omitempty"`
	Z         float64 `json:"z,omitempty"`
	Frequency float64 `json:"frequency,omitempty"`
}

// RenderParticleMaterial describes the material for render bundle particles.
type RenderParticleMaterial struct {
	Color       string  `json:"color,omitempty"`
	ColorEnd    string  `json:"colorEnd,omitempty"`
	Size        float64 `json:"size,omitempty"`
	SizeEnd     float64 `json:"sizeEnd,omitempty"`
	Opacity     float64 `json:"opacity,omitempty"`
	OpacityEnd  float64 `json:"opacityEnd,omitempty"`
	BlendMode   string  `json:"blendMode,omitempty"`
	Attenuation bool    `json:"attenuation,omitempty"`
}

// RenderComputeParticles is a GPU-ready compute particle system for the render bundle.
type RenderComputeParticles struct {
	ID       string                 `json:"id,omitempty"`
	Count    int                    `json:"count"`
	Emitter  RenderParticleEmitter  `json:"emitter"`
	Forces   []RenderParticleForce  `json:"forces,omitempty"`
	Material RenderParticleMaterial `json:"material"`
	Bounds   float64                `json:"bounds,omitempty"`

	// Optional Elio/custom kernel override forwarded from scene ComputeParticles.
	ComputeWGSL    string `json:"computeWGSL,omitempty"`
	ComputeEntry   string `json:"computeEntry,omitempty"`
	ComputeBackend string `json:"computeBackend,omitempty"`
	// Optional authored render-pass shader forwarded from scene ComputeParticles.
	RenderVertex        string         `json:"renderVertex,omitempty"`
	RenderFragment      string         `json:"renderFragment,omitempty"`
	RenderVertexWGSL    string         `json:"renderVertexWGSL,omitempty"`
	RenderFragmentWGSL  string         `json:"renderFragmentWGSL,omitempty"`
	RenderUniforms      map[string]any `json:"renderUniforms,omitempty"`
	RenderShaderBackend string         `json:"renderShaderBackend,omitempty"`
	RenderShaderLayout  map[string]any `json:"renderShaderLayout,omitempty"`
}

// RenderBundle is the renderer-facing scene payload emitted by the shared
// engine runtime for a single frame.
type RenderBundle struct {
	Background       string                   `json:"background,omitempty"`
	Camera           RenderCamera             `json:"camera,omitempty"`
	Lights           []RenderLight            `json:"lights,omitempty"`
	Environment      RenderEnvironment        `json:"environment,omitempty"`
	Materials        []RenderMaterial         `json:"materials,omitempty"`
	Objects          []RenderObject           `json:"objects,omitempty"`
	Points           []RenderPoints           `json:"points,omitempty"`
	InstancedMeshes  []RenderInstancedMesh    `json:"instancedMeshes,omitempty"`
	ComputeParticles []RenderComputeParticles `json:"computeParticles,omitempty"`
	Surfaces         []RenderSurface          `json:"surfaces,omitempty"`
	Passes           []RenderPassBundle       `json:"passes,omitempty"`
	Lines            []RenderLine             `json:"lines,omitempty"`
	Labels           []RenderLabel            `json:"labels,omitempty"`
	Sprites          []RenderSprite           `json:"sprites,omitempty"`
	HTML             []RenderHTML             `json:"html,omitempty"`
	Positions        []float64                `json:"positions,omitempty"`
	Colors           []float64                `json:"colors,omitempty"`
	VertexCount      int                      `json:"vertexCount,omitempty"`
	WorldPositions   []float64                `json:"worldPositions,omitempty"`
	WorldColors      []float64                `json:"worldColors,omitempty"`
	WorldVertexCount int                      `json:"worldVertexCount,omitempty"`
	WorldNormals     []float64                `json:"worldNormals,omitempty"`
	WorldUVs         []float64                `json:"worldUVs,omitempty"`
	WorldTangents    []float64                `json:"worldTangents,omitempty"`
	// Triangle/PBR bundle streams for typed primitive meshes. Objects that
	// carry solid shaded geometry land here; line-only wireframes keep using
	// the worldPositions/worldColors path above. MeshObjects entries point at
	// vertices in WorldMeshPositions with VertexOffset/VertexCount exactly like
	// Objects do for WorldPositions, so pickers and cullers can treat both
	// uniformly.
	MeshObjects          []RenderObject     `json:"meshObjects,omitempty"`
	WorldMeshPositions   []float64          `json:"worldMeshPositions,omitempty"`
	WorldMeshNormals     []float64          `json:"worldMeshNormals,omitempty"`
	WorldMeshUVs         []float64          `json:"worldMeshUVs,omitempty"`
	WorldMeshColors      []float64          `json:"worldMeshColors,omitempty"`
	WorldMeshVertexCount int                `json:"worldMeshVertexCount,omitempty"`
	ObjectCount          int                `json:"objectCount,omitempty"`
	Animations           []RenderAnimation  `json:"animations,omitempty"`
	PostEffects          []RenderPostEffect `json:"postEffects,omitempty"`
	PostFXMaxPixels      int                `json:"postFXMaxPixels,omitempty"`
	Diagnostics          []RenderDiagnostic `json:"diagnostics,omitempty"`
	// ShaderLib carries deduplicated shader sources forwarded from the scene IR
	// payload. The native renderer receives kernels via Config override and may
	// ignore this field; server-side bundle consumers that read ComputeWGSL
	// fields should inflate refs (if any) before inspecting compute entries.
	ShaderLib map[string]string `json:"shaderLib,omitempty"`
}
