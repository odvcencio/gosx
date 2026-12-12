package main

import (
	"strings"
	"testing"
)

const sha = "0123456789abcdef0123456789abcdef01234567"

const manifestText = "# header\n" +
	"game\turl\tmain\t.\t./...\t./...\t./...\t8m\t./client\tno\n" +
	"nowasm\turl\tmain\t.\t./...\t./...\t./...\t8m\t-\tno\n" +
	"lib\turl\tmain\t.\t./...\t-\t-\t8m\t-\tno\tlibraries\n"

func cell(name, status string) Check {
	return Check{Check: name, Status: status, Baseline: "-", Waiver: "none"}
}

func passing(name string, na ...string) Consumer {
	commit := "abc"
	c := Consumer{Name: name, Set: "games", Commit: &commit}
	for _, ck := range checkNames {
		st := "PASS"
		for _, n := range na {
			if n == ck {
				st = "N/A"
			}
		}
		c.Checks = append(c.Checks, cell(ck, st))
	}
	return c
}

func good() *Receipt {
	r := &Receipt{Schema: 1, Mode: "release", ReleaseTag: "v0.63.0", Complete: true}
	r.Gosx.Commit = sha
	r.Consumers = []Consumer{passing("game"), passing("nowasm", "wasm")}
	return r
}

func validate(r *Receipt) []string {
	return Validate(r, sha, "v0.63.0", ParseManifest(manifestText))
}

func wantProblem(t *testing.T, r *Receipt, substr string) {
	t.Helper()
	p := validate(r)
	for _, s := range p {
		if strings.Contains(s, substr) {
			return
		}
	}
	t.Fatalf("want a problem containing %q, got %q", substr, p)
}

func TestCompleteReceipt(t *testing.T) {
	if p := validate(good()); len(p) != 0 {
		t.Fatalf("complete receipt rejected: %q", p)
	}
}

func TestReceiptForAnotherCommit(t *testing.T) {
	r := good()
	r.Gosx.Commit = strings.Repeat("a", 40)
	wantProblem(t, r, "receipt is for GoSX commit")
}

func TestReceiptForAnotherTag(t *testing.T) {
	r := good()
	r.ReleaseTag = "v0.62.0"
	wantProblem(t, r, "receipt is for release")
}

func TestDirtyAndPartialAndMode(t *testing.T) {
	r := good()
	r.Gosx.Dirty, r.Partial, r.Mode = true, true, "check"
	wantProblem(t, r, "local edits")
	wantProblem(t, r, "partial run")
	wantProblem(t, r, "mode")
}

func TestFetchFailureIsSkipEverywhere(t *testing.T) {
	r := good()
	c := passing("game")
	c.Commit = nil
	for i := range c.Checks {
		c.Checks[i].Status = "SKIP"
		c.Checks[i].Detail = "clone/fetch failed"
	}
	r.Consumers[0] = c
	wantProblem(t, r, "fetch failed")
	wantProblem(t, r, "game build: status SKIP")
}

func TestBudgetExhaustionSkip(t *testing.T) {
	r := good()
	r.Consumers[1].Checks[3].Status = "SKIP"
	r.Consumers[1].Checks[3].Detail = "time budget 3600s spent"
	wantProblem(t, r, "nowasm test: status SKIP (time budget")
}

func TestMissingConsumer(t *testing.T) {
	r := good()
	r.Consumers = r.Consumers[:1]
	wantProblem(t, r, "required consumer nowasm has no result")
}

func TestLibraryOnlyRequiredWhenSelected(t *testing.T) {
	if p := validate(good()); len(p) != 0 {
		t.Fatal(p)
	}
	r := good()
	lib := passing("lib", "vet", "test", "wasm")
	r.Consumers = append(r.Consumers, lib)
	if p := validate(r); len(p) != 0 {
		t.Fatalf("selected library rejected: %q", p)
	}
	r.Consumers[2].Checks[1].Status = "FAIL"
	wantProblem(t, r, "lib build: FAIL without a waiver")
}

func TestFailureWithFailedBaselineNeedsWaiver(t *testing.T) {
	r := good()
	r.Consumers[0].Checks[3].Status = "FAIL"
	r.Consumers[0].Checks[3].Baseline = "FAIL"
	wantProblem(t, r, "game test: FAIL without a waiver (baseline FAIL)")
}

func TestUnexpiredWaiverPasses(t *testing.T) {
	r := good()
	exp := "v0.64.0"
	r.Consumers[0].Checks[3].Status = "FAIL"
	r.Consumers[0].Checks[3].Waiver = "waived"
	r.Waivers = []Waiver{{Consumer: "game", Check: "test", Expires: &exp}}
	if p := validate(r); len(p) != 0 {
		t.Fatalf("unexpired waiver rejected: %q", p)
	}
}

func TestExpiredWaiver(t *testing.T) {
	for _, exp := range []string{"v0.63.0", "v0.62.9", "v0.2.99", "soon"} {
		r := good()
		e := exp
		r.Consumers[0].Checks[3].Status = "FAIL"
		r.Consumers[0].Checks[3].Waiver = "waived"
		r.Waivers = []Waiver{{Consumer: "game", Check: "test", Expires: &e}}
		wantProblem(t, r, "expired")
	}
	r := good()
	r.Consumers[0].Checks[3].Status = "FAIL"
	r.Consumers[0].Checks[3].Waiver = "waived"
	r.Waivers = []Waiver{{Consumer: "game", Check: "test"}}
	wantProblem(t, r, "expired")
}

func TestNotApplicableMustMatchManifest(t *testing.T) {
	r := good()
	r.Consumers[0].Checks[4].Status = "N/A" // game defines a wasm check
	wantProblem(t, r, "marked N/A but the manifest defines it")
}

func TestRecordedProblemsReject(t *testing.T) {
	r := good()
	r.Complete = false
	wantProblem(t, r, "unresolved problem")
}

func TestAllSelectionRequiresLibrary(t *testing.T) {
	r := good()
	r.Selection = "all"
	wantProblem(t, r, "lib")
	r.Selection = "games"
	if p := validate(r); len(p) != 0 {
		t.Fatalf("games-selection receipt wrongly requires libraries: %q", p)
	}
}
