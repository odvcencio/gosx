package dev

import (
	"bytes"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/constant"
	"go/token"
	"math"
	"math/big"
	"strconv"
	"strings"

	"m31labs.dev/gosx/internal/studiomotion"
)

type studioEnum struct {
	names, values []string
}

var motionEnums = map[string]studioEnum{
	"easeKind":      {[]string{"EaseLinear", "EaseInPow", "EaseOutPow", "EaseInOutPow", "EaseCubicBezier", "EaseSteps", "EaseInBack", "EaseOutBack", "EaseInOutBack"}, nil},
	"staggerOrigin": {[]string{"FromFirst", "FromLast", "FromCenter", "FromIndex"}, nil},
	"axis":          {[]string{"AxisX", "AxisY"}, []string{"x", "y"}},
	"reducedMotion": {[]string{"ReducedMotionSkip", "ReducedMotionFade", "ReducedMotionStatic"}, []string{"skip", "fade", "static"}},
	"arity":         {[]string{"ArityScalar", "ArityVec2", "ArityVec3", "ArityVec4", "ArityQuat", "ArityColor"}, nil},
	"interp":        {[]string{"InterpLinear", "InterpStep", "InterpCubicSpline", "InterpSlerp"}, nil},
}

func (e studioEnum) index(value any) int {
	if str, ok := value.(string); ok {
		for i, name := range e.names {
			if str == name || i < len(e.values) && str == e.values[i] {
				return i
			}
		}
	} else if e.values == nil {
		if n, ok := studioJSON(value).(float64); ok && math.Trunc(n) == n && n >= 0 && n < float64(len(e.names)) {
			return int(n)
		}
	}
	return -1
}

func (e studioEnum) value(i int) any {
	if e.values != nil {
		return e.values[i]
	}
	return float64(i)
}

func motionNumber(expr ast.Expr) (float64, bool) {
	if lit, ok := expr.(*ast.BasicLit); ok && (lit.Kind == token.INT || lit.Kind == token.FLOAT) {
		if n, err := strconv.ParseFloat(lit.Value, 64); err == nil && lit.Kind == token.FLOAT {
			return n, true
		}
		if n, err := strconv.ParseInt(lit.Value, 0, 64); err == nil {
			return float64(n), true
		}
	}
	if unary, ok := expr.(*ast.UnaryExpr); ok && (unary.Op == token.ADD || unary.Op == token.SUB) {
		if n, ok := motionNumber(unary.X); ok {
			if unary.Op == token.SUB {
				n = -n
			}
			return n, true
		}
	}
	return 0, false
}

func numberValue(value any, integral bool) (float64, error) {
	n, ok := studioJSON(value).(float64)
	if !ok || math.IsNaN(n) || math.IsInf(n, 0) || integral && math.Trunc(n) != n {
		return 0, fmt.Errorf("%w: invalid numeric motion value", ErrStudioNonLiteral)
	}
	return n, nil
}

func studioDurationScale(kind string) int64 {
	if kind == "milliseconds" {
		return 1e6
	}
	return 1e9
}

func durationValue(s *studiomotion.Source, expr ast.Expr) (coefficient ast.Expr, nanos, scale int64, ok bool) {
	expr = unwrapMotionExpr(expr)
	if n, ok := durationConstant(expr); ok {
		return expr, n, 1, true
	}
	unit := expr
	if b, ok := expr.(*ast.BinaryExpr); ok && b.Op == token.MUL {
		coefficient, unit = b.X, b.Y
		if _, ok := durationConstant(coefficient); !ok {
			coefficient, unit = b.Y, b.X
		}
	}
	sel, ok := unwrapMotionExpr(unit).(*ast.SelectorExpr)
	if !ok || !s.IsPackage(sel.X, "time") {
		return nil, 0, 0, false
	}
	scale = map[string]int64{"Nanosecond": 1, "Microsecond": 1e3, "Millisecond": 1e6, "Second": 1e9, "Minute": 60e9, "Hour": 3600e9}[sel.Sel.Name]
	if scale == 0 {
		return nil, 0, 0, false
	}
	n := int64(1)
	if coefficient != nil {
		if n, ok = durationConstant(coefficient); !ok {
			return nil, 0, 0, false
		}
	}
	product := constant.BinaryOp(constant.MakeInt64(n), token.MUL, constant.MakeInt64(scale))
	nanos, ok = constant.Int64Val(product)
	return coefficient, nanos, scale, ok
}

