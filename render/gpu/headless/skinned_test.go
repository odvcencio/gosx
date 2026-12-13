package headless

import (
	"bytes"
	"encoding/binary"
	"math"
	"testing"

	"m31labs.dev/gosx/render/gpu"
)

func skinF32s(vals ...float32) []byte {
	b := make([]byte, len(vals)*4)
	for i, v := range vals {
		binary.LittleEndian.PutUint32(b[i*4:], math.Float32bits(v))
	}
	return b
}

func skinU32s(vals ...uint32) []byte {
	b := make([]byte, len(vals)*4)
	for i, v := range vals {
		binary.LittleEndian.PutUint32(b[i*4:], v)
	}
	return b
}

func skinMatBuf(t *testing.T, d *Device, mats [][16]float32) gpu.Buffer {
	t.Helper()
	var vals []float32
	for _, m := range mats {
		vals = append(vals, m[:]...)
	}
	buf, err := d.CreateBuffer(gpu.BufferDesc{Size: len(vals) * 4, Usage: gpu.BufferUsageStorage | gpu.BufferUsageCopyDst})
	if err != nil {
		t.Fatalf("CreateBuffer palette: %v", err)
	}
	d.Queue().WriteBuffer(buf, 0, skinF32s(vals...))
	return buf
}

func skinBuf(t *testing.T, d *Device, data []byte) gpu.Buffer {
	t.Helper()
	buf, err := d.CreateBuffer(gpu.BufferDesc{Size: len(data), Usage: gpu.BufferUsageVertex | gpu.BufferUsageCopyDst})
	if err != nil {
		t.Fatalf("CreateBuffer: %v", err)
	}
	if len(data) > 0 {
		d.Queue().WriteBuffer(buf, 0, data)
	}
	return buf
}

func skinSceneBuf(t *testing.T, d *Device) gpu.Buffer {
	t.Helper()
	data := make([]byte, 400)
	putMat := func(off int, m [16]float32) {
		for i, v := range m {
			binary.LittleEndian.PutUint32(data[off+i*4:], math.Float32bits(v))
		}
	}
	putVec := func(off int, v [4]float32) {
		for i, n := range v {
			binary.LittleEndian.PutUint32(data[off+i*4:], math.Float32bits(n))
		}
	}
	id := identityMat4()
	for k := 0; k < 4; k++ {
		putMat(k*64, id)
	}
	putVec(256, [4]float32{0, 0, 0, 0})
	putVec(272, [4]float32{-0.4, -1, -0.3, 0})
	putVec(288, [4]float32{1, 0.96, 0.9, 1})
	putVec(304, [4]float32{0.35, 0.38, 0.45, 0.35})
	putVec(320, [4]float32{0.8, 0.88, 1, 1})
	putVec(336, [4]float32{0.28, 0.24, 0.22, 1})
	putVec(368, [4]float32{0, 0, 0, 0})
	putVec(384, [4]float32{1, 0, 0, 0})
	buf, err := d.CreateBuffer(gpu.BufferDesc{Size: len(data), Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst})
	if err != nil {
		t.Fatalf("CreateBuffer scene: %v", err)
	}
	d.Queue().WriteBuffer(buf, 0, data)
	return buf
}

// skinDraw renders one triangle. Positions/normals are per-vertex; the skinned
// lanes are bound only for bundle.lit.skinned.
func skinDraw(t *testing.T, label string, positions, normals [][3]float32, palette [][16]float32, joints [][4]uint32, weights [][4]float32, bindPoses [][16]float32, shortJoints bool) []byte {
	return skinDrawPaletteSize(t, label, positions, normals, palette, joints, weights, bindPoses, shortJoints, 0)
}

