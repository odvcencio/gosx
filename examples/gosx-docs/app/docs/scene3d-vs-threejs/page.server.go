package docs

import (
	docsapp "m31labs.dev/gosx/examples/gosx-docs/app"
	"m31labs.dev/gosx/route"
)

const scene3dVsThreeDescription = "Choosing between GoSX Scene3D and three.js by authoring model and ecosystem fit, with links to real demos and guides."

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
						{"href": "#overlap", "label": "Two starting points"},
						{"href": "#coverage-table", "label": "Coverage by Area"},
						{"href": "#bytes", "label": "The Byte Comparison"},
						{"href": "#gosx-leads", "label": "Integrated in GoSX"},
						{"href": "#threejs-leads", "label": "Where three.js fits naturally"},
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
