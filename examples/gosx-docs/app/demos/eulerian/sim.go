//go:build !js || !wasm

package eulerian

import (
	"log"
	"sync"
	"time"

	"m31labs.dev/gosx/hub"
	"m31labs.dev/gosx/sim/fluid"
)

const (
	dyeEvent        = "eulerian:smoke"
	tickHz          = TickRate
	spinUpTicks     = 75
	publishInterval = time.Second / 15
)

type dyeFrame struct {
	// Four square-root densities fit in three bytes. Cell order is X, Y, Z
	// from fastest to slowest, matching the solver and the texture adapter.
	// A shorter frame starts with one mask bit per group and omits empty groups.
	Density6 []byte `json:"density6"`
}

type recording struct {
	*Flow
	once sync.Once
}

type publishSchedule struct {
	next time.Time
}

func (s *publishSchedule) due(now time.Time) bool {
	if s.next.IsZero() {
		s.next = now
	}
	if now.Before(s.next) {
		return false
	}
	// Preserve the deadline phase and skip any missed intervals.
	s.next = now.Add(publishInterval - now.Sub(s.next)%publishInterval)
	return true
}

func (s *publishSchedule) reset() {
	s.next = time.Time{}
}

func startRecording() *recording {
	return &recording{Flow: NewFlow()}
}

func (s *recording) step() (fluid.ProjectionStats, error) {
	return s.Step(DefaultSettings())
}

func (s *recording) dyeFrame() dyeFrame {
	return dyeFrame{Density6: s.PackedDensity()}
}

func (s *recording) start(stream *hub.Hub) {
	s.once.Do(func() {
		go func() {
			ticker := time.NewTicker(time.Second / tickHz)
			defer ticker.Stop()
			var schedule publishSchedule
			var reportError bool
			for {
				// Advance the first plume into its wake. Subsequent steps run
				// on the fixed wall-clock cadence and pause when idle.
				if s.tick >= spinUpTicks || stream.ClientCount() == 0 {
					<-ticker.C
				}
				if stream.ClientCount() == 0 {
					schedule.reset()
					continue
				}
				stats, err := s.step()
				if err != nil || !stats.Converged {
					if !reportError {
						log.Printf("eulerian demo pressure solve failed: divergence=%g err=%v", stats.After, err)
					}
					reportError = true
					continue
				}
				reportError = false
				if schedule.due(time.Now()) {
					stream.Broadcast(dyeEvent, s.dyeFrame())
				}
			}
		}()
	})
}
