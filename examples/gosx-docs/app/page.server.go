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
							"description": "Paint smoke into a rising plume and watch eddies form behind the obstacle.",
							"lesson":      "Follow the fluid solver", "guide": "/docs/guides/smoke",
						},
						{
							"title": "Cloth and soft bodies", "href": "/demos/deformable", "poster": "/demos/posters/deformable.webp",
							"description": "Compare materials and collisions with two Eos models. Requires WebGPU.",
							"lesson":      "Explore the cloth simulation", "guide": "/docs/guides/deformables",
						},
						{
							"title": "Solar system", "href": "/demos/orrery", "poster": "/demos/posters/orrery.webp",
							"description": "Orbit the planets, move in for a closer look and reset the camera.",
							"lesson":      "Build a Scene3D world", "guide": "/docs/scene3d",
						},
					},
					"projects": []map[string]string{
						{
							"title": "Compose a page", "guide": "/docs/components",
							"description": "Pass Go values into a component and render its HTML.",
							"example":     "Typed components", "href": "/docs/typed-live",
						},
						{
							"title": "Add interactivity", "guide": "/docs/islands",
							"description": "Update a small part of a page with an island.",
							"example":     "Compiler playground", "href": "/demos/playground",
						},
						{
							"title": "Edit together", "guide": "/docs/hubs",
							"description": "Keep a shared document in sync across tabs with a hub.",
							"example":     "Live editor", "href": "/demos/collab",
						},
					},
				}, nil
			},
		},
	)
}
