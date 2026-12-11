package d3d12gpu

import (
	"fmt"
	"maps"
	"reflect"
	"slices"

	"github.com/gogpu/gputypes"
	"github.com/gogpu/naga/ir"
	"github.com/gogpu/naga/wgsl"
	"github.com/gogpu/wgpu"
	"m31labs.dev/gosx/render/gpu"
)

type shader struct {
	native *wgpu.ShaderModule
	module *ir.Module
}

func (s *shader) Destroy() {
	if s.native != nil {
		s.native.Release()
		s.native = nil
	}
}

func (d *Device) CreateShaderModule(desc gpu.ShaderDesc) (gpu.ShaderModule, error) {
	module, _, err := wgsl.Parse(desc.SourceWGSL, wgsl.ParseOptions{})
	if err != nil {
		return nil, fmt.Errorf("parse shader %q: %w", desc.Label, err)
	}
	native, err := d.device.CreateShaderModule(&wgpu.ShaderModuleDescriptor{
		Label: desc.Label, WGSL: desc.SourceWGSL,
	})
	if err != nil {
		return nil, fmt.Errorf("create shader %q: %w", desc.Label, err)
	}
	return &shader{native: native, module: module}, nil
}

type shaderStage struct {
	shader     *shader
	entry      string
	stage      ir.ShaderStage
	visibility gputypes.ShaderStages
}

type pipelineLayout struct {
	native *wgpu.PipelineLayout
	groups []*wgpu.BindGroupLayout
}

func (p *pipelineLayout) get(group int) gpu.BindGroupLayout {
	if group < 0 || group >= len(p.groups) {
		return nil
	}
	return p.groups[group]
}

func (p *pipelineLayout) release() {
	if p.native != nil {
		p.native.Release()
		p.native = nil
	}
	for _, group := range p.groups {
		group.Release()
	}
	p.groups = nil
}

// GoGPU's D3D12 compiler needs a concrete pipeline layout to translate
// WGSL bindings to HLSL registers. Include every declared resource because
// the HLSL writer emits binding declarations even for unused globals.
func (d *Device) createLayout(label string, stages ...shaderStage) (_ pipelineLayout, err error) {
	groups := make(map[uint32]map[uint32]gputypes.BindGroupLayoutEntry)
	var numGroups uint32
	for _, stage := range stages {
		entryIndex := slices.IndexFunc(stage.shader.module.EntryPoints, func(entry ir.EntryPoint) bool {
			return entry.Name == stage.entry && entry.Stage == stage.stage
		})
		if entryIndex < 0 {
			return pipelineLayout{}, fmt.Errorf("shader entry %q: %w", stage.entry, gpu.ErrInvalidDesc)
		}
		for _, global := range stage.shader.module.GlobalVariables {
			if global.Binding == nil {
				continue
			}
			entry, err := describeBinding(stage.shader.module, global)
			if err != nil {
				return pipelineLayout{}, err
			}
			groupIndex := global.Binding.Group
			if groupIndex >= 4 {
				return pipelineLayout{}, fmt.Errorf("bind group %d: %w", groupIndex, gpu.ErrUnsupported)
			}
			numGroups = max(numGroups, groupIndex+1)
			group := groups[groupIndex]
			if group == nil {
				group = make(map[uint32]gputypes.BindGroupLayoutEntry)
				groups[groupIndex] = group
			}
			if other, ok := group[entry.Binding]; ok {
				entry.Visibility = other.Visibility
				if !reflect.DeepEqual(entry, other) {
					return pipelineLayout{}, fmt.Errorf("inconsistent binding %d in group %d: %w", entry.Binding, groupIndex, gpu.ErrInvalidDesc)
				}
			}
			entry.Visibility |= stage.visibility
			group[entry.Binding] = entry
		}
	}
	layout := pipelineLayout{groups: make([]*wgpu.BindGroupLayout, 0, numGroups)}
	defer func() {
		if err != nil {
			layout.release()
		}
	}()
	for groupIndex := range numGroups {
		group := groups[groupIndex]
		entries := make([]gputypes.BindGroupLayoutEntry, 0, len(group))
		for _, key := range slices.Sorted(maps.Keys(group)) {
			entries = append(entries, group[key])
		}
		groupLayout, err := d.device.CreateBindGroupLayout(&wgpu.BindGroupLayoutDescriptor{
			Label: fmt.Sprintf("%s bind group %d", label, groupIndex), Entries: entries,
		})
		if err != nil {
			return pipelineLayout{}, err
		}
		layout.groups = append(layout.groups, groupLayout)
	}
	layout.native, err = d.device.CreatePipelineLayout(&wgpu.PipelineLayoutDescriptor{
		Label: label, BindGroupLayouts: layout.groups,
	})
	if err != nil {
		return pipelineLayout{}, err
	}
	return layout, nil
}

