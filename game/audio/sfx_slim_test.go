package audio

import (
	"testing"

	"m31labs.dev/gosx/game"
)

func newSFXSlimFixture(tb testing.TB) *SFX {
	tb.Helper()
	host := &spatialHost{fakeHost: newFakeHost()}
	mixer := NewMixer(host)
	player := NewPlayer(host, mixer.Graph(), nil)
	player.RegisterBuffer(game.AudioClip{ID: game.AssetID("slim")}, "slim")
	sfx := NewSFX(mixer, player, SFXConfig{})
	position := game.Vec3{X: 1, Y: 2, Z: 3}
	voice, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "slim", Position: &position}})
	if err != nil {
		tb.Fatal(err)
	}
	voice.Follow(func() (game.Vec3, bool) {
		// Stats takes s.mu; a callback invoked while that lock is held deadlocks.
		_ = sfx.Stats()
		return position, true
	})
	return sfx
}

func TestSFXManagerSlimUpdateWithDeltaAllocations(t *testing.T) {
	sfx := newSFXSlimFixture(t)
	for range 8 {
		sfx.UpdateWithDelta(1.0 / 60)
	}
	allocs := testing.AllocsPerRun(100, func() { sfx.UpdateWithDelta(1.0 / 60) })
	if allocs != 0 {
		t.Fatalf("steady-state UpdateWithDelta allocations = %g, want 0", allocs)
	}
	if len(sfx.followTasks) != 0 || len(sfx.followResults) != 0 || len(sfx.reverbZones) != 0 || len(sfx.voiceSnapshots) != 0 || len(sfx.solved) != 0 {
		t.Fatal("UpdateWithDelta left scratch slices populated")
	}
	if tasks := sfx.followTasks[:cap(sfx.followTasks)]; tasks[0].v != nil || tasks[0].fn != nil {
		t.Fatal("follow task scratch retained voice or callback")
	}
	if results := sfx.followResults[:cap(sfx.followResults)]; results[0].v != nil {
		t.Fatal("follow result scratch retained voice")
	}
	if snapshots := sfx.voiceSnapshots[:cap(sfx.voiceSnapshots)]; snapshots[0].v != nil || snapshots[0].bus != nil {
		t.Fatal("voice snapshot scratch retained voice or bus")
	}
	if solved := sfx.solved[:cap(sfx.solved)]; solved[0].v != nil || solved[0].bus != nil || solved[0].wetTarget != nil {
		t.Fatal("solved scratch retained voice, bus, or node")
	}
}

func BenchmarkSFXManagerSlimUpdateWithDelta(b *testing.B) {
	sfx := newSFXSlimFixture(b)
	for range 8 {
		sfx.UpdateWithDelta(1.0 / 60)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		sfx.UpdateWithDelta(1.0 / 60)
	}
}
