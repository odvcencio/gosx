package scene

import (
	"math"
)

// sceneChunkSize is the max float count per compression chunk.
const sceneChunkSize = 4096

// CompressInstancedTransforms lowers im into an InstancedMeshIR, compresses
// its transform array at the given bit-width, and returns the result as a
// legacyProps map (the same map that SpreadProps returns, but with
// compressedTransforms instead of transforms). Use bits=12 for the recommended
// 0.069-world-unit error budget; 8-bit risks visible drift on transforms that
// span a wide world-space range.
//
// The returned map's "compressedTransforms" key is consumed by the browser
// 11a-scene-decompress.ts hydration pass (both the scene.instancedMeshes and
// props.instancedMeshes paths) before the renderer sees the data — so the ring
// renders identically to the raw-transform path in the browser.
//
// Returns nil when the mesh produces no IR (e.g. zero instances) or compression
// produces no output. Callers should fall back to SpreadProps in that case.
func CompressInstancedTransforms(im InstancedMesh, bits int) map[string]any {
	l := &graphLowerer{anchors: make(map[string]worldTransform)}
	l.lowerInstancedMesh(im, identityTransform())
	if len(l.instancedMeshes) == 0 {
		return nil
	}
	ir := l.instancedMeshes[0]
	compressed := compressDeinterleavedTransforms(ir.Transforms, bits)
	if len(compressed) == 0 {
		return nil
	}
	ir.CompressedTransforms = compressed
	ir.TransformStride = 16
	ir.Transforms = nil
	return ir.legacyProps()
}

// compressSceneIR walks the IR and compresses eligible float arrays in place.
// When previewBitWidth > 0, a lower-quality preview is also emitted for
// progressive loading and LOD.
func compressSceneIR(ir *SceneIR, bitWidth, previewBitWidth int) {
	for i := range ir.Points {
		if len(ir.Points[i].Positions) >= 6 {
			// Deinterleave [x,y,z,x,y,z,...] → [x,x,...,y,y,...,z,z,...]
			// so each component gets its own min/max quantization range.
			deinterleaved := deinterleaveFloat64(ir.Points[i].Positions, 3)
			if previewBitWidth > 0 && previewBitWidth < bitWidth {
				ir.Points[i].PreviewPositions = compressFloat64Array(deinterleaved, previewBitWidth)
			}
			ir.Points[i].CompressedPositions = compressFloat64Array(deinterleaved, bitWidth)
			ir.Points[i].PositionStride = 3
			ir.Points[i].Positions = nil
		} else if len(ir.Points[i].Positions) >= 2 {
			if previewBitWidth > 0 && previewBitWidth < bitWidth {
				ir.Points[i].PreviewPositions = compressFloat64Array(ir.Points[i].Positions, previewBitWidth)
			}
			ir.Points[i].CompressedPositions = compressFloat64Array(ir.Points[i].Positions, bitWidth)
			ir.Points[i].Positions = nil
		}
		if len(ir.Points[i].Sizes) >= 2 {
			if previewBitWidth > 0 && previewBitWidth < bitWidth {
				ir.Points[i].PreviewSizes = compressFloat64Array(
					ir.Points[i].Sizes, previewBitWidth,
				)
			}
			ir.Points[i].CompressedSizes = compressFloat64Array(
				ir.Points[i].Sizes, bitWidth,
			)
			ir.Points[i].Sizes = nil
		}
	}
	for i := range ir.InstancedMeshes {
		if len(ir.InstancedMeshes[i].Transforms) >= 2 {
			if previewBitWidth > 0 && previewBitWidth < bitWidth {
				ir.InstancedMeshes[i].PreviewTransforms = compressDeinterleavedTransforms(
					ir.InstancedMeshes[i].Transforms, previewBitWidth,
				)
			}
			ir.InstancedMeshes[i].CompressedTransforms = compressDeinterleavedTransforms(
				ir.InstancedMeshes[i].Transforms, bitWidth,
			)
			ir.InstancedMeshes[i].TransformStride = 16
			ir.InstancedMeshes[i].Transforms = nil
		}
	}
	for i := range ir.Animations {
		for j := range ir.Animations[i].Channels {
			ch := &ir.Animations[i].Channels[j]
			if len(ch.Times) >= 2 {
				if previewBitWidth > 0 && previewBitWidth < bitWidth {
					ch.PreviewTimes = compressFloat64Array(ch.Times, previewBitWidth)
				}
				ch.CompressedTimes = compressFloat64Array(ch.Times, bitWidth)
				ch.Times = nil
			}
			if len(ch.Values) >= 2 {
				if previewBitWidth > 0 && previewBitWidth < bitWidth {
					ch.PreviewValues = compressFloat64Array(ch.Values, previewBitWidth)
				}
				ch.CompressedValues = compressFloat64Array(ch.Values, bitWidth)
				ch.Values = nil
			}
		}
	}
}

