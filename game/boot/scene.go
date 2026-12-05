package boot

import (
	"fmt"
	"strconv"
	"sync"
	"time"

	"m31labs.dev/gosx/scene"
)

// SceneSurface is what SceneReadiness reads from a Scene3D mount. A
// *scene.Surface satisfies it; tests pass a fake.
type SceneSurface interface {
	// ShaderWarmupProgress reports compiled and total shader programs.
	ShaderWarmupProgress() (done, total int)
	// FrameStats reports the mount's frame counters. An error means the mount
	// is not there yet; SceneReadiness tries again on the next frame.
	FrameStats() (scene.FrameStats, error)
}

// SceneOutcome is how the first-playable-frame check ended.
type SceneOutcome uint8

const (
	// SceneWaiting means the check is still running.
	SceneWaiting SceneOutcome = iota
	// SceneComplete means every condition held: enough complete frames, every
	// shader warm, and the app's predicate true.
	SceneComplete
	// SceneDegraded means a limit was reached but the scene can draw (at
	// least one complete frame). Report.Reason names what was still missing.
	SceneDegraded
	// SceneTimedOut means a limit was reached and the scene never drew a
	// complete frame. Report.Reason names the limit.
	SceneTimedOut
)

func (o SceneOutcome) String() string {
	switch o {
	case SceneWaiting:
		return "waiting"
	case SceneComplete:
		return "ready"
	case SceneDegraded:
		return "degraded"
	case SceneTimedOut:
		return "timed-out"
	}
	return "unknown"
}

// Finished reports whether the outcome is final.
func (o SceneOutcome) Finished() bool { return o != SceneWaiting }

// Defaults for SceneOptions.
const (
	DefaultSceneFrames    = 1
	DefaultSceneMaxFrames = 900
	DefaultSceneTimeout   = 15 * time.Second
)

// SceneOptions tunes SceneReadiness. The zero value is usable: one complete
// frame, no predicate, at most 900 drawn frames or 15 s.
type SceneOptions struct {
	// Name is the gate task name used by Task. Empty means "scene".
	Name string
	// Frames is how many complete frames the mount must have drawn (frames
	// with no texture, model, shader or pipeline pending). Zero means 1.
	Frames int
	// Ready is the app's own condition, such as "rigs are posed". It is
	// called once per Step. Nil means always true.
	Ready func() bool
	// ReadyFrames is how many Steps Ready must have held (not necessarily in a
	// row) before the scene counts as ready. Zero means 1. It is ignored when
	// Ready is nil.
	ReadyFrames int
	// MaxFrames caps the Steps (drawn frames) before the check gives up. It
	// counts frames, not only time, because a page stepped on a capture clock
	// draws frames without wall time passing. Zero means 900; negative means
	// no cap.
	MaxFrames int
	// Timeout caps the time summed from Step's dt. Zero means 15 s; negative
	// means no limit.
	Timeout time.Duration
	// OnChange is called after the report changes. It runs outside the lock.
	OnChange func(SceneReport)
}

// SceneReport is the state of the check, as data for a page to show.
type SceneReport struct {
	Outcome SceneOutcome
	// Reason says why the outcome is not Complete ("" for Complete and while
	// waiting). While waiting it is not set; read the counters instead.
	Reason string
	// ShadersDone and ShadersTotal are the shader warm-up counters. Total 0
	// means the mount reported no shaders to wait for.
	ShadersDone, ShadersTotal int
	// CompleteFrames is the mount's count of complete frames. Frames is how
	// many Steps have run (drawn frames). ReadyFrames is how many Steps the
	// predicate held.
	CompleteFrames uint64
	Frames         int
	ReadyFrames    int
	// Pending and Failed are the resources still loading and the resources
	// that failed for good at the last read.
	Pending, Failed int
	// Elapsed is the time summed from Step's dt.
	Elapsed time.Duration
	// Progress is 0..1, never decreases, and is 1 once the outcome is final.
	Progress float64
}