func durationConstant(expr ast.Expr) (int64, bool) {
	expr = unwrapMotionExpr(expr)
	op := token.ADD
	if unary, ok := expr.(*ast.UnaryExpr); ok && (unary.Op == token.ADD || unary.Op == token.SUB) {
		expr, op = unwrapMotionExpr(unary.X), unary.Op
	}
	if literal, ok := expr.(*ast.BasicLit); ok && (literal.Kind == token.INT || literal.Kind == token.FLOAT) {
		value := constant.MakeFromLiteral(literal.Value, literal.Kind, 0)
		return constant.Int64Val(constant.ToInt(constant.UnaryOp(op, value, 0)))
	}
	return 0, false
}

func durationNanoseconds(kind string, value any) (int64, error) {
	encoded, err := json.Marshal(value)
	if err != nil {
		return 0, ErrStudioNonLiteral
	}
	text := string(encoded)
	approx, err := strconv.ParseFloat(text, 64)
	if err != nil || math.IsNaN(approx) || math.IsInf(approx, 0) {
		return 0, ErrStudioNonLiteral
	}
	if approx == 0 {
		mantissa := strings.SplitN(strings.ToLower(text), "e", 2)[0]
		if !strings.ContainsAny(mantissa, "123456789") {
			return 0, nil
		}
		return 0, ErrStudioNonLiteral
	}
	nanos, ok := new(big.Rat).SetString(text)
	if ok {
		nanos.Mul(nanos, new(big.Rat).SetInt64(studioDurationScale(kind)))
		if nanos.IsInt() && nanos.Num().IsInt64() {
			return nanos.Num().Int64(), nil
		}
	}
	return 0, fmt.Errorf("%w: %s duration must fit in int64 nanoseconds", ErrStudioNonLiteral, kind)
}

func unwrapMotionExpr(expr ast.Expr) ast.Expr {
	for {
		parens, ok := expr.(*ast.ParenExpr)
		if !ok {
			return expr
		}
		expr = parens.X
	}
}

func setMotionValue(s *studiomotion.Source, expr ast.Expr, kind string, expected, want any) ([]studioPatch, error) {
	expr = unwrapMotionExpr(expr)
	if enum, ok := motionEnums[kind]; ok {
		return setMotionEnum(s, expr, enum, expected, want)
	}
	switch kind {
	case "milliseconds", "seconds":
		coefficient, old, unit, ok := durationValue(s, expr)
		if !ok {
			return nil, ErrStudioNonLiteral
		}
		if !motionEqual(float64(old)/float64(studioDurationScale(kind)), expected) {
			return nil, ErrStudioConflict
		}
		nanos, err := durationNanoseconds(kind, want)
		if err != nil || nanos == old {
			return nil, err
		}
		if nanos%unit != 0 {
			return motionToken(s, expr, strconv.FormatInt(nanos, 10))
		}
		text := strconv.FormatInt(nanos/unit, 10)
		if coefficient == nil {
			pos := s.Offset(expr.Pos())
			return []studioPatch{{start: pos, end: pos, text: text + " * "}}, nil
		}
		return motionToken(s, unwrapMotionExpr(coefficient), text)
	case "frames", "trackFrames":
		frames, ok := studioJSON(want).([]any)
		if !ok {
			return nil, ErrStudioNonLiteral
		}
		lit := studiomotion.Literal(expr)
		if lit == nil {
			return nil, ErrStudioNonLiteral
		}
		return spliceMotionFrames(s, expr, kind == "trackFrames", StudioEdit{Expected: expected, Value: frames, DeleteCount: len(lit.Elts)})
	case "ease", "trackEase":
		return setMotionEase(s, expr, kind, expected, want)
	case "trackValue", "trackTangent":
		return setTrackValue(s, expr, kind, expected, want)
	case "labels", "durationLabels":
		return setMotionLabels(s, expr, kind, expected, want)
	case "scenes", "grid", "value", "inTangent", "outTangent":
		if kind == "scenes" || kind == "grid" || motionElements(s, expr) != nil {
			return setMotionElements(s, expr, kind, expected, want)
		}
		kind = "float"
	}

	old, err := readMotionValue(s, expr, kind)
	if err != nil {
		return nil, err
	}
	if !motionEqual(old, expected) {
		return nil, ErrStudioConflict
	}
	if motionEqual(old, want) {
		return nil, nil
	}
	text, err := formatMotionValue(s, kind, want)
	if err != nil {
		return nil, err
	}
	if lit, ok := expr.(*ast.BasicLit); ok && lit.Kind == token.STRING && strings.HasPrefix(lit.Value, "`") {
		if str, ok := want.(string); ok && !strings.ContainsAny(str, "`\r") {
			text = "`" + str + "`"
		}
	}
	return motionToken(s, expr, text)
}

