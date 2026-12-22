package ir

import (
	"strings"

	"m31labs.dev/gosx/island/program"
)

// annotateFloatProps marks the reads of props declared as floats. JSON writes
// 7.0 as 7, so without the declared type an island would divide it as an
// integer and disagree with the page.
func annotateFloatProps(exprs []program.Expr, fields, paths map[string]string, shadows map[string]bool) {
	if shadows["float32"] || shadows["float64"] {
		return
	}
	for i := range exprs {
		path, ok := propsReadPath(exprs, program.ExprID(i))
		if !ok {
			continue
		}
		typ := fields[path]
		if strings.Contains(path, ".") {
			typ = paths[path]
		}
		switch strings.TrimPrefix(strings.TrimPrefix(typ, "[]"), "map[string]") {
		case "float32", "float64":
			exprs[i].Value = program.IndexFloat
		}
	}
}

// propsReadPath returns "A.B" for the read props.A.B.
func propsReadPath(exprs []program.Expr, id program.ExprID) (string, bool) {
	if name, ok := directPropsField(exprs, id); ok {
		return name, true
	}
	if int(id) >= len(exprs) {
		return "", false
	}
	expr := exprs[id]
	if expr.Op != program.OpIndex || len(expr.Operands) != 2 || int(expr.Operands[1]) >= len(exprs) || expr.Operands[0] >= id {
		return "", false
	}
	field := exprs[expr.Operands[1]]
	if field.Op != program.OpLitString {
		return "", false
	}
	outer, ok := propsReadPath(exprs, expr.Operands[0])
	if !ok {
		return "", false
	}
	return outer + "." + field.Value, true
}