// ShadersWarm reports whether no shader is still compiling.
func (r SceneReport) ShadersWarm() bool {
	return r.ShadersTotal == 0 || r.ShadersDone >= r.ShadersTotal
}

// Data returns the report as page attributes: scene (waiting, ready, degraded
// or timed-out), shaderWarmup ("3/10" or "ready"; absent when the mount has no
// shaders), sceneReason (when set), sceneFailed (when above zero) and
// sceneMs (elapsed milliseconds, once final). The keys are dataset names; a
// page writes them as data-* attributes (see DOMSceneObserver).
func (r SceneReport) Data() map[string]string {
	d := map[string]string{"scene": r.Outcome.String()}
	if r.ShadersTotal > 0 {
		if r.ShadersDone >= r.ShadersTotal {
			d["shaderWarmup"] = "ready"
		} else {
			d["shaderWarmup"] = fmt.Sprintf("%d/%d", r.ShadersDone, r.ShadersTotal)
		}
	}
	if r.Reason != "" {
		d["sceneReason"] = r.Reason
	}
	if r.Failed > 0 {
		d["sceneFailed"] = strconv.Itoa(r.Failed)
	}
	if r.Outcome.Finished() {
		d["sceneMs"] = strconv.FormatInt(r.Elapsed.Milliseconds(), 10)
	}
	return d
}

// Label returns a short status line for a loading screen, such as
// "Warming shaders 3/10", or "" when the check is final.
func (r SceneReport) Label() string {
	if r.Outcome.Finished() {
		return ""
	}
	if !r.ShadersWarm() {
		return fmt.Sprintf("Warming shaders %d/%d", r.ShadersDone, r.ShadersTotal)
	}
	return "Preparing scene"
}

// SceneReadiness decides when a Scene3D mount can show its first playable
// frame. Call Step once per drawn frame. It is safe for concurrent use.
//
// The scene is ready (SceneComplete) when the mount has drawn Frames complete
// frames, no shader is still compiling, and Ready has held for ReadyFrames
// Steps. If MaxFrames or Timeout is reached first, the outcome is
// SceneDegraded when the mount has drawn at least one complete frame, and
// SceneTimedOut when it has not. The outcome is final once set.
type SceneReadiness struct {
	mu       sync.Mutex
	surf     SceneSurface
	opt      SceneOptions
	rep      SceneReport
	best     float64
	last     SceneReport
	emitted  bool
	finished bool
}

// NewSceneReadiness creates the check for surf. A nil surf is allowed: the
// check then runs to its limit and ends TimedOut.
func NewSceneReadiness(surf SceneSurface, opt SceneOptions) *SceneReadiness {
	if opt.Name == "" {
		opt.Name = "scene"
	}
	if opt.Frames <= 0 {
		opt.Frames = DefaultSceneFrames
	}
	if opt.ReadyFrames <= 0 {
		opt.ReadyFrames = 1
	}
	if opt.MaxFrames == 0 {
		opt.MaxFrames = DefaultSceneMaxFrames
	}
	if opt.Timeout == 0 {
		opt.Timeout = DefaultSceneTimeout
	}
	return &SceneReadiness{surf: surf, opt: opt}
}