func enumLiteral(s *studiomotion.Source, expr ast.Expr, enum studioEnum) int {
	if name := s.MotionName(expr); name != "" {
		return enum.index(name)
	}
	if str, ok := extractStringLiteral(expr); ok {
		return enum.index(str)
	}
	if n, ok := motionNumber(expr); ok {
		return enum.index(n)
	}
	return -1
}

func setMotionEnum(s *studiomotion.Source, expr ast.Expr, enum studioEnum, expected, want any) ([]studioPatch, error) {
	old := enumLiteral(s, expr, enum)
	if old < 0 {
		return nil, ErrStudioNonLiteral
	}
	if old != enum.index(expected) {
		return nil, ErrStudioConflict
	}
	next := enum.index(want)
	if next < 0 {
		return nil, ErrStudioNonLiteral
	}
	if old == next {
		return nil, nil
	}
	if s.MotionName(expr) != "" {
		if sel, ok := expr.(*ast.SelectorExpr); ok {
			start := s.Offset(sel.Sel.Pos())
			return []studioPatch{{start: start, end: s.ExprEnd(sel.Sel), text: enum.names[next]}}, nil
		}
	}
	text := strconv.Itoa(next)
	if enum.values != nil {
		text = strconv.Quote(enum.values[next])
	}
	return motionToken(s, expr, text)
}

func motionElements(s *studiomotion.Source, expr ast.Expr) []ast.Expr {
	switch e := expr.(type) {
	case *ast.CompositeLit:
		if _, ok := e.Type.(*ast.ArrayType); ok {
			if e.Elts == nil {
				return []ast.Expr{}
			}
			return e.Elts
		}
		if sel, ok := e.Type.(*ast.SelectorExpr); ok && sel.Sel.Name == "Vector3" && s.IsPackage(sel.X, "m31labs.dev/gosx/scene") {
			if len(e.Elts) == 3 && studiomotion.Key(e, "X") != nil {
				return []ast.Expr{studiomotion.Key(e, "X"), studiomotion.Key(e, "Y"), studiomotion.Key(e, "Z")}
			}
			return e.Elts
		}
	case *ast.CallExpr:
		if sel, ok := e.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "Vec3" && s.IsPackage(sel.X, "m31labs.dev/gosx/scene") {
			return e.Args
		}
	}
	return nil
}

func motionItems(value any) ([]any, bool) {
	items, ok := studioJSON(value).([]any)
	return items, ok
}

