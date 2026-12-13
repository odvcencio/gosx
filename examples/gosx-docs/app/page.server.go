package docs

import (
	"strings"

	"m31labs.dev/gosx/route"
)

func init() {
	RegisterStaticDocsPage(
		"Build the web in Go",
		"Build server-rendered Go apps with typed components, interactive islands, realtime collaboration and Scene3D graphics.",
		route.FileModuleOptions{
			Load: func(ctx *route.RouteContext, page route.FilePage) (any, error) {
				ctx.Runtime().EnableBootstrap()
				var commands []string
				for _, step := range []string{"install", "init", "run"} {
					commands = append(commands, strings.TrimSpace(DocSample("getting-started/quickstart-"+step+".bash.sample")))
				}
				return map[string]any{
					"heroScene": HeroScene(),
					"commands":  strings.Join(commands, "\n"),
					"scenes": []map[string]string{
						{
							"title": "Smoke around a cylinder", "href": "/demos/eulerian", "poster": "/demos/posters/eulerian.webp",
							"description": "Paint smoke into the flow and watch the wake split around a cylinder.",
							"lesson":      "Follow the fluid solver", "guide": "/docs/guides/smoke",
						},
						{
							"title": "Cloth and soft bodies", "href": "/demos/deformable", "poster": "/demos/posters/deformable.webp",
							"description": "Watch cloth fold over a moving sphere and a brass arm. Requires WebGPU.",
							"lesson":      "Explore the cloth simulation", "guide": "/docs/guides/deformables",
						},
						{
							"title": "Solar system", "href": "/demos/orrery", "poster": "/demos/posters/orrery.webp",
							"description": "Pause three planets mid-orbit and turn the camera to inspect the clockwork.",
							"lesson":      "Build a Scene3D world", "guide": "/docs/scene3d",
						},
					},
					"projects": []map[string]string{
						{
							"title": "Compose a page", "guide": "/docs/components",
							"description": "Pass typed Go values to a component and inspect the HTML it renders.",
							"example":     "Typed components", "href": "/docs/typed-live",
						},
						{
							"title": "Add interactivity", "guide": "/docs/islands",
							"description": "Make one part of a server-rendered page respond to a click with an island.",
							"example":     "Compiler playground", "href": "/demos/playground",
						},
						{
							"title": "Edit together", "guide": "/docs/hubs",
							"description": "Open the editor in two tabs and watch edits travel through a hub.",
							"example":     "Live editor", "href": "/demos/collab",
						},
					},
				}, nil
			},
		},
	)
}
