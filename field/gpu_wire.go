package field

import (
	"encoding/binary"
	"fmt"
	"math"
	"strings"

	"m31labs.dev/gosx/render/compute"
	"m31labs.dev/gosx/render/compute/bus"
	"m31labs.dev/gosx/render/gpu"
)

// WebGPU texture upload row alignment in bytes.
const webGPURowAlignment = 256

// VoxelGridKind classifies the physical role of a 3D GPU voxel field.
type VoxelGridKind string

const (
	VoxelGridAdvection VoxelGridKind = "advection"
	VoxelGridFluid     VoxelGridKind = "fluid"
	VoxelGridSmoke     VoxelGridKind = "smoke"
	VoxelGridFire      VoxelGridKind = "fire"
	VoxelGridSDF       VoxelGridKind = "sdf"
	VoxelGridSteering  VoxelGridKind = "steering"
)

// Texture3DFormat names the GPU texel format used when uploading a Field as a
// texture_3d resource.
type Texture3DFormat string

const (
	Tex3DRGBA16Float Texture3DFormat = "rgba16float"
	Tex3DRGBA32Float Texture3DFormat = "rgba32float"
	Tex3DRG16Float   Texture3DFormat = "rg16float"
	Tex3DR16Float    Texture3DFormat = "r16float"
	Tex3DR32Float    Texture3DFormat = "r32float"
	Tex3DRGBA8Unorm  Texture3DFormat = "rgba8unorm"
	Tex3DR8Unorm     Texture3DFormat = "r8unorm"
)

// Channels returns the number of GPU channels encoded per texel.
func (f Texture3DFormat) Channels() int {
	switch f {
	case Tex3DRGBA16Float, Tex3DRGBA32Float, Tex3DRGBA8Unorm:
		return 4
	case Tex3DRG16Float:
		return 2
	case Tex3DR16Float, Tex3DR32Float, Tex3DR8Unorm:
		return 1
	default:
		return 0
	}
}

// BytesPerTexel returns the byte stride of one texel in format f.
func (f Texture3DFormat) BytesPerTexel() int {
	switch f {
	case Tex3DRGBA32Float:
		return 16
	case Tex3DRGBA16Float:
		return 8
	case Tex3DRG16Float, Tex3DR32Float, Tex3DRGBA8Unorm:
		return 4
	case Tex3DR16Float:
		return 2
	case Tex3DR8Unorm:
		return 1
	default:
		return 0
	}
}

// GPUTextureFormat maps the Texture3DFormat to render/gpu.TextureFormat when
// a canonical enum exists.
func (f Texture3DFormat) GPUTextureFormat() gpu.TextureFormat {
	switch f {
	case Tex3DRGBA16Float:
		return gpu.FormatRGBA16Float
	case Tex3DRGBA32Float:
		return gpu.FormatRGBA32Float
	case Tex3DRGBA8Unorm:
		return gpu.FormatRGBA8Unorm
	case Tex3DR8Unorm:
		return gpu.FormatR8Unorm
	default:
		return gpu.FormatUndefined
	}
}

// GPUTexture3DDesc describes a GPU texture_3d voxel grid derived from a Field.
type GPUTexture3DDesc struct {
	Label            string          `json:"label"`
	Kind             VoxelGridKind   `json:"kind"`
	Resolution       [3]int          `json:"resolution"`
	Components       int             `json:"components"`
	Format           Texture3DFormat `json:"format"`
	BytesPerTexel    int             `json:"bytesPerTexel"`
	BytesPerRow      int             `json:"bytesPerRow"`
	RowsPerImage     int             `json:"rowsPerImage"`
	TotalUploadBytes int             `json:"totalUploadBytes"`
	Bounds           AABB            `json:"bounds"`
	VoxelSize        [3]float32      `json:"voxelSize"`
	PingPong         bool            `json:"pingPong"`
	Aligned256       bool            `json:"aligned256"`
}

