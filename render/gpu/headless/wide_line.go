package headless

import (
	"math"
)

// rasterizeWideLines is the CPU copy of wideLineWGSL in render/bundle.
func (r *RenderPassEncoder) rasterizeWideLines(instanceCount, firstInstance int) {
	target, ok := r.colorRasterTarget()
	group, records := r.bindGroups[0], r.vertexBuffers[0]
	if !ok || group == nil || records == nil || len(group.desc.Entries) == 0 {
		return
	}
	uniform, ok := group.desc.Entries[0].Buffer.(*Buffer)
	if !ok || uniform == nil || len(uniform.data) < 80 {
		return
	}
	viewProj := readMat4At(uniform, 0)
	for i := firstInstance; i < firstInstance+instanceCount && (i+1)*72 <= len(records.data); i++ {
		at := i * 72
		a, b := readVec4At(records.data, at), readVec4At(records.data, at+16)
		ends := [2]clipVertex{
			{clip: transformToClip(viewProj, [3]float32{a[0], a[1], a[2]}), color: readVec4At(records.data, at+32)},
			{clip: transformToClip(viewProj, [3]float32{b[0], b[1], b[2]}), color: readVec4At(records.data, at+48)},
		}
		if clipLineNearPlane(&ends) {
			rasterizeWideLine(target, ends, float64(a[3]), float64(b[3]), float64(readFloat32(records.data, at+64)))
		}
	}
}

// rasterizeWideLine fills the pixels whose centers lie in the rectangle around a
// segment. Of two pixels on opposite edges, the left or upper one counts.
func rasterizeWideLine(target rasterTarget, ends [2]clipVertex, width, dash, gap float64) {
	var at [2][3]float64
	var invW [2]float64
	for i, end := range ends {
		x, y, depth, ok := projectClip(end.clip, target.width, target.height)
		if !ok {
			return
		}
		at[i], invW[i] = [3]float64{float64(x), float64(y), float64(depth)}, 1/float64(end.clip[3])
	}
	dx, dy := at[1][0]-at[0][0], at[1][1]-at[0][1]
	length := math.Sqrt(float64(dx*dx) + float64(dy*dy))
	if length < 0.0001 {
		return
	}
	dx, dy = dx/length, dy/length
	half := width / 2
	inside := func(distance, nx, ny float64) bool {
		return distance > 0 || distance == 0 && (nx > 0 || nx == 0 && ny > 0)
	}
	reach := func(axis int, limit int) (int, int) {
		low, high := min(at[0][axis], at[1][axis])-half, max(at[0][axis], at[1][axis])+half
		return int(max(0, math.Floor(low))), int(min(float64(limit), math.Ceil(high)))
	}
	x0, x1 := reach(0, target.width)
	y0, y1 := reach(1, target.height)
	for y := y0; y < y1; y++ {
		for x := x0; x < x1; x++ {
			px, py := float64(x)+0.5-at[0][0], float64(y)+0.5-at[0][1]
			along, across := float64(px*dx)+float64(py*dy), float64(py*dx)-float64(px*dy)
			if !inside(along, dx, dy) || !inside(length-along, -dx, -dy) || !inside(across+half, -dy, dx) || !inside(half-across, dy, -dx) {
				continue
			}
			if dash > 0 && math.Mod(along, dash+gap) > dash {
				continue
			}
			t := along / length
			depth := float32(at[0][2] + float64((at[1][2]-at[0][2])*t))
			if !depthPasses(target, x, y, depth) {
				continue
			}
			weight := float32(float64(invW[1]*t) / (float64(invW[0]*(1-t)) + float64(invW[1]*t)))
			var color [4]float32
			for i := range color {
				color[i] = mix(ends[0].color[i], ends[1].color[i], weight)
			}
			writeRasterColor(target, x, y, color)
			if target.id != nil {
				writeTextureUint32(target.id, target.idLayer, x, y, 0)
			}
			if target.depthWrite {
				writeDepth(target.depth, target.depthLayer, x, y, ndcToDepth(depth))
			}
		}
	}
}
