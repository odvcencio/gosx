//go:build !tinygo

package ir

import (
	"fmt"
	"go/ast"
	"go/parser"
	"strings"

	gotreesitter "github.com/odvcencio/gotreesitter"
)

func (l *lowerer) readInlineIslandHandler(n *gotreesitter.Node, attr *Attr, inlineElement bool) {
	source := strings.TrimSpace(attr.Expr)
	if !strings.HasPrefix(source, "func") && !strings.HasPrefix(source, "(") {
		return
	}
	expr, err := parser.ParseExpr(source)
	if err != nil {
		l.errorf(n, "invalid inline island handler for %s: %v", attr.Name, err)
		return
	}
	fn, ok := ast.Unparen(expr).(*ast.FuncLit)
	if !ok {
		return
	}
	if !inlineElement {
		l.errorf(n, "place inline island handler %s on an HTML element; pass a named handler to a component", attr.Name)
		return
	}
	if _, ok := islandEventType(attr.Name); !ok {
		l.errorf(n, "inline island handler event %q is not supported", attr.Name)
		return
	}
	if len(fn.Type.Params.List) != 0 || fn.Type.Results != nil && len(fn.Type.Results.List) != 0 {
		l.errorf(n, "inline island handler for %s must use func() without parameters or results", attr.Name)
		return
	}
	statements := make([]string, 0, len(fn.Body.List))
	for _, statement := range fn.Body.List {
		statements = append(statements, source[statement.Pos()-1:statement.End()-1])
	}
	// The colon keeps this binding out of the Go identifier namespace.
	name := fmt.Sprintf("__gosx_inline_event:%d:%d", attr.Span.StartLine, attr.Span.StartCol)
	attr.InlineHandler = &HandlerInfo{Name: name, Statements: statements}
	attr.Expr = source[fn.Pos()-1 : fn.End()-1]
}
