package bundle

import (
	"cmp"
	_ "embed"
	"encoding/binary"
	"fmt"
	"math"
	"slices"
	"strings"

	"m31labs.dev/gosx/assetpipe/hdrimage"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// rectLTC is the table of a GGX highlight from a rectangular light: 64 by 64
// entries of six 16-bit floats. It holds the bytes of LTC_LUT_64X64_B64 in
// client/runtime/scene3d/hair-sss-wgpu.ts, which a test compares.
//
//go:embed rect_light_ltc.bin
var rectLTC []byte

const (
	rectLTCEntries = 64 * 64
	// rectLTCEntrySize is the size of a RectLTCFit in litWGSL.
	rectLTCEntrySize = 32
)

// The shapes of an area light, in params.w of its record.
const (
	areaShapeOneSided = 0
	areaShapeTwoSided = 1
	areaShapeTube     = 2
)

func lightAreaShape(l engine.RenderLight) float32 {
	if strings.EqualFold(strings.TrimSpace(l.Kind), "tube-area") {
		return areaShapeTube
	}
	if l.TwoSided {
		return areaShapeTwoSided
	}
	return areaShapeOneSided
}

// ensureRectTable gives litWGSL its table once a scene has a rectangular light.
// Other scenes bind one empty entry, which the shader never reads.
func (r *Renderer) ensureRectTable(lights []packedLight) error {
	size := rectLTCEntrySize
	if slices.ContainsFunc(lights, func(l packedLight) bool { return l[3] == lightKindRectArea }) {
		size = rectLTCEntries * rectLTCEntrySize
	}
	if size <= r.rectTableSize {
		return nil
	}
	buffer, err := r.device.CreateBuffer(gpu.BufferDesc{Size: size, Usage: gpu.BufferUsageStorage | gpu.BufferUsageCopyDst, Label: "bundle.rect.table"})
	if err != nil {
		return fmt.Errorf("bundle: create the table of rectangular lights: %w", err)
	}
	if size > rectLTCEntrySize {
		r.device.Queue().WriteBuffer(buffer, 0, rectTableBytes())
	}
	if r.rectTableBuf != nil {
		r.rectTableBuf.Destroy()
		// The lit bind groups hold the old buffer.
		r.envBindGroupKey = ""
	}
	r.rectTableBuf, r.rectTableSize = buffer, size
	return nil
}

func rectTableBytes() []byte {
	out := make([]byte, rectLTCEntries*rectLTCEntrySize)
	for i := range rectLTCEntries {
		var entry [8]float32
		for j := range 6 {
			entry[j] = hdrimage.HalfToFloat32(binary.LittleEndian.Uint16(rectLTC[12*i+2*j:]))
		}
		putFloat32s(out[i*rectLTCEntrySize:(i+1)*rectLTCEntrySize], entry[:])
	}
	return out
}

// rectLightEdges returns half of each edge of a rectangular light. Their cross
// product points against the direction in which the light shines. It mirrors
// sceneWebGPURectAreaBasis in the WebGPU renderer of the browser, and for a light
// with a Tangent gosxAreaLights in webgl-area-lights.ts. halfHeight of a tube is
// its radius along X, because the strip that faces a point depends on the point.
func rectLightEdges(l engine.RenderLight) (halfWidth, halfHeight [3]float32) {
	unit := func(v, fallback [3]float64) [3]float64 {
		length := math.Hypot(math.Hypot(v[0], v[1]), v[2])
		if !(length > 1e-6) {
			return fallback
		}
		return [3]float64{v[0] / length, v[1] / length, v[2] / length}
	}
	cross := func(a, b [3]float64) [3]float64 {
		return [3]float64{a[1]*b[2] - a[2]*b[1], a[2]*b[0] - a[0]*b[2], a[0]*b[1] - a[1]*b[0]}
	}
	n := unit([3]float64{l.DirectionX, l.DirectionY, l.DirectionZ}, [3]float64{0, -1, 0})
	across := [3]float64{0, 0, 1}
	if math.Abs(n[2]) > 0.9 {
		across = [3]float64{1, 0, 0}
	}
	right := unit(cross(across, n), [3]float64{1, 0, 0})
	tube := lightAreaShape(l) == areaShapeTube
	if l.Tangent != [3]float64{} {
		along := l.Tangent
		if !tube {
			away := along[0]*n[0] + along[1]*n[1] + along[2]*n[2]
			for i := range along {
				along[i] -= n[i] * away
			}
		}
		// A tangent along the direction names no axis.
		if along[0]*along[0]+along[1]*along[1]+along[2]*along[2] >= 1e-6 {
			right = unit(along, right)
		}
	}
	up := cross(right, n)
	width, height := math.Max(cmp.Or(l.Width, 1), 0)/2, math.Max(cmp.Or(l.Height, 1), 0)/2
	if tube {
		up, height = [3]float64{1, 0, 0}, 2*height
	}
	for i := range right {
		halfWidth[i], halfHeight[i] = float32(right[i]*width), float32(up[i]*height)
	}
	return halfWidth, halfHeight
}
