package field

// QuantizeOptions configures the wire format produced by Field.Quantize.
type QuantizeOptions struct {
	// BitWidth is the bits per coordinate, 4..8. Lower means smaller wire,
	// larger reconstruction error.
	BitWidth int

	// PreviewBits, if > 0 and < BitWidth, also emits a preview at PreviewBits
	// for progressive loading. The preview is stored in Quantized.Preview.
	PreviewBits int

	// DeltaAgainst, if non-nil, encodes the field as a delta against the
	// supplied previous field. Both fields must have identical Resolution
	// and Components.
	DeltaAgainst *Field
}

// Quantized is the wire format for a Field.
type Quantized struct {
	Resolution  [3]int
	Components  int
	Bounds      AABB
	BitWidth    int
	Mins        []float32 // length = Components, per-component minimum value
	Maxs        []float32 // length = Components, per-component maximum value
	Packed      []byte    // packed indices, deinterleaved by component
	Preview     []byte    // optional lower-bit preview
	PreviewBits int
	IsDelta     bool // true when Packed encodes deltas instead of values
}

// Quantize compresses a Field to its wire form. Invalid input returns nil;
// callers that need diagnostics should use QuantizeChecked.
func (f *Field) Quantize(opts QuantizeOptions) *Quantized {
	q, _ := f.QuantizeChecked(opts)
	return q
}

// QuantizeChecked compresses a Field to its wire form or returns a validation
// error for invalid options or mismatched delta bases.
func (f *Field) QuantizeChecked(opts QuantizeOptions) (*Quantized, error) {
	if err := validateField("field.Quantize", f); err != nil {
		return nil, err
	}
	if opts.BitWidth < 4 || opts.BitWidth > 8 {
		return nil, fieldError("field.Quantize", "BitWidth must be 4..8, got %d", opts.BitWidth)
	}

	isDelta := false
	var reference *Field
	if opts.DeltaAgainst != nil {
		if err := validateSameShape("field.Quantize", f, opts.DeltaAgainst); err != nil {
			return nil, err
		}
		reference = opts.DeltaAgainst
		isDelta = true
	}

	mins, maxs := perComponentRangeAgainst(f, reference)
	packed := quantizePacked(f, reference, mins, maxs, opts.BitWidth)

	q := &Quantized{
		Resolution: f.Resolution,
		Components: f.Components,
		Bounds:     f.Bounds,
		BitWidth:   opts.BitWidth,
		Mins:       mins,
		Maxs:       maxs,
		Packed:     packed,
		IsDelta:    isDelta,
	}
	if opts.PreviewBits > 0 && opts.PreviewBits < opts.BitWidth {
		q.Preview = quantizePacked(f, reference, mins, maxs, opts.PreviewBits)
		q.PreviewBits = opts.PreviewBits
	}
	return q, nil
}

// Decompress reconstructs a Field from a Quantized wire form.
// For delta-encoded Quantized values, callers must apply the delta to the
// reference field separately via ApplyDelta.
func (q *Quantized) Decompress() *Field {
	f, _ := q.DecompressChecked()
	return f
}

// DecompressChecked reconstructs a Field from a Quantized wire form or returns
// an error when the wire shape is invalid.
func (q *Quantized) DecompressChecked() (*Field, error) {
	if q == nil {
		return nil, fieldError("field.Decompress", "quantized field is nil")
	}
	if err := validateNewArgs("field.Decompress", q.Resolution, q.Components); err != nil {
		return nil, err
	}
	if q.BitWidth < 4 || q.BitWidth > 8 {
		return nil, fieldError("field.Decompress", "BitWidth must be 4..8, got %d", q.BitWidth)
	}
	if len(q.Mins) < q.Components || len(q.Maxs) < q.Components {
		return nil, fieldError("field.Decompress", "mins/maxs length must be at least components (%d/%d < %d)", len(q.Mins), len(q.Maxs), q.Components)
	}
	elements, _ := checkedElementCount(q.Resolution, q.Components)
	requiredBits := elements * int64(q.BitWidth)
	if int64(len(q.Packed))*8 < requiredBits {
		return nil, fieldError("field.Decompress", "packed payload has %d bits, need %d", int64(len(q.Packed))*8, requiredBits)
	}
	indices := unpackBits(q.Packed, int(elements), q.BitWidth)
	out, err := NewChecked(q.Resolution, q.Components, q.Bounds)
	if err != nil {
		return nil, err
	}
	dequantize(indices, q.Mins, q.Maxs, q.BitWidth, q.Components, out.Data)
	return out, nil
}