// Texture3DPackOptions configures PackTexture3DData.
type Texture3DPackOptions struct {
	Label       string
	Kind        VoxelGridKind
	Format      Texture3DFormat // defaults based on Field.Components when empty
	AlignRow256 bool            // pads each row to 256 bytes for WebGPU copyBufferToTexture
	PingPong    bool
	UnormMin    float32 // lower clamp when packing unorm formats (default 0)
	UnormMax    float32 // upper clamp when packing unorm formats (default 1)
}

// DefaultFormatForField selects a compact, filterable GPU 3D texture format
// appropriate for a Field's component count and grid kind.
func DefaultFormatForField(components int, kind VoxelGridKind) Texture3DFormat {
	// Only formats with a canonical gpu.TextureFormat are defaults: the
	// scalar r16/rg16/r32 layouts have none, so the bus would silently
	// re-register them as rgba16float while the upload stayed narrow.
	if components == 1 && kind == VoxelGridSDF {
		return Tex3DRGBA32Float
	}
	return Tex3DRGBA16Float
}

// DescribeTexture3D builds a validated GPUTexture3DDesc for f without packing
// texel bytes.
func DescribeTexture3D(f *Field, opts Texture3DPackOptions) (GPUTexture3DDesc, error) {
	if err := validateField("field.DescribeTexture3D", f); err != nil {
		return GPUTexture3DDesc{}, err
	}
	kind := opts.Kind
	if kind == "" {
		kind = VoxelGridAdvection
	}
	format := opts.Format
	if format == "" {
		format = DefaultFormatForField(f.Components, kind)
	}
	// Scalar layouts without a canonical GPU format are widened to their
	// supported equivalent before packing, so the descriptor, the upload
	// byte width, and the bus registration always agree.
	switch format {
	case Tex3DR16Float, Tex3DRG16Float:
		format = Tex3DRGBA16Float
	case Tex3DR32Float:
		format = Tex3DRGBA32Float
	}
	bpt := format.BytesPerTexel()
	if bpt <= 0 {
		return GPUTexture3DDesc{}, fieldError("field.DescribeTexture3D", "unsupported Texture3DFormat %q", format)
	}
	rx, ry, rz := f.Resolution[0], f.Resolution[1], f.Resolution[2]
	rawRow := rx * bpt
	bytesPerRow := rawRow
	if opts.AlignRow256 {
		bytesPerRow = ((rawRow + webGPURowAlignment - 1) / webGPURowAlignment) * webGPURowAlignment
	}
	label := strings.TrimSpace(opts.Label)
	if label == "" {
		label = "gosx-field-" + string(kind)
	}
	voxelSize := [3]float32{
		(f.Bounds.Max[0] - f.Bounds.Min[0]) / float32(rx),
		(f.Bounds.Max[1] - f.Bounds.Min[1]) / float32(ry),
		(f.Bounds.Max[2] - f.Bounds.Min[2]) / float32(rz),
	}
	return GPUTexture3DDesc{
		Label:            label,
		Kind:             kind,
		Resolution:       f.Resolution,
		Components:       f.Components,
		Format:           format,
		BytesPerTexel:    bpt,
		BytesPerRow:      bytesPerRow,
		RowsPerImage:     ry,
		TotalUploadBytes: bytesPerRow * ry * rz,
		Bounds:           f.Bounds,
		VoxelSize:        voxelSize,
		PingPong:         opts.PingPong,
		Aligned256:       opts.AlignRow256,
	}, nil
}

// BusTexture3DHandle projects a GPUTexture3DDesc onto a typed compute bus
// Texture3DHandle for graph scheduling.
func (d GPUTexture3DDesc) BusTexture3DHandle() bus.Texture3DHandle {
	return bus.Texture3DHandle{
		Name:      d.Label,
		Width:     d.Resolution[0],
		Height:    d.Resolution[1],
		Depth:     d.Resolution[2],
		MipLevels: 1,
		Format:    d.Format.GPUTextureFormat(),
		Usage:     bus.Texture3DUsageSampled | bus.Texture3DUsageStorage | bus.Texture3DUsageCopyDst,
		Role:      compute.RoleStorageTexture,
	}
}