func setMotionElements(s *studiomotion.Source, expr ast.Expr, kind string, expected, want any) ([]studioPatch, error) {
	elts := motionElements(s, expr)
	if elts == nil && studiomotion.Literal(expr) == nil {
		return nil, ErrStudioNonLiteral
	}
	old, ok := motionItems(expected)
	if !ok || len(elts) != len(old) {
		return nil, ErrStudioConflict
	}
	next, ok := motionItems(want)
	if !ok || len(elts) != len(next) {
		return nil, ErrStudioNonLiteral
	}
	var patches []studioPatch
	itemKind := "float"
	if kind == "grid" {
		itemKind = "int"
	}
	if kind == "scenes" {
		itemKind = "string"
	}
	for i, elt := range elts {
		if elt == nil {
			return nil, ErrStudioNonLiteral
		}
		p, err := setMotionValue(s, elt, itemKind, old[i], next[i])
		if err != nil {
			return nil, err
		}
		patches = append(patches, p...)
	}
	return patches, nil
}

func setMotionLabels(s *studiomotion.Source, expr ast.Expr, kind string, expected, want any) ([]studioPatch, error) {
	lit := studiomotion.Literal(expr)
	old, oldOK := studioJSON(expected).(map[string]any)
	next, nextOK := studioJSON(want).(map[string]any)
	if lit == nil || !nextOK || len(lit.Elts) != len(next) {
		return nil, ErrStudioNonLiteral
	}
	if !oldOK || len(old) != len(lit.Elts) {
		return nil, ErrStudioConflict
	}
	itemKind := "float"
	if kind == "durationLabels" {
		itemKind = "milliseconds"
	}
	var patches []studioPatch
	for _, entry := range lit.Elts {
		kv, ok := entry.(*ast.KeyValueExpr)
		if !ok {
			return nil, ErrStudioNonLiteral
		}
		name, ok := extractStringLiteral(kv.Key)
		if !ok || next[name] == nil {
			return nil, ErrStudioNonLiteral
		}
		p, err := setMotionValue(s, kv.Value, itemKind, old[name], next[name])
		if err != nil {
			return nil, err
		}
		patches = append(patches, p...)
	}
	return patches, nil
}

func setMotionEase(s *studiomotion.Source, expr ast.Expr, kind string, expected, want any) ([]studioPatch, error) {
	lit := studiomotion.Literal(expr)
	old, err := readMotionValue(s, expr, kind)
	if err != nil {
		return nil, err
	}
	if !motionEqual(old, expected) {
		return nil, ErrStudioConflict
	}
	if motionEqual(old, want) {
		return nil, nil
	}
	next, ok := studioJSON(want).(map[string]any)
	cur := old.(map[string]any)
	if !ok {
		return nil, ErrStudioNonLiteral
	}
	if _, err := formatMotionValue(s, kind, next); err != nil {
		return nil, err
	}
	var patches []studioPatch
	for _, key := range []string{"Kind", "Args"} {
		name := strings.ToLower(key)
		if motionEqual(cur[name], next[name]) {
			continue
		}
		node := studiomotion.Key(lit, key)
		if key == "Args" && next[name] == nil {
			p, err := motionToken(s, node, "nil")
			if err != nil {
				return nil, err
			}
			patches = append(patches, p...)
			continue
		}
		kind := "easeKind"
		if key == "Args" {
			kind = "args"
		}
		var p []studioPatch
		if node == nil {
			var text string
			text, err = formatMotionValue(s, kind, next[name])
			if err == nil {
				p, err = insertMotionField(s, lit, studioFieldInsertion{key: key, value: text})
			}
		} else {
			if kind == "args" {
				p, err = setMotionEaseArgs(s, node, cur[name], next[name])
			} else {
				p, err = setMotionValue(s, node, kind, cur[name], next[name])
			}
		}
		if err != nil {
			return nil, err
		}
		patches = append(patches, p...)
	}
	return patches, nil
}

