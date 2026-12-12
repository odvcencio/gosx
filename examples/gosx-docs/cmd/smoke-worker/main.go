//go:build js && wasm

// The smoke worker runs GoSX's cylinder wake locally when the viewer tunes it.
package main

import (
	"encoding/base64"
	"math"
	"syscall/js"
	"time"

	"m31labs.dev/gosx/examples/gosx-docs/app/demos/eulerian"
)

type control struct {
	settings eulerian.Settings
	reset    bool
}

func main() {
	worker := js.Global()
	updates := make(chan control, 1)
	// Keep only the newest pointer sample between solver ticks.
	type puff struct{ x, y, vx, vy float32 }
	puffs := make(chan puff, 1)
	receive := js.FuncOf(func(_ js.Value, args []js.Value) any {
		data := args[0].Get("data")
		if data.Type() != js.TypeObject || data.IsNull() {
			return nil
		}
		if data.Get("puff").Truthy() {
			select {
			case <-puffs:
			default:
			}
			puffs <- puff{setting(data.Get("x"), 0, 1, -1), setting(data.Get("y"), 0, 1, -1),
				setting(data.Get("vx"), -3, 3, 0), setting(data.Get("vy"), -3, 3, 1)}
			return nil
		}
		if data.Get("reset").Truthy() {
			select {
			case <-puffs:
			default:
			}
		}
		change := control{settings: eulerian.Settings{
			Lift:      setting(data.Get("lift"), .8, 1.25, 1),
			Crosswind: setting(data.Get("crosswind"), -.9, .9, 0),
			Curl:      setting(data.Get("curl"), 0, 8, 5.2),
		}, reset: data.Get("reset").Truthy()}
		select {
		case previous := <-updates:
			change.reset = change.reset || previous.reset
		default:
		}
		updates <- change
		return nil
	})
	defer receive.Release()
	worker.Set("onmessage", receive)
	worker.Call("postMessage", map[string]any{"ready": true})

	flow := eulerian.NewFlow()
	settings := eulerian.DefaultSettings()
	const period = time.Second / eulerian.TickRate
	timer := time.NewTimer(period)
	defer timer.Stop()
	publish := true
	for {
		select {
		case change := <-updates:
			settings = change.settings
			if change.reset {
				flow = eulerian.NewFlow()
				publish = true
			}
		case <-timer.C:
			start := time.Now()
			select {
			case p := <-puffs:
				flow.Puff(p.x, p.y, p.vx, p.vy)
			default:
			}
			stats, err := flow.Step(settings)
			if err != nil || !stats.Converged {
				worker.Call("postMessage", map[string]any{"error": true})
				return
			}
			if publish {
				worker.Call("postMessage", map[string]any{
					"density6": base64.StdEncoding.EncodeToString(flow.PackedDensity()),
				})
			}
			publish = !publish
			// A slow solve can keep a ticker perpetually ready, starving
			// the worker message loop. Always give the browser a turn.
			timer.Reset(max(time.Millisecond, period-time.Since(start)))
		}
	}
}

func setting(value js.Value, minValue, maxValue, fallback float32) float32 {
	if value.Type() != js.TypeNumber || math.IsNaN(value.Float()) {
		return fallback
	}
	return min(maxValue, max(minValue, float32(value.Float())))
}
