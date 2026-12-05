package boot

import (
	"errors"
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx/scene"
)

type fakeSurface struct {
	done, total int
	stats       scene.FrameStats
	err         error
}

func (f *fakeSurface) ShaderWarmupProgress() (int, int)      { return f.done, f.total }
func (f *fakeSurface) FrameStats() (scene.FrameStats, error) { return f.stats, f.err }

const frame = 16 * time.Millisecond

func TestSceneCompleteNeedsFramesShadersAndPredicate(t *testing.T) {
	f := &fakeSurface{total: 4}
	posed := false
	var seen []SceneReport
	r := NewSceneReadiness(f, SceneOptions{Frames: 2, Ready: func() bool { return posed }, ReadyFrames: 2,
		OnChange: func(s SceneReport) { seen = append(seen, s) }})

	rep := r.Step(frame)
	if rep.Outcome != SceneWaiting || rep.Label() != "Warming shaders 0/4" {
		t.Fatalf("%v %q", rep.Outcome, rep.Label())
	}
	f.done, f.stats.CompleteFrames = 4, 2
	if rep = r.Step(frame); rep.Outcome != SceneWaiting { // predicate not held
		t.Fatal(rep.Outcome)
	}
	posed = true
	if rep = r.Step(frame); rep.Outcome != SceneWaiting || rep.ReadyFrames != 1 {
		t.Fatalf("%v ready frames %d", rep.Outcome, rep.ReadyFrames)
	}
	if rep = r.Step(frame); rep.Outcome != SceneComplete || rep.Reason != "" || rep.Progress != 1 {
		t.Fatalf("%+v", rep)
	}
	if !r.Done() || rep.Frames != 4 || rep.Elapsed != 4*frame {
		t.Fatalf("%+v", rep)
	}
	d := rep.Data()
	if d["scene"] != "ready" || d["shaderWarmup"] != "ready" || d["sceneMs"] != "64" {
		t.Fatal(d)
	}
	if _, ok := d["sceneReason"]; ok {
		t.Fatal(d)
	}
	n := len(seen)
	r.Step(frame) // final: no more changes
	if len(seen) != n || n < 3 {
		t.Fatalf("OnChange calls %d then %d", n, len(seen))
	}
}

func TestSceneDefaultsAreFast(t *testing.T) {
	f := &fakeSurface{stats: scene.FrameStats{CompleteFrames: 1}}
	if rep := NewSceneReadiness(f, SceneOptions{}).Step(frame); rep.Outcome != SceneComplete {
		t.Fatalf("%+v", rep)
	}
}

func TestSceneFailedResourcesStillComplete(t *testing.T) {
	f := &fakeSurface{stats: scene.FrameStats{CompleteFrames: 3, FailedResources: 2}}
	rep := NewSceneReadiness(f, SceneOptions{}).Step(frame)
	if rep.Outcome != SceneComplete || rep.Data()["sceneFailed"] != "2" {
		t.Fatalf("%+v %v", rep, rep.Data())
	}
}

func TestSceneDegradedAtFrameCap(t *testing.T) {
	f := &fakeSurface{done: 3, total: 4, stats: scene.FrameStats{CompleteFrames: 5}}
	r := NewSceneReadiness(f, SceneOptions{MaxFrames: 3})
	r.Step(frame)
	r.Step(frame)
	rep := r.Step(frame)
	if rep.Outcome != SceneDegraded || !strings.Contains(rep.Reason, "frame cap 3") || !strings.Contains(rep.Reason, "shaders 3/4") {
		t.Fatalf("%v %q", rep.Outcome, rep.Reason)
	}
	if d := rep.Data(); d["scene"] != "degraded" || d["shaderWarmup"] != "3/4" || d["sceneReason"] == "" {
		t.Fatal(d)
	}
	f.done = 4 // a later change does not reopen a final outcome
	if r.Step(frame).Outcome != SceneDegraded {
		t.Fatal("outcome changed after final")
	}
}

func TestSceneDegradedAtTimeLimitNamesPredicate(t *testing.T) {
	f := &fakeSurface{stats: scene.FrameStats{CompleteFrames: 1}}
	r := NewSceneReadiness(f, SceneOptions{Timeout: time.Second, Ready: func() bool { return false }})
	r.Step(500 * time.Millisecond)
	rep := r.Step(600 * time.Millisecond)
	if rep.Outcome != SceneDegraded || !strings.Contains(rep.Reason, "time limit 1s") || !strings.Contains(rep.Reason, "app not ready") {
		t.Fatalf("%v %q", rep.Outcome, rep.Reason)
	}
}

func TestSceneTimedOutWithNoCompleteFrame(t *testing.T) {
	f := &fakeSurface{err: errors.New("no mount")}
	r := NewSceneReadiness(f, SceneOptions{Timeout: time.Second})
	if r.Step(500*time.Millisecond).Outcome != SceneWaiting {
		t.Fatal("early end")
	}
	rep := r.Step(600 * time.Millisecond)
	if rep.Outcome != SceneTimedOut || !strings.Contains(rep.Reason, "no complete frame") {
		t.Fatalf("%v %q", rep.Outcome, rep.Reason)
	}
	if rep.Data()["scene"] != "timed-out" {
		t.Fatal(rep.Data())
	}
}

func TestSceneNilSurfaceTimesOutAtFrameCap(t *testing.T) {
	r := NewSceneReadiness(nil, SceneOptions{MaxFrames: 2})
	r.Step(0)
	if rep := r.Step(0); rep.Outcome != SceneTimedOut {
		t.Fatal(rep.Outcome)
	}
}

func TestSceneProgressMonotonicAndWithGate(t *testing.T) {
	f := &fakeSurface{total: 4}
	r := NewSceneReadiness(f, SceneOptions{Frames: 1})
	g := New(Config{}, r.Task(1))
	prev := 0.0
	for i := 1; i <= 4; i++ {
		f.done = i
		if i == 4 {
			f.stats.CompleteFrames = 1
		}
		rep := r.Step(frame)
		g.Update(frame)
		if rep.Progress < prev {
			t.Fatalf("progress went down %v -> %v", prev, rep.Progress)
		}
		prev = rep.Progress
		if i < 4 && (rep.Progress >= 1 || g.Ready()) {
			t.Fatalf("step %d: %v ready=%v", i, rep.Progress, g.Ready())
		}
	}
	g.Update(frame)
	if !g.Ready() || r.Report().Outcome != SceneComplete {
		t.Fatal(g.Phase(), r.Report().Outcome)
	}
}

func TestSceneTaskCompletesOnDegraded(t *testing.T) {
	f := &fakeSurface{total: 2, stats: scene.FrameStats{CompleteFrames: 1}}
	r := NewSceneReadiness(f, SceneOptions{MaxFrames: 1})
	g := New(Config{}, r.Task(1))
	r.Step(frame)
	g.Update(frame)
	if !g.Ready() || r.Report().Outcome != SceneDegraded {
		t.Fatal(g.Phase(), r.Report().Outcome)
	}
}