func skinDrawPaletteSize(t *testing.T, label string, positions, normals [][3]float32, palette [][16]float32, joints [][4]uint32, weights [][4]float32, bindPoses [][16]float32, shortJoints bool, paletteSize int) []byte {
	t.Helper()
	d, surface := New(32, 32)
	view, err := d.AcquireSurfaceView(surface)
	if err != nil {
		t.Fatalf("AcquireSurfaceView: %v", err)
	}
	enc := d.CreateCommandEncoder()
	pass := enc.BeginRenderPass(gpu.RenderPassDesc{
		ColorAttachments: []gpu.RenderPassColorAttachment{{
			View: view, LoadOp: gpu.LoadOpClear, StoreOp: gpu.StoreOpStore,
			ClearValue: gpu.Color{R: 0, G: 0, B: 0, A: 1},
		}},
	})
	layouts := make([]gpu.VertexBufferLayout, 8)
	for i := range layouts {
		layouts[i].ArrayStride = 16
	}
	layouts[4].ArrayStride = 64
	layouts[7].ArrayStride = 64
	var pipeLayouts []gpu.VertexBufferLayout
	pipeLayouts = layouts
	if label != "bundle.lit.skinned" {
		pipeLayouts = layouts[:5]
	}
	pipe, err := d.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Label:  label,
		Vertex: gpu.VertexStageDesc{Buffers: pipeLayouts},
	})
	if err != nil {
		t.Fatalf("CreateRenderPipeline: %v", err)
	}
	pass.SetPipeline(pipe)

	sceneBG, err := d.CreateBindGroup(gpu.BindGroupDesc{Entries: []gpu.BindGroupEntry{{Binding: 0, Buffer: skinSceneBuf(t, d)}}})
	if err != nil {
		t.Fatalf("CreateBindGroup scene: %v", err)
	}
	pass.SetBindGroup(0, sceneBG)

	var pv, cv, nv []float32
	for i := range positions {
		pv = append(pv, positions[i][0], positions[i][1], positions[i][2])
		cv = append(cv, 1, 0, 0)
		n := normals[i]
		nv = append(nv, n[0], n[1], n[2])
	}
	pass.SetVertexBuffer(0, skinBuf(t, d, skinF32s(pv...)))
	pass.SetVertexBuffer(1, skinBuf(t, d, skinF32s(cv...)))
	pass.SetVertexBuffer(2, skinBuf(t, d, skinF32s(nv...)))
	pass.SetVertexBuffer(3, skinBuf(t, d, skinF32s(make([]float32, len(positions)*2)...)))
	// Instance buffer: one identity model matrix in slot 4.
	id := identityMat4()
	pass.SetVertexBuffer(4, skinBuf(t, d, skinF32s(id[:]...)))

	if label == "bundle.lit.skinned" {
		if palette != nil {
			palBG, err := d.CreateBindGroup(gpu.BindGroupDesc{Entries: []gpu.BindGroupEntry{{Binding: 0, Buffer: skinMatBuf(t, d, palette), Size: paletteSize}}})
			if err != nil {
				t.Fatalf("CreateBindGroup palette: %v", err)
			}
			pass.SetBindGroup(2, palBG)
		}
		var jv []uint32
		for _, j := range joints {
			jv = append(jv, j[:]...)
		}
		jdata := skinU32s(jv...)
		if shortJoints && len(jdata) > 4 {
			jdata = jdata[:4]
		}
		pass.SetVertexBuffer(5, skinBuf(t, d, jdata))
		var wv []float32
		for _, w := range weights {
			wv = append(wv, w[:]...)
		}
		pass.SetVertexBuffer(6, skinBuf(t, d, skinF32s(wv...)))
		if bindPoses != nil {
			var bv []float32
			for _, m := range bindPoses {
				bv = append(bv, m[:]...)
			}
			pass.SetVertexBuffer(7, skinBuf(t, d, skinF32s(bv...)))
		}
	}
	pass.Draw(len(positions), 1, 0, 0)
	pass.End()
	d.Queue().Submit(enc.Finish())
	out := make([]byte, len(d.Framebuffer().Pix))
	copy(out, d.Framebuffer().Pix)
	return out
}

