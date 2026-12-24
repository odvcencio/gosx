package main

import (
	"bytes"
	"io"
	"maps"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// sampleSuite is a small valid suite: six pull request tests and two nightly.
func sampleSuite() (browserSuite, []string) {
	suite := browserSuite{
		pull:        shardLayout{name: "browser", cutoffs: []int{50}, pins: map[string]int{"TestA": 0, "TestB": 1}},
		night:       shardLayout{name: "browser-nightly", cutoffs: []int{50}, pins: map[string]int{"TestNightA": 0, "TestNightB": 1}},
		nightly:     map[string]string{"TestNightA": "TestA", "TestNightB": "TestB"},
		seconds:     map[string]int{"TestA": 20, "TestB": 30, "TestNightA": 100, "TestNightB": 120},
		pullTotal:   60,
		pullSpread:  15,
		nightShard:  200,
		nightSpread: 50,
	}
	return suite, []string{"TestA", "TestB", "TestC", "TestD", "TestE", "TestF", "TestNightA", "TestNightB"}
}

func TestBrowserSuiteAcceptsValidParts(t *testing.T) {
	suite, names := sampleSuite()
	if err := suite.verify(names, io.Discard); err != nil {
		t.Fatal(err)
	}
}

func TestBrowserSuiteRejects(t *testing.T) {
	cases := []struct {
		name   string
		change func(*browserSuite)
		want   string
	}{
		{"nightly test that is gone", func(s *browserSuite) { s.nightly["TestGone"] = "TestA" }, `"TestGone" names no current test`},
		{"cover that is gone", func(s *browserSuite) { s.nightly["TestNightA"] = "TestGone" }, `covered by "TestGone", which names no current test`},
		{"cover that is nightly", func(s *browserSuite) { s.nightly["TestNightA"] = "TestNightB" }, "not a pull request test"},
		{"pull pin on a nightly test", func(s *browserSuite) { s.pull.pins["TestNightA"] = 0 }, `"TestNightA" names a nightly test`},
		{"nightly pin on a pull test", func(s *browserSuite) { s.night.pins["TestC"] = 0 }, `"TestC" names a pull request test`},
		{"stale pull pin", func(s *browserSuite) { s.pull.pins["TestGone"] = 0 }, "names no current test"},
		{"stale nightly pin", func(s *browserSuite) { s.night.pins["TestGone"] = 0 }, "names no current test"},
		{"nightly pin out of range", func(s *browserSuite) { s.night.pins["TestNightA"] = 2 }, "targets shard 2"},
		{"empty pull shard", func(s *browserSuite) {
			s.pull.pins = map[string]int{"TestA": 0, "TestB": 0, "TestC": 0, "TestD": 0, "TestE": 0, "TestF": 0}
		}, "browser shard 1 contains no tests"},
		{"empty nightly shard", func(s *browserSuite) { s.night.pins["TestNightB"] = 0 }, "browser-nightly shard 1 contains no tests"},
		{"nightly test without a time", func(s *browserSuite) { delete(s.seconds, "TestNightA") }, "has no measured time"},
		{"stale time", func(s *browserSuite) { s.seconds["TestGone"] = 1 }, `time for "TestGone" names no current test`},
		{"pull part too long", func(s *browserSuite) { s.pullTotal = 49 }, "take 50s, limit 49s"},
		{"pull shards unbalanced", func(s *browserSuite) { s.seconds["TestB"] = 36 }, "browser shards are unbalanced"},
		{"nightly shard too long", func(s *browserSuite) { s.nightShard = 119 }, "takes 120s, limit 119s"},
		{"nightly shards unbalanced", func(s *browserSuite) { s.seconds["TestNightB"] = 151 }, "browser-nightly shards are unbalanced"},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			suite, names := sampleSuite()
			suite.nightly = maps.Clone(suite.nightly)
			test.change(&suite)
			err := suite.verify(names, io.Discard)
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("verify() error = %v, want %q", err, test.want)
			}
		})
	}
}

func TestCheckPartsWantsEveryTestExactlyOnce(t *testing.T) {
	names := []string{"TestA", "TestB"}
	for _, test := range []struct {
		name        string
		pull, night [][]string
		want        string
	}{
		{"in both parts", [][]string{{"TestA", "TestB"}}, [][]string{{"TestA"}}, "TestA runs 2 times"},
		{"in no part", [][]string{{"TestA"}}, nil, "TestB runs 0 times"},
		{"unknown", [][]string{{"TestA", "TestB"}}, [][]string{{"TestGone"}}, "TestGone is not a current test"},
	} {
		err := checkParts(names, test.pull, test.night)
		if err == nil || !strings.Contains(err.Error(), test.want) {
			t.Errorf("%s: checkParts() error = %v, want %q", test.name, err, test.want)
		}
	}
}

func TestBrowserNightlyShardArgument(t *testing.T) {
	for _, args := range [][]string{nil, {"2"}, {"x"}} {
		err := run(append([]string{"browser-nightly"}, args...), io.Discard, io.Discard)
		if err == nil || !strings.Contains(err.Error(), "usage: citest browser-nightly <0..1>") {
			t.Errorf("browser-nightly %v: error = %v, want usage", args, err)
		}
	}
}

// Each part runs only its own tests. The test binary stands in for Go, as in
// browser_warmup_test.go.
func TestBrowserPartsRunTheirOwnTests(t *testing.T) {
	log := filepath.Join(t.TempDir(), "calls.jsonl")
	if err := os.WriteFile(log, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GOSX_CITEST_FAKE_GO", "1")
	t.Setenv("GOSX_CITEST_FAKE_GO_LOG", log)
	goTool, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	// The fake lists no unpinned tests, and every test below is pinned.
	const nightlyTest, pullTest = "TestScene3DWaterWakesModels", "TestScene3DViewsPixels"
	for _, test := range []struct {
		run               func([]string, string, io.Writer, io.Writer) error
		shard             int
		timeout, has, not string
		message           string
	}{
		{runBrowserShard, browserLayout.shardOf(pullTest), "30m", pullTest, nightlyTest, "tests run only at night"},
		{runNightlyBrowserShard, browserNightlyLayout.shardOf(nightlyTest), browserNightlyTimeout, nightlyTest, pullTest, "browser-nightly shard 0 runs"},
	} {
		if err := os.WriteFile(log, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		var output bytes.Buffer
		if err := test.run([]string{strconv.Itoa(test.shard)}, goTool, &output, &output); err != nil {
			t.Fatal(err)
		}
		calls, err := os.ReadFile(log)
		if err != nil {
			t.Fatal(err)
		}
		lines := strings.Split(strings.TrimSpace(string(calls)), "\n")
		last := lines[len(lines)-1]
		if !strings.Contains(last, test.has) || strings.Contains(last, test.not) || !strings.Contains(last, `"-timeout","`+test.timeout+`"`) {
			t.Errorf("ran %s, want %s, not %s, timeout %s", last, test.has, test.not, test.timeout)
		}
		if !strings.Contains(output.String(), test.message) {
			t.Errorf("output %q does not say %q", output.String(), test.message)
		}
	}
}
