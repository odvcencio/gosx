package dev

import (
	"bytes"
	"encoding/json"
	"fmt"
	"go/ast"
	"reflect"
	"strconv"
	"strings"

	"m31labs.dev/gosx/internal/studiomotion"
)

type motionField struct {
	expr         ast.Expr
	parent       *ast.CompositeLit
	key, kind    string
	wrap, member string
	bounds       []ast.Expr
	trackArity   int
	nullable     bool
}

func applyMotionSourceEdit(src []byte, ext string, edit StudioEdit) ([]byte, StudioEditResult, error) {
	if edit.BaseSHA256 != "" && edit.BaseSHA256 != studioSHA(src) {
		return nil, StudioEditResult{}, fmt.Errorf("%w: stale source revision", ErrStudioConflict)
	}
	source, err := studiomotion.Parse("source"+ext, src)
	if err != nil {
		return nil, StudioEditResult{}, fmt.Errorf("%w: %v", ErrStudioNonLiteral, err)
	}
	patches, res, err := motionPatches(source, edit)
	if err != nil {
		return nil, res, err
	}
	patches, err = normalizeStudioPatches(patches)
	if err != nil {
		return nil, res, err
	}
	out := applyStudioPatches(src, patches)
	if len(patches) > 0 {
		if err := validateStudioSyntax(edit.File, ext, out); err != nil {
			return nil, res, err
		}
	}
	return out, res, nil
}

func motionPatches(s *studiomotion.Source, edit StudioEdit) ([]studioPatch, StudioEditResult, error) {
	var res StudioEditResult
	if edit.Line < 1 || edit.Column < 1 || edit.Motion.ProgramID == "" {
		return nil, res, fmt.Errorf("%w: motion requires a program ID and exact source coordinates", ErrStudioTargetNotFound)
	}
	missing, _ := edit.Expected.(map[string]any)
	expectMissing := edit.Missing || len(missing) == 1 && missing["missing"] == true
	if edit.Expected == nil && !expectMissing {
		return nil, res, fmt.Errorf("%w: motion edits require expected", ErrStudioNonLiteral)
	}
	var site *studiomotion.Site
	var atPosition, unresolved bool
	for _, candidate := range s.Sites {
		line, col := s.Position(candidate.Expr.Pos())
		start := s.Offset(candidate.Expr.Pos())
		pointer := start > 0 && s.Bytes[start-1] == '&'
		if line != edit.Line || col != edit.Column && !(pointer && col-1 == edit.Column) {
			continue
		}
		atPosition = true
		if candidate.ProgramID == "" || candidate.Builder != "" && candidate.Builder != "NewProgram" && candidate.Builder != "WithTransport" && candidate.SignalID == "" {
			unresolved = true
			continue
		}
		if candidate.ProgramID != edit.Motion.ProgramID || candidate.SignalID != edit.Motion.SignalID {
			continue
		}
		if site != nil {
			return nil, res, fmt.Errorf("%w: ambiguous motion owner", ErrStudioNonLiteral)
		}
		site = &candidate
	}
	if site != nil && site.Builder == "" && site.SignalID != "" {
		for _, candidate := range s.Sites {
			if candidate.Expr == site.Expr && candidate.Program != site.Program {
				return nil, res, fmt.Errorf("%w: shared signal literal", ErrStudioNonLiteral)
			}
		}
	}
	if site == nil {
		switch {
		case unresolved:
			return nil, res, fmt.Errorf("%w: computed motion identity or receiver", ErrStudioNonLiteral)
		case atPosition:
			return nil, res, fmt.Errorf("%w: motion identity changed", ErrStudioConflict)
		default:
			return nil, res, ErrStudioTargetNotFound
		}
	}

	field, err := resolveMotionField(s, *site, edit.Field)
	if err != nil {
		return nil, res, err
	}
	absent := field.bounds == nil && (field.expr == nil || field.nullable && extractMotionNil(field.expr))
	if absent != expectMissing {
		return nil, res, fmt.Errorf("%w: presence of %s", ErrStudioConflict, edit.Field)
	}

	var patches []studioPatch
	switch {
	case edit.Op == "splice" && (field.kind == "frames" || field.kind == "trackFrames") && field.expr != nil:
		patches, err = spliceMotionFrames(s, field.expr, field.kind == "trackFrames", edit)
	case edit.Op != "" && edit.Op != "set":
		err = fmt.Errorf("%w: invalid operation for %s", ErrStudioNonLiteral, edit.Field)
	case field.bounds != nil:
		patches, err = setClampBounds(s, field.bounds, edit.Expected, edit.Value)
	case absent:
		var text string
		if field.kind == "trackValue" || field.kind == "trackTangent" {
			text, err = formatTrackValue(s, field.kind, field.trackArity, edit.Value)
		} else {
			text, err = formatMotionValue(s, field.kind, edit.Value)
		}
		if err == nil && field.expr != nil {
			patches, err = motionToken(s, field.expr, text)
		} else if err == nil {
			patches, err = insertMotionField(s, field.parent, studioFieldInsertion{
				key: field.key, wrapper: field.wrap, member: field.member, value: text,
			})
		}
	default:
		patches, err = setMotionValue(s, field.expr, field.kind, edit.Expected, edit.Value)
	}
	if err != nil {
		return nil, res, err
	}
	normalized, err := normalizeStudioPatches(patches)
	if err != nil {
		return nil, res, err
	}
	start, end := 0, 0
	if field.bounds != nil {
		start = min(s.Offset(field.bounds[0].Pos()), s.Offset(field.bounds[1].Pos()))
		end = max(s.ExprEnd(field.bounds[0]), s.ExprEnd(field.bounds[1]))
	} else if field.expr != nil {
		start, end = s.Offset(field.expr.Pos()), s.ExprEnd(field.expr)
	} else {
		start, end = patches[0].start, patches[0].end
	}
	// Claims use the actual splice range so two disjoint key edits can coexist.
	if edit.Op == "splice" && len(normalized) > 0 {
		start, end = normalized[len(normalized)-1].start, normalized[0].end
	}
	local := make([]studioPatch, len(normalized))
	for i, patch := range normalized {
		local[i] = studioPatch{start: patch.start - start, end: patch.end - start, text: patch.text}
	}
	res = StudioEditResult{OK: true, File: edit.File, Field: edit.Field, Kind: field.kind, Changed: len(patches) > 0,
		ByteStart: start, ByteEnd: end, Line: edit.Line, OldText: string(s.Bytes[start:end]), NewText: string(applyStudioPatches(s.Bytes[start:end], local))}
	return patches, res, nil
}