func setMotionEaseArgs(s *studiomotion.Source, expr ast.Expr, expected, want any) ([]studioPatch, error) {
	expr = unwrapMotionExpr(expr)
	old, _ := motionItems(expected)
	next, _ := motionItems(want)
	if len(old) == len(next) && !extractMotionNil(expr) {
		return setMotionElements(s, expr, "args", expected, want)
	}
	if !extractMotionNil(expr) {
		lit := studiomotion.Literal(expr)
		if lit == nil {
			return nil, ErrStudioNonLiteral
		}
		if typ, ok := lit.Type.(*ast.ArrayType); !ok || typ.Len != nil {
			return nil, ErrStudioNonLiteral
		}
	}
	text, err := formatMotionValue(s, "args", want)
	if err != nil {
		return nil, err
	}
	return motionToken(s, expr, text)
}

func readMotionValue(s *studiomotion.Source, expr ast.Expr, kind string) (any, error) {
	if expr == nil {
		return nil, ErrStudioNonLiteral
	}
	expr = unwrapMotionExpr(expr)
	if enum, ok := motionEnums[kind]; ok {
		if i := enumLiteral(s, expr, enum); i >= 0 {
			return enum.value(i), nil
		}
		return nil, ErrStudioNonLiteral
	}
	switch kind {
	case "bool":
		if id, ok := expr.(*ast.Ident); ok && id.Obj == nil {
			if b, ok := extractBoolLiteral(expr); ok {
				return b, nil
			}
		}
	case "string":
		if str, ok := extractStringLiteral(expr); ok {
			return str, nil
		}
	case "trackValue", "trackTangent":
		_, parts, err := trackValueParts(s, expr)
		if err != nil {
			return nil, err
		}
		return readTrackValue(parts)
	case "ease", "trackEase":
		if lit := studiomotion.Literal(expr); lit != nil {
			out := map[string]any{"kind": float64(0)}
			if node := studiomotion.Key(lit, "Kind"); node != nil {
				v, err := readMotionValue(s, node, "easeKind")
				if err != nil {
					return nil, err
				}
				out["kind"] = v
			}
			if node := studiomotion.Key(lit, "Args"); node != nil && !extractMotionNil(node) {
				v, err := readMotionValue(s, node, "args")
				if err != nil {
					return nil, err
				}
				out["args"] = v
			}
			return out, nil
		}
	case "args", "value", "inTangent", "outTangent":
		if elts := motionElements(s, expr); elts != nil {
			items := make([]any, len(elts))
			for i, elt := range elts {
				n, err := readMotionValue(s, elt, "float")
				if err != nil {
					return nil, err
				}
				items[i] = n
			}
			return items, nil
		}
		fallthrough
	default:
		if n, ok := motionNumber(expr); ok {
			return n, nil
		}
	}
	return nil, ErrStudioNonLiteral
}

