package configurator

import (
	"strings"

	docsapp "m31labs.dev/gosx/examples/gosx-docs/app"
	"m31labs.dev/gosx/examples/gosx-docs/app/demos/showcase"
	"m31labs.dev/gosx/route"
)

// SlotControlPropsData configures the AOT-eligible scalar material slot island.
type SlotControlPropsData struct {
	InitialSlot int32
}

func init() {
	docsapp.RegisterStaticDocsPage(
		"Sub-5 KiB AOT Configurator — Lazy Showcase",
		"Scalar AOT WASM island (<5 KiB Brotli), interactive HTMLSurface v2 raycast routing, @scene3d v2 CSS uniforms, and opt-in Path Tracer gating.",
		route.FileModuleOptions{
			Load: func(ctx *route.RouteContext, page route.FilePage) (any, error) {
				variant := "obsidian"
				pathTracer := false
				if ctx != nil {
					if qVar := ctx.Query("variant"); qVar != "" {
						variant = qVar
					}
					pathTracer = ctx.Query("pt") == "1" || strings.EqualFold(ctx.Query("pt"), "true")
				}
				proof := showcase.BuildConfiguratorProof(variant, pathTracer)
				slot := int32(0)
				if proof.Variant == "titanium" {
					slot = 1
				} else if proof.Variant == "copper" {
					slot = 2
				}
				return map[string]any{
					"tabs":             showcase.TabsForMode("configurator"),
					"proof":            proof,
					"scene":            proof.Scene,
					"lazyFeatureProps": proof.LazyFeatureProps,
					"slotProps":        SlotControlPropsData{InitialSlot: slot},
				}, nil
			},
		},
	)
}
