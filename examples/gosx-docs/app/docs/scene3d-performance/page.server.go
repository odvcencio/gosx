package docs

import (
	docsapp "m31labs.dev/gosx/examples/gosx-docs/app"
	"m31labs.dev/gosx/route"
)

const scene3dPerfDescription = "Scene preloads, GoSXMipChain streaming, WebGPU RenderGraph aliasing, WebGL2 VAO/UBO turbo, binary command rings, and perf/scene3d_bench guidance."

func init() {
	docsapp.RegisterStaticDocsPage("Scene3D performance", scene3dPerfDescription, route.FileModuleOptions{
		Load: func(ctx *route.RouteContext, page route.FilePage) (any, error) {
			return map[string]any{
				"mode":        "",
				"title":       "Scene3D performance",
				"description": scene3dPerfDescription,
				"tags":        []string{"scene3d", "performance", "preload", "webgpu", "webgl", "command-ring", "benchmark", "mobile"},
				"toc": []map[string]string{
					{"href": "#preloads", "label": "Scene-driven preloads & streaming"},
					{"href": "#rendergraph-aliasing", "label": "RenderGraph aliasing & GPU culling"},
					{"href": "#webgl-turbo", "label": "WebGL2 VAO/UBO turbo & shaders"},
					{"href": "#command-ring", "label": "CommandRing & worker offload"},
					{"href": "#resolution", "label": "Phone resolution & frame pacing"},
					{"href": "#benchmarking", "label": "Benchmarking & FrameStats"},
					{"href": "#measurement", "label": "Measure the first frame"},
				},
				"prev": map[string]string{"href": "/docs/scene3d", "label": "3D engine"},
			}, nil
		},
	})
}
