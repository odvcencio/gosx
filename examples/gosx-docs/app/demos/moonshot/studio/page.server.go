package studio

import (
	docsapp "m31labs.dev/gosx/examples/gosx-docs/app"
	"m31labs.dev/gosx/examples/gosx-docs/app/demos/moonshot"
	"m31labs.dev/gosx/route"
)

func init() {
	docsapp.RegisterStaticDocsPage(
		"Lantern Two-Way Studio — Moonshot Showcase",
		"Two-way AST/CST literal source writeback via dev/studio, W3C traceparent propagation, Selena ABI v3 overrides, and cross-language LSP indexing.",
		route.FileModuleOptions{
			Load: func(ctx *route.RouteContext, page route.FilePage) (any, error) {
				traceHeader := ""
				if ctx != nil && ctx.Request != nil {
					traceHeader = ctx.Request.Header.Get("traceparent")
				}
				proof := moonshot.BuildStudioProof(traceHeader)
				return map[string]any{
					"tabs":          moonshot.TabsForMode("studio"),
					"proof":         proof,
					"scene":         proof.Scene,
					"moonshotProps": proof.MoonshotProps,
				}, nil
			},
		},
	)
}
