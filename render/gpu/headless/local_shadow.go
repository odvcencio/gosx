package headless

import (
	"math"

	"m31labs.dev/gosx/det"
)

// localShadowRecordSize is the size of a LocalShadow in litWGSL.
const localShadowRecordSize = 80

// localShadow is one shadow map of a light without cascades.
type localShadow struct {
	viewProj              [16]float32
	bias, softness, texel float32
}

var (
	shadowHard = [4][2]float32{{0.85, 0.35}, {-0.85, -0.35}, {-0.35, 0.85}, {0.35, -0.85}}
	shadowDisk = [8][2]float32{
		{-0.94201624, -0.39906216}, {0.94558609, -0.76890725},
		{-0.09418410, -0.92938870}, {0.34495938, 0.29387760},
		{-0.91588581, 0.45771432}, {-0.81544232, -0.87912464},
		{0.38277543, 0.27676845}, {0.97484398, 0.75648379},
	}
)

// decodeLocalShadows reads the records that the lights point at.
func decodeLocalShadows(buf *Buffer, offset int, lights []sceneLight) []localShadow {
	count := 0
	for i := range lights {
		if lights[i].firstMap > 0 {
			count = max(count, lights[i].firstMap)
			if lights[i].kind == lightKindPoint {
				count = max(count, lights[i].firstMap+5)
			}
		}
	}
	if count == 0 || buf == nil || offset < 0 || offset+count*localShadowRecordSize > len(buf.data) {
		return nil
	}
	out := make([]localShadow, count)
	for i := range out {
		params := readVec4At(buf.data, offset+i*localShadowRecordSize+64)
		out[i] = localShadow{readMat4At(buf, offset+i*localShadowRecordSize), params[0], params[1], params[2]}
	}
	return out
}

// sampleLocalShadow is the CPU copy of the function of that name in litWGSL.
func (l *sceneLighting) sampleLocalShadow(light *sceneLight, worldPos [3]float32) float32 {
	index, at := light.firstMap-1, worldPos
	point := light.kind == lightKindPoint
	if point {
		face, _, _, _ := cubeFace(subVec3(worldPos, light.position))
		index += face
	}
	if index >= len(l.localShadows) || l.localMap == nil {
		return 1
	}
	s := &l.localShadows[index]
	bias := s.bias
	if point {
		for i := range at {
			at[i] = mix(light.position[i], worldPos[i], 1-bias)
		}
		bias = 0
	}
	ndc, ok := transformToNDC(s.viewProj, at)
	if !ok || pointOutsideClip(ndc[2]) {
		return 1
	}
	uv := [2]float32{ndc[0]*0.5 + 0.5, 0.5 - ndc[1]*0.5}
	if uv[0] < 0 || uv[0] > 1 || uv[1] < 0 || uv[1] > 1 {
		return 1
	}
	return localShadowTaps(l.localMap, uv, index, clamp01f(ndcToDepth(ndc[2])-bias), s.softness, s.texel)
}

func localShadowTaps(t *Texture, uv [2]float32, layer int, receiver, softness, texel float32) float32 {
	var lit float32
	if softness <= 0.0001 {
		for _, tap := range shadowHard {
			lit += sampleShadowCompare(t, layer, uv[0]+float32(tap[0]*texel), uv[1]+float32(tap[1]*texel), receiver)
		}
		return float32(lit * 0.25)
	}
	fx, fy := math.Floor(float64(uv[0]/texel)), math.Floor(float64(uv[1]/texel))
	noise := float64(det.Sin(float64(fx*12.9898)+float64(fy*78.233)) * 43758.5453)
	turn := float64((noise - math.Floor(noise)) * 6.2831853)
	cos, sin := float32(det.Cos(turn)), float32(det.Sin(turn))
	at := func(tap [2]float32, radius float32) (u, v float32) {
		x, y := float32(cos*tap[0])-float32(sin*tap[1]), float32(sin*tap[0])+float32(cos*tap[1])
		return uv[0] + float32(x*radius), uv[1] + float32(y*radius)
	}
	search := float32(max(1, softness*32) * texel)
	var sum, blockers float32
	for _, tap := range shadowDisk {
		u, v := at(tap, search)
		x := min(int(clamp01f(u)*float32(t.width)), t.width-1)
		y := min(int(clamp01f(v)*float32(t.height)), t.height-1)
		if depth := readDepth(t, layer, x, y); receiver > depth {
			sum += depth
			blockers++
		}
	}
	if blockers == 0 {
		return 1
	}
	penumbra := float32((receiver - sum/blockers) * softness)
	radius := float32(max(1, min(max(float32(penumbra*128), 1), float32(softness*96))) * texel)
	for _, tap := range shadowDisk {
		u, v := at(tap, radius)
		lit += sampleShadowCompare(t, layer, u, v, receiver)
	}
	return float32(lit * 0.125)
}

// keepsFarSides reads sides.x of ShadowUniforms in shadow.wgsl.
func (r *RenderPassEncoder) keepsFarSides() bool {
	group := r.bindGroups[0]
	if group == nil {
		return false
	}
	for _, entry := range group.desc.Entries {
		if buf, ok := entry.Buffer.(*Buffer); ok && entry.Binding == 0 && buf != nil {
			return entry.Offset >= 0 && entry.Offset+80 <= len(buf.data) && readFloat32(buf.data, entry.Offset+64) > 0
		}
	}
	return false
}
