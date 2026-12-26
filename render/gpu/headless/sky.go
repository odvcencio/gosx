package headless

import (
	"math"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/internal/skymodel"
)

// skyBlock is the uniform of skyWGSL.
type skyBlock [19][4]float32

// drawSky is the CPU copy of skyWGSL in render/bundle/sky.go.
func (r *RenderPassEncoder) drawSky() {
	target, ok := r.colorRasterTarget()
	group := r.bindGroups[0]
	if !ok || group == nil {
		return
	}
	var sky skyBlock
	var image, cube textureBinding
	for _, entry := range group.desc.Entries {
		switch entry.Binding {
		case 0:
			buffer, ok := entry.Buffer.(*Buffer)
			if !ok || buffer == nil || entry.Offset+len(sky)*16 > len(buffer.data) {
				return
			}
			for i := range sky {
				sky[i] = readVec4At(buffer.data, entry.Offset+i*16)
			}
		case 2:
			image = boundTexture(entry)
		case 3:
			cube = boundTexture(entry)
		}
	}
	right, up, forward, top, horizon, bottom := sky[0], sky[1], sky[2], sky[3], sky[4], sky[5]
	turn := sceneLighting{panorama: image, envParams: [4]float32{0, forward[3]}}
	physical := physicalSky(&sky)
	clouds := cloudsOf(&sky, physical)
	heightAt := func(y int) float32 { return 1 - float32((float32(y)+0.5)*2)/float32(target.height) }
	rayAt := func(x int, ndcY float32) [3]float32 {
		ndcX := float32((float32(x)+0.5)*2)/float32(target.width) - 1
		var ray [3]float32
		for i := range ray {
			ray[i] = forward[i] + float32(right[i]*ndcX*right[3]) + float32(up[i]*ndcY*up[3])
		}
		return normalize3(ray)
	}
	night := sky[12][0] > 0 || sky[12][3] > 0 || sky[13][2] > 0
	for y := range target.height {
		ndcY := heightAt(y)
		for x := range target.width {
			ray := rayAt(x, ndcY)
			color := [4]float32{horizon[0], horizon[1], horizon[2], 1}
			switch bottom[3] {
			case 0:
				pole := bottom
				if ray[1] >= 0 {
					pole = top
				}
				for i := range 3 {
					color[i] = mix(horizon[i], pole[i], float32(math.Abs(float64(ray[1]))))
				}
			case 1:
				texel := turn.samplePanorama(ray, horizon[3])
				copy(color[:], texel[:])
			case 2:
				texel := cube.sampleCubeLevel(rotateEnvY(ray, forward[3]), horizon[3])
				copy(color[:], texel[:])
			case 4:
				light := physical.Radiance([3]float64{float64(ray[0]), float64(ray[1]), float64(ray[2])})
				for i, v := range light {
					color[i] = float32(v)
				}
				if night {
					// The GPU takes derivatives between the two columns of a pixel pair.
					a, b := rayAt(x&^1, ndcY), rayAt(x|1, ndcY)
					pixelAngle := length3([3]float32{b[0] - a[0], b[1] - a[1], b[2] - a[2]})
					glow := nightSky(ray, sky[11], sky[12], sky[13], float64(pixelAngle))
					for i, v := range glow {
						color[i] = float32(color[i]*(1-float32(0.85*sky[12][3]))) + float32(v)/max(top[3], 0.001)
					}
				}
			}
			for i := range 3 {
				color[i] = min(max(0, float32(color[i]*top[3])), maxLight)
				if sky[6][0] > 0.5 {
					color[i] = encodeSRGBChannel(color[i])
				}
			}
			if clouds.coverage > 0 {
				place, distance := clouds.at(ray)
				var spread [2]float64
				for _, pair := range [2][2][3]float32{{rayAt(x&^1, ndcY), rayAt(x|1, ndcY)}, {rayAt(x, heightAt(y&^1)), rayAt(x, heightAt(y|1))}} {
					from, _ := clouds.at(pair[0])
					to, _ := clouds.at(pair[1])
					spread[0], spread[1] = spread[0]+math.Abs(to[0]-from[0]), spread[1]+math.Abs(to[1]-from[1])
				}
				light, alpha := clouds.color(ray, place, distance, math.Sqrt(float64(spread[0]*spread[0])+float64(spread[1]*spread[1])))
				for i, v := range light {
					if sky[6][0] > 0.5 && alpha > 0 {
						v = float64(float64(encodeSRGBChannel(float32(v/alpha))) * alpha)
					}
					color[i] = min(float32(v)+float32(color[i]*float32(1-alpha)), maxLight)
				}
			}
			writeRasterColor(target, x, y, color)
		}
	}
}

// physicalSky reads the terms that putPhysicalSky in render/bundle wrote.
func physicalSky(sky *skyBlock) skymodel.Terms {
	betaR, betaM, sun, extra := sky[7], sky[8], sky[9], sky[10]
	terms := skymodel.Terms{SunE: float64(betaR[3]), SunFade: float64(betaM[3]), DiskCos: float64(sun[3]),
		G: float64(extra[0]), TintStrength: float64(extra[2]), Darken: float64(extra[3])}
	tint := int(extra[1])
	terms.Tint = [3]int{tint >> 16 & 255, tint >> 8 & 255, tint & 255}
	for i := range 3 {
		terms.BetaR[i], terms.BetaM[i], terms.Sun[i] = float64(betaR[i]), float64(betaM[i]), float64(sun[i])
	}
	return terms
}