// UniformBytes returns a 64-byte WGSL-aligned uniform block describing world
// bounds and resolution for sampling this texture_3d:
//
//	boundsMin: vec4<f32> (xyz = min, w = voxelSize.x)
//	boundsMax: vec4<f32> (xyz = max, w = voxelSize.y)
//	invExtent: vec4<f32> (xyz = 1 / (max - min), w = voxelSize.z)
//	res:       vec4<u32> (xyz = resolution, w = components)
func (d GPUTexture3DDesc) UniformBytes() []byte {
	buf := make([]byte, 64)
	extX := d.Bounds.Max[0] - d.Bounds.Min[0]
	extY := d.Bounds.Max[1] - d.Bounds.Min[1]
	extZ := d.Bounds.Max[2] - d.Bounds.Min[2]
	invX, invY, invZ := float32(0), float32(0), float32(0)
	if extX != 0 {
		invX = 1 / extX
	}
	if extY != 0 {
		invY = 1 / extY
	}
	if extZ != 0 {
		invZ = 1 / extZ
	}
	vals := [12]float32{
		d.Bounds.Min[0], d.Bounds.Min[1], d.Bounds.Min[2], d.VoxelSize[0],
		d.Bounds.Max[0], d.Bounds.Max[1], d.Bounds.Max[2], d.VoxelSize[1],
		invX, invY, invZ, d.VoxelSize[2],
	}
	for i, v := range vals {
		binary.LittleEndian.PutUint32(buf[i*4:], math.Float32bits(v))
	}
	binary.LittleEndian.PutUint32(buf[48:], uint32(d.Resolution[0]))
	binary.LittleEndian.PutUint32(buf[52:], uint32(d.Resolution[1]))
	binary.LittleEndian.PutUint32(buf[56:], uint32(d.Resolution[2]))
	binary.LittleEndian.PutUint32(buf[60:], uint32(d.Components))
	return buf
}

// PackTexture3DData converts f into GPU-uploadable texture_3d bytes along with
// its GPUTexture3DDesc.
func PackTexture3DData(f *Field, opts Texture3DPackOptions) ([]byte, GPUTexture3DDesc, error) {
	desc, err := DescribeTexture3D(f, opts)
	if err != nil {
		return nil, GPUTexture3DDesc{}, err
	}
	unormMin := opts.UnormMin
	unormMax := opts.UnormMax
	if unormMax == unormMin {
		unormMin, unormMax = 0, 1
	}

	out := make([]byte, desc.TotalUploadBytes)
	rx, ry, rz := f.Resolution[0], f.Resolution[1], f.Resolution[2]
	ch := desc.Format.Channels()

	for k := 0; k < rz; k++ {
		for j := 0; j < ry; j++ {
			rowBase := (k*ry + j) * desc.BytesPerRow
			for i := 0; i < rx; i++ {
				srcIdx := ((k*ry+j)*rx + i) * f.Components
				var rgba [4]float32
				rgba[3] = 1
				for c := 0; c < f.Components && c < ch; c++ {
					rgba[c] = f.Data[srcIdx+c]
				}
				dstOff := rowBase + i*desc.BytesPerTexel
				writeTexel(out[dstOff:dstOff+desc.BytesPerTexel], desc.Format, rgba, unormMin, unormMax)
			}
		}
	}
	return out, desc, nil
}

