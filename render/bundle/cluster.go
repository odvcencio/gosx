package bundle

import (
	"encoding/binary"
	"fmt"
	"math"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// Clustered lighting cuts the view into cells and lists the lights that reach each
// one, so a pixel shades only those. The kernel, the layout and the limits are those
// of the browser. It never changes the picture: a light that a list leaves out adds
// nothing in that cell.
const (
	clusterSlices      = 24
	clusterMinLights   = 16
	clusterMaxLights   = 256
	clusterHeaderWords = 8
	clusterAllWords    = clusterMaxLights / 2 // the list of every light, for a full cell
	clusterLightSize   = 64
	clusterParamsSize  = 160
	clusterFrameSize   = 144
)

type clusterLights struct {
	kernels [2]gpu.ComputePipeline // prepareLights and buildGrid
	groups  [2]gpu.BindGroup

	params, frame, prepared gpu.Buffer
	lists                   gpu.Buffer
	listsSize               int
	lights                  gpu.Buffer // what the first group reads

	built clusterKey // what the lists hold, or zero
	next  clusterKey // what they hold once this frame is submitted

	scratch [clusterParamsSize]byte
}

// clusterKey is everything that the lists follow, apart from the lights themselves.
type clusterKey struct {
	view, projection mat4
	grid             clusterGrid
	lights           int
}

type clusterGrid struct {
	width, height, tile, columns, rows int
	stride                             int // words of one list
	orthographic                       bool
	near, far, scale                   float32
}

func (g clusterGrid) cells() int { return g.columns * g.rows * clusterSlices }

func (g clusterGrid) words() int {
	return clusterHeaderWords + clusterAllWords + g.cells()*(1+g.stride)
}

// depth is where a slice starts.
func (g clusterGrid) depth(slice int) float32 {
	switch {
	case slice == 0:
		return g.near
	case slice == clusterSlices:
		return g.far
	case g.orthographic:
		return g.near + float32(float32(slice)/g.scale)
	}
	return float32(float64(g.near) * det.Pow(2, float64(slice)/float64(g.scale)))
}

func clusterLayout(cam engine.RenderCamera, width, height, lights int) (clusterGrid, bool) {
	_, near, far := cameraProjection(cam, width, height)
	if lights < clusterMinLights || lights > clusterMaxLights || !(near > 0 && far > near) || cam.Mode == orthoCamera2DModeString {
		return clusterGrid{}, false
	}
	tile := max(32, (max(width, height)+15)/16)
	g := clusterGrid{width: width, height: height, tile: tile, columns: (width + tile - 1) / tile, rows: (height + tile - 1) / tile,
		stride: 32, orthographic: cam.Mode == "orthographic", near: near, far: far}
	if lights > 128 {
		g.stride = 64
	}
	if g.orthographic {
		g.scale = clusterSlices / (far - near)
	} else {
		g.scale = float32(clusterSlices / det.Log2(float64(far)/float64(near)))
	}
	return g, g.scale > 0 && !math.IsInf(float64(g.scale), 0)
}

// clusterView is the scene uniform's row that turns a position into its depth in the
// view. It is zero in a frame that shades every light.
func clusterView(view mat4) [4]float32 {
	return [4]float32{-view[2], -view[6], -view[10], -view[14]}
}

// prepareClusters makes the buffers and says whether this frame uses the lists.
func (r *Renderer) prepareClusters(b *engine.RenderBundle, width, height, lights int, lightsChanged bool) (bool, error) {
	c := &r.clusters
	c.next = clusterKey{}
	if lightsChanged {
		c.built = clusterKey{}
	}
	if !worldOf(b.Environment.World).ClusteredLighting {
		return false, nil
	}
	grid, ok := clusterLayout(b.Camera, width, height, lights)
	if !ok {
		return false, nil
	}
	if err := r.ensureClusterBuffers(grid.words() * 4); err != nil {
		return false, err
	}
	projection, _, _ := cameraProjection(b.Camera, width, height)
	c.next = clusterKey{view: cameraViewMatrix(b.Camera), projection: projection, grid: grid, lights: lights}
	return true, nil
}

// ensureClusterLists keeps a buffer for the lit shader to bind. Without clusters it
// holds one word that no shader reads.
func (r *Renderer) ensureClusterLists(size int) error {
	c := &r.clusters
	if size <= c.listsSize {
		return nil
	}
	lists, err := r.device.CreateBuffer(gpu.BufferDesc{Size: size, Usage: gpu.BufferUsageStorage | gpu.BufferUsageCopyDst, Label: "bundle.clusters.lists"})
	if err != nil {
		return fmt.Errorf("bundle: create the light lists: %w", err)
	}
	if c.lists != nil {
		c.lists.Destroy()
		r.envBindGroupKey = "" // the lit bind groups hold the old buffer
	}
	c.destroyGroups()
	c.lists, c.listsSize, c.built = lists, size, clusterKey{}
	return nil
}

func (r *Renderer) ensureClusterBuffers(size int) error {
	c := &r.clusters
	if err := r.ensureClusterLists(size); err != nil {
		return err
	}
	if c.kernels[1] == nil {
		shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: clusterGridWGSL, Label: "bundle.clusters"})
		if err != nil {
			return fmt.Errorf("bundle: light clusters: %w", err)
		}
		for i, entry := range [...]string{"prepareLights", "buildGrid"} {
			if c.kernels[i] != nil {
				continue
			}
			if c.kernels[i], err = r.device.CreateComputePipeline(gpu.ComputePipelineDesc{
				Module: shader, EntryPoint: entry, AutoLayout: true, Label: "bundle.clusters." + entry,
			}); err != nil {
				c.kernels[i] = nil
				return fmt.Errorf("bundle: light clusters: %w", err)
			}
		}
	}
	for _, buffer := range []struct {
		into  *gpu.Buffer
		size  int
		usage gpu.BufferUsage
		label string
	}{
		{&c.params, clusterParamsSize, gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, "bundle.clusters.params"},
		{&c.frame, clusterFrameSize, gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, "bundle.clusters.frame"},
		{&c.prepared, clusterMaxLights * clusterLightSize, gpu.BufferUsageStorage, "bundle.clusters.prepared"},
	} {
		if *buffer.into != nil {
			continue
		}
		made, err := r.device.CreateBuffer(gpu.BufferDesc{Size: buffer.size, Usage: buffer.usage, Label: buffer.label})
		if err != nil {
			return fmt.Errorf("bundle: light clusters: %w", err)
		}
		*buffer.into = made
	}
	if c.groups[1] != nil && c.lights == r.lightStorageBuf {
		return nil
	}
	c.destroyGroups()
	entries := []gpu.BindGroupEntry{
		{Binding: 0, Buffer: c.params, Size: clusterParamsSize},
		{Binding: 2, Buffer: c.prepared, Size: clusterMaxLights * clusterLightSize},
		{Binding: 3, Buffer: c.lists, Size: c.listsSize},
		{Binding: 4, Buffer: c.frame, Size: clusterFrameSize},
		{Binding: 1, Buffer: r.lightStorageBuf, Size: r.lightStorageCap * lightRecordSize}, // only prepareLights
	}
	for i := range c.groups {
		group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: c.kernels[i].GetBindGroupLayout(0), Entries: entries[:len(entries)-i], Label: "bundle.clusters.bindgroup"})
		if err != nil {
			return fmt.Errorf("bundle: light clusters: %w", err)
		}
		c.groups[i] = group
	}
	c.lights = r.lightStorageBuf
	return nil
}

