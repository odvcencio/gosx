// Ported from pixelcore, https://github.com/xikhar/pixelcore,
// commit 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.
// Source: assets/engine/gfx/governor.js.
// Changes: pure Go, caller-supplied intervals, display-relative slow threshold,
// four tiers with flat floor, explicit initial tier and capability start table.

package lit2d

import (
	"math"
	"time"
)

// DeviceClass selects the design's provisional start-tier table. These are
// estimates, not benchmarked device guarantees; the runtime owns device facts
// and persistence of the last good tier.
type DeviceClass uint8

const (
	DeviceIntegrated DeviceClass = iota
	DevicePhone
)

// StartQuality applies design 4.5.3 by pixel area, conservatively extending its
// largest row. Missing float targets and software rendering force the floor.
func StartQuality(width, height int, device DeviceClass, software, floatTargets bool) Quality {
	if software || !floatTargets || width <= 0 || height <= 0 {
		return QualityFlat
	}
	// Divide instead of multiplying dimensions, avoiding int overflow.
	if width <= (320*180)/height {
		if device == DevicePhone {
			return QualityMed
		}
		return QualityHigh
	}
	if width <= (640*360)/height {
		if device == DevicePhone {
			return QualityLow
		}
		return QualityMed
	}
	if device == DevicePhone {
		return QualityFlat
	}
	return QualityLow
}

// GovernorConfig requires the display interval and an explicit initial tier
// (typically StartQuality or a stored last good tier). Zero optional settings
// select floor flat, ceiling high, 120 frames / 2 s, two slow windows and 20 s
// before a scene-load probe. Durations are wall time, never simulation time.
type GovernorConfig struct {
	DisplayInterval           time.Duration
	Initial, Floor, Ceiling   Quality
	WindowFrames, DownWindows int
	Window, UpAfter           time.Duration
}

// Governor has no clock, callbacks or allocation in its frame path. Feed one
// interval for each displayed frame; skip rerenders/bench/settle. A returned tier
// change requires the host to reset GI history before rendering the next frame.
// Keep this render-only state out of deterministic game simulation.
type Governor struct {
	tier, floor, ceiling                                                                         Quality
	enabled, skip, probing, verify, everFast                                                     bool
	frames, slow, fast, slowWindows, backoff, held, changes                                      int
	windowFrames, downWindows                                                                    int
	now, sum, span, good, best, threshold, slowMS, windowMS, upAfter, holdEnd, average, previous float64
	from                                                                                         Quality
	last                                                                                         string
}

type GovernorStats struct {
	Tier, Floor, Ceiling                              Quality
	SlowWindows, Backoff, Changes, WindowFrames, Held int
	Probing                                           bool
	Last                                              string // empty, "slow", "same" or "probe"
	ThresholdMS, GoodMS, AverageMS                    float64
}

func NewGovernor(c GovernorConfig) (*Governor, error) {
	if c.DisplayInterval <= 0 || c.Initial < QualityHigh || c.Initial > QualityFlat || c.WindowFrames < 0 || c.DownWindows < 0 || c.Window < 0 || c.UpAfter < 0 {
		return nil, ErrFrame
	}
	if c.Floor == QualityAuto {
		c.Floor = QualityFlat
	}
	if c.Ceiling == QualityAuto {
		c.Ceiling = QualityHigh
	}
	if c.Ceiling < QualityHigh || c.Floor > QualityFlat || c.Ceiling > c.Floor {
		return nil, ErrFrame
	}
	if c.WindowFrames == 0 {
		c.WindowFrames = 120
	}
	if c.DownWindows == 0 {
		c.DownWindows = 2
	}
	if c.Window == 0 {
		c.Window = 2 * time.Second
	}
	if c.UpAfter == 0 {
		c.UpAfter = 20 * time.Second
	}
	g := &Governor{tier: min(c.Floor, max(c.Ceiling, c.Initial)), floor: c.Floor, ceiling: c.Ceiling, windowFrames: max(3, c.WindowFrames), downWindows: c.DownWindows, windowMS: ms(c.Window), upAfter: ms(c.UpAfter), slowMS: float64(ms(c.DisplayInterval) * 1.11)}
	g.SetEnabled(true)
	return g, nil
}

func (g *Governor) SetEnabled(on bool) {
	if !on {
		g.enabled = false
		g.probing = false
		return
	}
	if !g.enabled {
		g.clearWindow()
		g.slowWindows = 0
		g.backoff = 1
		g.probing = false
		g.skip = true
		g.verify = false
		g.everFast = false
		g.good = 0
		g.best = math.Inf(1)
		g.threshold = g.slowMS
		g.average = 0
		g.held = 0
		g.holdEnd = 0
		g.Hold(30)
	}
	g.enabled = true
}