func describeBinding(module *ir.Module, global ir.GlobalVariable) (gputypes.BindGroupLayoutEntry, error) {
	entry := gputypes.BindGroupLayoutEntry{Binding: global.Binding.Binding}
	switch global.Space {
	case ir.SpaceUniform:
		entry.Buffer = &gputypes.BufferBindingLayout{Type: gputypes.BufferBindingTypeUniform}
	case ir.SpaceStorage:
		kind := gputypes.BufferBindingTypeReadOnlyStorage
		if global.Access.Contains(ir.StorageAccessStore) {
			kind = gputypes.BufferBindingTypeStorage
		}
		entry.Buffer = &gputypes.BufferBindingLayout{Type: kind}
	case ir.SpaceHandle:
		switch handle := module.Types[global.Type].Inner.(type) {
		case ir.SamplerType:
			kind := gputypes.SamplerBindingTypeFiltering
			if handle.Comparison {
				kind = gputypes.SamplerBindingTypeComparison
			}
			entry.Sampler = &gputypes.SamplerBindingLayout{Type: kind}
		case ir.ImageType:
			if handle.Class == ir.ImageClassStorage || handle.Class == ir.ImageClassExternal {
				return entry, fmt.Errorf("texture binding %q class %d: %w", global.Name, handle.Class, gpu.ErrUnsupported)
			}
			kind := gputypes.TextureSampleTypeFloat
			switch {
			case handle.Class == ir.ImageClassDepth:
				kind = gputypes.TextureSampleTypeDepth
			case handle.SampledKind == ir.ScalarSint:
				kind = gputypes.TextureSampleTypeSint
			case handle.SampledKind == ir.ScalarUint:
				kind = gputypes.TextureSampleTypeUint
			}
			entry.Texture = &gputypes.TextureBindingLayout{
				SampleType: kind, ViewDimension: imageDimension(handle), Multisampled: handle.Multisampled,
			}
		}
	}
	if entry.Buffer == nil && entry.Sampler == nil && entry.Texture == nil {
		return entry, fmt.Errorf("shader binding %q: %w", global.Name, gpu.ErrUnsupported)
	}
	return entry, nil
}

func imageDimension(handle ir.ImageType) gputypes.TextureViewDimension {
	switch handle.Dim {
	case ir.Dim1D:
		return gputypes.TextureViewDimension1D
	case ir.Dim3D:
		return gputypes.TextureViewDimension3D
	case ir.DimCube:
		if handle.Arrayed {
			return gputypes.TextureViewDimensionCubeArray
		}
		return gputypes.TextureViewDimensionCube
	default:
		if handle.Arrayed {
			return gputypes.TextureViewDimension2DArray
		}
		return gputypes.TextureViewDimension2D
	}
}

type renderPipeline struct {
	native *wgpu.RenderPipeline
	layout pipelineLayout
}

func (r *renderPipeline) GetBindGroupLayout(group int) gpu.BindGroupLayout {
	return r.layout.get(group)
}

func (r *renderPipeline) Destroy() {
	if r.native != nil {
		r.native.Release()
		r.native = nil
	}
	r.layout.release()
}

