// Package gsxexpr contains syntax shared by GoSX expression consumers.
package gsxexpr

import (
	"go/ast"
	"go/parser"
	"strings"
)

// SplitTernary splits an outermost cond ? yes : no expression. The slices
// point into the authored source. Quoted strings, comments, and nested Go
// delimiters can contain punctuation without affecting the split.
func SplitTernary(source string) (cond, yes, no string, ok bool) {
	if strings.IndexByte(source, '?') < 0 {
		return "", "", "", false
	}
	depth, questions := 0, 0
	first := -1
	for i := 0; i < len(source); i++ {
		switch source[i] {
		case '(', '[', '{':
			depth++
		case ')', ']', '}':
			depth--
		case '"', '\'', '`':
			end := closingQuote(source, i)
			if end < 0 {
				return "", "", "", false
			}
			i = end
		case '/':
			if i+1 == len(source) {
				continue
			}
			switch source[i+1] {
			case '/':
				end := strings.IndexByte(source[i+2:], '\n')
				if end < 0 {
					return "", "", "", false
				}
				i += end + 2
			case '*':
				end := strings.Index(source[i+2:], "*/")
				if end < 0 {
					return "", "", "", false
				}
				i += end + 3
			}
		case '?':
			if depth == 0 {
				if first < 0 {
					first = i
				}
				questions++
			}
		case ':':
			if depth != 0 || first < 0 {
				continue
			}
			questions--
			if questions == 0 {
				cond = strings.TrimSpace(source[:first])
				yes = strings.TrimSpace(source[first+1 : i])
				no = strings.TrimSpace(source[i+1:])
				return cond, yes, no, cond != "" && yes != "" && no != ""
			}
		}
	}
	return "", "", "", false
}

func closingQuote(source string, start int) int {
	quote := source[start]
	for i := start + 1; i < len(source); i++ {
		switch source[i] {
		case '\\':
			if quote != '`' {
				i++
			}
		case quote:
			return i
		}
	}
	return -1
}

// IsNil reports whether a branch is the literal nil, with optional parentheses.
func IsNil(source string) bool {
	if !strings.Contains(source, "nil") {
		return false
	}
	if strings.Contains(source, "//") || strings.Contains(source, "/*") {
		expr, err := parser.ParseExpr(source)
		if err != nil {
			return false
		}
		ident, ok := ast.Unparen(expr).(*ast.Ident)
		return ok && ident.Name == "nil"
	}
	source = strings.TrimSpace(source)
	for len(source) >= 2 && source[0] == '(' && source[len(source)-1] == ')' {
		source = strings.TrimSpace(source[1 : len(source)-1])
	}
	return source == "nil"
}