// Step runs the check for one drawn frame; dt is the time since the last
// Step. It returns the report. After the outcome is final, Step returns the
// same report and does nothing else.
func (s *SceneReadiness) Step(dt time.Duration) SceneReport {
	if dt < 0 {
		dt = 0
	}
	s.mu.Lock()
	if s.finished {
		r := s.rep
		s.mu.Unlock()
		return r
	}
	r := s.rep
	r.Frames++
	r.Elapsed += dt
	if s.surf != nil {
		r.ShadersDone, r.ShadersTotal = s.surf.ShaderWarmupProgress()
		if st, err := s.surf.FrameStats(); err == nil {
			r.CompleteFrames = st.CompleteFrames
			r.Pending = st.PendingResources
			r.Failed = st.FailedResources
		}
	}
	if s.opt.Ready == nil || s.opt.Ready() {
		r.ReadyFrames++
	}
	framesOK := r.CompleteFrames >= uint64(s.opt.Frames)
	readyOK := s.opt.Ready == nil || r.ReadyFrames >= s.opt.ReadyFrames
	switch {
	case framesOK && r.ShadersWarm() && readyOK:
		r.Outcome = SceneComplete
	case s.opt.MaxFrames > 0 && r.Frames >= s.opt.MaxFrames:
		r.Outcome, r.Reason = s.limit(r, fmt.Sprintf("frame cap %d reached", s.opt.MaxFrames), readyOK)
	case s.opt.Timeout > 0 && r.Elapsed >= s.opt.Timeout:
		r.Outcome, r.Reason = s.limit(r, fmt.Sprintf("time limit %s reached", s.opt.Timeout), readyOK)
	}
	r.Progress = s.progress(r, framesOK, readyOK)
	s.rep = r
	s.finished = r.Outcome.Finished()
	fire := s.opt.OnChange != nil && (!s.emitted || sceneChanged(s.last, r))
	if fire {
		s.last, s.emitted = r, true
	}
	s.mu.Unlock()
	if fire {
		s.opt.OnChange(r)
	}
	return r
}

// limit picks Degraded or TimedOut when a limit is reached.
func (s *SceneReadiness) limit(r SceneReport, why string, readyOK bool) (SceneOutcome, string) {
	if r.CompleteFrames == 0 {
		return SceneTimedOut, why + ": no complete frame drawn"
	}
	var miss string
	if !r.ShadersWarm() {
		miss = fmt.Sprintf("shaders %d/%d", r.ShadersDone, r.ShadersTotal)
	}
	if !readyOK {
		if miss != "" {
			miss += ", "
		}
		miss += "app not ready"
	}
	if r.CompleteFrames < uint64(s.opt.Frames) {
		if miss != "" {
			miss += ", "
		}
		miss += fmt.Sprintf("complete frames %d/%d", r.CompleteFrames, s.opt.Frames)
	}
	return SceneDegraded, why + ": " + miss
}

func (s *SceneReadiness) progress(r SceneReport, framesOK, readyOK bool) float64 {
	if r.Outcome.Finished() {
		s.best = 1
		return 1
	}
	frac := func(n, d float64) float64 {
		if d <= 0 || n >= d {
			return 1
		}
		return n / d
	}
	parts := []float64{frac(float64(r.CompleteFrames), float64(s.opt.Frames))}
	if r.ShadersTotal > 0 {
		parts = append(parts, frac(float64(r.ShadersDone), float64(r.ShadersTotal)))
	}
	if s.opt.Ready != nil {
		parts = append(parts, frac(float64(r.ReadyFrames), float64(s.opt.ReadyFrames)))
	}
	var sum float64
	for _, p := range parts {
		sum += p
	}
	p := sum / float64(len(parts))
	if p >= 1 { // all parts met but the outcome is not set: cannot happen; stay below 1
		p = 0.99
	}
	if p > s.best {
		s.best = p
	}
	return s.best
}

func sceneChanged(a, b SceneReport) bool {
	return a.Outcome != b.Outcome || a.ShadersDone != b.ShadersDone || a.ShadersTotal != b.ShadersTotal ||
		a.CompleteFrames != b.CompleteFrames || a.ReadyFrames != b.ReadyFrames || a.Failed != b.Failed
}

// Report returns the latest report without stepping.
func (s *SceneReadiness) Report() SceneReport {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.rep
}

// Done reports whether the outcome is final.
func (s *SceneReadiness) Done() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.finished
}

// Task returns a gate task that follows the check: its progress is the
// report's, and it completes on every final outcome (a degraded or timed-out
// scene must not block the game for ever). Read Report after the gate is ready
// to tell the outcomes apart.
func (s *SceneReadiness) Task(weight float64) Task {
	return Task{Name: s.opt.Name, Weight: weight, Progress: func() (float64, float64) {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.finished {
			return 1, 1
		}
		return s.best, 1
	}}
}

var _ SceneSurface = (*scene.Surface)(nil)
