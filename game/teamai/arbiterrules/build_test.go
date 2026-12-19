//go:build !js || !wasm

package arbiterrules

import (
	"bytes"
	"flag"
	"os"
	"strings"
	"testing"

	"m31labs.dev/arbiter/gameai"

	"m31labs.dev/gosx/game/teamai"
)

var update = flag.Bool("update", false, "rewrite testdata/*.bundle from testdata/*.arb")

// TestBundlesAreCurrent rebuilds the test bundles from source. The other tests,
// which also run as js/wasm, load the bundles because js/wasm builds do not
// link the .arb compiler.
func TestBundlesAreCurrent(t *testing.T) {
	for _, name := range []string{"reads", "bad"} {
		src, err := os.ReadFile("testdata/" + name + ".arb")
		if err != nil {
			t.Fatal(err)
		}
		bundle, err := Bundle(src)
		if err != nil {
			t.Fatalf("%s.arb: %v", name, err)
		}
		path := "testdata/" + name + ".bundle"
		if *update {
			if err := os.WriteFile(path, bundle, 0o644); err != nil {
				t.Fatal(err)
			}
			continue
		}
		have, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(have, bundle) {
			t.Errorf("%s is stale; run go test -run TestBundlesAreCurrent -update", path)
		}
	}
}

func TestCompileMatchesLoad(t *testing.T) {
	src, err := os.ReadFile("testdata/reads.arb")
	if err != nil {
		t.Fatal(err)
	}
	compiled, err := Compile(src)
	if err != nil {
		t.Fatal(err)
	}
	loaded, err := Load(readsBundle)
	if err != nil {
		t.Fatal(err)
	}
	if compiled.Digest() != loaded.Digest() {
		t.Fatal("Compile and Load of the same source give different programs")
	}
	if got := strings.Join(compiled.Names(), ","); got != "LaneOpen,Crowded,Late,PickDeep,PickShort" {
		t.Fatalf("rule names %q, want them kept", got)
	}

	live, bundled := compileRules(t, compiled), compileRules(t, loaded)
	check := func(t *testing.T, w *teamai.World, assignment string, want int) {
		t.Helper()
		a, b := run(t, live, assignment, w), run(t, bundled, assignment, w)
		if a != want || b != want {
			t.Errorf("%s (seed %d, tick %d): compiled step %d, loaded step %d, want %d", assignment, w.Seed, w.Tick, a, b, want)
		}
	}
	const wait, deep, short = 0, 1, 2
	t.Run("score tie", func(t *testing.T) {
		w := world(9) // distance 4, both scores 4, PickDeep declared first
		check(t, w, "best", deep)
		check(t, w, "read", short)
	})
	t.Run("missing opponent", func(t *testing.T) {
		w := world(9)
		w.Agents[1].Flags |= teamai.FlagInactive
		check(t, w, "read", wait) // neither distance predicate holds
		check(t, w, "pick", wait)
		check(t, w, "best", wait) // both scores are missing
		w.Signals[0] = 5
		check(t, w, "pick", short) // Late still holds
	})
	t.Run("missing clock", func(t *testing.T) {
		w := world(20)
		w.Signals = nil
		check(t, w, "read", deep)
		check(t, w, "pick", deep) // missing clock must not trigger Late
	})
	t.Run("seeded choice", func(t *testing.T) {
		w := world(9)
		for seed := range uint64(16) {
			w.Seed, w.Tick = seed, 17
			// PickDeep owns the first unit of the four units of weight.
			want := short
			if gameai.Unit(gameai.Seed(w.Seed, w.Tick, 0, gameai.Key("pick"))) < 0.25 {
				want = deep
			}
			check(t, w, "weighted", want)
		}
	})
}

func TestGovernanceIsRefused(t *testing.T) {
	_, err := Compile([]byte(`
rule Slow {
    rollout 50
    when { self.speed > 1 }
    then Read { branch: "x" }
}`))
	if err == nil {
		t.Fatal("a rule with a rollout compiled for the game runtime")
	}
	t.Logf("refused: %v", err)
}
