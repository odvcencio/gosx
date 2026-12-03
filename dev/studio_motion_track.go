package dev

import (
	"fmt"
	"go/ast"
	"strings"

	"m31labs.dev/gosx/internal/studiomotion"
)

func sampleTrackFrames(s *studiomotion.Source, expr ast.Expr) (motionField, error) {
	expr = unwrapMotionExpr(expr)
	if id, ok := expr.(*ast.Ident); ok {
		// A named track is safe to edit only if this call is its sole use.
		bound := s.Binding(id)
		if bound == nil {
			return motionField{}, ErrStudioNonLiteral
		}
		uses := 0
		ast.Inspect(s.File, func(node ast.Node) bool {
			if ref, ok := node.(*ast.Ident); ok && ref.Obj == id.Obj && ref.Pos() != id.Obj.Pos() {
				uses++
			}
			return uses < 2
		})
		if uses != 1 {
			return motionField{}, ErrStudioNonLiteral
		}
		expr = bound
	}
	track := studiomotion.Literal(expr)
	if track == nil || s.MotionName(track.Type) != "Track" {
		return motionField{}, ErrStudioNonLiteral
	}
	keys := studiomotion.Literal(studiomotion.Key(track, "Keys"))
	if keys == nil {
		return motionField{}, ErrStudioNonLiteral
	}
	typ, ok := keys.Type.(*ast.ArrayType)
	if !ok || typ.Len != nil || s.MotionName(typ.Elt) != "Key" {
		return motionField{}, ErrStudioNonLiteral
	}
	return motionField{expr: keys, kind: "trackFrames"}, nil
}

func frameMotionField(expr ast.Expr, name string, track bool) (motionField, error) {
	key, kind := frameFields[name], fieldKind(name)
	if track {
		switch name {
		case "at":
			key = "T"
		case "value":
			kind = "trackValue"
		case "inTangent", "outTangent":
			kind = "trackTangent"
		case "ease":
			kind = "trackEase"
		}
	}
	field, err := compositeField(expr, key, kind)
	field.nullable = kind == "trackTangent" || kind == "trackEase"
	return field, err
}

var studioTrackWidths = [...]int{1, 2, 3, 4, 4, 4}
var studioTrackConstructors = [...]string{"ScalarV", "Vec2V", "Vec3V", "Vec4V", "QuatV", "ColorV"}

// trackValueParts describes the authored components and their semantic arity.
// Missing components in a keyed Value or Quat literal have Go's zero value.
func trackValueParts(s *studiomotion.Source, expr ast.Expr) (int, []ast.Expr, error) {
	expr = unwrapMotionExpr(expr)
	if call, ok := expr.(*ast.CallExpr); ok {
		for arity, name := range studioTrackConstructors {
			if s.MotionName(call.Fun) != name {
				continue
			}
			if name == "QuatV" && len(call.Args) == 1 {
				if lit := studiomotion.Literal(call.Args[0]); lit != nil && s.MotionName(lit.Type) == "Quat" {
					return arity, trackLiteralParts(lit, []string{"X", "Y", "Z", "W"}), nil
				}
			} else if len(call.Args) == studioTrackWidths[arity] {
				return arity, call.Args, nil
			}
			break
		}
	}
	if lit := studiomotion.Literal(expr); lit != nil && s.MotionName(lit.Type) == "Value" {
		fields := trackLiteralParts(lit, []string{"Arity", "F"})
		arity := 0
		if fields[0] != nil {
			arity = enumLiteral(s, fields[0], motionEnums["arity"])
			if arity < 0 {
				return 0, nil, ErrStudioNonLiteral
			}
		}
		parts := make([]ast.Expr, studioTrackWidths[arity])
		if fields[1] != nil {
			array := studiomotion.Literal(fields[1])
			if array == nil {
				return 0, nil, ErrStudioNonLiteral
			}
			for i, part := range array.Elts {
				if _, keyed := part.(*ast.KeyValueExpr); keyed {
					return 0, nil, ErrStudioNonLiteral
				}
				if i < len(parts) {
					parts[i] = part
				}
			}
		}
		return arity, parts, nil
	}
	return 0, nil, ErrStudioNonLiteral
}