var signalSourceFields = map[string]string{"selector": "Selector", "axis": "Axis"}

var signalFields = map[string]string{
	"from": "From", "to": "To", "min": "Min", "max": "Max", "delay": "Delay",
	"duration": "Duration", "damping": "Damping", "stiffness": "Stiffness", "mass": "Mass",
	"velocity": "Velocity", "reducedMotion": "ReducedMotion", "smooth": "Smooth",
	"input": "Input", "a": "A", "b": "B", "weight": "Weight", "arity": "Arity",
	"interp": "Interp", "ease": "Ease", "frames": "Frames",
}

var frameFields = map[string]string{"at": "At", "value": "Value", "ease": "Ease", "inTangent": "InTangent", "outTangent": "OutTangent"}
var staggerFields = map[string]string{"from": "From", "fromIdx": "FromIdx", "delay": "Delay", "grid": "Grid"}
var transportFields = map[string]string{"durationMs": "DurationMS", "autoPlay": "AutoPlay", "labels": "Labels", "scenes": "Scenes"}

func fieldKind(name string) string {
	switch name {
	case "selector", "input", "a", "b", "weight":
		return "string"
	case "smooth", "autoPlay":
		return "bool"
	case "axis", "reducedMotion", "arity", "interp":
		return name
	case "ease", "frames", "value", "inTangent", "outTangent", "grid", "labels", "scenes":
		return name
	case "fromIdx":
		return "int"
	}
	return "float"
}

