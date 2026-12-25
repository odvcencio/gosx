package bundle

import (
	"encoding/binary"
	"fmt"
	"math"

	"m31labs.dev/gosx/render/gpu"
)

// Frustum culling runs one invocation per live instance. The shared Elio
// source in client/runtime/scene3d/kernels/instanced-cull.elio supplies cullWGSL
// (embedded in kernels.go). It uses a shear-safe Frobenius radius bound,
// compacts complete instance records and increments indirect-draw word 1.
// instanceCullRadius in primitive.go is the CPU oracle for the radius bound.

const instanceRecordStride = 80

// cullResources are the per-InstancedMesh GPU resources for culling: input
// storage, output storage (bound as vertex for the main pass), and the
// indirect-draw args buffer that the main pass reads via DrawIndirect.
type cullResources struct {
	capacity    int
	cullUniform gpu.Buffer
	inputBuf    gpu.Buffer
	outputBuf   gpu.Buffer
	drawArgsBuf gpu.Buffer
	bindGroup   gpu.BindGroup

	// uploaded, uploadedColors, uploadedCount, uploadedPickBase and uploadedWind are what
	// inputBuf was last written from. recordCullPass skips the re-encode and the upload when they
	// did not change. haveUpload guards the first frame, and a grown resource
	// set starts with haveUpload false because ensureCullResources builds a
	// fresh struct.
	uploaded         []float64
	uploadedColors   []float64
	uploadedCount    int
	uploadedPickBase uint32
	uploadedWind     uint32
	haveUpload       bool

	// box surrounds the uploaded instances for a shape of radius boxRadius.
	// haveBox is false until a light needed it.
	box       casterBox
	boxRadius float32
	haveBox   bool

	// casters hold the per-cascade shadow-caster cull outputs. They are built
	// only for meshes that cast shadows. Each shares inputBuf and owns its own
	// compacted output plus indirect draw args.
	casters [cascadeCount]*casterCullResources
}

// casterCullResources is one cascade's shadow-caster cull output for one
// InstancedMesh. The shadow pass used to bind the unculled input buffer and
// draw every instance into all three cascades. With these, each cascade draws
// only the casters whose bounding spheres reach its light volume.
type casterCullResources struct {
	cullUniform gpu.Buffer
	outputBuf   gpu.Buffer
	drawArgsBuf gpu.Buffer
	bindGroup   gpu.BindGroup
}

func destroyCasterCullResources(c *casterCullResources) {
	if c == nil {
		return
	}
	if c.cullUniform != nil {
		c.cullUniform.Destroy()
	}
	if c.outputBuf != nil {
		c.outputBuf.Destroy()
	}
	if c.drawArgsBuf != nil {
		c.drawArgsBuf.Destroy()
	}
}