// WireSize returns the bytes of the packed payload and the preview payload. It
// excludes every header byte.
//
// WireSize is not the size of a transmitted frame. Two transports exist:
//
//   - PublishField sends JSON. Standard encoding/json base64-encodes Packed and
//     Preview and prints Mins and Maxs in decimal, so the frame is about 33%
//     larger than WireSize.
//   - MarshalBinary produces the compact binary form. That frame is WireSize
//     plus a header of about 30 to 60 bytes. Call BinarySize for the exact
//     count.
//
// The codec compresses at a fixed rate. Quantization is scalar, so the ratio
// against float32 source data is exactly 32/BitWidth. Delta encoding narrows
// the quantized range and lowers the reconstruction error; it does not change
// the byte count.
func (q *Quantized) WireSize() int {
	return len(q.Packed) + len(q.Preview)
}

// ApplyDelta reconstructs the current field by adding a delta-encoded
// Quantized to a reference field. Invalid input returns nil; callers that need
// diagnostics should use ApplyDeltaChecked.
func ApplyDelta(reference *Field, q *Quantized) *Field {
	out, _ := ApplyDeltaChecked(reference, q)
	return out
}

// ApplyDeltaChecked reconstructs the current field by adding a delta-encoded
// Quantized to a reference field or returns a validation error.
func ApplyDeltaChecked(reference *Field, q *Quantized) (*Field, error) {
	if q == nil {
		return nil, fieldError("field.ApplyDelta", "quantized field is nil")
	}
	if !q.IsDelta {
		return nil, fieldError("field.ApplyDelta", "quantized field is not a delta")
	}
	if err := validateField("field.ApplyDelta", reference); err != nil {
		return nil, err
	}
	if reference.Resolution != q.Resolution || reference.Components != q.Components {
		return nil, fieldError("field.ApplyDelta", "shape mismatch: %v/%d != %v/%d", reference.Resolution, reference.Components, q.Resolution, q.Components)
	}
	delta, err := q.DecompressChecked()
	if err != nil {
		return nil, err
	}
	out, err := NewChecked(reference.Resolution, reference.Components, reference.Bounds)
	if err != nil {
		return nil, err
	}
	for i := range out.Data {
		out.Data[i] = reference.Data[i] + delta.Data[i]
	}
	return out, nil
}

// perComponentRange returns the min and max for each component across the field.
func perComponentRange(f *Field) (mins, maxs []float32) {
	return perComponentRangeAgainst(f, nil)
}

func perComponentRangeAgainst(f, reference *Field) (mins, maxs []float32) {
	mins = make([]float32, f.Components)
	maxs = make([]float32, f.Components)
	value := func(i int) float32 {
		if reference != nil {
			return f.Data[i] - reference.Data[i]
		}
		return f.Data[i]
	}
	for c := 0; c < f.Components; c++ {
		mins[c] = value(c)
		maxs[c] = mins[c]
	}
	want, _ := checkedElementCount(f.Resolution, f.Components)
	for i := f.Components; i < int(want); i += f.Components {
		for c := 0; c < f.Components; c++ {
			v := value(i + c)
			if v < mins[c] {
				mins[c] = v
			}
			if v > maxs[c] {
				maxs[c] = v
			}
		}
	}
	return
}

