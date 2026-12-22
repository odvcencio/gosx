package gsxexpr

import (
	"go/ast"
	"go/parser"
	"go/scanner"
	"go/token"
	"strings"
)

// keywordPrefix marks a selector whose name is a Go keyword, such as "map" or
// "type", while go/parser reads the expression.
const keywordPrefix = "gosx__"

// ParseExpr is go/parser.ParseExpr that also accepts a keyword as a selector
// name, as in x.map(...) or row.type. Read selector names through SelectorName.
func ParseExpr(source string) (ast.Expr, error) {
	expr, err := parser.ParseExpr(source)
	if err == nil {
		return expr, nil
	}
	if rewritten := rewriteKeywordSelectors(source); rewritten != source {
		return parser.ParseExpr(rewritten)
	}
	return nil, err
}

// SelectorName returns the authored name of a selector parsed by ParseExpr.
func SelectorName(name string) string {
	if word, ok := strings.CutPrefix(name, keywordPrefix); ok && token.IsKeyword(word) {
		return word
	}
	return name
}

func rewriteKeywordSelectors(source string) string {
	if !strings.Contains(source, ".") {
		return source
	}
	fset := token.NewFileSet()
	file := fset.AddFile("", fset.Base(), len(source))
	var scan scanner.Scanner
	scan.Init(file, []byte(source), nil, 0)
	var out strings.Builder
	copied, afterPeriod := 0, false
	for {
		pos, tok, lit := scan.Scan()
		if tok == token.EOF {
			break
		}
		if tok.IsKeyword() && afterPeriod {
			offset := file.Offset(pos)
			out.WriteString(source[copied:offset])
			out.WriteString(keywordPrefix + lit)
			copied = offset + len(lit)
		}
		afterPeriod = tok == token.PERIOD
	}
	if copied == 0 {
		return source
	}
	out.WriteString(source[copied:])
	return out.String()
}