// compressFloat64Array converts float64 data to scalar-quantized chunks.
// Uses per-chunk min/max scalar quantization: simple, fast to decompress in JS,
// and the only metadata is 2 floats (min, max) per chunk instead of a full
// rotation matrix.
func compressFloat64Array(data []float64, bitWidth int) []CompressedArray {
	if len(data) < 2 {
		return nil
	}

	var chunks []CompressedArray
	for offset := 0; offset < len(data); {
		end := offset + sceneChunkSize
		if end > len(data) {
			end = len(data)
		}
		if len(data)-end == 1 {
			// A one-value remainder cannot form a chunk; shrink this chunk
			// by one so the final chunk holds two values.
			end--
		}
		chunk := data[offset:end]
		count := len(chunk)
		if count < 2 {
			break
		}

		// Find min/max for scalar quantization
		minVal := chunk[0]
		maxVal := chunk[0]
		for _, v := range chunk[1:] {
			if v < minVal {
				minVal = v
			}
			if v > maxVal {
				maxVal = v
			}
		}

		levels := (1 << uint(bitWidth)) - 1
		rangeVal := maxVal - minVal
		if rangeVal < 1e-12 {
			rangeVal = 1e-12
		}
		scale := float64(levels) / rangeVal

		// Quantize each value to b-bit index
		indices := make([]int, count)
		for i, v := range chunk {
			idx := int(math.Round(float64((v - minVal) * scale)))
			if idx < 0 {
				idx = 0
			}
			if idx > levels {
				idx = levels
			}
			indices[i] = idx
		}

		// Pack indices
		packed := make([]byte, packedSizeScene(count, bitWidth))
		packIndicesScene(packed, indices, bitWidth)

		chunks = append(chunks, CompressedArray{
			Packed:   packed,
			Norm:     float32(minVal),
			Dim:      count,
			BitWidth: bitWidth,
			Count:    count,
			MaxVal:   float32(maxVal),
		})
		offset = end
	}
	return chunks
}

// DecompressFloat64Array reconstructs a float64 slice from compressed chunks.
func DecompressFloat64Array(chunks []CompressedArray) []float64 {
	total := 0
	// Count is only a claim until the packed bytes back it, so every chunk is
	// checked before anything is allocated. uint64 keeps the check from
	// overflowing.
	for _, chunk := range chunks {
		if chunk.Count < 2 {
			continue
		}
		if chunk.BitWidth < 1 || chunk.BitWidth > 30 {
			return nil
		}
		if needed := (uint64(chunk.Count)*uint64(chunk.BitWidth) + 7) / 8; needed > uint64(len(chunk.Packed)) {
			return nil
		}
		total += chunk.Count
	}
	result := make([]float64, 0, total)
	for _, chunk := range chunks {
		if chunk.Count < 2 {
			continue
		}
		minVal := float64(chunk.Norm)
		maxVal := float64(chunk.MaxVal)
		levels := (1 << uint(chunk.BitWidth)) - 1
		step := (maxVal - minVal) / float64(levels)

		indices := make([]int, chunk.Count)
		unpackIndicesScene(indices, chunk.Packed, chunk.Count, chunk.BitWidth)

		for _, idx := range indices {
			result = append(result, minVal+float64(float64(idx)*step))
		}
	}
	return result
}

// packedSizeScene returns bytes needed for count b-bit indices.
func packedSizeScene(count, bitWidth int) int {
	return (count*bitWidth + 7) / 8
}

// packIndicesScene packs b-bit indices into bytes.
func packIndicesScene(dst []byte, indices []int, bitWidth int) {
	for i := range dst {
		dst[i] = 0
	}
	switch bitWidth {
	case 1:
		for i, idx := range indices {
			if idx != 0 {
				dst[i/8] |= 1 << uint(i%8)
			}
		}
	case 2:
		for i, idx := range indices {
			dst[i/4] |= byte(idx&3) << uint((i%4)*2)
		}
	case 4:
		for i, idx := range indices {
			dst[i/2] |= byte(idx&15) << uint((i%2)*4)
		}
	case 8:
		for i, idx := range indices {
			dst[i] = byte(idx)
		}
	case 12:
		n := len(indices)
		i, o := 0, 0
		for ; i+1 < n; i += 2 {
			a, b := indices[i]&0xfff, indices[i+1]&0xfff
			dst[o] = byte(a)
			dst[o+1] = byte(a>>8) | byte((b&0xf)<<4)
			dst[o+2] = byte(b >> 4)
			o += 3
		}
		if i < n {
			a := indices[i] & 0xfff
			dst[o] = byte(a)
			dst[o+1] = byte(a >> 8)
		}
	default:
		var acc uint64
		var accBits uint
		pos := 0
		mask := (1 << uint(bitWidth)) - 1
		bw := uint(bitWidth)
		for _, idx := range indices {
			acc |= uint64(idx&mask) << accBits
			accBits += bw
			for accBits >= 8 {
				dst[pos] = byte(acc)
				pos++
				acc >>= 8
				accBits -= 8
			}
		}
		if accBits > 0 {
			dst[pos] = byte(acc)
		}
	}
}

