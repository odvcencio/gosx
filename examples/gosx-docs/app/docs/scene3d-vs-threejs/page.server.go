package docs

import (
	docsapp "m31labs.dev/gosx/examples/gosx-docs/app"
	"m31labs.dev/gosx/route"
)

const scene3dVsThreeDescription = "GoSX v0.61.0 Scene3D vs three.js: declarative WebGPU RenderGraph DAG, froxel volumetrics, extended PBR, Elio ComputeGraph, Selena Surface v2, and honest ecosystem gaps."

func init() {
	docsapp.RegisterStaticDocsPage(
		"Scene3D vs three.js",
		scene3dVsThreeDescription,
		route.FileModuleOptions{
			Load: func(ctx *route.RouteContext, page route.FilePage) (any, error) {
				return map[string]any{
					"mode":        "",
					"title":       "Scene3D vs three.js",
					"description": scene3dVsThreeDescription,
					"tags": []string{
						"3d", "three.js", "comparison", "webgpu", "render-graph", "pbr", "selena", "elio",
					},
					"toc": []map[string]string{
						{"href": "#summary", "label": "Summary"},
						{"href": "#overlap", "label": "Architectural Split"},
						{"href": "#coverage-table", "label": "Coverage by Area"},
						{"href": "#bytes", "label": "The Byte Comparison"},
						{"href": "#gosx-leads", "label": "Where GoSX v0.61.0 Leads"},
						{"href": "#threejs-leads", "label": "Where three.js Still Leads"},
						{"href": "#choosing", "label": "Choosing Between Them"},
					},
					"prev": map[string]string{
						"href":  "/docs/scene3d",
						"label": "3D Engine",
					},
				}, nil
			},
		},
	)
}
