package textmodel

import "strings"

// Document is the interface for a mutable text document.
// LocalDocument provides local-only storage; CRDTDocument is driven by an
// external sequence-CRDT operation source.
type Document interface {
	Insert(pos Position, text string)
	Delete(rng Range)
	Replace(rng Range, text string)
	Content() string
	Line(n int) string
	LineCount() int
	Version() int
}

// LocalDocument is a mutable text document stored as a line array.
type LocalDocument struct {
	lines   [][]byte
	version int
}

// NewDocument creates a local document from initial content.
func NewDocument(content string) *LocalDocument {
	var lines [][]byte
	if content == "" {
		lines = [][]byte{{}}
	} else {
		for _, l := range strings.Split(content, "\n") {
			lines = append(lines, []byte(l))
		}
	}
	return &LocalDocument{lines: lines}
}

func (d *LocalDocument) LineCount() int { return len(d.lines) }
func (d *LocalDocument) Version() int   { return d.version }

func (d *LocalDocument) Line(n int) string {
	if n < 0 || n >= len(d.lines) {
		return ""
	}
	return string(d.lines[n])
}

func (d *LocalDocument) Content() string {
	parts := make([]string, len(d.lines))
	for i, l := range d.lines {
		parts[i] = string(l)
	}
	return strings.Join(parts, "\n")
}

func (d *LocalDocument) Insert(pos Position, text string) {
	if pos.Line < 0 || pos.Line >= len(d.lines) {
		return
	}
	line := d.lines[pos.Line]
	col := pos.Col
	if col < 0 {
		col = 0
	}
	if col > len(line) {
		col = len(line)
	}

	inserted := []byte(text)
	newLines := strings.Split(string(inserted), "\n")

	if len(newLines) == 1 {
		d.lines[pos.Line] = append(line[:col:col], append(inserted, line[col:]...)...)
	} else {
		before := make([]byte, col)
		copy(before, line[:col])
		after := make([]byte, len(line)-col)
		copy(after, line[col:])

		firstLine := append(before, []byte(newLines[0])...)
		lastLine := append([]byte(newLines[len(newLines)-1]), after...)

		replacement := make([][]byte, 0, len(newLines))
		replacement = append(replacement, firstLine)
		for i := 1; i < len(newLines)-1; i++ {
			replacement = append(replacement, []byte(newLines[i]))
		}
		replacement = append(replacement, lastLine)

		newDoc := make([][]byte, 0, len(d.lines)+len(newLines)-1)
		newDoc = append(newDoc, d.lines[:pos.Line]...)
		newDoc = append(newDoc, replacement...)
		newDoc = append(newDoc, d.lines[pos.Line+1:]...)
		d.lines = newDoc
	}
	d.version++
}

func (d *LocalDocument) Delete(rng Range) {
	if rng.Empty() {
		return
	}
	if !d.validRange(rng) {
		return
	}
	startLine := d.lines[rng.Start.Line]
	endLine := d.lines[rng.End.Line]

	startCol := rng.Start.Col
	if startCol < 0 {
		startCol = 0
	}
	if startCol > len(startLine) {
		startCol = len(startLine)
	}
	endCol := rng.End.Col
	if endCol < 0 {
		endCol = 0
	}
	if endCol > len(endLine) {
		endCol = len(endLine)
	}
	if rng.Start.Line == rng.End.Line && startCol > endCol {
		return
	}

	merged := make([]byte, 0, startCol+len(endLine)-endCol)
	merged = append(merged, startLine[:startCol]...)
	merged = append(merged, endLine[endCol:]...)

	newDoc := make([][]byte, 0, len(d.lines)-(rng.End.Line-rng.Start.Line))
	newDoc = append(newDoc, d.lines[:rng.Start.Line]...)
	newDoc = append(newDoc, merged)
	newDoc = append(newDoc, d.lines[rng.End.Line+1:]...)
	d.lines = newDoc
	d.version++
}

func (d *LocalDocument) Replace(rng Range, text string) {
	if !d.validRange(rng) {
		return
	}
	d.Delete(rng)
	d.Insert(rng.Start, text)
}

func (d *LocalDocument) validRange(rng Range) bool {
	if rng.End.Before(rng.Start) {
		return false
	}
	return rng.Start.Line >= 0 && rng.Start.Line < len(d.lines) && rng.End.Line >= 0 && rng.End.Line < len(d.lines)
}
