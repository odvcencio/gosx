package fluid

import (
	"encoding/json"
	"log"
	"math"
	"sync"
	"sync/atomic"
	"time"

	"m31labs.dev/gosx/field"
	"m31labs.dev/gosx/hub"
)

const (
	gridN      = 24
	tickRateHz = 20
	bitWidth   = 6
	topic      = "velocity"
	boundMin   = -1.0
	boundMax   = 1.0
)

// Sim runs a time-varying velocity field and publishes it to the hub.
type Sim struct {
	hub       *hub.Hub
	startTime time.Time
	running   atomic.Bool
	once      sync.Once
	previous  *field.Field
	tick      uint64
	forceKey  atomic.Bool
	wake      chan struct{}
}

// NewSim constructs a Sim backed by the given hub.
func NewSim(h *hub.Hub) *Sim {
	s := &Sim{
		hub:       h,
		startTime: time.Now(),
		wake:      make(chan struct{}, 1),
	}
	// Pause quantization while no client is connected. A reconnect is a
	// fresh subscription, so drop any stale delta base and wake the tick
	// loop to publish an absolute keyframe immediately.
	h.On("join", func(ctx *hub.Context) {
		s.forceKey.Store(true)
		select {
		case s.wake <- struct{}{}:
		default:
		}
	})
	return s
}

// Start spins the background tick goroutine. Safe to call multiple times;
// subsequent calls are no-ops. The goroutine is intentionally leaked on
// process exit (matches the livesim pattern).
func (s *Sim) Start() {
	s.once.Do(func() {
		s.running.Store(true)
		go s.tickLoop()
	})
}

// computeFrame builds a fresh Field for time t (seconds since start).
// The analytical function produces a time-varying pseudo-curl-noise flow
// with swirling eddies — not a Navier-Stokes solution, just pretty.
func (s *Sim) computeFrame(t float32) *field.Field {
	bounds := field.AABB{
		Min: [3]float32{boundMin, boundMin, boundMin},
		Max: [3]float32{boundMax, boundMax, boundMax},
	}
	return field.FromFunc([3]int{gridN, gridN, gridN}, 3, bounds,
		func(x, y, z float32) []float32 {
			tf := float64(t)
			xf := float64(x)
			yf := float64(y)
			zf := float64(z)
			vx := math.Sin(yf*2+tf) * math.Cos(zf*3)
			vy := math.Sin(zf*2+tf) * math.Cos(xf*3)
			vz := math.Sin(xf*2+tf) * math.Cos(yf*3)
			return []float32{float32(vx), float32(vy), float32(vz)}
		},
	)
}

// tickLoop fires at tickRateHz and publishes quantized field frames.
func (s *Sim) tickLoop() {
	interval := time.Second / tickRateHz
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-s.wake:
		case <-ticker.C:
		}
		if !s.running.Load() {
			return
		}
		// Paused: do not compute or quantize frames without an audience.
		if s.hub.ClientCount() == 0 {
			s.previous = nil
			continue
		}
		t := float32(time.Since(s.startTime).Seconds())
		f := s.computeFrame(t)
		s.tick++
		// Emit an absolute recovery frame every two seconds (s.tick%40) so
		// clients that join mid-stream never interpret a delta without its
		// base. Kept at 40 ticks / 2s even as gridN grows: keyframes and
		// deltas cost identical wire bytes (both pack totalVoxels *
		// Components values at the same bitWidth — see field.QuantizeChecked),
		// so this cadence is purely a join-latency knob, not a bandwidth one.
		// The client (fluid-client.js onHubEvent) now correctly ignores any
		// delta seen before the first keyframe rather than misrendering it.
		forceKey := s.forceKey.Swap(false)
		var base *field.Field
		if !forceKey && s.tick%40 != 1 {
			base = s.previous
		}
		q, err := f.QuantizeChecked(field.QuantizeOptions{BitWidth: bitWidth, DeltaAgainst: base})
		if err == nil {
			var payload []byte
			payload, err = json.Marshal(q)
			if err == nil {
				s.hub.Broadcast("field:"+topic, json.RawMessage(payload))
			}
		}
		s.previous = f
		if err != nil {
			log.Printf("fluid demo publish failed: %v", err)
		}
	}
}