func compositeField(expr ast.Expr, key, kind string) (motionField, error) {
	lit := studiomotion.Literal(expr)
	if lit == nil {
		return motionField{}, fmt.Errorf("%w: %s requires a keyed literal", ErrStudioNonLiteral, key)
	}
	for _, entry := range lit.Elts {
		if _, ok := entry.(*ast.KeyValueExpr); !ok {
			return motionField{}, fmt.Errorf("%w: %s requires keyed fields", ErrStudioNonLiteral, key)
		}
	}
	return motionField{expr: studiomotion.Key(lit, key), parent: lit, key: key, kind: kind}, nil
}

func nestedMotionField(owner ast.Expr, outer, constructor, inner, kind string) (motionField, error) {
	parent := studiomotion.Literal(owner)
	if parent == nil {
		return motionField{}, ErrStudioNonLiteral
	}
	if child := studiomotion.Key(parent, outer); child != nil {
		return compositeField(child, inner, kind)
	}
	field, err := compositeField(owner, outer, kind)
	if err != nil {
		return field, err
	}
	field.wrap = constructor
	field.member = inner
	return field, nil
}

func indexedField(part string) (string, int, bool) {
	field, rest, ok := strings.Cut(part, "[")
	if !ok || !strings.HasSuffix(rest, "]") {
		return part, 0, false
	}
	raw := rest[:len(rest)-1]
	i, err := strconv.Atoi(raw)
	return field, i, err == nil && i >= 0 && strconv.Itoa(i) == raw
}

func resolveMotionField(s *studiomotion.Source, site studiomotion.Site, path string) (motionField, error) {
	parts := strings.Split(path, ".")
	root, index, indexed := indexedField(parts[0])
	var field motionField
	var err error
	call, method, _ := studiomotion.Call(site.Expr)
	if path == "clamp" && site.SignalID != "" {
		return clampField(s, site, call, method)
	}
	switch {
	case root == "transport" && site.SignalID == "" && len(parts) >= 2 && !indexed:
		field, err = transportField(s, site, parts[1])
		parts = parts[1:]
	case root == "stagger" && method == "ExpandStagger" && len(parts) >= 2 && !indexed:
		if len(call.Args) != 3 || staggerFields[parts[1]] == "" {
			return field, ErrStudioTargetNotFound
		}
		kind := fieldKind(parts[1])
		if parts[1] == "from" {
			kind = "staggerOrigin"
		}
		field, err = compositeField(call.Args[2], staggerFields[parts[1]], kind)
		parts = parts[1:]
	case site.SignalID != "" && call == nil:
		key := signalFields[root]
		if sourceKey := signalSourceFields[root]; sourceKey != "" {
			field, err = nestedMotionField(site.Expr, "Source", "&"+s.Motion+".MotionSource", sourceKey, fieldKind(root))
		} else if key != "" {
			field, err = compositeField(site.Expr, key, fieldKind(root))
		} else {
			return field, ErrStudioTargetNotFound
		}
	case site.SignalID != "":
		field, err = builderMotionField(s, call, method, root)
	default:
		return field, ErrStudioTargetNotFound
	}
	if err != nil {
		return field, err
	}
	if indexed {
		if root != "frames" || len(parts) < 2 || frameFields[parts[1]] == "" {
			return field, ErrStudioTargetNotFound
		}
		el, err := motionElement(field.expr, index)
		if err != nil {
			return field, err
		}
		frames := field
		field, err = frameMotionField(el, parts[1], frames.kind == "trackFrames")
		if err == nil && (field.expr == nil || field.nullable && extractMotionNil(field.expr)) && (field.kind == "trackTangent" || field.kind == "trackValue") {
			field.trackArity, err = trackFrameArity(s, frames.expr)
		}
		if err != nil {
			return field, err
		}
		parts = parts[1:]
	}
	if len(parts) == 1 {
		return field, nil
	}
	if (field.kind != "ease" && field.kind != "trackEase") || len(parts) != 2 {
		return field, ErrStudioTargetNotFound
	}
	if parts[1] == "kind" {
		return compositeField(field.expr, "Kind", "easeKind")
	}
	if name, i, ok := indexedField(parts[1]); ok && name == "args" {
		el, err := motionElement(studiomotion.Key(studiomotion.Literal(field.expr), "Args"), i)
		return motionField{expr: el, kind: "float"}, err
	}
	return field, ErrStudioTargetNotFound
}

