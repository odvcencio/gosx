package arena

import (
	"strconv"

	docsapp "m31labs.dev/gosx/examples/gosx-docs/app"
	"m31labs.dev/gosx/examples/gosx-docs/app/demos/moonshot"
	"m31labs.dev/gosx/route"
)

func init() {
	docsapp.RegisterStaticDocsPage(
		"16-Player Rollback Arena — Moonshot Showcase",
		"16-player deterministic simulation with 128-tick netplay binary replay verification and zero Moonshot chunk overhead.",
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
				proof := moonshot.BuildArenaProof(ticks)
				return map[string]any{
					"tabs":          moonshot.TabsForMode("arena"),
					"proof":         proof,
					"scene":         proof.Scene,
					"moonshotProps": proof.MoonshotProps,
				}, nil
			},
		},
	)
}