// ensureCullResources grows or lazily creates the cull buffers for a given
// (cache key, max instance count) pair. Resources never shrink. When
// needCasters is true the per-cascade shadow-caster outputs are built too.
func (r *Renderer) ensureCullResources(key string, instanceCount int, needCasters bool) (*cullResources, error) {
	res, ok := r.cullCache[key]
	if ok && res.capacity >= instanceCount {
		if needCasters && res.casters[0] == nil {
			if err := r.buildCasterCullResources(res, key); err != nil {
				return nil, err
			}
		}
		return res, nil
	}
	// Grow geometrically so we don't reallocate on every frame when instance
	// counts drift upward.
	newCap := max(32, instanceCount+instanceCount/4)
	if res != nil {
		destroyCullResources(res)
	}

	bufBytes := newCap * instanceRecordStride // mat4 + pick metadata per instance

	inputBuf, err := r.device.CreateBuffer(gpu.BufferDesc{
		Size: bufBytes,
		// Vertex usage: recordStaticShadowPass binds this buffer as
		// vertex slot 1, and WebGPU rejects a vertex binding on a
		// buffer created without vertex usage.
		Usage: gpu.BufferUsageStorage | gpu.BufferUsageVertex | gpu.BufferUsageCopyDst,
		Label: "bundle.cull.input:" + key,
	})
	if err != nil {
		return nil, fmt.Errorf("bundle.ensureCullResources: %w", err)
	}
	outputBuf, err := r.device.CreateBuffer(gpu.BufferDesc{
		// Storage + vertex: the compute shader writes, the main pass reads.
		Size:  bufBytes,
		Usage: gpu.BufferUsageStorage | gpu.BufferUsageVertex | gpu.BufferUsageCopyDst,
		Label: "bundle.cull.output:" + key,
	})
	if err != nil {
		inputBuf.Destroy()
		return nil, fmt.Errorf("bundle.ensureCullResources: %w", err)
	}
	drawArgsBuf, err := r.device.CreateBuffer(gpu.BufferDesc{
		Size:  16, // 4×u32
		Usage: gpu.BufferUsageStorage | gpu.BufferUsageIndirect | gpu.BufferUsageCopyDst,
		Label: "bundle.cull.drawArgs:" + key,
	})
	if err != nil {
		inputBuf.Destroy()
		outputBuf.Destroy()
		return nil, fmt.Errorf("bundle.ensureCullResources: %w", err)
	}
	cullUniform, err := r.device.CreateBuffer(gpu.BufferDesc{
		Size:  cullUniformSize,
		Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst,
		Label: "bundle.cull.uniforms:" + key,
	})
	if err != nil {
		inputBuf.Destroy()
		outputBuf.Destroy()
		drawArgsBuf.Destroy()
		return nil, fmt.Errorf("bundle.ensureCullResources: %w", err)
	}

	bg, err := r.device.CreateBindGroup(gpu.BindGroupDesc{
		Layout: r.cullBGLayout,
		Entries: []gpu.BindGroupEntry{
			{Binding: 0, Buffer: cullUniform, Size: cullUniformSize},
			{Binding: 1, Buffer: inputBuf, Size: bufBytes},
			{Binding: 2, Buffer: outputBuf, Size: bufBytes},
			{Binding: 3, Buffer: drawArgsBuf, Size: 16},
		},
		Label: "bundle.cull.bindgroup:" + key,
	})
	if err != nil {
		inputBuf.Destroy()
		outputBuf.Destroy()
		drawArgsBuf.Destroy()
		cullUniform.Destroy()
		return nil, fmt.Errorf("bundle.ensureCullResources: %w", err)
	}

	fresh := &cullResources{
		capacity:    newCap,
		cullUniform: cullUniform,
		inputBuf:    inputBuf,
		outputBuf:   outputBuf,
		drawArgsBuf: drawArgsBuf,
		bindGroup:   bg,
	}
	r.cullCache[key] = fresh
	if needCasters {
		if err := r.buildCasterCullResources(fresh, key); err != nil {
			return nil, err
		}
	}
	return fresh, nil
}