// Clamp's authored value is the [min,max] interval. Each bound keeps its
// source token, including when a literal lists the keyed fields out of order.
func clampField(s *studiomotion.Source, site studiomotion.Site, call *ast.CallExpr, method string) (motionField, error) {
	var lo, hi ast.Expr
	switch {
	case method == "Clamp" && len(call.Args) == 4:
		lo, hi = call.Args[2], call.Args[3]
	case call == nil:
		lit := studiomotion.Literal(site.Expr)
		kind := studiomotion.Key(lit, "Kind")
		if s.MotionName(kind) != "SignalClamp" && studiomotion.ID(kind) != "clamp" {
			return motionField{}, ErrStudioTargetNotFound
		}
		lo, hi = studiomotion.Key(lit, "Min"), studiomotion.Key(lit, "Max")
	default:
		return motionField{}, ErrStudioTargetNotFound
	}
	if lo == nil || hi == nil {
		return motionField{}, ErrStudioNonLiteral
	}
	return motionField{kind: "clamp", bounds: []ast.Expr{lo, hi}}, nil
}

func setClampBounds(s *studiomotion.Source, bounds []ast.Expr, expected, value any) ([]studioPatch, error) {
	old, ok := motionItems(expected)
	if !ok || len(old) != 2 {
		return nil, ErrStudioConflict
	}
	next, ok := motionItems(value)
	if !ok || len(next) != 2 {
		return nil, ErrStudioNonLiteral
	}
	var patches []studioPatch
	for i, expr := range bounds {
		changes, err := setMotionValue(s, expr, "float", old[i], next[i])
		if err != nil {
			return nil, err
		}
		patches = append(patches, changes...)
	}
	return patches, nil
}

func motionElement(expr ast.Expr, index int) (ast.Expr, error) {
	lit := studiomotion.Literal(expr)
	if lit == nil {
		return nil, ErrStudioNonLiteral
	}
	if index >= len(lit.Elts) {
		return nil, ErrStudioTargetNotFound
	}
	if _, keyed := lit.Elts[index].(*ast.KeyValueExpr); keyed {
		return nil, ErrStudioNonLiteral
	}
	return lit.Elts[index], nil
}

func transportField(s *studiomotion.Source, site studiomotion.Site, field string) (motionField, error) {
	key := transportFields[field]
	if key == "" {
		return motionField{}, ErrStudioTargetNotFound
	}
	call, method, _ := studiomotion.Call(site.Expr)
	if method != "WithTransport" {
		call = nil
		for _, other := range s.Sites {
			if other.Program == site.Program && other.Builder == "WithTransport" {
				if call != nil {
					return motionField{}, fmt.Errorf("%w: multiple transport declarations", ErrStudioNonLiteral)
				}
				call, _, _ = studiomotion.Call(other.Expr)
			}
		}
	}
	kind := fieldKind(field)
	if call == nil {
		return nestedMotionField(site.Expr, "Transport", "&"+s.Motion+".TransportSpec", key, kind)
	}
	if len(call.Args) != 1 {
		return motionField{}, ErrStudioNonLiteral
	}
	if field == "durationMs" {
		key, kind = "Duration", "milliseconds"
	} else if field == "labels" {
		kind = "durationLabels"
	}
	return compositeField(call.Args[0], key, kind)
}

