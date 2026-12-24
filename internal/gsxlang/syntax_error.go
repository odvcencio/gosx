//go:build !tinygo

package gsxlang

import (
	"fmt"
	"strings"

	gotreesitter "github.com/odvcencio/gotreesitter"
)

// SyntaxError describes a syntax problem in GoSX source. gosx.ParseError has the
// same fields; package gosx converts one into the other.
type SyntaxError struct {
	Line    int
	Column  int
	Message string
	Snippet string
	Hint    string
}

func (e *SyntaxError) Error() string {
	if e == nil {
		return ""
	}
	message := fmt.Sprintf("%d:%d: %s", e.Line, e.Column, e.Message)
	if e.Snippet != "" {
		message += fmt.Sprintf("\n    %s\n    %s^", e.Snippet, caretPadding(e.Snippet, e.Column))
	}
	if e.Hint != "" {
		message += "\n    hint: " + e.Hint
	}
	return message
}

// RequirePackageClause rejects a source file that does not open with a
// package clause.
//
// Go requires a package clause in every file. The grammar does not, and the
// parser reports no error node for a file without one. Text such as
// "not a valid gsx file" lexes as a run of bare identifiers and yields a clean
// source_file. Callers read a compile error as the signal that input is bad,
// so check the structure here.
//
// gotreesitter made this check necessary at v0.35.0. Before that release the
// Go grammar approximated automatic semicolon insertion inside the lexer DFA,
// and the approximation produced an error node on such input by accident. The
// external _automatic_semicolon scanner that replaced it is byte-strict and
// accepts the same input.
func RequirePackageClause(root *gotreesitter.Node, lang *gotreesitter.Language) error {
	if root == nil || lang == nil {
		return nil
	}
	if root.Type(lang) != "source_file" {
		return nil
	}
	for i := 0; i < root.NamedChildCount(); i++ {
		child := root.NamedChild(i)
		if child == nil {
			continue
		}
		switch child.Type(lang) {
		case "comment":
			// Comments are extras. Skip them and keep looking.
			continue
		case "package_clause":
			return nil
		default:
			return &SyntaxError{
				Line:    int(child.StartPoint().Row) + 1,
				Column:  int(child.StartPoint().Column) + 1,
				Message: "expected a package clause before " + child.Type(lang),
			}
		}
	}
	// A file of only comments or whitespace has no package clause either.
	if root.NamedChildCount() > 0 || root.EndByte() > root.StartByte() {
		return &SyntaxError{
			Line:    1,
			Column:  1,
			Message: "expected a package clause",
		}
	}
	return nil
}

// DescribeError returns the first syntax error in a parse tree, if any.
func DescribeError(root *gotreesitter.Node, source []byte, lang *gotreesitter.Language) error {
	if root == nil || !root.HasError() {
		return nil
	}

	node := firstParseProblem(root)
	if node == nil {
		// The tree reports an error but holds no reachable ERROR or MISSING
		// node. Healthy parse tables do not produce this shape; tables from a
		// mismatched grammar blob do (gosx#139). Say so, because a bare
		// "parse error in source" sends people bisecting their markup when
		// the source is fine.
		return fmt.Errorf("parse error in source (no error node found — if a grammar blob override is staged, it may not match this gosx version)")
	}

	point := node.StartPoint()
	line := int(point.Row) + 1
	column := int(point.Column) + 1
	nodeType := node.Type(lang)
	text := strings.TrimSpace(node.Text(source))
	snippet := sourceLine(source, point.Row)

	if shouldApproximateParsePoint(node, text) {
		line, column, snippet, text = approximateParsePoint(node, text, source)
	}

	switch {
	case node.IsMissing():
		return &SyntaxError{
			Line:    line,
			Column:  column,
			Message: fmt.Sprintf("missing %s", nodeType),
			Snippet: snippet,
		}
	case node.IsError():
		msg := "unexpected syntax"
		if text != "" {
			msg = fmt.Sprintf("unexpected syntax near %q", text)
		} else if nodeType != "" {
			msg = fmt.Sprintf("unexpected %s", nodeType)
		}
		return &SyntaxError{
			Line:    line,
			Column:  column,
			Message: msg,
			Snippet: snippet,
		}
	default:
		return &SyntaxError{
			Line:    line,
			Column:  column,
			Message: "parse error in source",
			Snippet: snippet,
		}
	}
}

func firstParseProblem(n *gotreesitter.Node) *gotreesitter.Node {
	if n == nil {
		return nil
	}
	if n.IsError() || n.IsMissing() {
		return n
	}
	for i := 0; i < n.ChildCount(); i++ {
		child := n.Child(i)
		if child == nil || !child.HasError() && !child.IsError() && !child.IsMissing() {
			continue
		}
		if problem := firstParseProblem(child); problem != nil {
			return problem
		}
	}
	return nil
}

func sourceLine(source []byte, row uint32) string {
	lines := strings.Split(string(source), "\n")
	if int(row) >= len(lines) {
		return ""
	}
	return strings.TrimRight(lines[row], "\r")
}

func shouldApproximateParsePoint(node *gotreesitter.Node, text string) bool {
	if node == nil {
		return false
	}
	return node.IsError() &&
		node.ChildCount() > 0 &&
		strings.Contains(text, "\n")
}

func approximateParsePoint(node *gotreesitter.Node, text string, source []byte) (line int, column int, snippet string, excerpt string) {
	baseRow := 0
	if node != nil {
		baseRow = int(node.StartPoint().Row)
	}
	lines := strings.Split(strings.TrimRight(text, "\r\n\t "), "\n")
	if len(lines) == 0 {
		return baseRow + 1, 1, sourceLine(source, uint32(baseRow)), ""
	}

	target := len(lines) - 1
	for i := len(lines) - 1; i >= 0; i-- {
		trimmed := strings.TrimSpace(lines[i])
		if trimmed == "" {
			continue
		}
		if trimmed == "}" || trimmed == "{" || trimmed == ")" || trimmed == "]" {
			continue
		}
		target = i
		break
	}

	sourceRow := baseRow + target
	snippet = sourceLine(source, uint32(sourceRow))
	if snippet == "" {
		snippet = strings.TrimRight(lines[target], "\r")
	}
	trimmedSnippet := strings.TrimRight(snippet, "\r")
	trimmedLine := strings.TrimRight(lines[target], "\r")
	trimmedLine = strings.TrimRight(trimmedLine, " \t")
	column = len([]rune(trimmedLine))
	if column == 0 {
		column = 1
	}

	excerpt = strings.TrimSpace(lines[target])
	if excerpt == "" {
		excerpt = strings.TrimSpace(trimmedSnippet)
	}

	return sourceRow + 1, column, trimmedSnippet, excerpt
}

func caretPadding(snippet string, column int) string {
	if column <= 1 || snippet == "" {
		return ""
	}
	width := 0
	for _, r := range snippet {
		if width >= column-1 {
			break
		}
		if r == '\t' {
			width += 4
			continue
		}
		width++
	}
	if width <= 0 {
		return ""
	}
	return strings.Repeat(" ", width)
}