func skinNonRed(pix []byte) int {
	n := 0
	for i := 0; i+3 < len(pix); i += 4 {
		if pix[i] != 0 || pix[i+1] != 0 || pix[i+2] != 0 {
			n++
		}
	}
	return n
}

func skinMaxDiff(a, b []byte) int {
	m := 0
	for i := range a {
		d := int(a[i]) - int(b[i])
		if d < 0 {
			d = -d
		}
		if d > m {
			m = d
		}
	}
	return m
}

func skinIdentity() [16]float32 { return identityMat4() }

func skinRotZ90() [16]float32 {
	// Column-major Rz(90deg): x'=-y, y'=x.
	return [16]float32{0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1}
}

func TestSkinnedIdentityMatchesLit(t *testing.T) {
	positions := [][3]float32{{-0.8, -0.8, 0}, {0.8, -0.8, 0}, {0, 0.8, 0}}
	normals := [][3]float32{{0, 0, 1}, {0, 0, 1}, {0, 0, 1}}
	lit := skinDraw(t, "bundle.lit", positions, normals, nil, nil, nil, nil, false)
	if skinNonRed(lit) == 0 {
		t.Fatalf("ordinary lit reference rendered no pixels")
	}
	joints := [][4]uint32{{0, 0, 0, 0}, {0, 0, 0, 0}, {0, 0, 0, 0}}
	weights := [][4]float32{{1, 0, 0, 0}, {1, 0, 0, 0}, {1, 0, 0, 0}}
	bind := [][16]float32{skinIdentity(), skinIdentity(), skinIdentity()}
	skinned := skinDraw(t, "bundle.lit.skinned", positions, normals, [][16]float32{skinIdentity()}, joints, weights, bind, false)
	if skinNonRed(skinned) == 0 {
		t.Fatalf("identity skinned rendered no pixels")
	}
	if d := skinMaxDiff(lit, skinned); d > 1 {
		t.Fatalf("identity skinned differs from lit by %d per channel", d)
	}
}

func TestSkinnedTwoJointMatchesBakedStatic(t *testing.T) {
	positions := [][3]float32{{-0.8, -0.8, 0}, {0.8, -0.8, 0}, {0, 0.8, 0}}
	normals := [][3]float32{{0, 0, 1}, {0, 0, 1}, {1, 0, 0}}
	// Independently bake: skin = 0.5*Rz90(p) + 0.5*p (same for normals, then normalize).
	bakedPos := make([][3]float32, len(positions))
	bakedNrm := make([][3]float32, len(normals))
	rz := func(v [3]float32) [3]float32 { return [3]float32{-v[1], v[0], v[2]} }
	for i := range positions {
		r := rz(positions[i])
		bakedPos[i] = [3]float32{0.5*r[0] + 0.5*positions[i][0], 0.5*r[1] + 0.5*positions[i][1], 0.5*r[2] + 0.5*positions[i][2]}
		rn := rz(normals[i])
		n := [3]float32{0.5*rn[0] + 0.5*normals[i][0], 0.5*rn[1] + 0.5*normals[i][1], 0.5*rn[2] + 0.5*normals[i][2]}
		l := math.Sqrt(float64(n[0]*n[0] + n[1]*n[1] + n[2]*n[2]))
		if l > 0 {
			n = [3]float32{n[0] / float32(l), n[1] / float32(l), n[2] / float32(l)}
		}
		bakedNrm[i] = n
	}
	staticRef := skinDraw(t, "bundle.lit", bakedPos, bakedNrm, nil, nil, nil, nil, false)
	if skinNonRed(staticRef) == 0 {
		t.Fatalf("baked static reference rendered no pixels")
	}
	joints := [][4]uint32{{0, 1, 0, 0}, {0, 1, 0, 0}, {0, 1, 0, 0}}
	weights := [][4]float32{{0.5, 0.5, 0, 0}, {0.5, 0.5, 0, 0}, {0.5, 0.5, 0, 0}}
	bind := [][16]float32{skinIdentity(), skinIdentity(), skinIdentity()}
	skinned := skinDraw(t, "bundle.lit.skinned", positions, normals, [][16]float32{skinRotZ90(), skinIdentity()}, joints, weights, bind, false)
	if skinNonRed(skinned) == 0 {
		t.Fatalf("two-joint skinned rendered no pixels")
	}
	if d := skinMaxDiff(staticRef, skinned); d > 1 {
		t.Fatalf("two-joint skinned differs from baked static reference by %d per channel", d)
	}
	identity := skinDraw(t, "bundle.lit", positions, normals, nil, nil, nil, nil, false)
	if bytes.Equal(identity, skinned) {
		t.Fatalf("two-joint skinned unexpectedly equals identity lit image")
	}
}

