package headless

import "math"

// drawSky is the CPU copy of skyWGSL in render/bundle/sky.go.
func (r *RenderPassEncoder) drawSky() {
	target, ok := r.colorRasterTarget()
	group := r.bindGroups[0]
	if !ok || group == nil {
		return
	}
	var sky [7][4]float32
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
	for y := range target.height {
		ndcY := 1 - float32((float32(y)+0.5)*2)/float32(target.height)
		for x := range target.width {
			ndcX := float32((float32(x)+0.5)*2)/float32(target.width) - 1
			var ray [3]float32
			for i := range ray {
				ray[i] = forward[i] + float32(right[i]*ndcX*right[3]) + float32(up[i]*ndcY*up[3])
			}
			ray = normalize3(ray)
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
			}
			for i := range 3 {
				color[i] = max(0, float32(color[i]*top[3]))
				if sky[6][0] > 0.5 {
					color[i] = encodeSRGBChannel(color[i])
				}
			}
			writeRasterColor(target, x, y, color)
		}
	}
}
