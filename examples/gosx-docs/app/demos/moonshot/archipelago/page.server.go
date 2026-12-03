package archipelago

import (
	docsapp "m31labs.dev/gosx/examples/gosx-docs/app"
	"m31labs.dev/gosx/examples/gosx-docs/app/demos/moonshot"
	"m31labs.dev/gosx/route"
)

func init() {
	docsapp.RegisterStaticDocsPage(
		"Procedural Archipelago — Moonshot Showcase",
		"16 km 64-bit floating-origin rebasing, world streaming, <2 KB Elio procedural synth, VSM, GI, and Worklet HRTF binaural audio.",
		route.FileModuleOptions{
			Load: func(ctx *route.RouteContext, page route.FilePage) (any, error) {
				proof := moonshot.BuildArchipelagoProof()
				return map[string]any{
					"tabs":          moonshot.TabsForMode("archipelago"),
					"proof":         proof,
					"scene":         proof.Scene,
					"moonshotProps": proof.MoonshotProps,
				}, nil
			},
		},
	)
}