func (d *Device) CreateRenderPipeline(desc gpu.RenderPipelineDesc) (gpu.RenderPipeline, error) {
	vertex, ok := desc.Vertex.Module.(*shader)
	if !ok || !desc.AutoLayout {
		return nil, fmt.Errorf("pipeline %q vertex module or layout: %w", desc.Label, gpu.ErrInvalidDesc)
	}
	stages := []shaderStage{{vertex, desc.Vertex.EntryPoint, ir.StageVertex, gputypes.ShaderStageVertex}}
	native := wgpu.RenderPipelineDescriptor{
		Label:  desc.Label,
		Vertex: wgpu.VertexState{Module: vertex.native, EntryPoint: desc.Vertex.EntryPoint, Buffers: vertexBuffers(desc.Vertex.Buffers)},
		Primitive: gputypes.PrimitiveState{Topology: topologies[desc.Primitive.Topology],
			CullMode: cullModes[desc.Primitive.CullMode], FrontFace: frontFaces[desc.Primitive.FrontFace]},
	}
	if desc.Primitive.Topology == gpu.TopologyTriangleStrip || desc.Primitive.Topology == gpu.TopologyLineStrip {
		stripIndex := gputypes.IndexFormatUint32
		native.Primitive.StripIndexFormat = &stripIndex
	}
	if frag, ok := desc.Fragment.Module.(*shader); ok {
		stages = append(stages, shaderStage{frag, desc.Fragment.EntryPoint, ir.StageFragment, gputypes.ShaderStageFragment})
		native.Fragment = &wgpu.FragmentState{Module: frag.native,
			EntryPoint: desc.Fragment.EntryPoint, Targets: colorTargets(desc.Fragment.Targets)}
	}
	if desc.DepthStencil != nil {
		depth := desc.DepthStencil
		native.DepthStencil = &wgpu.DepthStencilState{Format: textureFormat(depth.Format),
			DepthWriteEnabled: depth.DepthWriteEnabled, DepthCompare: compareFunctions[depth.DepthCompare]}
	}
	layout, err := d.createLayout(desc.Label, stages...)
	if err != nil {
		return nil, fmt.Errorf("pipeline %q layout: %w", desc.Label, err)
	}
	native.Layout = layout.native
	pipeline, err := d.device.CreateRenderPipeline(&native)
	if err != nil {
		layout.release()
		return nil, fmt.Errorf("pipeline %q: %w", desc.Label, err)
	}
	return &renderPipeline{native: pipeline, layout: layout}, nil
}

type computePipeline struct {
	native *wgpu.ComputePipeline
	layout pipelineLayout
}

func (r *computePipeline) GetBindGroupLayout(group int) gpu.BindGroupLayout {
	return r.layout.get(group)
}

func (r *computePipeline) Destroy() {
	if r.native != nil {
		r.native.Release()
		r.native = nil
	}
	r.layout.release()
}

func (d *Device) CreateComputePipeline(desc gpu.ComputePipelineDesc) (gpu.ComputePipeline, error) {
	module, ok := desc.Module.(*shader)
	if !ok || !desc.AutoLayout {
		return nil, fmt.Errorf("pipeline %q compute module or layout: %w", desc.Label, gpu.ErrInvalidDesc)
	}
	layout, err := d.createLayout(desc.Label, shaderStage{
		module, desc.EntryPoint, ir.StageCompute, gputypes.ShaderStageCompute,
	})
	if err != nil {
		return nil, fmt.Errorf("pipeline %q layout: %w", desc.Label, err)
	}
	pipeline, err := d.device.CreateComputePipeline(&wgpu.ComputePipelineDescriptor{
		Layout: layout.native, Label: desc.Label, EntryPoint: desc.EntryPoint, Module: module.native,
	})
	if err != nil {
		layout.release()
		return nil, fmt.Errorf("pipeline %q: %w", desc.Label, err)
	}
	return &computePipeline{native: pipeline, layout: layout}, nil
}

type bindGroup struct{ native *wgpu.BindGroup }

func (g *bindGroup) Destroy() {
	if g.native != nil {
		g.native.Release()
		g.native = nil
	}
}

func (d *Device) CreateBindGroup(desc gpu.BindGroupDesc) (gpu.BindGroup, error) {
	layout, ok := desc.Layout.(*wgpu.BindGroupLayout)
	if !ok || layout == nil {
		return nil, fmt.Errorf("bind group %q layout: %w", desc.Label, gpu.ErrInvalidDesc)
	}
	entries := make([]wgpu.BindGroupEntry, len(desc.Entries))
	for i, src := range desc.Entries {
		dst := &entries[i]
		dst.Binding = uint32(src.Binding)
		if b, ok := src.Buffer.(*buffer); ok {
			dst.Buffer, dst.Size, dst.Offset = b.native, uint64(src.Size), uint64(src.Offset)
		}
		if s, ok := src.Sampler.(*sampler); ok {
			dst.Sampler = s.native
		}
		dst.TextureView, _ = src.TextureView.(*wgpu.TextureView)
	}
	native, err := d.device.CreateBindGroup(&wgpu.BindGroupDescriptor{
		Label: desc.Label, Layout: layout, Entries: entries,
	})
	if err != nil {
		return nil, fmt.Errorf("bind group %q: %w", desc.Label, err)
	}
	return &bindGroup{native: native}, nil
}
