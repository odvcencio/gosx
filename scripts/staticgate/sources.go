package main

import (
	"bytes"
	"errors"
	"fmt"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"slices"
	"strings"
)

// generatedPath lists the files that may carry a "Code generated" line.
const generatedPath = "scripts/staticgate/generated.txt"

// checkSources refuses what would hide findings in a whole file from the gate.
func checkSources(root string) error {
	listed, err := os.ReadFile(generatedPath)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	allowed := map[string]bool{}
	for _, line := range strings.Split(string(listed), "\n") {
		if line != "" && !strings.HasPrefix(line, "#") {
			allowed[line] = true
		}
	}
	names, err := output("git", "-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "*.go")
	if err != nil {
		return err
	}
	var problems []string
	marked := map[string]bool{}
	for _, name := range strings.Split(string(names), "\x00") {
		if name == "" || ignored(name) {
			continue
		}
		data, err := os.ReadFile(name)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		} else if err != nil {
			return err
		}
		if isGenerated(data) {
			marked[name] = true
			if !allowed[name] {
				problems = append(problems, fmt.Sprintf("%s has a \"Code generated ... DO NOT EDIT.\" line, which hides findings in it. "+
					"Remove the line, or, if a generator writes the file, add the path to %s.", name, generatedPath))
			}
		}
		for _, line := range fileIgnores(name, data) {
			problems = append(problems, fmt.Sprintf("%s:%d: //lint:file-ignore hides findings in the whole file. "+
				"Use //lint:ignore <check> <reason> on the line above each finding.", name, line))
		}
	}
	for name := range allowed {
		if !marked[name] {
			problems = append(problems, fmt.Sprintf("%s lists %s, which has no \"Code generated\" line: remove it from the list.", generatedPath, name))
		}
	}
	if len(problems) == 0 {
		return nil
	}
	slices.Sort(problems)
	return errors.New(strings.Join(problems, "\n"))
}

// ignored reports whether the go command leaves the file out of ./... patterns.
func ignored(name string) bool {
	parts := strings.Split(name, "/")
	return slices.ContainsFunc(parts, func(part string) bool {
		return part == "testdata" || part == "vendor" || strings.HasPrefix(part, ".") || strings.HasPrefix(part, "_")
	})
}

// isGenerated follows staticcheck, which accepts the marker on any line.
func isGenerated(data []byte) bool {
	for _, line := range bytes.Split(data, []byte("\n")) {
		line = bytes.TrimSuffix(line, []byte("\r"))
		if bytes.HasPrefix(line, []byte("// Code generated ")) && bytes.HasSuffix(line, []byte(" DO NOT EDIT.")) ||
			string(line) == "// Created by cgo - DO NOT EDIT" {
			return true
		}
	}
	return false
}

// fileIgnores returns the lines of the file-ignore directives.
func fileIgnores(name string, data []byte) []int {
	const directive = "//lint:file-ignore"
	if !bytes.Contains(data, []byte(directive)) {
		return nil
	}
	fset := token.NewFileSet()
	// A file that does not parse fails the analysis anyway.
	file, _ := parser.ParseFile(fset, name, data, parser.ParseComments)
	if file == nil {
		return nil
	}
	var lines []int
	for _, group := range file.Comments {
		for _, c := range group.List {
			if strings.HasPrefix(c.Text, directive) {
				lines = append(lines, fset.Position(c.Pos()).Line)
			}
		}
	}
	return lines
}

// exported reports whether the declaration on the line is exported to the host,
// which staticcheck does not count as a use outside cgo.
func exported(path string, line int) bool {
	data, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	lines := strings.Split(string(data), "\n")
	for i := min(line-2, len(lines)-1); i >= 0 && strings.HasPrefix(lines[i], "//"); i-- {
		if strings.HasPrefix(lines[i], "//export ") || strings.HasPrefix(lines[i], "//go:export ") {
			return true
		}
	}
	return false
}