// UnpackTexture3DData decodes GPU texture_3d bytes back into a Field for
// verification or diagnostics.
func UnpackTexture3DData(data []byte, desc GPUTexture3DDesc) (*Field, error) {
	if err := validateNewArgs("field.UnpackTexture3DData", desc.Resolution, desc.Components); err != nil {
		return nil, err
	}
	// The descriptor must describe one consistent layout: texel width
	// from the format, a row stride that holds a row, an image stride of
	// RowsPerImage rows, and a total covering every slice. Slicing by
	// unchecked descriptor values would panic on a corrupt descriptor.
	bpt := desc.Format.BytesPerTexel()
	if bpt <= 0 || desc.BytesPerTexel != bpt {
		return nil, fieldError("field.UnpackTexture3DData", "bytes per texel %d does not match format %q (%d)", desc.BytesPerTexel, desc.Format, bpt)
	}
	rx, ry, rz := desc.Resolution[0], desc.Resolution[1], desc.Resolution[2]
	if desc.RowsPerImage != ry {
		return nil, fieldError("field.UnpackTexture3DData", "rows per image %d does not match resolution height %d", desc.RowsPerImage, ry)
	}
	if int64(desc.BytesPerRow) < int64(rx)*int64(bpt) {
		return nil, fieldError("field.UnpackTexture3DData", "bytes per row %d cannot hold a row of %d texels", desc.BytesPerRow, rx)
	}
	imageStride := int64(desc.BytesPerRow) * int64(desc.RowsPerImage)
	expectedTotal := imageStride * int64(rz)
	if expectedTotal < 0 || int64(desc.TotalUploadBytes) != expectedTotal {
		return nil, fieldError("field.UnpackTexture3DData", "total upload bytes %d does not match layout %d", desc.TotalUploadBytes, expectedTotal)
	}
	lastByte := int64(rz-1)*imageStride + int64(ry-1)*int64(desc.BytesPerRow) + int64(rx-1)*int64(bpt) + int64(bpt)
	if lastByte < 0 || int64(len(data)) < lastByte {
		return nil, fieldError("field.UnpackTexture3DData", "buffer too small: %d < %d", len(data), lastByte)
	}
	if len(data) < desc.TotalUploadBytes {
		return nil, fieldError("field.UnpackTexture3DData", "buffer too small: %d < %d", len(data), desc.TotalUploadBytes)
	}
	f, err := NewChecked(desc.Resolution, desc.Components, desc.Bounds)
	if err != nil {
		return nil, err
	}
	for k := 0; k < rz; k++ {
		for j := 0; j < ry; j++ {
			rowBase := (k*ry + j) * desc.BytesPerRow
			for i := 0; i < rx; i++ {
				srcOff := rowBase + i*desc.BytesPerTexel
				rgba := readTexel(data[srcOff:srcOff+desc.BytesPerTexel], desc.Format)
				dstIdx := ((k*ry+j)*rx + i) * f.Components
				for c := 0; c < f.Components; c++ {
					f.Data[dstIdx+c] = rgba[c]
				}
			}
		}
	}
	return f, nil
}

func writeTexel(dst []byte, format Texture3DFormat, rgba [4]float32, unormMin, unormMax float32) {
	switch format {
	case Tex3DRGBA32Float:
		for c := 0; c < 4; c++ {
			binary.LittleEndian.PutUint32(dst[c*4:], math.Float32bits(rgba[c]))
		}
	case Tex3DR32Float:
		binary.LittleEndian.PutUint32(dst[0:], math.Float32bits(rgba[0]))
	case Tex3DRGBA16Float:
		for c := 0; c < 4; c++ {
			binary.LittleEndian.PutUint16(dst[c*2:], float32ToFloat16(rgba[c]))
		}
	case Tex3DRG16Float:
		for c := 0; c < 2; c++ {
			binary.LittleEndian.PutUint16(dst[c*2:], float32ToFloat16(rgba[c]))
		}
	case Tex3DR16Float:
		binary.LittleEndian.PutUint16(dst[0:], float32ToFloat16(rgba[0]))
	case Tex3DRGBA8Unorm:
		for c := 0; c < 4; c++ {
			dst[c] = quantizeUnorm8(rgba[c], unormMin, unormMax)
		}
	case Tex3DR8Unorm:
		dst[0] = quantizeUnorm8(rgba[0], unormMin, unormMax)
	}
}