// recordClusters builds the lists again when the camera, the size or a light changed.
func (r *Renderer) recordClusters(enc gpu.CommandEncoder) {
	c := &r.clusters
	if c.next.lights == 0 || c.next == c.built {
		return
	}
	r.writeClusterInputs()
	for i, groups := range [...]int{(c.next.lights + 63) / 64, (c.next.grid.cells() + 31) / 32} {
		pass := enc.BeginComputePass()
		pass.SetPipeline(c.kernels[i])
		pass.SetBindGroup(0, c.groups[i])
		pass.DispatchWorkgroups(groups, 1, 1)
		pass.End()
	}
	// The lists are only right once the frame is submitted.
	c.built = clusterKey{}
}

func (r *Renderer) writeClusterInputs() {
	c := &r.clusters
	g, p := c.next.grid, c.next.projection
	var orthographic uint32
	shift := [2]float32{p[8], p[9]}
	if g.orthographic {
		orthographic = 1
		shift = [2]float32{-p[12], -p[13]}
	}
	queue := r.device.Queue()

	params := c.scratch[:]
	putFloat32s(params[:16], []float32{p[0], p[5], shift[0], shift[1]})
	putUint32s(params[16:48], uint32(g.width), uint32(g.height), uint32(g.tile), uint32(g.columns),
		uint32(g.rows), orthographic, uint32(g.cells()), uint32(g.stride))
	for slice := range clusterSlices + 1 {
		putFloat32s(params[48+slice*4:52+slice*4], []float32{g.depth(slice)})
	}
	queue.WriteBuffer(c.params, 0, params)

	header := c.scratch[:clusterHeaderWords*4]
	putUint32s(header, uint32(g.columns), uint32(g.rows), uint32(g.tile), orthographic, clusterSlices,
		math.Float32bits(g.near), math.Float32bits(g.scale), uint32(g.stride))
	queue.WriteBuffer(c.lists, 0, header)

	frame := c.scratch[:clusterFrameSize]
	putFloat32s(frame[:64], c.next.view[:])
	putFloat32s(frame[64:128], p[:])
	putUint32s(frame[128:], 0, 0, 0, uint32(c.next.lights)) // the kernel does not read the camera
	queue.WriteBuffer(c.frame, 0, frame)
}

func putUint32s(out []byte, values ...uint32) {
	for i, value := range values {
		binary.LittleEndian.PutUint32(out[i*4:], value)
	}
}

// keepClusters remembers the lists of a submitted frame.
func (r *Renderer) keepClusters() {
	if r.clusters.next.lights != 0 {
		r.clusters.built = r.clusters.next
	}
}

func (c *clusterLights) destroyGroups() {
	for i, group := range c.groups {
		if group != nil {
			group.Destroy()
			c.groups[i] = nil
		}
	}
}

func (r *Renderer) destroyClusters() {
	c := &r.clusters
	c.destroyGroups()
	for _, buffer := range [...]gpu.Buffer{c.params, c.frame, c.prepared, c.lists} {
		if buffer != nil {
			buffer.Destroy()
		}
	}
	for _, kernel := range c.kernels {
		if kernel != nil {
			kernel.Destroy()
		}
	}
	*c = clusterLights{}
}
