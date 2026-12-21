package vulkan

import (
	"encoding/binary"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"unicode/utf8"

	"m31labs.dev/gosx/render/gpu"
)

const spirvMagic uint32 = 0x07230203

type shaderSourceKind uint8

const (
	shaderWGSL shaderSourceKind = iota
	shaderSPIRV
)

type shaderModule struct {
	resourceState
	device *Device
	id     uint64
	source string
	kind   shaderSourceKind
}

func (s *shaderModule) Destroy()          { s.destroy() }
func (s *shaderModule) isDestroyed() bool { return s.resourceState.isDestroyed() }

var bindingAttribute = regexp.MustCompile(`@group\s*\(\s*([0-9]+)\s*\)\s*@binding\s*\(\s*([0-9]+)\s*\)`)
var functionDeclaration = regexp.MustCompile(`\bfn\s+([A-Za-z_][A-Za-z0-9_]*)\b`)

func newShaderModule(device *Device, desc gpu.ShaderDesc) (*shaderModule, error) {
	if strings.TrimSpace(desc.SourceWGSL) == "" {
		return nil, invalid("shader source is empty")
	}
	data := []byte(desc.SourceWGSL)
	module := &shaderModule{device: device, id: device.resourceID(), source: desc.SourceWGSL}
	if len(data) >= 4 && binary.LittleEndian.Uint32(data[:4]) == spirvMagic {
		if len(data)%4 != 0 {
			return nil, invalid("SPIR-V byte length must be a multiple of four")
		}
		module.kind = shaderSPIRV
		return module, nil
	}
	if !utf8.ValidString(desc.SourceWGSL) {
		return nil, invalid("shader source is neither WGSL nor valid SPIR-V")
	}
	if err := validateBindingCollisions(desc.SourceWGSL); err != nil {
		return nil, err
	}
	module.kind = shaderWGSL
	return module, nil
}

func validateBindingCollisions(source string) error {
	seen := make(map[[2]int]struct{})
	for _, match := range bindingAttribute.FindAllStringSubmatch(source, -1) {
		group, errGroup := strconv.Atoi(match[1])
		binding, errBinding := strconv.Atoi(match[2])
		if errGroup != nil || errBinding != nil {
			return invalid("WGSL binding index is out of range")
		}
		key := [2]int{group, binding}
		if _, exists := seen[key]; exists {
			return invalid(fmt.Sprintf("WGSL descriptor binding collision at group %d binding %d", group, binding))
		}
		seen[key] = struct{}{}
	}
	return nil
}

func (s *shaderModule) hasEntryPoint(stage, entry string) bool {
	if s == nil || s.isDestroyed() || strings.TrimSpace(entry) == "" {
		return false
	}
	if s.kind == shaderSPIRV {
		return true
	}
	for _, match := range functionDeclaration.FindAllStringSubmatchIndex(s.source, -1) {
		if s.source[match[2]:match[3]] != entry {
			continue
		}
		prefix := s.source[:match[0]]
		prefixStart := strings.LastIndex(prefix, "}") + 1
		if strings.Contains(prefix[prefixStart:], "@"+stage) {
			return true
		}
	}
	return false
}

type pipelineResource struct {
	resourceState
	device   *Device
	id       uint64
	layoutMu sync.Mutex
	layouts  map[int]*bindGroupLayout
}

func (p *pipelineResource) isDestroyed() bool { return p.resourceState.isDestroyed() }
func (p *pipelineResource) destroy()          { p.resourceState.destroy() }
func (p *pipelineResource) getLayout(group int, auto bool) gpu.BindGroupLayout {
	if group < 0 || !auto || p.isDestroyed() || !p.device.alive() {
		return nil
	}
	p.layoutMu.Lock()
	defer p.layoutMu.Unlock()
	if p.layouts == nil {
		p.layouts = make(map[int]*bindGroupLayout)
	}
	layout := p.layouts[group]
	if layout == nil || layout.isDestroyed() {
		layout = &bindGroupLayout{device: p.device, pipelineID: p.id, group: group}
		p.layouts[group] = layout
	}
	return layout
}

type bindGroupLayout struct {
	resourceState
	device     *Device
	pipelineID uint64
	group      int
}

func (l *bindGroupLayout) Destroy()          { l.destroy() }
func (l *bindGroupLayout) isDestroyed() bool { return l.resourceState.isDestroyed() }

