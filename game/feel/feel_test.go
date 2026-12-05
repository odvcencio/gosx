package feel

import (
	"errors"
	"m31labs.dev/gosx/game"
	"m31labs.dev/gosx/game/audio"
	"m31labs.dev/gosx/game/camera"
	"testing"
	"time"
)

var (
	_ Sounds = (*audio.SFX)(nil)
	_ Camera = (*camera.Shake)(nil)
	_ Clock  = (*game.Clock)(nil)
	_ Clock  = (*game.Runtime)(nil)
)

type recorder struct {
	sounds, bursts, shakes, stops, slows int
	trauma                               float64
	hitstop                              int
	stopFor                              time.Duration
	slowFor                              SlowMotion
	slow                                 SlowMotion
	sound                                game.AssetID
	position                             game.Vec3
	fail                                 bool
}

func (r *recorder) Play(req audio.SFXRequest) (*audio.SFXVoice, error) {
	r.sounds++
	r.sound = req.Playback.Clip
	if r.fail {
		return nil, errors.New("fixture audio error")
	}
	return nil, nil
}
func (r *recorder) Burst(_ string, p game.Vec3) { r.bursts++; r.position = p }
func (r *recorder) AddTrauma(v float64)         { r.shakes++; r.trauma = v }
func (r *recorder) Hitstop(v int)               { r.stops++; r.hitstop = v }
func (r *recorder) SlowMo(scale float64, ticks int) {
	r.slows++
	r.slow = SlowMotion{Scale: scale, Ticks: ticks}
}
func (r *recorder) HitstopFor(d time.Duration) { r.stopFor = d }
func (r *recorder) SlowMoFor(scale float64, d time.Duration) {
	r.slowFor = SlowMotion{Scale: scale, Duration: d}
}

func TestLargestEffectOncePerTick(t *testing.T) {
	r := &recorder{}
	b := New(Table{
		"small": {Sound: "impact", Particles: "burst", Trauma: .15, HitstopTicks: 3, SlowMotion: SlowMotion{Scale: .5, Ticks: 8}},
		"large": {Trauma: .6, HitstopTicks: 7, SlowMotion: SlowMotion{Scale: .25, Ticks: 3}},
		"long":  {SlowMotion: SlowMotion{Scale: .25, Ticks: 5}},
	}, Targets{r, r, r, r})
	p := game.Vec3{X: 2, Y: 3, Z: 4}
	for range 10 {
		if err := b.Handle("small", &p); err != nil {
			t.Fatal(err)
		}
	}
	b.Handle("large", nil)
	b.Handle("long", nil)
	want := Applied{Trauma: .6, HitstopTicks: 7, SlowMotion: SlowMotion{Scale: .25, Ticks: 5}}
	if got := b.Flush(); got != want {
		t.Fatal(got, want)
	}
	if r.shakes != 1 || r.stops != 1 || r.slows != 1 || r.trauma != .6 || r.hitstop != 7 || r.slow != want.SlowMotion || r.sounds != 10 || r.bursts != 10 || r.position != p {
		t.Fatalf("effects: %+v", r)
	}
	if b.Flush() != (Applied{}) || r.stops != 1 {
		t.Fatal("batch applied twice")
	}
	t.Logf("events=12 sounds=%d bursts=%d shakeCalls=%d trauma=%.2f hitstopCalls=%d ticks=%d slowCalls=%d scale=%.2f ticks=%d", r.sounds, r.bursts, r.shakes, r.trauma, r.stops, r.hitstop, r.slows, r.slow.Scale, r.slow.Ticks)
}

func TestFeedbackDisabledAndAudioError(t *testing.T) {
	r := &recorder{fail: true}
	b := New(Table{"hit": {Sound: "sfx", Trauma: .4, HitstopTicks: 2}}, Targets{Sounds: r, Camera: r, Clock: r})
	if b.Handle("missing", nil) != nil || b.Handle("hit", nil) == nil {
		t.Fatal("error propagation")
	}
	if b.Flush().HitstopTicks != 2 || r.stops != 1 {
		t.Fatal("audio error lost impact")
	}
	b.Handle("hit", nil)
	b.Disabled = true
	if b.Flush() != (Applied{}) {
		t.Fatal("disabled flush")
	}
	b.Handle("hit", nil)
	b.Disabled = false
	if b.Flush() != (Applied{}) {
		t.Fatal("disabled event replayed")
	}
	New(nil, Targets{}).Flush()
}

func TestDurationEntriesCoalesceAndReachClock(t *testing.T) {
	r := &recorder{}
	b := New(Table{
		"a": {Hitstop: 50 * time.Millisecond, SlowMotion: SlowMotion{Scale: .5, Duration: 200 * time.Millisecond}},
		"b": {Hitstop: 80 * time.Millisecond, SlowMotion: SlowMotion{Scale: .25, Duration: 100 * time.Millisecond}},
		"c": {SlowMotion: SlowMotion{Scale: .25, Duration: 300 * time.Millisecond}},
	}, Targets{Clock: r})
	b.Handle("a", nil)
	b.Handle("b", nil)
	b.Handle("c", nil)
	got := b.Flush()
	want := Applied{HitstopFor: 80 * time.Millisecond, SlowMotionFor: SlowMotion{Scale: .25, Duration: 300 * time.Millisecond}}
	if got != want || r.stopFor != want.HitstopFor || r.slowFor != want.SlowMotionFor || r.stops != 0 || r.slows != 0 {
		t.Fatalf("%+v %+v", got, r)
	}
}
