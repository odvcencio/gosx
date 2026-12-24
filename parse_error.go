//go:build !tinygo

package gosx

import (
	gotreesitter "github.com/odvcencio/gotreesitter"
	"m31labs.dev/gosx/internal/gsxlang"
)

// ParseError describes a syntax problem in GoSX source.
type ParseError struct {
	Line    int
	Column  int
	Message string
	Snippet string
	Hint    string
}

func (e *ParseError) Error() string { return (*gsxlang.SyntaxError)(e).Error() }

// publicSyntaxError turns the syntax error of the language package into the
// ParseError that callers of this package look for. Other errors pass through.
func publicSyntaxError(err error) error {
	if syntax, ok := err.(*gsxlang.SyntaxError); ok {
		return (*ParseError)(syntax)
	}
	return err
}

// DescribeParseError returns the first syntax error in a parse tree, if any.
func DescribeParseError(root *gotreesitter.Node, source []byte, lang *gotreesitter.Language) error {
	return publicSyntaxError(gsxlang.DescribeError(root, source, lang))
}

// DescribeMissingComponents reports markup in a file where the component
// checker found no components. Transpilation also supports markup in ordinary
// Go declarations, so this additional check belongs to gosx check.
func DescribeMissingComponents(root *gotreesitter.Node, source []byte, lang *gotreesitter.Language) error {
	return publicSyntaxError(gsxlang.DescribeMissingComponents(root, source, lang))
}