func trackLiteralParts(lit *ast.CompositeLit, names []string) []ast.Expr {
	fields := make([]ast.Expr, len(names))
	for i, name := range names {
		if i < len(lit.Elts) {
			if _, keyed := lit.Elts[i].(*ast.KeyValueExpr); !keyed {
				fields[i] = lit.Elts[i]
				continue
			}
		}
		fields[i] = studiomotion.Key(lit, name)
	}
	return fields
}

func readTrackValue(parts []ast.Expr) (any, error) {
	values := make([]float64, len(parts))
	for i, part := range parts {
		if part != nil {
			n, ok := motionNumber(unwrapMotionExpr(part))
			if !ok {
				return nil, ErrStudioNonLiteral
			}
			values[i] = n
		}
	}
	if len(values) == 1 {
		return values[0], nil
	}
	return values, nil
}

func formatTrackValue(s *studiomotion.Source, kind string, arity int, value any) (string, error) {
	items, ok := motionItems(value)
	if arity == 0 {
		if ok {
			return "", ErrStudioNonLiteral
		}
		items = []any{value}
	}
	if len(items) != studioTrackWidths[arity] {
		return "", ErrStudioNonLiteral
	}
	parts := make([]string, len(items))
	for i, item := range items {
		text, err := formatMotionValue(s, "float", item)
		if err != nil {
			return "", err
		}
		parts[i] = text
	}
	prefix := ""
	if kind == "trackTangent" {
		prefix = "&"
	}
	if constructor := studioTrackConstructors[arity]; kind == "trackValue" && constructor != "QuatV" {
		return fmt.Sprintf("%s.%s(%s)", s.Motion, constructor, strings.Join(parts, ", ")), nil
	}
	name := motionEnums["arity"].names[arity]
	return fmt.Sprintf("%s%s.Value{Arity: %s.%s, F: [4]float64{%s}}", prefix, s.Motion, s.Motion, name, strings.Join(parts, ", ")), nil
}

func setTrackValue(s *studiomotion.Source, expr ast.Expr, kind string, expected, want any) ([]studioPatch, error) {
	arity, parts, err := trackValueParts(s, expr)
	if err != nil {
		return nil, err
	}
	old, err := readTrackValue(parts)
	if err != nil {
		return nil, err
	}
	if !motionEqual(old, expected) {
		return nil, ErrStudioConflict
	}
	if motionEqual(old, want) {
		return nil, nil
	}
	text, err := formatTrackValue(s, kind, arity, want)
	if err != nil {
		return nil, err
	}
	if len(parts) == 1 && parts[0] != nil {
		return setMotionValue(s, parts[0], "float", expected, want)
	}
	if oldItems, ok := motionItems(old); ok {
		var patches []studioPatch
		next, _ := motionItems(want)
		for i, part := range parts {
			if part == nil {
				if !motionEqual(oldItems[i], next[i]) {
					return motionToken(s, expr, text)
				}
				continue
			}
			p, err := setMotionValue(s, part, "float", oldItems[i], next[i])
			if err != nil {
				return nil, err
			}
			patches = append(patches, p...)
		}
		return patches, nil
	}
	return motionToken(s, expr, text)
}

func trackFrameArity(s *studiomotion.Source, expr ast.Expr) (int, error) {
	keys := studiomotion.Literal(expr)
	if keys == nil || len(keys.Elts) == 0 {
		return 0, ErrStudioNonLiteral
	}
	first := studiomotion.Key(studiomotion.Literal(keys.Elts[0]), "Value")
	if first == nil {
		return 0, nil
	}
	arity, _, err := trackValueParts(s, first)
	return arity, err
}
