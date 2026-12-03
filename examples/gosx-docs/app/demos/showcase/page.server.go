package showcase

import (
	"strconv"
	"strings"

	docsapp "m31labs.dev/gosx/examples/gosx-docs/app"
	"m31labs.dev/gosx/route"
)

// ConfiguratorControlPropsData supplies initial scalar state for the AOT-eligible
// preset selector island.
type ConfiguratorControlPropsData struct {
	InitialPreset int32
}

func init() {
	docsapp.RegisterStaticDocsPage(
		"GoSX v0.62+ Showcase",
		"Four live GoSX v0.62+ proof showcases: 16 km Procedural Archipelago, Sub-5 KiB AOT Configurator, 16-Player Rollback Arena, and Motion Studio.",
		route.FileModuleOptions{
			Load: func(ctx *route.RouteContext, page route.FilePage) (any, error) {
				mode := "archipelago"
				variant := "obsidian"
				pathTracer := false
				ticks := 128
				traceHeader := ""
				if ctx != nil {
					if qMode := ctx.Query("mode"); qMode != "" {
						mode = qMode
					}
					if qVar := ctx.Query("variant"); qVar != "" {
						variant = qVar
					}
					pathTracer = ctx.Query("pt") == "1" || strings.EqualFold(ctx.Query("pt"), "true")
					if rawTicks := ctx.Query("ticks"); rawTicks != "" {
						if parsed, err := strconv.Atoi(rawTicks); err == nil && parsed > 0 {
							ticks = parsed
						}
					}
					if ctx.Request != nil {
						traceHeader = ctx.Request.Header.Get("traceparent")
					}
				}

				hub := BuildHubData(mode, variant, pathTracer, ticks, traceHeader)
				out := map[string]any{
					"mode":           hub.Mode,
					"tabs":           hub.Tabs,
					"isArchipelago":  hub.Archipelago != nil,
					"isConfigurator": hub.Configurator != nil,
					"isArena":        hub.Arena != nil,
					"isStudio":       hub.Studio != nil,
					"controlProps":   ConfiguratorControlPropsData{InitialPreset: presetIndexForVariant(variant)},
				}
				switch {
				case hub.Archipelago != nil:
					out["scene"] = hub.Archipelago.Scene
					out["lazyFeatureProps"] = hub.Archipelago.LazyFeatureProps
					out["sceneClass"] = "showcase-archipelago"
					out["archipelago"] = hub.Archipelago
				case hub.Configurator != nil:
					out["scene"] = hub.Configurator.Scene
					out["lazyFeatureProps"] = hub.Configurator.LazyFeatureProps
					out["sceneClass"] = "showcase-configurator"
					out["configurator"] = hub.Configurator
				case hub.Arena != nil:
					out["scene"] = hub.Arena.Scene
					out["lazyFeatureProps"] = hub.Arena.LazyFeatureProps
					out["sceneClass"] = "showcase-arena"
					out["arena"] = hub.Arena
				case hub.Studio != nil:
					out["scene"] = hub.Studio.Scene
					out["lazyFeatureProps"] = hub.Studio.LazyFeatureProps
					out["sceneClass"] = "showcase-studio"
					out["studio"] = hub.Studio
				}
				return out, nil
			},
		},
	)
}

func presetIndexForVariant(variant string) int32 {
	switch strings.ToLower(strings.TrimSpace(variant)) {
	case "titanium":
		return 1
	case "copper":
		return 2
	default:
		return 0
	}
}
