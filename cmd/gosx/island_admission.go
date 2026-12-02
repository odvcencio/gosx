package main

import (
	"fmt"
	"strings"
	"time"

	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/island/aot"
)

func validateIslandsBackend(backend string) error {
	switch strings.ToLower(strings.TrimSpace(backend)) {
	case "", "auto", "vm", "wasm", "aot":
		return nil
	default:
		return fmt.Errorf("build.islands.backend must be auto, vm, wasm, or aot")
	}
}

func admitBuildIslands(programs []*IslandProgramSource, backend string, check func(*ir.Program, int) (aot.Unit, error)) error {
	_, err := admitAndLinkBuildIslands(programs, backend, check, nil)
	return err
}

func admitAndLinkBuildIslands(
	programs []*IslandProgramSource,
	backend string,
	check func(*ir.Program, int) (aot.Unit, error),
	link func([]aot.Unit) (aot.Artifact, error),
) (map[*IslandProgramSource]aot.Artifact, error) {
	if err := validateIslandsBackend(backend); err != nil {
		return nil, err
	}
	normalized := strings.ToLower(strings.TrimSpace(backend))
	if normalized == "" {
		normalized = "auto"
	}
	if normalized == "vm" || normalized == "wasm" {
		return nil, nil
	}
	if check == nil {
		return nil, nil
	}
	start := time.Now()
	admitted := 0
	var artifacts map[*IslandProgramSource]aot.Artifact
	if link != nil {
		artifacts = make(map[*IslandProgramSource]aot.Artifact, len(programs))
	}
	for _, candidate := range programs {
		if candidate == nil {
			continue
		}
		unit, err := check(candidate.Candidate, candidate.ComponentIndex)
		if err != nil {
			if normalized == "aot" {
				return nil, fmt.Errorf("aot backend: island %s is not AOT-eligible: %w", candidate.Name, err)
			}
			fmt.Printf("  Island %s: VM (%v)\n", candidate.Name, err)
			continue
		}
		if link != nil {
			artifact, err := link([]aot.Unit{unit})
			if err != nil {
				if normalized == "aot" {
					return nil, fmt.Errorf("aot backend: island %s failed AOT link: %w", candidate.Name, err)
				}
				fmt.Printf("  Island %s: VM (%v)\n", candidate.Name, err)
				continue
			}
			artifacts[candidate] = artifact
		}
		candidate.Contract = &unit.Contract
		admitted++
	}
	fmt.Printf("  Island admission: %d/%d AOT islands in %s\n", admitted, len(programs), time.Since(start))
	return artifacts, nil
}