// deinterleaveFloat64 rearranges [a0,b0,c0,a1,b1,c1,...] into
// [a0,a1,...,b0,b1,...,c0,c1,...] so each component can be compressed with
// its own min/max range. This dramatically improves precision for data like
// XYZ positions where axes have very different ranges.
func deinterleaveFloat64(data []float64, stride int) []float64 {
	n := len(data) / stride
	out := make([]float64, len(data))
	for c := 0; c < stride; c++ {
		for i := 0; i < n; i++ {
			out[c*n+i] = data[i*stride+c]
		}
	}
	return out
}

// reinterleaveFloat64 is the inverse of deinterleaveFloat64: it rearranges
// [a0,a1,...,b0,b1,...,c0,c1,...] back into [a0,b0,c0,a1,b1,c1,...]. It mirrors
// the JS sceneReinterleave in 11a-scene-decompress.ts so the Go round-trip
// matches what the browser reconstructs.
func reinterleaveFloat64(data []float64, stride int) []float64 {
	n := len(data) / stride
	out := make([]float64, len(data))
	for c := 0; c < stride; c++ {
		for i := 0; i < n; i++ {
			out[i*stride+c] = data[c*n+i]
		}
	}
	return out
}

// compressDeinterleavedTransforms compresses an instanced-mesh mat4 stream
// (16 floats per instance, column-major) by first deinterleaving it into its
// 16 lanes and compressing each lane independently. This is critical for
// transforms: a single min/max over the interleaved stream is dominated by the
// large translation lanes (cols 12-14, world-space ~±hundreds), which crushes
// the precision of the small scale/rotation lanes (~[-2,2]) and the constant
// projective lanes (cols 3,7,11 = 0 and col 15 = 1). With per-lane ranges the
// translation lanes keep their range, the scale lanes get fine steps, and the
// constant lanes collapse to an exact value — eliminating the projective shear
// that otherwise smears instances into streaks. The caller MUST set
// TransformStride=16 so the decompressor reinterleaves before render.
//
// Compressing each lane separately (rather than the whole deinterleaved array
// at once) guarantees chunk boundaries never straddle two lanes, so no lane is
// ever quantized against a neighbouring lane's range — true regardless of
// instance count.
func compressDeinterleavedTransforms(transforms []float64, bitWidth int) []CompressedArray {
	const mat4Lanes = 16
	if len(transforms) < 2*mat4Lanes || len(transforms)%mat4Lanes != 0 {
		// Not a clean mat4 stream — fall back to plain whole-array compression.
		return compressFloat64Array(transforms, bitWidth)
	}
	n := len(transforms) / mat4Lanes
	deint := deinterleaveFloat64(transforms, mat4Lanes)
	var chunks []CompressedArray
	for lane := 0; lane < mat4Lanes; lane++ {
		laneData := deint[lane*n : (lane+1)*n]
		chunks = append(chunks, compressFloat64Array(laneData, bitWidth)...)
	}
	return chunks
}

// unpackIndicesScene unpacks b-bit indices from bytes.
func unpackIndicesScene(indices []int, src []byte, count, bitWidth int) {
	switch bitWidth {
	case 1:
		for i := 0; i < count; i++ {
			indices[i] = int((src[i/8] >> uint(i%8)) & 1)
		}
	case 2:
		for i := 0; i < count; i++ {
			indices[i] = int((src[i/4] >> uint((i%4)*2)) & 3)
		}
	case 4:
		for i := 0; i < count; i++ {
			indices[i] = int((src[i/2] >> uint((i%2)*4)) & 15)
		}
	case 8:
		for i := 0; i < count; i++ {
			indices[i] = int(src[i])
		}
	case 12:
		i, o := 0, 0
		for ; i+1 < count; i += 2 {
			b0, b1, b2 := int(src[o]), int(src[o+1]), int(src[o+2])
			indices[i] = b0 | ((b1 & 0xf) << 8)
			indices[i+1] = (b1 >> 4) | (b2 << 4)
			o += 3
		}
		if i < count {
			indices[i] = int(src[o]) | ((int(src[o+1]) & 0xf) << 8)
		}
	default:
		mask := uint64((1 << uint(bitWidth)) - 1)
		var acc uint64
		var accBits uint
		pos := 0
		bw := uint(bitWidth)
		for i := 0; i < count; i++ {
			for accBits < bw {
				acc |= uint64(src[pos]) << accBits
				pos++
				accBits += 8
			}
			indices[i] = int(acc & mask)
			acc >>= bw
			accBits -= bw
		}
	}
}
