package archipelago

import (
	docsapp "m31labs.dev/gosx/examples/gosx-docs/app"
	"m31labs.dev/gosx/examples/gosx-docs/app/demos/showcase"
	"m31labs.dev/gosx/route"
)

func init() {
	docsapp.RegisterStaticDocsPage(
		"Procedural Archipelago — Lazy Showcase",
		"16 km 64-bit floating-origin rebasing, world streaming, <2 KB Elio procedural synth, VSM, GI, and Worklet HRTF binaural audio.",
		route.FileModuleOptions{
			Load: func(ctx *route.RouteContext, page route.FilePage) (any, error) {
				proof := showcase.BuildArchipelagoProof()
				return map[string]any{
					"tabs":             showcase.TabsForMode("archipelago"),
					"proof":            proof,
					"scene":            proof.Scene,
					"lazyFeatureProps": proof.LazyFeatureProps,
				}, nil
			},
		},
	)
}
