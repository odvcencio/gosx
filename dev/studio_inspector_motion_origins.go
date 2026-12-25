package dev

import (
	"encoding/json"
	"errors"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"net/http"
	"os"
	"strconv"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/internal/studiomotion"
)

// Constructors may normalize absent fields or discard their stagger recipe.
// Expose editable literals from the same source revision as the mounted program.
func (s *Server) serveMotionOrigins(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	path, _, ext, err := resolveStudioSourcePath(s.Dir, q.Get("file"))
	if err != nil || q.Get("program") == "" || s.Dir == "" {
		http.Error(w, "unknown source", http.StatusNotFound)
		return
	}
	src, err := os.ReadFile(path)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	revision := studioSHA(src)
	if revision != q.Get("revision") && (q.Get("revision") != "" || q.Get("node") == "") {
		http.Error(w, "source revision changed", http.StatusConflict)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if id := q.Get("node"); id != "" {
		edit := StudioEdit{File: q.Get("file"), NodeID: id, NodeType: q.Get("tag"), Field: q.Get("field")}
		if q.Has("line") || q.Has("column") {
			edit.Line, _ = strconv.Atoi(q.Get("line"))
			edit.Column, _ = strconv.Atoi(q.Get("column"))
			if edit.Line < 1 || edit.Column < 1 {
				http.Error(w, "gizmo requires exact source coordinates", http.StatusUnprocessableEntity)
				return
			}
		}
		values, err := studioGizmoLiterals(ext, src, edit)
		if err != nil {
			writeStudioHTTPError(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"value": values, "revision": revision})
		return
	}
	source, err := studiomotion.Parse(path, src)
	if err != nil {
		http.Error(w, "unsupported source", http.StatusUnprocessableEntity)
		return
	}
	type location struct {
		Line   int            `json:"line"`
		Column int            `json:"column"`
		Signal string         `json:"signalId"`
		Fields map[string]any `json:"fields"`
		Recipe bool           `json:"recipe,omitempty"`
		// Program marks a declaration of a program with this ID.
		Program bool `json:"program,omitempty"`
		// Owner is the number of the declaration that a signal belongs to, or -1. A
		// program that runs the code of another one must not edit it.
		Owner int  `json:"owner"`
		Index *int `json:"trackIndex,omitempty"`
	}
	owners := map[ast.Expr]int{}
	for _, site := range source.Sites {
		if site.ProgramID == q.Get("program") && site.Builder == "NewProgram" {
			owners[site.Expr] = len(owners)
		}
	}
	sites := make([]location, 0)
	for _, site := range source.Sites {
		if site.ProgramID != q.Get("program") {
			continue
		}
		line, col := source.Position(site.Expr.Pos())
		loc := location{Line: line, Column: col, Signal: site.SignalID, Fields: map[string]any{}, Program: site.Builder == "NewProgram", Owner: -1}
		if number, ok := owners[site.Program]; ok {
			loc.Owner = number
		}
		names := []string{"from", "to", "duration", "ease", "mass", "velocity", "stiffness", "damping", "axis", "selector", "min", "max", "frames"}
		if site.Builder == "ExpandStagger" {
			loc.Recipe = true
			names = []string{"stagger.from", "stagger.fromIdx", "stagger.delay", "stagger.grid"}
			for _, consumer := range source.Sites {
				if consumer.Program != site.Program || consumer.SignalID != site.SignalID || consumer.Builder != "SampleTrack" {
					continue
				}
				call, _, _ := studiomotion.Call(consumer.Expr)
				if len(call.Args) != 3 {
					continue
				}
				if item, ok := call.Args[2].(*ast.IndexExpr); ok {
					if v, ok := motionNumber(item.Index); ok && v >= 0 && v == float64(int(v)) {
						idx := int(v)
						loc.Index = &idx
					}
				}
			}
		}
		for _, name := range names {
			field, err := resolveMotionField(source, site, name)
			if err != nil {
				continue
			}
			if field.expr == nil {
				loc.Fields[name] = map[string]bool{"missing": true}
				continue
			}
			var v any
			switch field.kind {
			case "frames", "trackFrames":
				if lit := studiomotion.Literal(field.expr); lit != nil {
					track := field.kind == "trackFrames"
					v, err = readMotionFrames(source, lit, track)
					// The frame array includes the semantic default time. An
					// indexed edit also needs to know when its field is absent.
					if err == nil {
						for i, expr := range lit.Elts {
							for fieldName := range frameFields {
								key, err := frameMotionField(expr, fieldName, track)
								if err == nil && (key.expr == nil || key.nullable && extractMotionNil(key.expr)) {
									loc.Fields[fmt.Sprintf("frames[%d].%s", i, fieldName)] = map[string]bool{"missing": true}
								}
							}
						}
					}
				}
			case "grid":
				v, err = readMotionValue(source, field.expr, "value")
			case "seconds", "milliseconds":
				if _, n, _, ok := durationValue(source, field.expr); ok {
					v = float64(n) / float64(studioDurationScale(field.kind))
				}
			default:
				v, err = readMotionValue(source, field.expr, field.kind)
			}
			if err == nil && v != nil {
				loc.Fields[name] = v
			}
		}
		sites = append(sites, loc)
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(sites)
}

// Match the same literal the batch writer will edit. A rendered transform or
// CSSOM-normalized style is not a reliable source expectation.
func studioGizmoLiterals(ext string, src []byte, edit StudioEdit) (any, error) {
	var read func(StudioEdit, normalizedStudioValue) (normalizedStudioValue, error)
	switch ext {
	case ".gsx":
		tree, lang, err := gosx.Parse(src)
		if err != nil {
			return nil, ErrStudioNonLiteral
		}
		defer tree.Release()
		if tree.RootNode() == nil || tree.RootNode().HasError() {
			return nil, ErrStudioNonLiteral
		}
		read = func(e StudioEdit, want normalizedStudioValue) (normalizedStudioValue, error) {
			_, _, value, err := findGSXCSTTarget(tree.RootNode(), lang, src, e, want)
			return value, err
		}
	case ".go":
		fset := token.NewFileSet()
		file, err := parser.ParseFile(fset, edit.File, src, parser.ParseComments)
		if err != nil {
			return nil, ErrStudioNonLiteral
		}
		read = func(e StudioEdit, want normalizedStudioValue) (normalizedStudioValue, error) {
			match, err := findGoASTTarget(fset, file, src, e)
			if err != nil {
				return normalizedStudioValue{}, err
			}
			_, value, err := buildReplacementForExpr(match.expr, match.src, want)
			return value, err
		}
	default:
		return nil, ErrStudioTargetNotFound
	}
	switch edit.Field {
	case "pose":
		fields := make(map[string][3]float64)
		for _, field := range []string{"Position", "Rotation", "Scale"} {
			edit.Field = field
			if value, err := read(edit, normalizedStudioValue{kind: "vector3"}); err == nil {
				fields[field] = value.v3
			} else if errors.Is(err, ErrStudioConflict) {
				return nil, err
			}
		}
		return fields, nil
	case "transform", "style":
		value, err := read(edit, normalizedStudioValue{kind: "string"})
		return value.s, err
	default:
		return nil, ErrStudioTargetNotFound
	}
}