// Frame consumes an interval and returns the next tier. Every long frame up to
// 20 s counts (only its average contribution is capped at 250 ms). This follows
// governor.js, including emergency drops; the design's proposed >250 ms discard
// would disable those drops. Hidden explicitly skips the next interval instead.
func (g *Governor) Frame(interval time.Duration) Quality {
	if !g.enabled {
		return g.tier
	}
	dt := ms(interval)
	if dt > 0 {
		g.now += dt
	}
	if g.skip {
		g.skip = false
		return g.tier
	}
	if dt <= 0 || dt > 20000 {
		return g.tier
	}
	if g.held > 0 {
		if g.now < g.holdEnd {
			g.held--
			return g.tier
		}
		g.held = 0
	}
	g.frames++
	g.span += dt
	g.sum += min(dt, 250)
	if dt > g.threshold {
		g.slow++
	}
	hopeless := 66.0
	if !math.IsInf(g.best, 1) {
		hopeless = max(hopeless, float64(g.best*1.3))
	}
	if dt < hopeless {
		g.fast++
		g.everFast = true
	}
	if g.fast == 0 && ((g.frames >= 3 && g.span >= 1000) || (g.frames >= 2 && g.span >= 3000) || (!g.everFast && dt >= 2000)) {
		real := g.span / float64(g.frames)
		g.average = real
		g.good = 0
		g.clearWindow()
		g.slowWindows = 0
		if g.verified(real) {
			g.down(real, true)
		}
		return g.tier
	}
	if g.frames < 3 || (g.frames < g.windowFrames && g.span < g.windowMS) {
		return g.tier
	}
	avg, span, real := g.sum/float64(g.frames), g.span, g.span/float64(g.frames)
	slowWindow := float64(g.slow) > float64(float64(g.frames)*0.1)
	g.average = real
	if g.tier >= g.floor && avg < g.best {
		g.best = avg
	}
	g.threshold = g.slowMS
	if !math.IsInf(g.best, 1) {
		g.threshold = max(g.slowMS, float64(g.best*1.3))
	}
	g.clearWindow()
	if !g.verified(real) {
		return g.tier
	}
	if !slowWindow {
		g.slowWindows = 0
		g.good += span
		if g.probing && g.good > 8000 {
			g.probing = false
			g.backoff = 1
		}
		return g.tier
	}
	g.good = 0
	g.slowWindows++
	if g.slowWindows >= g.downWindows {
		g.slowWindows = 0
		g.down(real, false)
	}
	return g.tier
}

// NewScene is the only opportunity to probe one tier higher.
func (g *Governor) NewScene() Quality {
	g.clearWindow()
	g.slowWindows = 0
	g.verify = false
	g.held = 0
	g.holdEnd = 0
	g.Hold(45)
	if g.enabled && g.tier > g.ceiling && g.good >= float64(g.upAfter*float64(g.backoff)) {
		g.good = 0
		g.probing = true
		g.step(g.tier-1, "probe")
	}
	return g.tier
}

// Hold excludes at most frames frames or frames/45 * 750 ms, whichever ends
// first. It also works while enabling the governor; it never reads a clock.
func (g *Governor) Hold(frames int) {
	if frames <= 0 {
		return
	}
	g.held = max(g.held, frames)
	g.holdEnd = max(g.holdEnd, g.now+float64(750*float64(frames))/45)
}

// Hidden excludes the next displayed interval after a visibility transition.
func (g *Governor) Hidden()       { g.skip = true }
func (g *Governor) Tier() Quality { return g.tier }
func (g *Governor) Stats() GovernorStats {
	return GovernorStats{Tier: g.tier, Floor: g.floor, Ceiling: g.ceiling, SlowWindows: g.slowWindows, Backoff: g.backoff, Changes: g.changes, WindowFrames: g.frames, Held: g.held, Probing: g.probing, Last: g.last, ThresholdMS: g.threshold, GoodMS: g.good, AverageMS: g.average}
}
func (g *Governor) clearWindow() { g.frames = 0; g.slow = 0; g.fast = 0; g.sum = 0; g.span = 0 }
func (g *Governor) step(to Quality, why string) {
	g.tier = to
	g.held = 0
	g.holdEnd = 0
	g.Hold(45)
	g.clearWindow()
	g.slowWindows = 0
	g.everFast = false
	g.changes++
	g.last = why
}
func (g *Governor) down(avg float64, floor bool) {
	if g.tier >= g.floor {
		return
	}
	if g.probing {
		g.probing = false
		g.backoff = min(16, g.backoff*2)
	}
	from := g.tier
	to := from + 1
	if floor {
		to = g.floor
	}
	g.step(to, "slow")
	g.verify = true
	g.from = from
	g.previous = avg
}
func (g *Governor) verified(avg float64) bool {
	if !g.verify {
		return true
	}
	g.verify = false
	if avg <= float64(0.85*g.previous) {
		return true
	}
	g.best = min(g.best, min(avg, 250))
	g.threshold = max(g.slowMS, float64(g.best*1.3))
	if g.tier > g.ceiling {
		g.step(max(g.ceiling, min(g.tier-1, g.from)), "same")
	}
	return false
}
func ms(d time.Duration) float64 { return float64(d) / float64(time.Millisecond) }