func readTexel(src []byte, format Texture3DFormat) [4]float32 {
	var rgba [4]float32
	switch format {
	case Tex3DRGBA32Float:
		for c := 0; c < 4; c++ {
			rgba[c] = math.Float32frombits(binary.LittleEndian.Uint32(src[c*4:]))
		}
	case Tex3DR32Float:
		rgba[0] = math.Float32frombits(binary.LittleEndian.Uint32(src[0:]))
	case Tex3DRGBA16Float:
		for c := 0; c < 4; c++ {
			rgba[c] = float16ToFloat32(binary.LittleEndian.Uint16(src[c*2:]))
		}
	case Tex3DRG16Float:
		for c := 0; c < 2; c++ {
			rgba[c] = float16ToFloat32(binary.LittleEndian.Uint16(src[c*2:]))
		}
	case Tex3DR16Float:
		rgba[0] = float16ToFloat32(binary.LittleEndian.Uint16(src[0:]))
	case Tex3DRGBA8Unorm:
		for c := 0; c < 4; c++ {
			rgba[c] = float32(src[c]) / 255.0
		}
	case Tex3DR8Unorm:
		rgba[0] = float32(src[0]) / 255.0
	}
	return rgba
}

func quantizeUnorm8(v, lo, hi float32) byte {
	t := (v - lo) / (hi - lo)
	if t <= 0 {
		return 0
	}
	if t >= 1 {
		return 255
	}
	return byte(t*255.0 + 0.5)
}

func float32ToFloat16(f float32) uint16 {
	bits := math.Float32bits(f)
	sign := uint16((bits >> 16) & 0x8000)
	exp := int((bits >> 23) & 0xff)
	mant := bits & 0x7fffff
	if exp == 0xff {
		if mant != 0 {
			return sign | 0x7e00 // NaN
		}
		return sign | 0x7c00 // Inf
	}
	exp = exp - 127 + 15
	if exp >= 31 {
		return sign | 0x7c00
	}
	if exp <= 0 {
		if exp < -10 {
			return sign
		}
		mant = (mant | 0x800000) >> uint(1-exp+13)
		return sign | uint16(mant)
	}
	return sign | uint16(exp<<10) | uint16(mant>>13)
}

func float16ToFloat32(h uint16) float32 {
	sign := uint32(h&0x8000) << 16
	exp := uint32(h>>10) & 0x1f
	mant := uint32(h & 0x03ff)
	var bits uint32
	switch exp {
	case 0:
		if mant == 0 {
			bits = sign
		} else {
			e := uint32(127 - 15 + 1)
			for (mant & 0x0400) == 0 {
				mant <<= 1
				e--
			}
			mant &= 0x03ff
			bits = sign | (e << 23) | (mant << 13)
		}
	case 31:
		bits = sign | 0x7f800000 | (mant << 13)
	default:
		bits = sign | ((exp + 127 - 15) << 23) | (mant << 13)
	}
	return math.Float32frombits(bits)
}

// --- Zero-CPU-Readback Foliage & Crowd Steering Buffer Descriptors ---

// SteeringTargetKind selects whether a GPU voxel field drives foliage bending
// or crowd agent steering without CPU readback.
type SteeringTargetKind string

const (
	SteeringTargetFoliage SteeringTargetKind = "foliage"
	SteeringTargetCrowd   SteeringTargetKind = "crowd"
)

// SteeringRecordStride is the 32-byte stride (two vec4<f32>s) for both foliage
// bend records and crowd steering records.
const SteeringRecordStride = 32

// FoliageSteeringLayout returns the GPU storage/instance vertex layout for
// zero-CPU-readback foliage bending driven by a 3D wind/advection field:
//
//	bend: vec4<f32> (bendDir.xyz, bendStrength)
//	root: vec4<f32> (worldPos.xyz, bladeRadius)
func FoliageSteeringLayout() compute.ElementLayout {
	return compute.ElementLayout{
		Stride: SteeringRecordStride,
		Fields: []compute.FieldDesc{
			{Name: "bend", Location: 9, Offset: 0, Format: gpu.VertexFormatFloat32x4},
			{Name: "root", Location: 10, Offset: 16, Format: gpu.VertexFormatFloat32x4},
		},
	}
}

