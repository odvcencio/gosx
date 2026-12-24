package headless

import (
	"math"

	"m31labs.dev/gosx/render/gpu"
)

// rasterizeLines draws the line list of the bundle.worldLine pipelines: a
// position and a finished color per vertex, one pixel wide.
func (r *RenderPassEncoder) rasterizeLines(vertexCount, firstVertex int) {
	positions, colors := r.vertexBuffers[0], r.vertexBuffers[1]
	target, ok := r.colorRasterTarget()
	if positions == nil || colors == nil || !ok || r.pipeline.desc.Primitive.Topology != gpu.TopologyLineList {
		return
	}
	viewProj := r.activeMVP()
	for i := firstVertex; i+1 < firstVertex+vertexCount; i += 2 {
		if (i+2)*12 > len(positions.data) || (i+2)*16 > len(colors.data) {
			return
		}
		var ends [2]clipVertex
		for j := range ends {
			offset := (i + j) * 12
			ends[j].clip = transformToClip(viewProj, [3]float32{
				readFloat32(positions.data, offset), readFloat32(positions.data, offset+4), readFloat32(positions.data, offset+8),
			})
			for c := range ends[j].color {
				ends[j].color[c] = readFloat32(colors.data, (i+j)*16+c*4)
			}
		}
		if clipLineNearPlane(&ends) {
			rasterizeLine(target, ends)
		}
	}
}

// clipLineNearPlane cuts off the part of a line in front of the near plane. It
// returns false when nothing is left.
func clipLineNearPlane(ends *[2]clipVertex) bool {
	d0, d1 := ends[0].clip[2]+ends[0].clip[3], ends[1].clip[2]+ends[1].clip[3]
	switch {
	case d0 < 0 && d1 < 0:
		return false
	case d0 < 0:
		ends[0] = lerpClipVertex(ends[0], ends[1], d0/(d0-d1))
	case d1 < 0:
		ends[1] = lerpClipVertex(ends[1], ends[0], d1/(d1-d0))
	}
	return true
}

// rasterizeLine draws one pixel per step along the longer screen axis.
func rasterizeLine(target rasterTarget, ends [2]clipVertex) {
	var at [2][3]float64
	var invW [2]float64
	for i, end := range ends {
		x, y, depth, ok := projectClip(end.clip, target.width, target.height)
		if !ok {
			return
		}
		at[i], invW[i] = [3]float64{float64(x), float64(y), float64(depth)}, 1/float64(end.clip[3])
	}
	major, limit := 0, target.width
	if math.Abs(at[1][1]-at[0][1]) > math.Abs(at[1][0]-at[0][0]) {
		major, limit = 1, target.height
	}
	if at[1][major] < at[0][major] {
		at[0], at[1], invW[0], invW[1], ends[0], ends[1] = at[1], at[0], invW[1], invW[0], ends[1], ends[0]
	}
	length := at[1][major] - at[0][major]
	if length == 0 {
		return
	}
	// A pixel belongs to the line when its center lies between the ends, so two
	// lines that meet do not both draw the shared pixel.
	first := math.Max(0, math.Ceil(at[0][major]-0.5))
	last := math.Min(float64(limit), math.Ceil(at[1][major]-0.5))
	for step := first; step < last; step++ {
		t := (step + 0.5 - at[0][major]) / length
		var pixel [2]int
		pixel[major] = int(step)
		pixel[1-major] = int(math.Floor(at[0][1-major] + float64((at[1][1-major]-at[0][1-major])*t)))
		x, y := pixel[0], pixel[1]
		if x < 0 || y < 0 || x >= target.width || y >= target.height {
			continue
		}
		depth := float32(at[0][2] + float64((at[1][2]-at[0][2])*t))
		if !depthPasses(target, x, y, depth) {
			continue
		}
		weight := float32(float64(invW[1]*t) / (float64(invW[0]*(1-t)) + float64(invW[1]*t)))
		var color [4]float32
		for i := range color {
			color[i] = ends[0].color[i] + float32((ends[1].color[i]-ends[0].color[i])*weight)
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