func formatMotionValue(s *studiomotion.Source, kind string, value any) (string, error) {
	if enum, ok := motionEnums[kind]; ok {
		if i := enum.index(value); i >= 0 {
			return s.Motion + "." + enum.names[i], nil
		}
		return "", ErrStudioNonLiteral
	}
	switch kind {
	case "bool":
		if b, ok := value.(bool); ok {
			return strconv.FormatBool(b), nil
		}
	case "string":
		if str, ok := value.(string); ok {
			return strconv.Quote(str), nil
		}
	case "seconds", "milliseconds":
		nanos, err := durationNanoseconds(kind, value)
		if err != nil {
			return "", err
		}
		return strconv.FormatInt(nanos, 10), nil
	case "ease", "trackEase":
		isTrackEase := kind == "trackEase"
		data, ok := studioJSON(value).(map[string]any)
		if !ok || len(data) > 2 {
			return "", ErrStudioNonLiteral
		}
		kind, err := formatMotionValue(s, "easeKind", data["kind"])
		if err != nil {
			return "", err
		}
		typeName := "MotionEase"
		if isTrackEase {
			typeName = "Ease"
		}
		text := "&" + s.Motion + "." + typeName + "{Kind: " + kind
		if args, ok := data["args"]; ok {
			items, err := formatMotionValue(s, "args", args)
			if err != nil {
				return "", err
			}
			text += ", Args: " + items
		} else if len(data) > 1 {
			return "", ErrStudioNonLiteral
		}
		return text + "}", nil
	case "args", "grid", "scenes", "value", "inTangent", "outTangent":
		if items, ok := motionItems(value); ok {
			prefix, itemKind := "[]float64", "float"
			if kind == "scenes" {
				prefix, itemKind = "[]string", "string"
			}
			if kind == "grid" {
				if len(items) != 2 {
					return "", ErrStudioNonLiteral
				}
				prefix, itemKind = "[2]int", "int"
			}
			if (kind == "value" || strings.HasSuffix(kind, "Tangent")) && (len(items) < 2 || len(items) > 4) {
				return "", ErrStudioNonLiteral
			}
			var tokens []string
			for _, item := range items {
				text, err := formatMotionValue(s, itemKind, item)
				if err != nil {
					return "", err
				}
				tokens = append(tokens, text)
			}
			return prefix + "{" + strings.Join(tokens, ", ") + "}", nil
		}
		if kind == "args" || kind == "grid" || kind == "scenes" {
			return "", ErrStudioNonLiteral
		}
		fallthrough
	case "float", "int":
		n, err := numberValue(value, kind == "int")
		if err == nil {
			return formatStudioFloat(n), nil
		}
	case "frames":
		items, ok := motionItems(value)
		if !ok {
			return "", ErrStudioNonLiteral
		}
		frames, err := formatMotionFrames(s, items, false, 0)
		if err != nil {
			return "", err
		}
		return "[]" + s.Motion + ".MotionKeyframe{" + strings.Join(frames, ", ") + "}", nil
	}
	return "", fmt.Errorf("%w: unsupported %s value", ErrStudioNonLiteral, kind)
}

func formatMotionFrames(s *studiomotion.Source, items []any, track bool, arity int) ([]string, error) {
	out := make([]string, len(items))
	for i, item := range items {
		data, ok := item.(map[string]any)
		if !ok || data["at"] == nil || data["value"] == nil {
			return nil, ErrStudioNonLiteral
		}
		fields := make([]string, 0, len(data))
		for _, name := range []string{"at", "value", "ease", "inTangent", "outTangent"} {
			if value, ok := data[name]; ok {
				key, kind := frameFields[name], fieldKind(name)
				var text string
				var err error
				switch {
				case track && name == "value":
					text, err = formatTrackValue(s, "trackValue", arity, value)
				case track && (name == "inTangent" || name == "outTangent"):
					text, err = formatTrackValue(s, "trackTangent", arity, value)
				case track && name == "ease":
					text, err = formatMotionValue(s, "trackEase", value)
				default:
					if track && name == "at" {
						key = "T"
					}
					text, err = formatMotionValue(s, kind, value)
				}
				if err != nil {
					return nil, err
				}
				fields = append(fields, key+": "+text)
			}
		}
		if len(fields) != len(data) {
			return nil, ErrStudioNonLiteral
		}
		out[i] = "{" + strings.Join(fields, ", ") + "}"
	}
	return out, nil
}

func extractMotionNil(expr ast.Expr) bool {
	id, ok := unwrapMotionExpr(expr).(*ast.Ident)
	return ok && id.Obj == nil && id.Name == "nil"
}

func readMotionFrames(s *studiomotion.Source, lit *ast.CompositeLit, track bool) ([]any, error) {
	out := make([]any, len(lit.Elts))
	for i, elt := range lit.Elts {
		frame := studiomotion.Literal(elt)
		if frame == nil {
			return nil, ErrStudioNonLiteral
		}
		data := make(map[string]any)
		for name := range frameFields {
			field, err := frameMotionField(frame, name, track)
			if err != nil {
				return nil, err
			}
			if field.expr == nil || field.nullable && extractMotionNil(field.expr) {
				continue
			}
			v, err := readMotionValue(s, field.expr, field.kind)
			if err != nil {
				return nil, err
			}
			data[name] = v
		}
		if data["at"] == nil {
			data["at"] = float64(0)
		}
		if data["value"] == nil {
			if !track {
				return nil, ErrStudioNonLiteral
			}
			data["value"] = float64(0)
		}
		out[i] = data
	}
	return out, nil
}