func TestSkinnedMalformedInputsFailSafely(t *testing.T) {
	positions := [][3]float32{{-0.8, -0.8, 0}, {0.8, -0.8, 0}, {0, 0.8, 0}}
	normals := [][3]float32{{0, 0, 1}, {0, 0, 1}, {0, 0, 1}}
	bind := [][16]float32{skinIdentity(), skinIdentity(), skinIdentity()}
	weights := [][4]float32{{1, 0, 0, 0}, {1, 0, 0, 0}, {1, 0, 0, 0}}
	cases := []struct {
		name       string
		palette    [][16]float32
		joints     [][4]uint32
		bindPoses  [][16]float32
		shortJoint bool
	}{
		{"joint out of range", [][16]float32{skinIdentity()}, [][4]uint32{{99, 0, 0, 0}, {0, 0, 0, 0}, {0, 0, 0, 0}}, bind, false},
		{"no palette", nil, [][4]uint32{{0, 0, 0, 0}, {0, 0, 0, 0}, {0, 0, 0, 0}}, bind, false},
		{"truncated joints", [][16]float32{skinIdentity()}, [][4]uint32{{0, 0, 0, 0}, {0, 0, 0, 0}, {0, 0, 0, 0}}, bind, true},
		{"missing bind pose", [][16]float32{skinIdentity()}, [][4]uint32{{0, 0, 0, 0}, {0, 0, 0, 0}, {0, 0, 0, 0}}, nil, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			pix := skinDraw(t, "bundle.lit.skinned", positions, normals, tc.palette, tc.joints, weights, tc.bindPoses, tc.shortJoint)
			if n := skinNonRed(pix); n != 0 {
				t.Fatalf("malformed skinned input rendered %d pixels, want none", n)
			}
		})
	}
}

func TestSkinnedTruncatedPaletteBindingExcludesJoint(t *testing.T) {
	positions := [][3]float32{{-0.8, -0.8, 0}, {0.8, -0.8, 0}, {0, 0.8, 0}}
	normals := [][3]float32{{0, 0, 1}, {0, 0, 1}, {0, 0, 1}}
	bind := [][16]float32{skinIdentity(), skinIdentity(), skinIdentity()}
	joints := [][4]uint32{{0, 1, 0, 0}, {0, 1, 0, 0}, {0, 1, 0, 0}}
	weights := [][4]float32{{0.5, 0.5, 0, 0}, {0.5, 0.5, 0, 0}, {0.5, 0.5, 0, 0}}
	// Underlying buffer holds two joints (128 bytes), but the binding's
	// Size=64 truncates the palette to joint 0, so joint 1 is out of range.
	palette := [][16]float32{skinIdentity(), skinRotZ90()}
	pix := skinDrawPaletteSize(t, "bundle.lit.skinned", positions, normals, palette, joints, weights, bind, false, 64)
	if n := skinNonRed(pix); n != 0 {
		t.Fatalf("truncated palette binding rendered %d pixels, want none (joint 1 excluded despite larger buffer)", n)
	}
	// Control: Size=0 (rest of buffer) includes both joints and renders.
	full := skinDrawPaletteSize(t, "bundle.lit.skinned", positions, normals, palette, joints, weights, bind, false, 0)
	if n := skinNonRed(full); n == 0 {
		t.Fatalf("full palette binding (Size=0) rendered no pixels")
	}
}