// CrowdSteeringLayout returns the GPU storage buffer layout for zero-CPU-readback
// crowd steering driven by a 3D velocity/avoidance field:
//
//	desiredVel: vec4<f32> (velocity.xyz, maxSpeed)
//	avoidance:  vec4<f32> (repulsion.xyz, blendWeight)
func CrowdSteeringLayout() compute.ElementLayout {
	return compute.ElementLayout{
		Stride: SteeringRecordStride,
		Fields: []compute.FieldDesc{
			{Name: "desiredVel", Location: 9, Offset: 0, Format: gpu.VertexFormatFloat32x4},
			{Name: "avoidance", Location: 10, Offset: 16, Format: gpu.VertexFormatFloat32x4},
		},
	}
}

// SteeringBridgeDesc describes a GPU-only compute bridge connecting a 3D voxel
// field texture_3d to a foliage or crowd steering buffer with zero CPU readback.
type SteeringBridgeDesc struct {
	Target      SteeringTargetKind  `json:"target"`
	FieldLabel  string              `json:"fieldLabel"`
	FieldKind   VoxelGridKind       `json:"fieldKind"`
	BufferName  string              `json:"bufferName"`
	AgentCount  int                 `json:"agentCount"`
	StrideBytes int                 `json:"strideBytes"`
	TotalBytes  int                 `json:"totalBytes"`
	CPUReadback bool                `json:"cpuReadback"` // always false for zero-CPU-readback bridge
	Usage       gpu.BufferUsage     `json:"usage"`
	BusHandle   bus.BufferHandle    `json:"-"`
	FieldHandle bus.Texture3DHandle `json:"-"`
}

// NewSteeringBridge builds a validated zero-CPU-readback steering descriptor
// binding fieldDesc to targetCount foliage instances or crowd agents.
func NewSteeringBridge(target SteeringTargetKind, fieldDesc GPUTexture3DDesc, targetCount int) (SteeringBridgeDesc, error) {
	if targetCount <= 0 {
		return SteeringBridgeDesc{}, fieldError("field.NewSteeringBridge", "targetCount must be > 0, got %d", targetCount)
	}
	if fieldDesc.Resolution[0] <= 0 || fieldDesc.Resolution[1] <= 0 || fieldDesc.Resolution[2] <= 0 {
		return SteeringBridgeDesc{}, fieldError("field.NewSteeringBridge", "invalid field resolution %v", fieldDesc.Resolution)
	}
	var layout compute.ElementLayout
	var usage gpu.BufferUsage
	var role compute.ResourceRole
	switch target {
	case SteeringTargetFoliage:
		layout = FoliageSteeringLayout()
		usage = gpu.BufferUsageStorage | gpu.BufferUsageVertex | gpu.BufferUsageCopyDst
		role = compute.RoleInstanceAttr
	case SteeringTargetCrowd:
		layout = CrowdSteeringLayout()
		usage = gpu.BufferUsageStorage | gpu.BufferUsageCopyDst
		role = compute.RoleStorage
	default:
		return SteeringBridgeDesc{}, fieldError("field.NewSteeringBridge", "unknown steering target %q", target)
	}
	if usage.Has(gpu.BufferUsageMapRead) {
		return SteeringBridgeDesc{}, fieldError("field.NewSteeringBridge", "steering buffer must not request MapRead")
	}

	bufName := fmt.Sprintf("gosx-%s-steering-%s", target, fieldDesc.Label)
	bufHandle := bus.BufferHandle{
		Name:         bufName,
		Role:         role,
		ElementType:  bus.ElemVec4F,
		ElementBytes: layout.Stride,
		Count:        targetCount,
		Usage:        usage,
		Layout:       layout,
	}
	return SteeringBridgeDesc{
		Target:      target,
		FieldLabel:  fieldDesc.Label,
		FieldKind:   fieldDesc.Kind,
		BufferName:  bufName,
		AgentCount:  targetCount,
		StrideBytes: layout.Stride,
		TotalBytes:  layout.Stride * targetCount,
		CPUReadback: false,
		Usage:       usage,
		BusHandle:   bufHandle,
		FieldHandle: fieldDesc.BusTexture3DHandle(),
	}, nil
}