func builderMotionField(s *studiomotion.Source, call *ast.CallExpr, method, field string) (motionField, error) {
	arg := func(i int, kind string) (motionField, error) {
		if i >= len(call.Args) {
			return motionField{}, ErrStudioTargetNotFound
		}
		return motionField{expr: call.Args[i], kind: kind}, nil
	}
	var positions string
	switch method {
	case "Spring":
		if len(call.Args) != 3 {
			return motionField{}, ErrStudioNonLiteral
		}
		switch field {
		case "from":
			return arg(1, "float")
		case "to", "input", "reducedMotion":
			return compositeField(call.Args[2], signalFields[field], fieldKind(field))
		case "mass", "stiffness", "damping", "velocity":
			return nestedMotionField(call.Args[2], "Physics", s.Motion+".Spring", signalFields[field], "float")
		}
	case "Tween":
		positions = "from to duration ease reducedMotion"
	case "Keyframes":
		positions = "frames duration reducedMotion"
	case "Map":
		positions = "input from to min max"
	case "Clamp":
		positions = "input min max"
	case "Mix":
		positions = "a b weight"
	case "SampleTrack":
		if field == "frames" && len(call.Args) == 3 {
			return sampleTrackFrames(s, call.Args[2])
		}
		positions = "input"
	case "Velocity":
		positions = "input"
	case "Curve":
		positions = "input - smooth"
	case "Visibility", "Hover":
		positions = "selector"
	case "ScrollProgress", "Pointer":
		positions = "selector axis"
	}
	for i, name := range strings.Fields(positions) {
		if field == name && name != "-" {
			kind := fieldKind(field)
			if name == "duration" {
				kind = "seconds"
			}
			return arg(i+1, kind)
		}
	}
	return motionField{}, ErrStudioTargetNotFound
}

func studioJSON(value any) any {
	data, err := json.Marshal(value)
	if err != nil {
		return nil
	}
	var out any
	_ = json.Unmarshal(data, &out)
	return out
}

func motionEqual(a, b any) bool { return reflect.DeepEqual(studioJSON(a), studioJSON(b)) }

func motionToken(s *studiomotion.Source, expr ast.Expr, replacement string) ([]studioPatch, error) {
	start, end := s.Offset(expr.Pos()), s.ExprEnd(expr)
	if string(s.Bytes[start:end]) == replacement {
		return nil, nil
	}
	if motionComments(s, start, end) {
		return nil, fmt.Errorf("%w: replacement would remove comments", ErrStudioNonLiteral)
	}
	return []studioPatch{{start: start, end: end, text: replacement}}, nil
}

func motionComments(s *studiomotion.Source, from, to int) bool {
	for _, group := range s.File.Comments {
		for _, comment := range group.List {
			if pos := s.Offset(comment.Pos()); from <= pos && pos < to {
				return true
			}
		}
	}
	return false
}

func insertMotionField(s *studiomotion.Source, lit *ast.CompositeLit, field studioFieldInsertion) ([]studioPatch, error) {
	if lit == nil || field.key == "" {
		return nil, ErrStudioNonLiteral
	}
	field.literal = lit
	field.separator = ", "
	start := s.Offset(lit.Lbrace) + 1
	end := s.Offset(lit.Rbrace)
	if len(lit.Elts) == 0 {
		if motionComments(s, start, end) {
			return nil, ErrStudioNonLiteral
		}
		field.suffix = motionTrailingComma(s.Bytes[start:end])
	} else {
		start = s.ExprEnd(lit.Elts[len(lit.Elts)-1])
		if motionComments(s, start, end) {
			return nil, fmt.Errorf("%w: ambiguous trailing comment", ErrStudioNonLiteral)
		}
		if comma := bytes.IndexByte(s.Bytes[start:end], ','); comma >= 0 {
			start += comma + 1
			field.prefix = motionSeparator(s, lit)
			field.separator = "," + field.prefix
			field.suffix = ","
		} else {
			field.prefix = ", "
		}
	}
	return []studioPatch{{start: start, end: start, insertion: &field}}, nil
}

func motionTrailingComma(gap []byte) string {
	if bytes.ContainsRune(gap, '\n') {
		return ","
	}
	return ""
}

func motionSeparator(s *studiomotion.Source, lit *ast.CompositeLit) string {
	start, end := s.Offset(lit.Lbrace)+1, s.Offset(lit.Rbrace)
	if len(lit.Elts) > 0 {
		end = s.Offset(lit.Elts[0].Pos())
	}
	gap := s.Bytes[start:end]
	if nl := bytes.LastIndexByte(gap, '\n'); nl >= 0 {
		indent := gap[nl+1:]
		if len(bytes.Trim(indent, " \t")) == 0 {
			if nl > 0 && gap[nl-1] == '\r' {
				nl--
			}
			return string(gap[nl:])
		}
	}
	return " "
}
