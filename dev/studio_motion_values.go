package dev

import (
	"bytes"
	"fmt"
	"go/ast"
	"go/token"
	"math"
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

func durationValue(s *studiomotion.Source, expr ast.Expr, kind string) (ast.Expr, float64, float64, bool) {
	ratio := float64(1e9)
	if kind == "milliseconds" {
		ratio = 1e6
	}
	if n, ok := motionNumber(expr); ok && math.Trunc(n) == n {
		return expr, n / ratio, ratio, true
	}
	unit := expr
	var coefficient ast.Expr
	if b, ok := expr.(*ast.BinaryExpr); ok && b.Op == token.MUL {
		coefficient, unit = b.X, b.Y
		if _, ok := motionNumber(coefficient); !ok {
			coefficient, unit = b.Y, b.X
		}
	}
	sel, ok := unit.(*ast.SelectorExpr)
	if !ok || !s.IsPackage(sel.X, "time") {
		return nil, 0, 0, false
	}
	nanos := map[string]float64{"Nanosecond": 1, "Microsecond": 1e3, "Millisecond": 1e6, "Second": 1e9, "Minute": 60e9, "Hour": 3600e9}[sel.Sel.Name]
	if nanos == 0 {
		return nil, 0, 0, false
	}
	n := float64(1)
	if coefficient != nil {
		var ok bool
		n, ok = motionNumber(coefficient)
		if !ok {
			return nil, 0, 0, false
		}
	}
	return coefficient, n * nanos / ratio, ratio / nanos, true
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
		coefficient, old, scale, ok := durationValue(s, expr, kind)
		if !ok {
			return nil, ErrStudioNonLiteral
		}
		if !motionEqual(old, expected) {
			return nil, ErrStudioConflict
		}
		n, err := numberValue(want, false)
		if err != nil || n == old {
			return nil, err
		}
		if coefficient == nil && integralDuration(n*scale) {
			pos := s.Offset(expr.Pos())
			return []studioPatch{{pos, pos, formatStudioFloat(math.Round(n*scale)) + " * "}}, nil
		}
		if coefficient != nil && integralDuration(n*scale) {
			return motionToken(s, coefficient, formatStudioFloat(math.Round(n*scale)))
		}
		text, err := formatMotionValue(s, kind, want)
		if err != nil {
			return nil, err
		}
		return motionToken(s, expr, text)
	case "frames":
		frames, ok := studioJSON(want).([]any)
		if !ok {
			return nil, ErrStudioNonLiteral
		}
		lit := studiomotion.Literal(expr)
		if lit == nil {
			return nil, ErrStudioNonLiteral
		}
		return spliceMotionFrames(s, expr, StudioEdit{Expected: expected, Value: frames, DeleteCount: len(lit.Elts)})
	case "ease":
		return setMotionEase(s, expr, expected, want)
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

func integralDuration(n float64) bool {
	return math.Abs(n) < math.Exp2(63) && math.Abs(n-math.Round(n)) <= 1e-7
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
			return []studioPatch{{start, s.End(sel.Sel.End()), enum.names[next]}}, nil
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

func setMotionEase(s *studiomotion.Source, expr ast.Expr, expected, want any) ([]studioPatch, error) {
	lit := studiomotion.Literal(expr)
	old, err := readMotionValue(s, expr, "ease")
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
	if _, err := formatMotionValue(s, "ease", next); err != nil {
		return nil, err
	}
	var patches []studioPatch
	for _, key := range []string{"Kind", "Args"} {
		name := strings.ToLower(key)
		if motionEqual(cur[name], next[name]) {
			continue
		}
		if next[name] == nil {
			return nil, ErrStudioNonLiteral
		}
		node := studiomotion.Key(lit, key)
		kind := "easeKind"
		if key == "Args" {
			kind = "args"
		}
		var p []studioPatch
		if node == nil {
			var text string
			text, err = formatMotionValue(s, kind, next[name])
			if err == nil {
				p, err = insertMotionField(s, lit, key, text)
			}
		} else {
			if kind == "args" {
				p, err = setMotionElements(s, node, kind, cur[name], next[name])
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
	case "ease":
		if lit := studiomotion.Literal(expr); lit != nil {
			out := map[string]any{"kind": float64(0)}
			if node := studiomotion.Key(lit, "Kind"); node != nil {
				v, err := readMotionValue(s, node, "easeKind")
				if err != nil {
					return nil, err
				}
				out["kind"] = v
			}
			if node := studiomotion.Key(lit, "Args"); node != nil {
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
		n, err := numberValue(value, false)
		if err != nil {
			return "", err
		}
		scale := float64(1e9)
		if kind == "milliseconds" {
			scale = 1e6
		}
		if integralDuration(n * scale) {
			return formatStudioFloat(math.Round(n * scale)), nil
		}
	case "ease":
		data, ok := studioJSON(value).(map[string]any)
		if !ok || len(data) > 2 {
			return "", ErrStudioNonLiteral
		}
		kind, err := formatMotionValue(s, "easeKind", data["kind"])
		if err != nil {
			return "", err
		}
		text := "&" + s.Motion + ".MotionEase{Kind: " + kind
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
		frames, err := formatMotionFrames(s, items)
		if err != nil {
			return "", err
		}
		return "[]" + s.Motion + ".MotionKeyframe{" + strings.Join(frames, ", ") + "}", nil
	}
	return "", fmt.Errorf("%w: unsupported %s value", ErrStudioNonLiteral, kind)
}

func formatMotionFrames(s *studiomotion.Source, items []any) ([]string, error) {
	out := make([]string, len(items))
	for i, item := range items {
		data, ok := item.(map[string]any)
		if !ok || data["at"] == nil || data["value"] == nil {
			return nil, ErrStudioNonLiteral
		}
		fields := make([]string, 0, len(data))
		for _, name := range []string{"at", "value", "ease", "inTangent", "outTangent"} {
			if value, ok := data[name]; ok {
				text, err := formatMotionValue(s, fieldKind(name), value)
				if err != nil {
					return nil, err
				}
				fields = append(fields, frameFields[name]+": "+text)
			}
		}
		if len(fields) != len(data) {
			return nil, ErrStudioNonLiteral
		}
		out[i] = "{" + strings.Join(fields, ", ") + "}"
	}
	return out, nil
}

func readMotionFrames(s *studiomotion.Source, lit *ast.CompositeLit) ([]any, error) {
	out := make([]any, len(lit.Elts))
	for i, elt := range lit.Elts {
		frame := studiomotion.Literal(elt)
		if frame == nil {
			return nil, ErrStudioNonLiteral
		}
		data := make(map[string]any)
		for name, key := range frameFields {
			node := studiomotion.Key(frame, key)
			if node == nil {
				continue
			}
			v, err := readMotionValue(s, node, fieldKind(name))
			if err != nil {
				return nil, err
			}
			data[name] = v
		}
		if data["at"] == nil {
			data["at"] = float64(0)
		}
		if data["value"] == nil {
			return nil, ErrStudioNonLiteral
		}
		out[i] = data
	}
	return out, nil
}

func spliceMotionFrames(s *studiomotion.Source, expr ast.Expr, edit StudioEdit) ([]studioPatch, error) {
	lit := studiomotion.Literal(expr)
	if lit == nil {
		return nil, ErrStudioNonLiteral
	}
	size := len(lit.Elts)
	index, count := edit.Index, edit.DeleteCount
	if index < 0 || index > size || count < 0 || count > size-index {
		return nil, ErrStudioTargetNotFound
	}
	old, err := readMotionFrames(s, lit)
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
	frames, err := formatMotionFrames(s, items)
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
		return []studioPatch{{start, start, insert}}, nil
	}
	frameStart := func(i int) int { return s.Offset(lit.Elts[i].Pos()) }
	frameEnd := func(i int) int { return s.End(lit.Elts[i].End()) }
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
	return []studioPatch{{start, end, insert}}, nil
}
