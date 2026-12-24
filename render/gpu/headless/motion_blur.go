package headless

import (
	"math"

	"m31labs.dev/gosx/render/gpu"
)

func motionBlurTarget(dst postTarget) bool {
	return dst.tex != nil && dst.tex.format == gpu.FormatRGBA16Float
}

func blurLength(way [4]float32) float32 {
	return float32(math.Sqrt(float64(float32(way[0]*way[0]) + float32(way[1]*way[1]))))
}

// blurVelocity is the CPU copy of motionBlurVelocityWGSL in render/bundle. Like the
// other passes here, it reports false when an input is missing.
func (r *RenderPassEncoder) blurVelocity(dst postTarget) bool {
	depth, vectors := postBindTexture(r.bindGroup, 1), postBindTexture(r.bindGroup, 2)
	if depth == nil || vectors == nil || !motionBlurTarget(dst) {
		return false
	}
	var rows [9][4]float32
	for i := range rows {
		rows[i] = postBindVec4At(r.bindGroup, 0, i*16)
	}
	jitter, params := rows[7], rows[8]
	w, h := float32(dst.w), float32(dst.h)
	for y := range dst.h {
		for x := range dst.w {
			u, v := (float32(x)+0.5)/w, (float32(y)+0.5)/h
			clip := [4]float32{float32(u*2) - 1, 1 - float32(v*2), float32(readDepth(depth, 0, x, y)*2) - 1, 1}
			inverse := dot4(rows[4], clip)
			away := clampRange(dot4(rows[5], clip)/inverse, 0, 60000)
			var previous, way [4]float32
			for i := range previous {
				previous[i] = float32(rows[0][i]*clip[0]) + float32(rows[1][i]*clip[1]) + float32(rows[2][i]*clip[2]) + rows[3][i]
			}
			if previous[3]/inverse > 0 {
				way[0] = float32(previous[0]/previous[3]*0.5) + 0.5 - u
				way[1] = 0.5 - float32(previous[1]/previous[3]*0.5) - v
			}
			if jitter[2] > 0.5 {
				if vector := readTextureHalf(vectors, 0, x, y); vector[3] > 0 && absf(vector[2]-away) <= float32(0.02*away)+0.02 {
					way[0], way[1] = vector[0], vector[1]
				}
			}
			way[0] = float32(float32((way[0]+jitter[0])*w) * params[0])
			way[1] = float32(float32((way[1]+jitter[1])*h) * params[0])
			if size := blurLength(way); size < 0.5 {
				way = [4]float32{}
			} else if size > params[1] {
				way[0], way[1] = float32(way[0]*(params[1]/size)), float32(way[1]*(params[1]/size))
			}
			writeTextureHalf(dst.tex, -1, x, y, [4]float32{way[0], way[1], away, 1})
		}
	}
	return true
}

// longestWay returns the longest vector of a part of tex, whose end is outside.
func longestWay(tex *Texture, x0, y0, x1, y1 int) (longest [4]float32) {
	best := float32(0)
	for y := y0; y < y1; y++ {
		for x := x0; x < x1; x++ {
			way := readTextureHalf(tex, 0, x, y)
			if size := float32(way[0]*way[0]) + float32(way[1]*way[1]); size > best {
				best, longest = size, [4]float32{way[0], way[1]}
			}
		}
	}
	longest[3] = 1
	return longest
}

// blurTiles is the CPU copy of motionBlurTileWGSL in render/bundle.
func (r *RenderPassEncoder) blurTiles(dst postTarget) bool {
	velocity, tile := postBindTexture(r.bindGroup, 1), int(postBindVec4At(r.bindGroup, 0, 128)[2])
	if velocity == nil || tile < 1 || !motionBlurTarget(dst) {
		return false
	}
	for y := range dst.h {
		for x := range dst.w {
			writeTextureHalf(dst.tex, -1, x, y, longestWay(velocity, x*tile, y*tile, min((x+1)*tile, velocity.width), min((y+1)*tile, velocity.height)))
		}
	}
	return true
}

// blurNeighbors is the CPU copy of motionBlurNeighborWGSL in render/bundle.
func (r *RenderPassEncoder) blurNeighbors(dst postTarget) bool {
	tiles := postBindTexture(r.bindGroup, 0)
	if tiles == nil || !motionBlurTarget(dst) {
		return false
	}
	for y := range dst.h {
		for x := range dst.w {
			writeTextureHalf(dst.tex, -1, x, y, longestWay(tiles, max(x-1, 0), max(y-1, 0), min(x+2, tiles.width), min(y+2, tiles.height)))
		}
	}
	return true
}

// newMotionBlur is the CPU copy of motionBlurGatherWGSL in render/bundle.
func newMotionBlur(bg *BindGroup, dst postTarget) postFragment {
	color, velocity, tiles := postBindTexture(bg, 1), postBindTexture(bg, 2), postBindTexture(bg, 3)
	params := postBindVec4At(bg, 0, 128)
	tile, count := int(params[2]), int(params[3])
	if color == nil || velocity == nil || tiles == nil || tile < 1 {
		return nil
	}
	cone := func(apart, size float32) float32 { return clampRange(1-apart/max(size, 0.0001), 0, 1) }
	cylinder := func(apart, size float32) float32 {
		return 1 - smoothstep(float32(0.95*size), float32(1.05*size), apart)
	}
	return func(uv [2]float32) [3]float32 {
		x, y := int(uv[0]*float32(dst.w)), int(uv[1]*float32(dst.h))
		own := postTexelRGB(color, x, y)
		around := readTextureHalf(tiles, 0, x/tile, y/tile)
		if blurLength(around) < 0.5 {
			return own
		}
		here := readTextureHalf(velocity, 0, x, y)
		reach := blurLength(here)
		px, py := float32(x)+0.5, float32(y)+0.5
		noise := occlusionNoise(px, py, 0) - 0.5
		extent := max(0.25, float32(here[2]*0.1))
		weight := float32(1/max(reach, 0.5)*float32(count)) / 40
		sum := scaleVec3(own, weight)
		for i := range count {
			along := around
			if i%2 == 1 && reach > 0.5 {
				along = here
			}
			t := float32((float32(i)+0.5+float32(noise*0.5))/float32(count)*2) - 1
			atX, atY := clampIndex(int(px+float32(along[0]*t)), dst.w), clampIndex(int(py+float32(along[1]*t)), dst.h)
			there := readTextureHalf(velocity, 0, atX, atY)
			apart := blurLength([4]float32{float32(atX) + 0.5 - px, float32(atY) + 0.5 - py})
			nearer := clampRange(1-(there[2]-here[2])/extent, 0, 1)
			farther := clampRange(1-(here[2]-there[2])/extent, 0, 1)
			thereReach, aligned := blurLength(there), float32(1)
			if thereReach >= 0.5 {
				dot := float32(there[0]*along[0]) + float32(there[1]*along[1])
				aligned = 0.35 + float32(0.65*absf(dot))/float32(thereReach*blurLength(along))
			}
			share := float32(nearer*cone(apart, thereReach)) + float32(farther*cone(apart, reach)) +
				float32(float32(cylinder(apart, thereReach)*cylinder(apart, reach))*2)
			share = float32(share * aligned)
			more := postTexelRGB(color, atX, atY)
			for c := range sum {
				sum[c] += float32(more[c] * share)
			}
			weight += share
		}
		return scaleVec3(sum, 1/max(weight, 0.0001))
	}
}
