package arena

import (
	"strconv"

	docsapp "m31labs.dev/gosx/examples/gosx-docs/app"
	"m31labs.dev/gosx/examples/gosx-docs/app/demos/showcase"
	"m31labs.dev/gosx/route"
)

func init() {
	docsapp.RegisterStaticDocsPage(
		"16-Player Rollback Arena — Lazy Showcase",
		"16-player deterministic simulation with 128-tick netplay binary replay verification and zero Lazy chunk overhead.",
		route.FileModuleOptions{
			Load: func(ctx *route.RouteContext, page route.FilePage) (any, error) {
				ticks := 128
				if ctx != nil {
					if raw := ctx.Query("ticks"); raw != "" {
						if parsed, err := strconv.Atoi(raw); err == nil && parsed > 0 {
							ticks = parsed
						}
					}
				}
				proof := showcase.BuildArenaProof(ticks)
				return map[string]any{
					"tabs":             showcase.TabsForMode("arena"),
					"proof":            proof,
					"scene":            proof.Scene,
					"lazyFeatureProps": proof.LazyFeatureProps,
				}, nil
			},
		},
	)
}
