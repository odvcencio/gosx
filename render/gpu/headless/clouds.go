package headless

import (
	"math"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/internal/skymodel"
)

// cloudLayer is the CPU copy of gosxCloudSurface and skyClouds in render/bundle/clouds.go.
type cloudLayer struct {
	coverage, altitude, scale, opacity float64
	octaves                            int
	offset                             [2]float64 // how far the wind has carried the clouds
	ambient, sunLight, eye, sun        [3]float64
	intensity                          float64
	sky                                skymodel.Terms // without the disk of the sun
}

func cloudsOf(sky *skyBlock, terms skymodel.Terms) cloudLayer {
	settings, drift := sky[14], sky[15]
	c := cloudLayer{coverage: float64(settings[0]), altitude: float64(settings[1]), scale: float64(settings[2]), opacity: float64(settings[3]),
		octaves: int(drift[3]), intensity: float64(sky[3][3]), sun: terms.Sun, sky: terms}
	c.sky.DiskCos = 2
	c.offset = [2]float64{float64(float64(drift[0]) * float64(drift[2])), float64(float64(drift[1]) * float64(drift[2]))}
	for i := range 3 {
		c.ambient[i], c.sunLight[i], c.eye[i] = float64(sky[16][i]), float64(sky[17][i]), float64(sky[18][i])
	}
	return c
}

// at returns where a ray meets the layer, in wavelengths of the noise, and how far
// away that is. The layer lies around the earth.
func (c *cloudLayer) at(ray [3]float32) (place [2]float64, distance float64) {
	const earth = 6371000
	x, y, z := float64(ray[0]), float64(ray[1]), float64(ray[2])
	height := c.eye[1] + earth
	along := float64(c.eye[0]*x) + float64(height*y) + float64(c.eye[2]*z)
	radius := earth + c.altitude
	inside := float64(radius*radius) + float64(along*along) - (float64(c.eye[0]*c.eye[0]) + float64(height*height) + float64(c.eye[2]*c.eye[2]))
	distance = math.Max(math.Sqrt(math.Max(inside, 0))-along, 0)
	place[0] = (c.eye[0] + float64(x*distance) - c.offset[0]) / c.scale
	place[1] = (c.eye[2] + float64(z*distance) - c.offset[1]) / c.scale
	return place, distance
}

// color adds the light that thin cloud scatters around the sun to the surface.
func (c *cloudLayer) color(ray, side, below [3]float32) ([3]float64, float64) {
	out, alpha := c.surface(ray, side, below)
	if alpha == 0 {
		return out, 0
	}
	facing := math.Max(dot64([3]float64{float64(ray[0]), float64(ray[1]), float64(ray[2])}, c.sun), 0)
	phase := 0.42 / det.Pow(math.Max(1.5625-float64(1.5*facing), 0.01), 1.5)
	glow := float64(alpha * (1 - alpha) * phase * 0.28 * smoothstep64(-0.04, 0.05, c.sun[1]))
	for i := range out {
		out[i] += float64(c.sunLight[i] * glow)
	}
	return out, alpha
}

// surface returns the light of the clouds, already multiplied by the alpha. side and
// below are the rays of the other pixels in the block of four. How much of the noise
// lies between them hides detail that is too fine for the picture.
func (c *cloudLayer) surface(ray, side, below [3]float32) ([3]float64, float64) {
	direction := [3]float64{float64(ray[0]), float64(ray[1]), float64(ray[2])}
	fade := smoothstep64(-0.005, 0.025, direction[1])
	if fade == 0 {
		return [3]float64{}, 0
	}
	place, distance := c.at(ray)
	placeSide, _ := c.at(side)
	placeBelow, _ := c.at(below)
	width := math.Abs(placeSide[0]-place[0]) + math.Abs(placeBelow[0]-place[0])
	height := math.Abs(placeSide[1]-place[1]) + math.Abs(placeBelow[1]-place[1])
	footprint := math.Sqrt(float64(width*width) + float64(height*height))
	density, weight, total := 0.0, 0.52, 0.0
	for range c.octaves {
		value := 0.5
		if footprint < 1 {
			value += float64((cloudNoise(place) - 0.5) * (1 - smoothstep64(0.3, 1, footprint)))
		}
		density += float64(weight * value)
		total += weight
		place = [2]float64{float64(place[0]*2.03) + 17.1, float64(place[1]*2.03) + 9.2}
		footprint = float64(footprint * 2.03)
		weight /= 2
	}
	threshold := 1 - c.coverage
	shape := float64(smoothstep64(threshold-0.12, threshold+0.18, density/math.Max(total, 0.1)) * smoothstep64(0, 0.025, c.coverage))
	if shape == 0 {
		return [3]float64{}, 0
	}
	tau := float64(shape * 3.5)
	beer := det.Exp(-tau)
	facing := math.Max(dot64(direction, c.sun), 0)
	silver := float64(det.Pow(facing, 32) * det.Exp(float64(-tau*0.7)) * (1 - beer) * 2.2)
	direct := float64((float64(0.35*(1-det.Exp(float64(-tau*2)))) + silver) * smoothstep64(-0.04, 0.03, c.sun[1]))
	alpha := float64((1 - beer) * c.opacity * fade)
	haze := 1 - det.Exp(-distance/65000)
	norm := math.Sqrt(float64(direction[0]*direction[0]) + 0.025*0.025 + float64(direction[2]*direction[2]))
	horizon := c.sky.Radiance([3]float64{direction[0] / norm, 0.025 / norm, direction[2] / norm})
	var out [3]float64
	for i := range out {
		light := float64(c.ambient[i]*(0.45+float64(0.4*beer))) + float64(c.sunLight[i]*direct)
		light = float64(light*(1-haze)) + float64(horizon[i]*c.intensity*haze)
		out[i] = float64(light * alpha)
	}
	return out, alpha
}

func cloudNoise(place [2]float64) float64 {
	x, y := math.Floor(place[0]), math.Floor(place[1])
	u, v := place[0]-x, place[1]-y
	u, v = float64(u*u*(3-float64(2*u))), float64(v*v*(3-float64(2*v)))
	low := float64(cloudHash(x, y)*(1-u)) + float64(cloudHash(x+1, y)*u)
	high := float64(cloudHash(x, y+1)*(1-u)) + float64(cloudHash(x+1, y+1)*u)
	return float64(low*(1-v)) + float64(high*v)
}

// cloudHash works in float32 like the shader. A value next to a whole number wraps to
// the other end, so more digits would give some places another cloud.
func cloudHash(x, y float64) float64 {
	fract := func(v float32) float32 { return v - float32(math.Floor(float64(v))) }
	a, b := fract(float32(float32(x)*0.1031)), fract(float32(float32(y)*0.1030))
	turn := float32(a*(b+33.33)) + float32(b*(a+33.33))
	a, b = a+turn, b+turn
	return float64(fract(float32((a + b) * a)))
}
