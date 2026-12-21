package scenehost

import (
	"errors"

	"m31labs.dev/gosx/render/gpu"
)

// FrameStats summarizes the deterministic command sequence encoded for a frame.
type FrameStats struct {
	DrawCalls     int
	Triangles     int
	UniformBytes  int
	Passes        int
	BackendFormat gpu.TextureFormat
}

// RenderFrame records Clear -> depth-tested opaque draws and, when enabled, an
// optional texture-copy post pass. A non-nil view receives the final output;
// otherwise the host's owned color target (or post target) is used.
func (h *Host) RenderFrame(view *gpu.TextureView) (FrameStats, error) {
	if h == nil {
		return FrameStats{}, errors.New("scenehost: nil host")
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.destroyed {
		return FrameStats{}, errors.New("scenehost: host is destroyed")
	}
	if h.pipeline == nil || h.colorView == nil || h.depthView == nil {
		return FrameStats{}, errors.New("scenehost: host render resources are unavailable")
	}

	stats := FrameStats{BackendFormat: h.config.Format}
	frameView := h.colorView
	finalView := h.colorView
	if h.config.EnablePostProcess {
		finalView = h.postView
		if view != nil && *view != nil {
			finalView = *view
		}
	} else if view != nil && *view != nil {
		frameView, finalView = *view, *view
	}

	for i := range h.meshes {
		mesh := &h.meshes[i]
		h.dev.Queue().WriteBuffer(mesh.uniform, 0, mesh.uniformBytes)
		stats.UniformBytes += len(mesh.uniformBytes)
	}

	encoder := h.dev.CreateCommandEncoder()
	if encoder == nil {
		return FrameStats{}, errors.New("scenehost: device returned a nil command encoder")
	}
	pass := encoder.BeginRenderPass(gpu.RenderPassDesc{
		ColorAttachments: []gpu.RenderPassColorAttachment{{
			View: frameView, LoadOp: gpu.LoadOpClear, StoreOp: gpu.StoreOpStore,
			ClearValue: h.config.ClearColor,
		}},
		DepthStencilAttachment: &gpu.RenderPassDepthStencilAttachment{
			View: h.depthView, DepthLoadOp: gpu.LoadOpClear, DepthStoreOp: gpu.StoreOpStore,
			DepthClearValue: 1,
		},
		Label: "scenehost-opaque",
	})
	if pass == nil {
		return FrameStats{}, errors.New("scenehost: device returned a nil render pass")
	}
	pass.SetPipeline(h.pipeline)
	for i := range h.meshes {
		mesh := &h.meshes[i]
		if mesh.vertexCount == 0 {
			continue
		}
		pass.SetBindGroup(0, mesh.bindGroup)
		pass.SetVertexBuffer(0, mesh.vertex)
		if mesh.indexCount > 0 {
			pass.SetIndexBuffer(mesh.index, gpu.IndexFormatUint32)
			pass.DrawIndexed(mesh.indexCount, 1, 0, 0, 0)
			stats.Triangles += mesh.indexCount / 3
		} else {
			pass.Draw(mesh.vertexCount, 1, 0, 0)
			stats.Triangles += mesh.vertexCount / 3
		}
		stats.DrawCalls++
	}
	pass.End()
	stats.Passes = 1

	if h.config.EnablePostProcess {
		post := encoder.BeginRenderPass(gpu.RenderPassDesc{
			ColorAttachments: []gpu.RenderPassColorAttachment{{
				View: finalView, LoadOp: gpu.LoadOpClear, StoreOp: gpu.StoreOpStore,
				ClearValue: h.config.ClearColor,
			}},
			Label: "scenehost-post-copy",
		})
		if post == nil {
			return FrameStats{}, errors.New("scenehost: device returned a nil post render pass")
		}
		post.SetPipeline(h.postPipe)
		post.SetBindGroup(0, h.postGroup)
		post.Draw(3, 1, 0, 0)
		post.End()
		stats.Passes++
	}

	h.dev.Queue().Submit(encoder.Finish())
	return stats, nil
}
