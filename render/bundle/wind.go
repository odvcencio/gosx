package bundle

import (
	"math"

	"m31labs.dev/gosx/engine"
)

// windReachPerSpeed is how far the tip of a mesh bends for each m/s of wind, in
// parts of its height. windOffset in native-lit.wgsl holds the same number.
const windReachPerSpeed = 0.1

// windUniform packs the wind into the two vec4 that windOffset reads: direction,
// speed and time, then gust, gustScale, gustSpeed and frequency.
func windUniform(wind *engine.RenderWind, timeSeconds float64) [2][4]float32 {
	if wind == nil {
		return [2][4]float32{1: {1: 1}}
	}
	return [2][4]float32{
		{float32(wind.DirectionX), float32(wind.DirectionZ), float32(wind.Speed), float32(timeSeconds)},
		{float32(wind.Gust), float32(max(1, wind.GustScale)), float32(wind.GustSpeed), float32(wind.Frequency)},
	}
}

// windLane packs the sway and the height of a mesh as half floats into the last
// lane of its instance records. Zero is a mesh that stands still.
func windLane(wind *engine.RenderInstancedWind) uint32 {
	if wind == nil || !(wind.Sway > 0) {
		return 0
	}
	return uint32(halfFloatBits(float32(wind.Sway))) | uint32(halfFloatBits(float32(max(1e-3, wind.Height))))<<16
}

// windReach is how far the wind can move a vertex of an unscaled mesh. The cull
// pass adds it to the radius, so a tree at the edge of the picture stays while its
// top bends into view.
func windReach(wind *engine.RenderWind, mesh *engine.RenderInstancedWind) float32 {
	if wind == nil || mesh == nil || !(mesh.Sway > 0) {
		return 0
	}
	// The tip also sinks by 0.3 of the way that it bends.
	along := math.Hypot(math.Hypot(wind.DirectionX, wind.DirectionZ), 0.3)
	return float32(along * mesh.Sway * math.Abs(wind.Speed) * windReachPerSpeed * (1 + math.Abs(wind.Gust)) * max(1e-3, mesh.Height))
}