// buildCasterCullResources creates one cull output set per shadow cascade for
// the mesh described by res. Every set reads the mesh's shared instance input
// buffer and writes its own compacted output plus indirect draw args.
func (r *Renderer) buildCasterCullResources(res *cullResources, key string) error {
	bufBytes := res.capacity * instanceRecordStride
	for cascade := 0; cascade < cascadeCount; cascade++ {
		label := fmt.Sprintf("%s#cascade%d", key, cascade)
		outputBuf, err := r.device.CreateBuffer(gpu.BufferDesc{
			Size:  bufBytes,
			Usage: gpu.BufferUsageStorage | gpu.BufferUsageVertex | gpu.BufferUsageCopyDst,
			Label: "bundle.cull.casterOutput:" + label,
		})
		if err != nil {
			return fmt.Errorf("bundle.buildCasterCullResources: %w", err)
		}
		drawArgsBuf, err := r.device.CreateBuffer(gpu.BufferDesc{
			Size:  16, // 4×u32
			Usage: gpu.BufferUsageStorage | gpu.BufferUsageIndirect | gpu.BufferUsageCopyDst,
			Label: "bundle.cull.casterDrawArgs:" + label,
		})
		if err != nil {
			outputBuf.Destroy()
			return fmt.Errorf("bundle.buildCasterCullResources: %w", err)
		}
		cullUniform, err := r.device.CreateBuffer(gpu.BufferDesc{
			Size:  cullUniformSize,
			Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst,
			Label: "bundle.cull.casterUniforms:" + label,
		})
		if err != nil {
			outputBuf.Destroy()
			drawArgsBuf.Destroy()
			return fmt.Errorf("bundle.buildCasterCullResources: %w", err)
		}
		bg, err := r.device.CreateBindGroup(gpu.BindGroupDesc{
			Layout: r.cullBGLayout,
			Entries: []gpu.BindGroupEntry{
				{Binding: 0, Buffer: cullUniform, Size: cullUniformSize},
				{Binding: 1, Buffer: res.inputBuf, Size: bufBytes},
				{Binding: 2, Buffer: outputBuf, Size: bufBytes},
				{Binding: 3, Buffer: drawArgsBuf, Size: 16},
			},
			Label: "bundle.cull.casterBindgroup:" + label,
		})
		if err != nil {
			outputBuf.Destroy()
			drawArgsBuf.Destroy()
			cullUniform.Destroy()
			return fmt.Errorf("bundle.buildCasterCullResources: %w", err)
		}
		res.casters[cascade] = &casterCullResources{
			cullUniform: cullUniform,
			outputBuf:   outputBuf,
			drawArgsBuf: drawArgsBuf,
			bindGroup:   bg,
		}
	}
	return nil
}

func destroyCullResources(c *cullResources) {
	if c == nil {
		return
	}
	if c.inputBuf != nil {
		c.inputBuf.Destroy()
	}
	if c.outputBuf != nil {
		c.outputBuf.Destroy()
	}
	if c.drawArgsBuf != nil {
		c.drawArgsBuf.Destroy()
	}
	if c.cullUniform != nil {
		c.cullUniform.Destroy()
	}
	for _, caster := range c.casters {
		destroyCasterCullResources(caster)
	}
}

// buildCullPipeline constructs the frustum-culling compute pipeline.
func (r *Renderer) buildCullPipeline() error {
	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{
		SourceWGSL: cullWGSL,
		Label:      "bundle.cull",
	})
	if err != nil {
		return fmt.Errorf("bundle.buildCullPipeline: %w", err)
	}
	pipeline, err := r.device.CreateComputePipeline(gpu.ComputePipelineDesc{
		Module:     shader,
		EntryPoint: "main",
		AutoLayout: true,
		Label:      "bundle.cull",
	})
	if err != nil {
		return fmt.Errorf("bundle.buildCullPipeline: %w", err)
	}
	r.cullPipeline = pipeline
	r.cullBGLayout = pipeline.GetBindGroupLayout(0)
	return nil
}

// cullUniformSize is the layout size of the CullUniforms struct in WGSL.
// 6 vec4 planes (96) + vertexCount + radius + instanceCount + 1 pad = 112 bytes.
const cullUniformSize = 112

// cullUniformInstanceCountOffset is the byte offset of the instanceCount lane
// inside CullUniforms. The CPU oracle in render/gpu/headless reads the same
// offset, so keep the two in step.
const cullUniformInstanceCountOffset = 104

// cullUnboundedInstanceCount is the value that means "no live count supplied".
// The shader takes min(instanceCount, arrayLength(&input)), so the all-ones
// value selects arrayLength and reproduces the behaviour of the shader before
// the instanceCount lane existed.
const cullUnboundedInstanceCount = uint32(0xffffffff)

