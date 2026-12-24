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

// eachCodeWord calls yield for every identifier-like word of row.
func eachCodeWord(row string, yield func(string)) {
	start := -1
	for i := 0; i < len(row); i++ {
		c := row[i]
		letter := c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c == '_' || c == '$'
		switch {
		case start < 0 && letter:
			start = i
		case start >= 0 && !letter && (c < '0' || c > '9'):
			yield(row[start:i])
			start = -1
		}
	}
	if start >= 0 {
		yield(row[start:])
	}
}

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
			eachCodeWord(row, func(word string) { into[word] += by })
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
			// Parsing is slow, so first rule out the functions that are named
			// outside the longest range the parse could accept.
			widest := map[string]int{}
			count(lines[i:max(i, closingLine(lines, i, head[1]))+1], widest, 1)
			if uses[head[2]] > widest[head[2]] {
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
	if last := closingLine(lines, first, indent); last >= 0 && whole(last) {
		return last
	}
	return -1
}

// closingLine returns the first line below first that holds only the closing
// brace at the given indentation, or -1.
func closingLine(lines []string, first int, indent string) int {
	for last := first + 1; last < len(lines); last++ {
		if strings.TrimRight(lines[last], " \t") == indent+"}" {
			return last
		}
	}
	return -1
}