// nightSky is the CPU copy of nightSkyWGSL in render/bundle/sky.go.
func nightSky(direction [3]float32, moon, stars, phase [4]float32, pixelAngle float64) [3]float64 {
	var ray, toMoon, out [3]float64
	for i := range ray {
		ray[i], toMoon[i] = float64(direction[i]), float64(moon[i])
	}
	facing := dot64(ray, toMoon)
	edge := 0.0
	if phase[2] > 0 && facing > 0 {
		sinRadius := math.Sqrt(math.Max(1-float64(float64(moon[3])*float64(moon[3])), 1e-8))
		// cross(moon, up), nudged so that a moon overhead keeps a direction.
		right := [3]float64{-toMoon[2] + 1e-6, 0, toMoon[0]}
		norm := math.Sqrt(dot64(right, right))
		right[0], right[2] = right[0]/norm, right[2]/norm
		above := [3]float64{-float64(right[2] * toMoon[1]), float64(right[2]*toMoon[0]) - float64(right[0]*toMoon[2]), float64(right[0] * toMoon[1])}
		x, y := dot64(ray, right)/sinRadius, dot64(ray, above)/sinRadius
		radius := math.Sqrt(float64(x*x) + float64(y*y))
		soft := math.Max(pixelAngle/sinRadius, 1e-4)
		edge = 1 - smoothstep64(1-soft, 1+soft, radius)
		depth := math.Sqrt(math.Max(1-float64(radius*radius), 0))
		lit := smoothstep64(-0.03, 0.06, float64(x*float64(phase[0]))-float64(depth*float64(phase[1])))
		spots := 0.82 + float64(0.18*det.Sin(float64(x*5.3)+float64(y*2.1))*det.Sin(float64(y*4.7)-float64(x*1.3)))
		light := float64(edge * float64(phase[2]) * 1.5 * spots * (0.006 + float64(0.994*lit)))
		for i, tint := range [3]float64{1, 0.97, 0.9} {
			out[i] = float64(light * tint)
		}
	}
	angle := math.Sqrt(math.Max(float64(2*(1-facing)), 0))
	halo := float64(float64(phase[3]) * (float64(0.5*det.Exp(float64(-angle*18))) + float64(0.05*det.Exp(float64(-angle*4)))))
	star, warmth := nightStar(ray, stars, pixelAngle)
	air := float64(float64(stars[3]) * (1.2 - float64(0.6*math.Max(0, math.Min(1, ray[1])))))
	for i := range out {
		tint := [3]float64{0.5, 0.65, 1}[i]
		warm, cool := [3]float64{1, 0.82, 0.66}[i], [3]float64{0.7, 0.82, 1}[i]
		starTint := float64(warm*(1-warmth)) + float64(cool*warmth)
		out[i] += float64(halo*tint) + float64(star*(1-edge)*starTint) + float64(air*[3]float64{0.004, 0.007, 0.014}[i])
	}
	return out
}

// nightStar returns the light of the star in the cell of a ray, and how blue it
// is. Each face of a cube around the camera has 64 by 64 cells.
func nightStar(ray [3]float64, stars [4]float32, pixelAngle float64) (light, warmth float64) {
	if stars[0] <= 0 {
		return 0, 0
	}
	ax, ay, az := math.Abs(ray[0]), math.Abs(ray[1]), math.Abs(ray[2])
	u, v, axis, face := ray[0]/az, ray[1]/az, ray[2], uint32(4)
	if ax >= ay && ax >= az {
		u, v, axis, face = ray[1]/ax, ray[2]/ax, ray[0], 0
	} else if ay >= az {
		u, v, axis, face = ray[0]/ay, ray[2]/ay, ray[1], 2
	}
	if axis <= 0 {
		face++
	}
	gridU, gridV := (float64(u*0.5)+0.5)*64, (float64(v*0.5)+0.5)*64
	cellU, cellV := math.Max(0, math.Min(63, math.Floor(gridU))), math.Max(0, math.Min(63, math.Floor(gridV)))
	centerU, centerV := (cellU+0.5)/32-1, (cellV+0.5)/32-1
	// Cells near the edge of a face cover less of the sky.
	stretch := 1 + float64(centerU*centerU) + float64(centerV*centerV)
	key := uint32(cellU) + 64*uint32(cellV) + 4096*face + 24576*uint32(stars[2])
	if nightRandom(key) >= float64(stars[1])/float64(stretch*math.Sqrt(stretch)) {
		return 0, 0
	}
	offU := gridU - cellU - (0.2 + float64(0.6*nightRandom(key^0x68bc21eb)))
	offV := gridV - cellV - (0.2 + float64(0.6*nightRandom(key^0x02e5be93)))
	size := nightRandom(key ^ 0x9e3779b9)
	size = float64(size * size)
	size = float64(size * size)
	distance := math.Sqrt(float64(offU*offU)+float64(offV*offV)) / float64(32*stretch)
	radius := float64(pixelAngle * (1.1 + float64(0.8*size)))
	light = float64(float64(stars[0]) * smoothstep64(0, 0.1, ray[1]) * det.Exp(float64(-1.5*distance*distance)/float64(radius*radius)) * (0.12 + float64(0.88*size)))
	return light, nightRandom(key ^ 0x85ebca6b)
}

func nightRandom(x uint32) float64 {
	x ^= x >> 16
	x *= 0x7feb352d
	x ^= x >> 15
	x *= 0x846ca68b
	x ^= x >> 16
	return float64(x>>8) / (1 << 24)
}

func dot64(a, b [3]float64) float64 {
	return float64(a[0]*b[0]) + float64(a[1]*b[1]) + float64(a[2]*b[2])
}

func smoothstep64(low, high, v float64) float64 {
	t := math.Max(0, math.Min(1, (v-low)/(high-low)))
	return float64(t * t * (3 - float64(2*t)))
}