func spliceMotionFrames(s *studiomotion.Source, expr ast.Expr, track bool, edit StudioEdit) ([]studioPatch, error) {
	lit := studiomotion.Literal(expr)
	if lit == nil {
		return nil, ErrStudioNonLiteral
	}
	size := len(lit.Elts)
	index, count := edit.Index, edit.DeleteCount
	if index < 0 || index > size || count < 0 || count > size-index {
		return nil, ErrStudioTargetNotFound
	}
	old, err := readMotionFrames(s, lit, track)
	if err != nil {
		return nil, err
	}
	if !motionEqual(old, edit.Expected) {
		return nil, ErrStudioConflict
	}
	items, ok := motionItems(edit.Value)
	if !ok {
		return nil, ErrStudioNonLiteral
	}
	if motionEqual(old[index:index+count], items) {
		return nil, nil
	}
	var arity int
	if track {
		if total := size - count + len(items); total < 2 || total > 4096 {
			return nil, ErrStudioNonLiteral
		}
		if arity, err = trackFrameArity(s, expr); err != nil {
			return nil, err
		}
	}
	frames, err := formatMotionFrames(s, items, track, arity)
	if err != nil {
		return nil, err
	}
	sep := motionSeparator(s, lit)
	insert := strings.Join(frames, ","+sep)
	start, end := s.Offset(lit.Lbrace)+1, s.Offset(lit.Rbrace)
	if size == 0 {
		if motionComments(s, start, end) {
			return nil, ErrStudioNonLiteral
		}
		if bytes.ContainsRune(s.Bytes[start:end], '\n') {
			insert = sep + insert + ","
		}
		return []studioPatch{{start: start, end: start, text: insert}}, nil
	}
	frameStart := func(i int) int { return s.Offset(lit.Elts[i].Pos()) }
	frameEnd := func(i int) int { return s.ExprEnd(lit.Elts[i]) }
	if index+count < size {
		previous := start
		if index > 0 {
			previous = frameEnd(index - 1)
		}
		start, end = frameStart(index), frameStart(index+count)
		if motionComments(s, previous, start) {
			return nil, ErrStudioNonLiteral
		}
		if insert != "" {
			insert += "," + sep
		}
	} else if count == 0 {
		start, end = frameEnd(size-1), s.Offset(lit.Rbrace)
		if motionComments(s, start, end) {
			return nil, ErrStudioNonLiteral
		}
		end = start
		insert = "," + sep + insert
	} else if index > 0 && insert == "" {
		if motionComments(s, frameEnd(size-1), s.Offset(lit.Rbrace)) {
			return nil, ErrStudioNonLiteral
		}
		start = frameEnd(index - 1)
	} else {
		start = frameStart(index)
		if index == 0 && insert == "" {
			start = s.Offset(lit.Lbrace) + 1
			end = frameEnd(size - 1)
			close := s.Offset(lit.Rbrace)
			if motionComments(s, end, close) {
				return nil, ErrStudioNonLiteral
			}
			if comma := bytes.IndexByte(s.Bytes[end:close], ','); comma >= 0 {
				end += comma + 1
			}
		}
		if index > 0 && motionComments(s, frameEnd(index-1), start) {
			return nil, ErrStudioNonLiteral
		}
		if insert != "" {
			end = frameEnd(size - 1)
			if motionComments(s, end, s.Offset(lit.Rbrace)) {
				return nil, ErrStudioNonLiteral
			}
		}
	}
	if insert == "" && index+count == size && index > 0 {
		// Keep the previous entry's trailing comma on a multiline slice.
		end = frameEnd(size - 1)
	}
	if motionComments(s, start, end) {
		return nil, fmt.Errorf("%w: ambiguous frame comments", ErrStudioNonLiteral)
	}
	return []studioPatch{{start: start, end: end, text: insert}}, nil
}