// cullUniformBytes packs cull-shader inputs into a Renderer-owned buffer and
// returns it. WriteBuffer copies the bytes, so reusing one buffer per frame is
// safe and keeps the per-frame allocation count flat.
//
// instanceCount is the live instance count of the mesh. Supply it. The shader
// bounds its threads on min(instanceCount, arrayLength(&input)), so a supplied
// count stops the dispatch from compacting the zero-matrix records that sit
// past the live data in an over-allocated input buffer.
//
// Omitting the count preserves the legacy sentinel, which makes the kernel
// bound on the input length. Renderer dispatches supply the live count.
//
// TestCullUniformCarriesLiveInstanceCount pins both forms.
func (r *Renderer) cullUniformBytes(planes [6][4]float32, vertexCount uint32, radius float32, instanceCount ...uint32) []byte {
	out := r.cullUniformScratch[:]
	for i := 0; i < 6; i++ {
		putFloat32s(out[i*16:(i+1)*16], planes[i][:])
	}
	binary.LittleEndian.PutUint32(out[96:100], vertexCount)
	binary.LittleEndian.PutUint32(out[100:104], math.Float32bits(radius))
	live := cullUnboundedInstanceCount
	if len(instanceCount) > 0 {
		live = instanceCount[0]
	}
	binary.LittleEndian.PutUint32(out[cullUniformInstanceCountOffset:108], live)
	// The last four bytes are pad and stay zero.
	binary.LittleEndian.PutUint32(out[108:112], 0)
	return out
}

// extractFrustumPlanes returns the 6 world-space frustum planes derived from
// a view-projection matrix via the Gribb-Hartmann method. Planes are
// normalized and stored as (nx, ny, nz, d) where the half-space n·p + d ≥ 0
// means "inside the frustum".
//
// The near plane is r3 + r2, which is the form for a projection whose clip-space
// z runs from -1 to 1. Both mat4Perspective and mat4Orthographic in this package
// produce that range. The plain r2 form belongs to a 0-to-1 depth range; using it
// here put the near plane at the midpoint of an orthographic depth range and
// discarded half the volume. That made per-cascade shadow-caster culling reject
// every caster, because a cascade projection is orthographic.
func extractFrustumPlanes(vp mat4) [6][4]float32 {
	// Column-major mat4: vp[col*4+row]. Row i is (vp[0*4+i], vp[1*4+i],
	// vp[2*4+i], vp[3*4+i]).
	row := func(r int) [4]float32 {
		return [4]float32{vp[0*4+r], vp[1*4+r], vp[2*4+r], vp[3*4+r]}
	}
	r0, r1, r2, r3 := row(0), row(1), row(2), row(3)

	planes := [6][4]float32{
		addRow(r3, r0), // left:   r3 + r0
		subRow(r3, r0), // right:  r3 - r0
		addRow(r3, r1), // bottom: r3 + r1
		subRow(r3, r1), // top:    r3 - r1
		addRow(r3, r2), // near:   r3 + r2
		subRow(r3, r2), // far:    r3 - r2
	}
	for i := range planes {
		planes[i] = normalizePlane(planes[i])
	}
	return planes
}

func addRow(a, b [4]float32) [4]float32 {
	return [4]float32{a[0] + b[0], a[1] + b[1], a[2] + b[2], a[3] + b[3]}
}

func subRow(a, b [4]float32) [4]float32 {
	return [4]float32{a[0] - b[0], a[1] - b[1], a[2] - b[2], a[3] - b[3]}
}

func normalizePlane(p [4]float32) [4]float32 {
	l := float32(math.Sqrt(float64(float32(p[0]*p[0]) + float32(p[1]*p[1]) + float32(p[2]*p[2]))))
	if l == 0 {
		return p
	}
	return [4]float32{p[0] / l, p[1] / l, p[2] / l, p[3] / l}
}

// drawArgsResetBytes builds the 16-byte reset pattern for the indirect-draw
// args buffer: [vertexCount, 0, 0, 0] as 4 little-endian u32. The bytes land in
// a Renderer-owned buffer that WriteBuffer copies, so no allocation happens.
func (r *Renderer) drawArgsResetBytes(vertexCount uint32) []byte {
	out := r.drawArgsScratch[:]
	binary.LittleEndian.PutUint32(out[0:4], vertexCount)
	// The other three u32 stay zero: instanceCount, firstVertex, firstInstance.
	binary.LittleEndian.PutUint32(out[4:8], 0)
	binary.LittleEndian.PutUint32(out[8:12], 0)
	binary.LittleEndian.PutUint32(out[12:16], 0)
	return out
}