type renderPipeline struct {
	pipelineResource
	desc gpu.RenderPipelineDesc
}

func (p *renderPipeline) Destroy() { p.pipelineResource.destroy() }
func (p *renderPipeline) GetBindGroupLayout(group int) gpu.BindGroupLayout {
	return p.getLayout(group, p.desc.AutoLayout)
}

type computePipeline struct {
	pipelineResource
	desc gpu.ComputePipelineDesc
}

func (p *computePipeline) Destroy() { p.pipelineResource.destroy() }
func (p *computePipeline) GetBindGroupLayout(group int) gpu.BindGroupLayout {
	return p.getLayout(group, p.desc.AutoLayout)
}

func createRenderPipeline(device *Device, desc gpu.RenderPipelineDesc) (gpu.RenderPipeline, error) {
	vertex, ok := desc.Vertex.Module.(*shaderModule)
	if !ok || vertex == nil || vertex.device != device || vertex.isDestroyed() {
		return nil, invalid("render pipeline has no live vertex shader from this device")
	}
	if strings.TrimSpace(desc.Vertex.EntryPoint) == "" || !vertex.hasEntryPoint("vertex", desc.Vertex.EntryPoint) {
		return nil, invalid("render pipeline vertex entry point is missing or not declared")
	}
	if desc.Fragment.Module != nil {
		fragment, ok := desc.Fragment.Module.(*shaderModule)
		if !ok || fragment == nil || fragment.device != device || fragment.isDestroyed() || strings.TrimSpace(desc.Fragment.EntryPoint) == "" || !fragment.hasEntryPoint("fragment", desc.Fragment.EntryPoint) {
			return nil, invalid("render pipeline fragment entry point is missing or not declared")
		}
	} else if desc.Fragment.EntryPoint != "" || len(desc.Fragment.Targets) != 0 {
		return nil, invalid("fragment entry point and targets require a fragment module")
	}
	for _, target := range desc.Fragment.Targets {
		if !validTextureFormat(target.Format) || target.Format.HasDepth() {
			return nil, invalid("render pipeline color target has an invalid or depth format")
		}
	}
	if desc.Primitive.Topology < gpu.TopologyTriangleList || desc.Primitive.Topology > gpu.TopologyPointList ||
		desc.Primitive.CullMode < gpu.CullNone || desc.Primitive.CullMode > gpu.CullBack ||
		desc.Primitive.FrontFace < gpu.FrontFaceCCW || desc.Primitive.FrontFace > gpu.FrontFaceCW {
		return nil, invalid("invalid primitive state")
	}
	if desc.DepthStencil != nil && (!desc.DepthStencil.Format.HasDepth() || !validTextureFormat(desc.DepthStencil.Format) || desc.DepthStencil.DepthCompare < gpu.CompareAlways || desc.DepthStencil.DepthCompare > gpu.CompareNotEqual) {
		return nil, invalid("invalid depth stencil state")
	}
	for _, layout := range desc.Vertex.Buffers {
		if layout.ArrayStride <= 0 || (layout.StepMode != gpu.StepVertex && layout.StepMode != gpu.StepInstance) || len(layout.Attributes) == 0 {
			return nil, invalid("invalid vertex buffer layout")
		}
		for _, attribute := range layout.Attributes {
			stride := attribute.Format.Stride()
			if attribute.ShaderLocation < 0 || attribute.Offset < 0 || stride == 0 || attribute.Offset > layout.ArrayStride-stride {
				return nil, invalid("invalid vertex attribute")
			}
		}
	}
	pipeline := &renderPipeline{pipelineResource: pipelineResource{device: device, id: device.resourceID()}, desc: desc}
	return pipeline, nil
}

func createComputePipeline(device *Device, desc gpu.ComputePipelineDesc) (gpu.ComputePipeline, error) {
	module, ok := desc.Module.(*shaderModule)
	if !ok || module == nil || module.device != device || module.isDestroyed() || strings.TrimSpace(desc.EntryPoint) == "" || !module.hasEntryPoint("compute", desc.EntryPoint) {
		return nil, invalid("compute pipeline entry point is missing or not declared")
	}
	pipeline := &computePipeline{pipelineResource: pipelineResource{device: device, id: device.resourceID()}, desc: desc}
	return pipeline, nil
}
