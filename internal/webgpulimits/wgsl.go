package webgpulimits

import (
	"regexp"
	"sort"
	"strings"
)

// WebGPU core limits that the runtime must stay inside. These are the
// default limits every conforming device has.
const (
	MaxStorageBuffersPerStage  = 8
	MaxStorageTexturesPerStage = 4
)

var (
	// @group(0) @binding(3) var<storage, read_write> name: ...
	reStorageBuffer = regexp.MustCompile(`@group\([^)]*\)\s*@binding\([^)]*\)\s*var\s*<\s*storage\b[^>]*>\s*(\w+)`)
	// @group(0) @binding(6) var name: texture_storage_2d<...>
	reStorageTexture = regexp.MustCompile(`@group\([^)]*\)\s*@binding\([^)]*\)\s*var\s*(?:<[^>]*>)?\s*(\w+)\s*:\s*texture_storage_\w+`)
	reEntry          = regexp.MustCompile(`@(compute|vertex|fragment)\b(?:\s*@\w+(?:\([^)]*\))?)*\s*fn\s+(\w+)`)
	reFn             = regexp.MustCompile(`\bfn\s+(\w+)\s*\(`)
	reWord           = regexp.MustCompile(`[A-Za-z_]\w*`)
)

// wgslEntry is one entry point of a WGSL module and the bindings its stage
// sees.
type wgslEntry struct {
	Stage            string
	Name             string
	StorageBuffers   []string
	StorageTextures  []string
	StorageUsedExact bool // true when counted by use, false when by declaration
}

// analyzeWGSL finds the entry points in text and counts, for each, the storage
// buffers and storage textures its stage sees.
//
// A module with one stage kind counts every storage binding it declares: with a
// "auto" layout the real count depends on code the scanner cannot always see
// (a stubbed helper does not read a binding that the shipped one does), so the
// declaration is the safe reading. A module that mixes stages counts, for each
// entry, the bindings that its code reaches through the functions it calls.
func analyzeWGSL(text string) []wgslEntry {
	text = stripWGSLComments(text)
	buffers := uniq(submatches(reStorageBuffer, text))
	textures := uniq(submatches(reStorageTexture, text))
	entries := reEntry.FindAllStringSubmatchIndex(text, -1)
	if len(entries) == 0 {
		return nil
	}
	stages := map[string]bool{}
	for _, m := range entries {
		stages[text[m[2]:m[3]]] = true
	}
	var out []wgslEntry
	fns := functionBodies(text)
	for _, m := range entries {
		e := wgslEntry{Stage: text[m[2]:m[3]], Name: text[m[4]:m[5]]}
		if len(stages) == 1 {
			e.StorageBuffers, e.StorageTextures = buffers, textures
		} else {
			reach := reachable(e.Name, fns)
			e.StorageUsedExact = true
			for _, b := range buffers {
				if reach[b] {
					e.StorageBuffers = append(e.StorageBuffers, b)
				}
			}
			for _, tx := range textures {
				if reach[tx] {
					e.StorageTextures = append(e.StorageTextures, tx)
				}
			}
		}
		out = append(out, e)
	}
	return out
}

func stripWGSLComments(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '/' && i+1 < len(s) && s[i+1] == '/' {
			for i < len(s) && s[i] != '\n' {
				i++
			}
			b.WriteByte('\n')
			continue
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

func submatches(re *regexp.Regexp, s string) []string {
	var out []string
	for _, m := range re.FindAllStringSubmatch(s, -1) {
		out = append(out, m[1])
	}
	return out
}

func uniq(in []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, s := range in {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	sort.Strings(out)
	return out
}

// functionBodies maps each WGSL function name to the identifiers its body
// uses.
func functionBodies(text string) map[string]map[string]bool {
	out := map[string]map[string]bool{}
	for _, m := range reFn.FindAllStringSubmatchIndex(text, -1) {
		name := text[m[2]:m[3]]
		open := strings.IndexByte(text[m[1]:], '{')
		if open < 0 {
			continue
		}
		start := m[1] + open
		depth := 0
		end := len(text)
		for i := start; i < len(text); i++ {
			if text[i] == '{' {
				depth++
			} else if text[i] == '}' {
				depth--
				if depth == 0 {
					end = i
					break
				}
			}
		}
		words := map[string]bool{}
		for _, w := range reWord.FindAllString(text[start:end], -1) {
			words[w] = true
		}
		out[name] = words
	}
	return out
}

func reachable(entry string, fns map[string]map[string]bool) map[string]bool {
	seen := map[string]bool{}
	var walk func(string)
	walk = func(fn string) {
		if seen[fn] {
			return
		}
		seen[fn] = true
		for w := range fns[fn] {
			if _, ok := fns[w]; ok {
				walk(w)
			}
		}
	}
	walk(entry)
	words := map[string]bool{}
	for fn := range seen {
		for w := range fns[fn] {
			words[w] = true
		}
	}
	return words
}