// quantizePacked streams component-major indices directly into their wire
// bytes. In particular, delta input is subtracted as it is visited, avoiding
// both a temporary float field and the full temporary index array.
func quantizePacked(f, reference *Field, mins, maxs []float32, bitWidth int) []byte {
	levels := (1 << uint(bitWidth)) - 1
	totalVoxels := f.Resolution[0] * f.Resolution[1] * f.Resolution[2]
	out := make([]byte, (totalVoxels*f.Components*bitWidth+7)/8)
	bitPos := 0
	for c := 0; c < f.Components; c++ {
		span := float64(maxs[c]) - float64(mins[c])
		scale := 0.0
		if span > 0 {
			scale = float64(levels) / span
		}
		for v := 0; v < totalVoxels; v++ {
			value := f.Data[v*f.Components+c]
			if reference != nil {
				value -= reference.Data[v*f.Components+c]
			}
			idx := int((float64(value)-float64(mins[c]))*scale + 0.5)
			if idx < 0 {
				idx = 0
			} else if idx > levels {
				idx = levels
			}
			for b := 0; b < bitWidth; b++ {
				if idx&(1<<uint(b)) != 0 {
					out[bitPos/8] |= 1 << uint(bitPos%8)
				}
				bitPos++
			}
		}
	}
	return out
}

// quantizeIndices maps each value to its bin index. Output is deinterleaved:
// all component-0 indices, then all component-1 indices, etc.
func quantizeIndices(f *Field, mins, maxs []float32, bitWidth int) []int {
	levels := (1 << uint(bitWidth)) - 1
	totalVoxels := f.Resolution[0] * f.Resolution[1] * f.Resolution[2]
	out := make([]int, totalVoxels*f.Components)
	for c := 0; c < f.Components; c++ {
		// Span in float64: float32 subtraction overflows to +Inf for
		// [-MaxFloat32, +MaxFloat32], and a fixed minimum span would
		// collapse channels narrower than it. A constant channel
		// (span 0) maps everything to bin 0.
		span := float64(maxs[c]) - float64(mins[c])
		scale := 0.0
		if span > 0 {
			scale = float64(levels) / span
		}
		base := c * totalVoxels
		for v := 0; v < totalVoxels; v++ {
			val := float64(f.Data[v*f.Components+c])
			idx := int((val-float64(mins[c]))*scale + 0.5)
			if idx < 0 {
				idx = 0
			}
			if idx > levels {
				idx = levels
			}
			out[base+v] = idx
		}
	}
	return out
}

// dequantize reverses quantizeIndices, writing reinterleaved values to dst.
func dequantize(indices []int, mins, maxs []float32, bitWidth, components int, dst []float32) {
	levels := (1 << uint(bitWidth)) - 1
	totalVoxels := len(indices) / components
	for c := 0; c < components; c++ {
		// Same float64 span as quantizeIndices so the endpoints
		// reconstruct instead of collapsing through +Inf.
		span := float64(maxs[c]) - float64(mins[c])
		step := span / float64(levels)
		base := c * totalVoxels
		for v := 0; v < totalVoxels; v++ {
			dst[v*components+c] = float32(float64(mins[c]) + float64(indices[base+v])*step)
		}
	}
}

// packBits packs indices into a byte slice at bitWidth bits per index.
func packBits(indices []int, bitWidth int) []byte {
	totalBits := len(indices) * bitWidth
	out := make([]byte, (totalBits+7)/8)
	bitPos := 0
	for _, idx := range indices {
		for b := 0; b < bitWidth; b++ {
			if idx&(1<<uint(b)) != 0 {
				bytePos := bitPos / 8
				bitInByte := bitPos % 8
				out[bytePos] |= 1 << uint(bitInByte)
			}
			bitPos++
		}
	}
	return out
}

// unpackBits reverses packBits.
func unpackBits(packed []byte, count, bitWidth int) []int {
	out := make([]int, count)
	bitPos := 0
	for i := 0; i < count; i++ {
		v := 0
		for b := 0; b < bitWidth; b++ {
			bytePos := bitPos / 8
			bitInByte := bitPos % 8
			if packed[bytePos]&(1<<uint(bitInByte)) != 0 {
				v |= 1 << uint(b)
			}
			bitPos++
		}
		out[i] = v
	}
	return out
}

// subtractFields returns a new field equal to a - b (used for delta encoding).
func subtractFields(a, b *Field) *Field {
	out := New(a.Resolution, a.Components, a.Bounds)
	for i := range out.Data {
		out.Data[i] = a.Data[i] - b.Data[i]
	}
	return out
}
