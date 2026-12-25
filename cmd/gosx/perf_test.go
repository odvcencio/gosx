package main

import (
	"reflect"
	"testing"
)

func TestInterspersedPerfArgsMovesFlagsBeforeURLs(t *testing.T) {
	got := interspersedPerfArgs([]string{
		"http://localhost:3000/",
		"--mobile", "pixel7",
		"--backend", "webgpu",
		"--recovery-retries", "2",
		"http://localhost:3000/scene",
		"--throttle=4",
		"--coverage",
		"--fail-on-inconclusive",
		"--budget", "perf-budget.json",
	})
	want := []string{
		"--mobile", "pixel7",
		"--backend", "webgpu",
		"--recovery-retries", "2",
		"--throttle=4",
		"--coverage",
		"--fail-on-inconclusive",
		"--budget", "perf-budget.json",
		"http://localhost:3000/",
		"http://localhost:3000/scene",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("interspersedPerfArgs() = %#v, want %#v", got, want)
	}
}

func TestInterspersedPerfArgsStopsAtSeparator(t *testing.T) {
	got := interspersedPerfArgs([]string{
		"--json",
		"--",
		"http://localhost:3000/",
		"--not-a-flag",
	})
	want := []string{
		"--json",
		"http://localhost:3000/",
		"--not-a-flag",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("interspersedPerfArgs() = %#v, want %#v", got, want)
	}
}

func TestBudgetTimingSamples(t *testing.T) {
	for in, want := range map[int]int{0: 3, 1: 1, 5: 5, -2: 1} {
		if got := budgetTimingSamples(in); got != want {
			t.Errorf("budgetTimingSamples(%d) = %d, want %d", in, got, want)
		}
	}
}
