package runtimebundle

import (
	"regexp"
	"strings"

	esbuild "github.com/evanw/esbuild/pkg/api"
)

// The chunks listed here, each one closure of its own, ship without the
// function declarations nothing in the chunk names. The minifier keeps them,
// because it cannot tell that no other script reaches into a chunk.
var deadFunctionChunks = map[string]bool{
	"bootstrap.js":                           true,
	"bootstrap-feature-scene3d-webgl.js":     true,
	"bootstrap-feature-scene3d-webgpu.js":    true,
	"bootstrap-feature-scene3d-compute.js":   true,
	"bootstrap-feature-scene3d-ocean-fft.js": true,
}

var functionHead = regexp.MustCompile(`^([ \t]*)(?:async )?function ([A-Za-z_][A-Za-z0-9_]*)\s*\(`)

var codeWord = regexp.MustCompile(`[A-Za-z_$][A-Za-z0-9_$]*`)

// dropDeadFunctions blanks each function declaration whose name occurs nowhere
// else in code, repeating until nothing more falls away. Any other occurrence
// keeps a function, in a string too; only whole-line comments do not count.
// Line numbers stay, so source maps still hold.
func dropDeadFunctions(code string) string {
	lines := strings.Split(code, "\n")
	count := func(rows []string, into map[string]int, by int) {
		for _, row := range rows {
			if strings.HasPrefix(strings.TrimSpace(row), "//") && !strings.Contains(row, "${") {
				continue
			}
			for _, word := range codeWord.FindAllString(row, -1) {
				into[word] += by
			}
		}
	}
	uses := map[string]int{}
	count(lines, uses, 1)
	for removed := true; removed; {
		removed = false
		for i := 0; i < len(lines); i++ {
			head := functionHead.FindStringSubmatch(lines[i])
			if head == nil {
				continue
			}
			end := functionEnd(lines, i, head[1])
			if end < 0 {
				continue
			}
			own := map[string]int{}
			count(lines[i:end+1], own, 1)
			if uses[head[2]] > own[head[2]] {
				continue
			}
			count(lines[i:end+1], uses, -1)
			for row := i; row <= end; row++ {
				lines[row] = ""
			}
			removed = true
		}
	}
	return strings.Join(lines, "\n")
}

// functionEnd returns the last line of the declaration that starts at first,
// or -1 unless those lines parse as one whole piece of code on their own.
func functionEnd(lines []string, first int, indent string) int {
	whole := func(last int) bool {
		result := esbuild.Transform(strings.Join(lines[first:last+1], "\n"), esbuild.TransformOptions{Loader: esbuild.LoaderJS})
		return len(result.Errors) == 0
	}
	if strings.HasSuffix(strings.TrimRight(lines[first], " \t"), "}") && whole(first) {
		return first
	}
	for last := first + 1; last < len(lines); last++ {
		if strings.TrimRight(lines[last], " \t") == indent+"}" {
			if whole(last) {
				return last
			}
			return -1
		}
	}
	return -1
}
