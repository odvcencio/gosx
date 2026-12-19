package dev

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	gotreesitter "github.com/odvcencio/gotreesitter"
	"m31labs.dev/gosx"
	"m31labs.dev/gosx/internal/studiomotion"
)

const (
	// StudioCommitPath is the HTTP endpoint served by Server.StudioHandler
	// for live Inspector two-way source commits.
	StudioCommitPath = "/gosx/dev/studio"

	studioMaxRequestBytes = 1 << 20
)

var (
	// ErrStudioTargetNotFound is returned when no matching literal field/attribute
	// exists in the target source file.
	ErrStudioTargetNotFound = errors.New("dev studio: target field not found")
	// ErrStudioNonLiteral is returned when the target expression is not a safe
	// literal (e.g. a variable, binary expression, or function call).
	ErrStudioNonLiteral = errors.New("dev studio: target expression is not a literal")
	// ErrStudioConflict is returned when Expected does not match the current
	// literal value in source.
	ErrStudioConflict = errors.New("dev studio: source value conflict")
)

// StudioEdit describes one two-way motion studio mutation against a .go or
// .gsx source file. Only literal Vector3, float, string, and bool values are
// mutated; binary scene files and dynamic expressions are always rejected.
// For a node ID, optional line and column identify the start of its source
// element or composite literal. Without coordinates, the ID must be unique.
type StudioEdit struct {
	File        string              `json:"file"`
	NodeID      string              `json:"nodeId,omitempty"`
	NodeType    string              `json:"nodeType,omitempty"`
	Field       string              `json:"field"`
	Kind        string              `json:"kind,omitempty"` // "vector3" | "float" | "string" | "bool"
	Value       any                 `json:"value"`
	Expected    any                 `json:"expected,omitempty"`
	Line        int                 `json:"line,omitempty"`
	Column      int                 `json:"column,omitempty"`
	BaseSHA256  string              `json:"baseSha256,omitempty"`
	Motion      *StudioMotionTarget `json:"motion,omitempty"`
	Op          string              `json:"op,omitempty"`
	Index       int                 `json:"index,omitempty"`
	DeleteCount int                 `json:"deleteCount,omitempty"`
	Missing     bool                `json:"missing,omitempty"`
}

// StudioEditResult describes the exact byte-offset edit performed by
// ApplyStudioEdit / ApplySourceEdit.
type StudioEditResult struct {
	OK         bool    `json:"ok"`
	File       string  `json:"file"`
	NodeID     string  `json:"nodeId,omitempty"`
	Field      string  `json:"field"`
	Kind       string  `json:"kind"`
	Changed    bool    `json:"changed"`
	OldText    string  `json:"oldText"`
	NewText    string  `json:"newText"`
	ByteStart  int     `json:"byteStart"`
	ByteEnd    int     `json:"byteEnd"`
	Line       int     `json:"line"`
	DurationMS float64 `json:"durationMs"`
}

// StudioBatchRequest commits a group of source edits. An optional
// idempotency key allows the caller to retry the same payload after a lost response.
type StudioBatchRequest struct {
	Edits          []StudioEdit `json:"edits"`
	IdempotencyKey string       `json:"idempotencyKey,omitempty"`
}

type studioBatchResponse struct {
	OK         bool               `json:"ok"`
	Results    []StudioEditResult `json:"results"`
	DurationMS float64            `json:"durationMs"`
}

type normalizedStudioValue struct {
	kind string
	f    float64
	s    string
	b    bool
	v3   [3]float64
}

type studioByteMatch struct {
	start int
	end   int
	line  int
	expr  ast.Expr
	src   []byte
}

// StudioHandler returns an http.Handler exposing both the standard dev proxy
// routes and the two-way motion studio commit endpoint (POST /gosx/dev/studio).
func (s *Server) StudioHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST "+StudioCommitPath, s.ServeStudioCommit)
	s.registerSceneStudio(mux)
	mux.Handle("/", s.Handler())
	return mux
}

// ServeStudioCommit handles POST /gosx/dev/studio requests containing either a
// single StudioEdit JSON object or a {"edits":[...]} batch.
func (s *Server) ServeStudioCommit(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if rejectForeignDevWrite(w, r) {
		return
	}
	if s == nil || strings.TrimSpace(s.Dir) == "" {
		http.Error(w, "dev server Dir is not configured", http.StatusBadRequest)
		return
	}

	body, err := io.ReadAll(io.LimitReader(r.Body, studioMaxRequestBytes+1))
	if err != nil {
		http.Error(w, "failed to read request body", http.StatusBadRequest)
		return
	}
	if len(body) > studioMaxRequestBytes {
		http.Error(w, "studio edit payload too large", http.StatusRequestEntityTooLarge)
		return
	}
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		http.Error(w, "empty studio edit payload", http.StatusBadRequest)
		return
	}

	var batch StudioBatchRequest
	w.Header().Set("Content-Type", "application/json")
	if err := decodeStudioRequest(trimmed, &batch); err == nil && (batch.Edits != nil || batch.IdempotencyKey != "") {
		s.serveStudioBatch(w, r, batch, body)
		return
	}

	var single StudioEdit
	if err := decodeStudioRequest(trimmed, &single); err != nil {
		http.Error(w, fmt.Sprintf("invalid studio edit JSON: %v", err), http.StatusBadRequest)
		return
	}
	res, err := s.ApplyStudioEdit(single)
	if err != nil {
		writeStudioHTTPError(w, err)
		return
	}
	_ = json.NewEncoder(w).Encode(res)
}

func decodeStudioRequest(body []byte, target any) error {
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	if err := decoder.Decode(target); err != nil {
		return err
	}
	if decoder.Decode(new(any)) != io.EOF {
		return errors.New("expected a single JSON object")
	}
	return nil
}

func writeStudioHTTPError(w http.ResponseWriter, err error, results ...StudioEditResult) {
	status, response := studioHTTPError(err, results)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(response)
}

func studioHTTPError(err error, results []StudioEditResult) (int, map[string]any) {
	status := http.StatusBadRequest
	switch {
	case errors.Is(err, ErrStudioTargetNotFound):
		status = http.StatusNotFound
	case errors.Is(err, ErrStudioConflict):
		status = http.StatusConflict
	case errors.Is(err, ErrStudioNonLiteral):
		status = http.StatusUnprocessableEntity
	default:
		var underlying *os.PathError
		if len(results) > 0 || errors.As(err, &underlying) {
			status = http.StatusInternalServerError
		}
	}
	response := map[string]any{"ok": false, "error": err.Error()}
	if len(results) > 0 {
		response["results"] = results
	}
	return status, response
}

// ApplyStudioEdit applies a literal source edit to a .go or .gsx file inside
// s.Dir and broadcasts a studio-commit SSE notification when the file changed.
func (s *Server) ApplyStudioEdit(edit StudioEdit) (StudioEditResult, error) {
	if s == nil {
		return StudioEditResult{}, errors.New("dev studio: server is nil")
	}
	res, err := ApplyStudioEdit(s.Dir, edit)
	if err == nil && res.Changed {
		s.broadcast("studio-commit", res)
	}
	return res, err
}

// ApplyStudioEdit validates edit, reads the target .go/.gsx file inside
// rootDir, performs an exact byte-offset AST/CST literal mutation, validates the
// resulting syntax, and writes atomically via temp file + rename.
func ApplyStudioEdit(rootDir string, edit StudioEdit) (StudioEditResult, error) {
	results, err := ApplyStudioBatch(rootDir, []StudioEdit{edit})
	if err != nil {
		return StudioEditResult{}, err
	}
	return results[0], nil
}

// ApplySourceEdit mutates a single literal Vector3/float/string/bool value in
// Go (.go) or GoSX (.gsx) source bytes using AST/CST byte offsets without
// reformatting unrelated lines. It validates syntax before returning.
func ApplySourceEdit(src []byte, ext string, edit StudioEdit) ([]byte, StudioEditResult, error) {
	start := time.Now()
	ext = strings.ToLower(strings.TrimSpace(ext))
	if ext != ".go" && ext != ".gsx" {
		return nil, StudioEditResult{}, fmt.Errorf("dev studio: unsupported source extension %q (only .go and .gsx are editable; binary scene files are disallowed)", ext)
	}
	if edit.Motion != nil {
		return applyMotionSourceEdit(src, ext, edit)
	}
	if strings.TrimSpace(edit.Field) == "" {
		return nil, StudioEditResult{}, errors.New("dev studio: field name is required")
	}

	want, err := normalizeStudioEditValue(edit.Kind, edit.Value)
	if err != nil {
		return nil, StudioEditResult{}, err
	}

	var expected *normalizedStudioValue
	if edit.Expected != nil {
		exp, err := normalizeStudioEditValue(want.kind, edit.Expected)
		if err != nil {
			return nil, StudioEditResult{}, fmt.Errorf("dev studio: invalid expected value: %w", err)
		}
		expected = &exp
	}

	var out []byte
	var res StudioEditResult
	if ext == ".go" {
		out, res, err = applyGoSourceEdit(src, edit, want, expected)
	} else {
		out, res, err = applyGSXSourceEdit(src, edit, want, expected)
	}
	if err != nil {
		return nil, StudioEditResult{}, err
	}

	res.File = edit.File
	res.NodeID = edit.NodeID
	res.Field = edit.Field
	res.Kind = want.kind
	res.OK = true
	res.DurationMS = float64(time.Since(start).Microseconds()) / 1000.0
	return out, res, nil
}

func resolveStudioSourcePath(rootDir, file string) (absPath, relPath, ext string, err error) {
	if strings.TrimSpace(rootDir) == "" {
		return "", "", "", errors.New("dev studio: rootDir is required")
	}
	if strings.TrimSpace(file) == "" {
		return "", "", "", errors.New("dev studio: file is required")
	}

	cleanRoot, err := filepath.Abs(filepath.Clean(rootDir))
	if err != nil {
		return "", "", "", fmt.Errorf("dev studio: resolve root: %w", err)
	}
	if realRoot, rErr := filepath.EvalSymlinks(cleanRoot); rErr == nil {
		cleanRoot = realRoot
	}

	cleaned := filepath.Clean(file)
	var candidate string
	if filepath.IsAbs(cleaned) {
		candidate = cleaned
	} else {
		candidate = filepath.Join(cleanRoot, cleaned)
	}
	absCandidate, err := filepath.Abs(candidate)
	if err != nil {
		return "", "", "", fmt.Errorf("dev studio: resolve file: %w", err)
	}
	realCandidate, err := filepath.EvalSymlinks(absCandidate)
	if err != nil {
		return "", "", "", fmt.Errorf("dev studio: resolve symlinks for %s: %w", file, err)
	}
	rel, err := filepath.Rel(cleanRoot, realCandidate)
	if err != nil || relOutsideRoot(rel) {
		return "", "", "", fmt.Errorf("dev studio: file %q escapes workspace root", file)
	}

	ext = strings.ToLower(filepath.Ext(realCandidate))
	if ext != ".go" && ext != ".gsx" {
		return "", "", "", fmt.Errorf("dev studio: refusing non-source file %q (only .go and .gsx allowed)", rel)
	}
	return realCandidate, filepath.ToSlash(rel), ext, nil
}

func stageStudioFile(path string, data []byte, perm os.FileMode) (string, error) {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".inspector-studio-*.tmp")
	if err != nil {
		return "", err
	}
	name := tmp.Name()
	ready := false
	defer func() {
		if !ready {
			_ = tmp.Close()
			_ = os.Remove(name)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		return "", err
	}
	if err := tmp.Chmod(perm); err != nil {
		return "", err
	}
	if err := tmp.Sync(); err != nil {
		return "", err
	}
	if err := tmp.Close(); err != nil {
		return "", err
	}
	ready = true
	return name, nil
}

func normalizeStudioEditValue(kind string, val any) (normalizedStudioValue, error) {
	k := canonicalStudioKind(kind)
	if k == "" {
		k = inferStudioKind(val)
	}
	switch k {
	case "float":
		f, err := coerceFloat(val)
		if err != nil {
			return normalizedStudioValue{}, fmt.Errorf("dev studio: float value: %w", err)
		}
		return normalizedStudioValue{kind: "float", f: f}, nil
	case "string":
		s, ok := val.(string)
		if !ok {
			return normalizedStudioValue{}, fmt.Errorf("dev studio: expected string value, got %T", val)
		}
		return normalizedStudioValue{kind: "string", s: s}, nil
	case "bool":
		b, ok := val.(bool)
		if !ok {
			return normalizedStudioValue{}, fmt.Errorf("dev studio: expected bool value, got %T", val)
		}
		return normalizedStudioValue{kind: "bool", b: b}, nil
	case "vector3":
		v3, err := coerceVector3(val)
		if err != nil {
			return normalizedStudioValue{}, fmt.Errorf("dev studio: vector3 value: %w", err)
		}
		return normalizedStudioValue{kind: "vector3", v3: v3}, nil
	default:
		return normalizedStudioValue{}, fmt.Errorf("dev studio: unsupported value kind %q", kind)
	}
}

func canonicalStudioKind(kind string) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "":
		return ""
	case "float", "float64", "float32", "number", "int":
		return "float"
	case "string", "str", "color":
		return "string"
	case "bool", "boolean":
		return "bool"
	case "vector3", "vec3":
		return "vector3"
	default:
		return strings.ToLower(strings.TrimSpace(kind))
	}
}

func inferStudioKind(val any) string {
	switch val.(type) {
	case bool:
		return "bool"
	case string:
		return "string"
	case float64, float32, int, int64, int32, json.Number:
		return "float"
	case [3]float64, []float64, []any, map[string]any:
		return "vector3"
	default:
		return ""
	}
}

func coerceFloat(v any) (float64, error) {
	var f float64
	switch n := v.(type) {
	case float64:
		f = n
	case float32:
		f = float64(n)
	case int:
		f = float64(n)
	case int64:
		f = float64(n)
	case int32:
		f = float64(n)
	case json.Number:
		parsed, err := n.Float64()
		if err != nil {
			return 0, err
		}
		f = parsed
	default:
		return 0, fmt.Errorf("expected numeric value, got %T", v)
	}
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return 0, errors.New("non-finite float value")
	}
	if f == 0 {
		f = 0 // normalize -0
	}
	return f, nil
}

func coerceVector3(v any) ([3]float64, error) {
	var out [3]float64
	switch raw := v.(type) {
	case [3]float64:
		out = raw
	case []float64:
		if len(raw) != 3 {
			return out, fmt.Errorf("expected 3 components, got %d", len(raw))
		}
		copy(out[:], raw)
	case []any:
		if len(raw) != 3 {
			return out, fmt.Errorf("expected 3 components, got %d", len(raw))
		}
		for i := 0; i < 3; i++ {
			f, err := coerceFloat(raw[i])
			if err != nil {
				return out, err
			}
			out[i] = f
		}
	case map[string]any:
		xVal, xOK := lookupCaseKey(raw, "x")
		yVal, yOK := lookupCaseKey(raw, "y")
		zVal, zOK := lookupCaseKey(raw, "z")
		if !xOK || !yOK || !zOK {
			return out, errors.New("vector3 map requires x, y, z keys")
		}
		var err error
		if out[0], err = coerceFloat(xVal); err != nil {
			return out, err
		}
		if out[1], err = coerceFloat(yVal); err != nil {
			return out, err
		}
		if out[2], err = coerceFloat(zVal); err != nil {
			return out, err
		}
	default:
		return out, fmt.Errorf("expected [3]float64 or {x,y,z}, got %T", v)
	}
	for i := 0; i < 3; i++ {
		if math.IsNaN(out[i]) || math.IsInf(out[i], 0) {
			return out, errors.New("non-finite vector3 component")
		}
		if out[i] == 0 {
			out[i] = 0
		}
	}
	return out, nil
}

func lookupCaseKey(m map[string]any, key string) (any, bool) {
	if v, ok := m[key]; ok {
		return v, true
	}
	if v, ok := m[strings.ToUpper(key)]; ok {
		return v, true
	}
	return nil, false
}

func applyGoSourceEdit(src []byte, edit StudioEdit, want normalizedStudioValue, expected *normalizedStudioValue) ([]byte, StudioEditResult, error) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, edit.File, src, parser.ParseComments)
	if err != nil {
		return nil, StudioEditResult{}, fmt.Errorf("dev studio: parse Go source: %w", err)
	}
	match, err := findGoASTTarget(fset, file, src, edit)
	if err != nil {
		return nil, StudioEditResult{}, err
	}

	replacement, oldVal, err := buildReplacementForExpr(match.expr, match.src, want)
	if err != nil {
		return nil, StudioEditResult{}, err
	}
	if expected != nil && !studioValuesEqual(*expected, oldVal) {
		return nil, StudioEditResult{}, fmt.Errorf("%w: %s", ErrStudioConflict, edit.Field)
	}

	oldText := string(src[match.start:match.end])
	changed := oldText != replacement && !studioValuesEqual(want, oldVal)
	var out []byte
	if changed {
		out = make([]byte, 0, len(src)-(match.end-match.start)+len(replacement))
		out = append(out, src[:match.start]...)
		out = append(out, replacement...)
		out = append(out, src[match.end:]...)

		// Validate mutated Go file parses cleanly before committing.
		verifyFset := token.NewFileSet()
		if _, err := parser.ParseFile(verifyFset, edit.File, out, parser.ParseComments); err != nil {
			return nil, StudioEditResult{}, fmt.Errorf("dev studio: post-edit Go parse validation failed: %w", err)
		}
	} else {
		out = append([]byte(nil), src...)
		replacement = oldText
	}

	return out, StudioEditResult{
		Changed:   changed,
		OldText:   oldText,
		NewText:   replacement,
		ByteStart: match.start,
		ByteEnd:   match.end,
		Line:      match.line,
	}, nil
}

func findGoASTTarget(fset *token.FileSet, file *ast.File, src []byte, edit StudioEdit) (studioByteMatch, error) {
	var candidates []studioByteMatch
	var nodes int

	ast.Inspect(file, func(n ast.Node) bool {
		if n == nil {
			return false
		}
		switch node := n.(type) {
		case *ast.CompositeLit:
			if !compositeHasStudioID(node, edit.NodeID) {
				return true
			}
			pos := fset.PositionFor(node.Pos(), false)
			if edit.NodeID != "" {
				if !studioCoordinatesMatch(edit, pos.Line, pos.Column) {
					return true
				}
				nodes++
			}
			if !studioTypeMatches(compositeTypeName(node.Type), edit.NodeType) {
				return true
			}
			for _, elt := range node.Elts {
				kv, ok := elt.(*ast.KeyValueExpr)
				if !ok {
					continue
				}
				keyName := keyExprName(kv.Key)
				if keyName == "" || !studioFieldMatches(keyName, edit.Field) {
					continue
				}
				start := fset.PositionFor(kv.Value.Pos(), false).Offset
				end := studiomotion.PhysicalEnd(src, fset.File(kv.Value.Pos()), kv.Value)
				if start >= 0 && end <= len(src) && start < end {
					candidates = append(candidates, studioByteMatch{
						start: start,
						end:   end,
						line:  fset.PositionFor(kv.Value.Pos(), false).Line,
						expr:  kv.Value,
						src:   src[start:end],
					})
				}
			}
		case *ast.AssignStmt:
			if edit.NodeID != "" {
				return true
			}
			for i, lhs := range node.Lhs {
				if i >= len(node.Rhs) {
					continue
				}
				name := lhsFieldName(lhs)
				if name == "" || !studioFieldMatches(name, edit.Field) {
					continue
				}
				rhs := node.Rhs[i]
				start := fset.PositionFor(rhs.Pos(), false).Offset
				end := studiomotion.PhysicalEnd(src, fset.File(rhs.Pos()), rhs)
				if start >= 0 && end <= len(src) && start < end {
					candidates = append(candidates, studioByteMatch{
						start: start,
						end:   end,
						line:  fset.PositionFor(rhs.Pos(), false).Line,
						expr:  rhs,
						src:   src[start:end],
					})
				}
			}
		case *ast.ValueSpec:
			if edit.NodeID != "" {
				return true
			}
			for i, ident := range node.Names {
				if i >= len(node.Values) {
					continue
				}
				if !studioFieldMatches(ident.Name, edit.Field) {
					continue
				}
				val := node.Values[i]
				start := fset.PositionFor(val.Pos(), false).Offset
				end := studiomotion.PhysicalEnd(src, fset.File(val.Pos()), val)
				if start >= 0 && end <= len(src) && start < end {
					candidates = append(candidates, studioByteMatch{
						start: start,
						end:   end,
						line:  fset.PositionFor(val.Pos(), false).Line,
						expr:  val,
						src:   src[start:end],
					})
				}
			}
		}
		return true
	})

	if edit.NodeID == "" && (edit.Line != 0 || edit.Column != 0) {
		matching := candidates[:0]
		for _, candidate := range candidates {
			if line, col := studiomotion.Position(src, candidate.start); studioCoordinatesMatch(edit, line, col) {
				matching = append(matching, candidate)
			}
		}
		candidates = matching
	}
	if nodes > 1 || len(candidates) > 1 {
		return studioByteMatch{}, studioAmbiguousTarget(edit)
	}
	if len(candidates) == 0 {
		return studioByteMatch{}, fmt.Errorf("%w: %s (nodeId=%q)", ErrStudioTargetNotFound, edit.Field, edit.NodeID)
	}
	return candidates[0], nil
}

func studioCoordinatesMatch(edit StudioEdit, line, column int) bool {
	return edit.Line == 0 && edit.Column == 0 || edit.Line == line && edit.Column == column
}

func studioAmbiguousTarget(edit StudioEdit) error {
	return fmt.Errorf("%w: ambiguous %s target (nodeId=%q)", ErrStudioConflict, edit.Field, edit.NodeID)
}

func studioTypeMatches(name, want string) bool {
	return want == "" || name == "" || strings.EqualFold(name, want)
}

func compositeHasStudioID(lit *ast.CompositeLit, id string) bool {
	if id == "" {
		return true
	}
	for _, elt := range lit.Elts {
		kv, ok := elt.(*ast.KeyValueExpr)
		if !ok {
			continue
		}
		key := keyExprName(kv.Key)
		if strings.EqualFold(key, "ID") || strings.EqualFold(key, "Name") {
			if str, ok := extractStringLiteral(kv.Value); ok && str == id {
				return true
			}
		}
	}
	return false
}

func compositeTypeName(expr ast.Expr) string {
	switch t := expr.(type) {
	case *ast.Ident:
		return t.Name
	case *ast.SelectorExpr:
		return t.Sel.Name
	default:
		return ""
	}
}

func keyExprName(expr ast.Expr) string {
	switch k := expr.(type) {
	case *ast.Ident:
		return k.Name
	case *ast.BasicLit:
		if k.Kind == token.STRING {
			s, err := strconv.Unquote(k.Value)
			if err == nil {
				return s
			}
		}
	}
	return ""
}

func lhsFieldName(expr ast.Expr) string {
	switch lhs := expr.(type) {
	case *ast.Ident:
		return lhs.Name
	case *ast.SelectorExpr:
		return lhs.Sel.Name
	default:
		return ""
	}
}

func studioFieldMatches(candidate, want string) bool {
	if strings.EqualFold(candidate, want) {
		return true
	}
	return normalizeFieldKey(candidate) == normalizeFieldKey(want)
}

func normalizeFieldKey(s string) string {
	s = strings.TrimSpace(s)
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == '_' || c == '-' {
			continue
		}
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		b.WriteByte(c)
	}
	return b.String()
}

func buildReplacementForExpr(expr ast.Expr, exprSrc []byte, want normalizedStudioValue) (string, normalizedStudioValue, error) {
	switch want.kind {
	case "float":
		cur, ok := extractFloatLiteral(expr)
		if !ok {
			return "", normalizedStudioValue{}, fmt.Errorf("%w: expected numeric literal, got %q", ErrStudioNonLiteral, strings.TrimSpace(string(exprSrc)))
		}
		return formatStudioFloat(want.f), normalizedStudioValue{kind: "float", f: cur}, nil
	case "string":
		cur, ok := extractStringLiteral(expr)
		if !ok {
			return "", normalizedStudioValue{}, fmt.Errorf("%w: expected string literal, got %q", ErrStudioNonLiteral, strings.TrimSpace(string(exprSrc)))
		}
		return strconv.Quote(want.s), normalizedStudioValue{kind: "string", s: cur}, nil
	case "bool":
		cur, ok := extractBoolLiteral(expr)
		if !ok {
			return "", normalizedStudioValue{}, fmt.Errorf("%w: expected bool literal, got %q", ErrStudioNonLiteral, strings.TrimSpace(string(exprSrc)))
		}
		return strconv.FormatBool(want.b), normalizedStudioValue{kind: "bool", b: cur}, nil
	case "vector3":
		return buildVector3Replacement(expr, exprSrc, want.v3)
	default:
		return "", normalizedStudioValue{}, fmt.Errorf("dev studio: unsupported kind %q", want.kind)
	}
}

func buildVector3Replacement(expr ast.Expr, exprSrc []byte, want [3]float64) (string, normalizedStudioValue, error) {
	switch node := expr.(type) {
	case *ast.CallExpr:
		callee := compositeOrCallName(node.Fun)
		if callee != "Vec3" && callee != "Rotate" && callee != "Vector3" {
			return "", normalizedStudioValue{}, fmt.Errorf("%w: unsupported vector3 call %q", ErrStudioNonLiteral, callee)
		}
		if len(node.Args) != 3 {
			return "", normalizedStudioValue{}, fmt.Errorf("%w: vector3 call must have 3 literal args", ErrStudioNonLiteral)
		}
		var cur [3]float64
		for i := 0; i < 3; i++ {
			f, ok := extractFloatLiteral(node.Args[i])
			if !ok {
				return "", normalizedStudioValue{}, fmt.Errorf("%w: vector3 component %d is not a literal", ErrStudioNonLiteral, i)
			}
			cur[i] = f
		}
		// Preserve exact callee prefix from exprSrc before '('.
		openIdx := bytes.IndexByte(exprSrc, '(')
		prefix := callee
		if openIdx > 0 {
			prefix = string(exprSrc[:openIdx])
		}
		formatted := fmt.Sprintf("%s(%s, %s, %s)",
			prefix,
			formatStudioFloat(want[0]),
			formatStudioFloat(want[1]),
			formatStudioFloat(want[2]),
		)
		return formatted, normalizedStudioValue{kind: "vector3", v3: cur}, nil

	case *ast.CompositeLit:
		typeName := compositeTypeName(node.Type)
		if typeName != "Vector3" && typeName != "" {
			return "", normalizedStudioValue{}, fmt.Errorf("%w: unsupported composite type %q for vector3", ErrStudioNonLiteral, typeName)
		}
		openIdx := bytes.IndexByte(exprSrc, '{')
		prefix := "Vector3"
		if openIdx >= 0 {
			prefix = string(exprSrc[:openIdx])
		}
		if len(node.Elts) == 0 {
			formatted := fmt.Sprintf("%s{X: %s, Y: %s, Z: %s}",
				prefix,
				formatStudioFloat(want[0]),
				formatStudioFloat(want[1]),
				formatStudioFloat(want[2]),
			)
			return formatted, normalizedStudioValue{kind: "vector3"}, nil
		}
		keyed := false
		var cur [3]float64
		for i, elt := range node.Elts {
			if kv, ok := elt.(*ast.KeyValueExpr); ok {
				keyed = true
				f, ok := extractFloatLiteral(kv.Value)
				if !ok {
					return "", normalizedStudioValue{}, fmt.Errorf("%w: vector3 field %q is not a literal", ErrStudioNonLiteral, keyExprName(kv.Key))
				}
				switch strings.ToUpper(keyExprName(kv.Key)) {
				case "X":
					cur[0] = f
				case "Y":
					cur[1] = f
				case "Z":
					cur[2] = f
				default:
					return "", normalizedStudioValue{}, fmt.Errorf("%w: unexpected vector3 key %q", ErrStudioNonLiteral, keyExprName(kv.Key))
				}
			} else if i < 3 {
				f, ok := extractFloatLiteral(elt)
				if !ok {
					return "", normalizedStudioValue{}, fmt.Errorf("%w: vector3 element %d is not a literal", ErrStudioNonLiteral, i)
				}
				cur[i] = f
			}
		}
		var formatted string
		if keyed {
			formatted = fmt.Sprintf("%s{X: %s, Y: %s, Z: %s}",
				prefix,
				formatStudioFloat(want[0]),
				formatStudioFloat(want[1]),
				formatStudioFloat(want[2]),
			)
		} else {
			formatted = fmt.Sprintf("%s{%s, %s, %s}",
				prefix,
				formatStudioFloat(want[0]),
				formatStudioFloat(want[1]),
				formatStudioFloat(want[2]),
			)
		}
		return formatted, normalizedStudioValue{kind: "vector3", v3: cur}, nil
	}
	return "", normalizedStudioValue{}, fmt.Errorf("%w: expected Vector3 literal, got %q", ErrStudioNonLiteral, strings.TrimSpace(string(exprSrc)))
}

func compositeOrCallName(expr ast.Expr) string {
	switch e := expr.(type) {
	case *ast.Ident:
		return e.Name
	case *ast.SelectorExpr:
		return e.Sel.Name
	default:
		return ""
	}
}

func extractFloatLiteral(expr ast.Expr) (float64, bool) {
	sign := 1.0
	if un, ok := expr.(*ast.UnaryExpr); ok {
		if un.Op == token.SUB {
			sign = -1.0
			expr = un.X
		} else if un.Op == token.ADD {
			expr = un.X
		} else {
			return 0, false
		}
	}
	lit, ok := expr.(*ast.BasicLit)
	if !ok || (lit.Kind != token.INT && lit.Kind != token.FLOAT) {
		return 0, false
	}
	var val float64
	var err error
	if lit.Kind == token.INT {
		// Go integer literals: base 0 honours 0x/0b/0o prefixes and a
		// leading-zero octal, unlike ParseFloat's decimal reading.
		var iv int64
		iv, err = strconv.ParseInt(lit.Value, 0, 64)
		if err != nil {
			var uv uint64
			uv, uerr := strconv.ParseUint(lit.Value, 0, 64)
			if uerr != nil {
				return 0, false
			}
			val = float64(uv)
			err = nil
		} else {
			val = float64(iv)
		}
	} else {
		val, err = strconv.ParseFloat(lit.Value, 64)
	}
	if err != nil || math.IsNaN(val) || math.IsInf(val, 0) {
		return 0, false
	}
	res := sign * val
	if res == 0 {
		res = 0
	}
	return res, true
}

func extractStringLiteral(expr ast.Expr) (string, bool) {
	lit, ok := expr.(*ast.BasicLit)
	if !ok || lit.Kind != token.STRING {
		return "", false
	}
	val, err := strconv.Unquote(lit.Value)
	if err != nil {
		return "", false
	}
	return val, true
}

func extractBoolLiteral(expr ast.Expr) (bool, bool) {
	ident, ok := expr.(*ast.Ident)
	if !ok {
		return false, false
	}
	switch ident.Name {
	case "true":
		return true, true
	case "false":
		return false, true
	default:
		return false, false
	}
}

func formatStudioFloat(v float64) string {
	if v == 0 {
		v = 0
	}
	return strconv.FormatFloat(v, 'f', -1, 64)
}

func studioValuesEqual(a, b normalizedStudioValue) bool {
	if a.kind != b.kind {
		return false
	}
	switch a.kind {
	case "float":
		return math.Abs(a.f-b.f) <= 1e-6
	case "string":
		return a.s == b.s
	case "bool":
		return a.b == b.b
	case "vector3":
		return math.Abs(a.v3[0]-b.v3[0]) <= 1e-6 &&
			math.Abs(a.v3[1]-b.v3[1]) <= 1e-6 &&
			math.Abs(a.v3[2]-b.v3[2]) <= 1e-6
	default:
		return false
	}
}

func applyGSXSourceEdit(src []byte, edit StudioEdit, want normalizedStudioValue, expected *normalizedStudioValue) ([]byte, StudioEditResult, error) {
	tree, lang, err := gosx.Parse(src)
	if err != nil {
		return nil, StudioEditResult{}, fmt.Errorf("dev studio: parse GSX source: %w", err)
	}
	root := tree.RootNode()
	if root == nil || root.HasError() {
		return nil, StudioEditResult{}, fmt.Errorf("dev studio: GSX source has syntax errors")
	}

	match, replacement, oldVal, err := findGSXCSTTarget(root, lang, src, edit, want)
	if err != nil {
		return nil, StudioEditResult{}, err
	}
	if expected != nil && !studioValuesEqual(*expected, oldVal) {
		return nil, StudioEditResult{}, fmt.Errorf("%w: %s", ErrStudioConflict, edit.Field)
	}

	oldText := string(src[match.start:match.end])
	changed := oldText != replacement && !studioValuesEqual(want, oldVal)
	var out []byte
	if changed {
		out = make([]byte, 0, len(src)-(match.end-match.start)+len(replacement))
		out = append(out, src[:match.start]...)
		out = append(out, replacement...)
		out = append(out, src[match.end:]...)

		verifyTree, _, vErr := gosx.Parse(out)
		if vErr != nil {
			return nil, StudioEditResult{}, fmt.Errorf("dev studio: post-edit GSX parse failed: %w", vErr)
		}
		if verifyTree == nil || verifyTree.RootNode() == nil || verifyTree.RootNode().HasError() {
			return nil, StudioEditResult{}, errors.New("dev studio: post-edit GSX validation produced syntax errors")
		}
	} else {
		out = append([]byte(nil), src...)
		replacement = oldText
	}

	return out, StudioEditResult{
		Changed:   changed,
		OldText:   oldText,
		NewText:   replacement,
		ByteStart: match.start,
		ByteEnd:   match.end,
		Line:      match.line,
	}, nil
}

type gsxCandidate struct {
	match       studioByteMatch
	replacement string
	oldVal      normalizedStudioValue
}

func findGSXCSTTarget(root *gotreesitter.Node, lang *gotreesitter.Language, src []byte, edit StudioEdit, want normalizedStudioValue) (studioByteMatch, string, normalizedStudioValue, error) {
	var candidates []gsxCandidate
	var firstErr error
	var nodes int
	match := func(n *gotreesitter.Node) (*gsxCandidate, error) {
		matchNode := func(name string) bool {
			if edit.NodeID != "" {
				point := n.StartPoint()
				if !studioCoordinatesMatch(edit, int(point.Row)+1, int(point.Column)+1) {
					return false
				}
				nodes++
			}
			return studioTypeMatches(name, edit.NodeType)
		}
		switch n.Type(lang) {
		case "jsx_opening_element", "jsx_self_closing_element":
			var attrs []*gotreesitter.Node
			for i := 0; i < int(n.NamedChildCount()); i++ {
				if child := n.NamedChild(i); child.Type(lang) == "jsx_attribute" {
					attrs = append(attrs, child)
				}
			}
			if !gsxElementHasStudioID(attrs, lang, src, edit.NodeID) {
				break
			}
			var tag string
			if name := n.ChildByFieldName("name", lang); name != nil {
				tag = strings.TrimSpace(string(src[name.StartByte():name.EndByte()]))
				tag = tag[strings.LastIndexByte(tag, '.')+1:]
			}
			if matchNode(tag) {
				return matchGSXElementAttr(attrs, lang, src, edit, want)
			}
		case "composite_literal":
			start, end := int(n.StartByte()), int(n.EndByte())
			fset := token.NewFileSet()
			expr, err := parser.ParseExprFrom(fset, "", src[start:end], parser.SkipObjectResolution)
			lit, ok := expr.(*ast.CompositeLit)
			if err == nil && ok && compositeHasStudioID(lit, edit.NodeID) && matchNode(compositeTypeName(lit.Type)) {
				return matchGSXCompositeLiteral(src, start, end, fset.File(lit.Pos()), lit, edit, want)
			}
		}
		return nil, nil
	}
	var walk func(*gotreesitter.Node)
	walk = func(n *gotreesitter.Node) {
		if n == nil {
			return
		}
		candidate, err := match(n)
		if err != nil && firstErr == nil {
			firstErr = err
		}
		if candidate != nil {
			line, col := studiomotion.Position(src, candidate.match.start)
			if edit.NodeID != "" || studioCoordinatesMatch(edit, line, col) {
				candidates = append(candidates, *candidate)
			}
		}
		for i := 0; i < int(n.NamedChildCount()); i++ {
			walk(n.NamedChild(i))
		}
	}
	walk(root)

	if nodes > 1 || len(candidates) > 1 {
		return studioByteMatch{}, "", normalizedStudioValue{}, studioAmbiguousTarget(edit)
	}
	if len(candidates) == 0 {
		if firstErr != nil {
			return studioByteMatch{}, "", normalizedStudioValue{}, firstErr
		}
		return studioByteMatch{}, "", normalizedStudioValue{}, fmt.Errorf("%w: %s (nodeId=%q)", ErrStudioTargetNotFound, edit.Field, edit.NodeID)
	}

	candidate := candidates[0]
	return candidate.match, candidate.replacement, candidate.oldVal, nil
}

func gsxElementHasStudioID(attrs []*gotreesitter.Node, lang *gotreesitter.Language, src []byte, id string) bool {
	if id == "" {
		return true
	}
	for _, attr := range attrs {
		name := attr.ChildByFieldName("name", lang)
		value := attr.ChildByFieldName("value", lang)
		if name == nil || value == nil {
			continue
		}
		attrName := string(src[name.StartByte():name.EndByte()])
		if strings.EqualFold(attrName, "id") || strings.EqualFold(attrName, "name") {
			if literal, ok := extractGSXAttrString(src, lang, value); ok && literal == id {
				return true
			}
		}
	}
	return false
}

func matchGSXElementAttr(attrs []*gotreesitter.Node, lang *gotreesitter.Language, src []byte, edit StudioEdit, want normalizedStudioValue) (*gsxCandidate, error) {
	for _, attr := range attrs {
		nameNode := attr.ChildByFieldName("name", lang)
		if nameNode == nil {
			continue
		}
		attrName := strings.TrimSpace(string(src[nameNode.StartByte():nameNode.EndByte()]))
		if !studioFieldMatches(attrName, edit.Field) {
			continue
		}

		valNode := attr.ChildByFieldName("value", lang)
		if valNode == nil {
			// Boolean shorthand attribute, e.g. <Mesh visible />.
			if want.kind != "bool" {
				return nil, fmt.Errorf("%w: boolean shorthand %s requires bool kind", ErrStudioNonLiteral, attrName)
			}
			start := int(attr.StartByte())
			end := int(attr.EndByte())
			replacement := attrName
			if !want.b {
				replacement = attrName + "={false}"
			}
			return &gsxCandidate{
				match: studioByteMatch{
					start: start,
					end:   end,
					line:  int(attr.StartPoint().Row) + 1,
					src:   src[start:end],
				},
				replacement: replacement,
				oldVal:      normalizedStudioValue{kind: "bool", b: true},
			}, nil
		}

		valType := valNode.Type(lang)
		start := int(valNode.StartByte())
		end := int(valNode.EndByte())
		if start < 0 || end > len(src) || start >= end {
			return nil, nil
		}

		if valType == "jsx_string_literal" {
			if want.kind != "string" {
				return nil, fmt.Errorf("%w: attribute %s is a string literal, cannot assign %s", ErrStudioNonLiteral, attrName, want.kind)
			}
			cur, err := strconv.Unquote(string(src[start:end]))
			if err != nil {
				return nil, fmt.Errorf("%w: invalid string literal in %s", ErrStudioNonLiteral, attrName)
			}
			return &gsxCandidate{
				match: studioByteMatch{
					start: start,
					end:   end,
					line:  int(valNode.StartPoint().Row) + 1,
					src:   src[start:end],
				},
				replacement: strconv.Quote(want.s),
				oldVal:      normalizedStudioValue{kind: "string", s: cur},
			}, nil
		}

		if valType == "jsx_attribute_expression" || valType == "jsx_expression_container" {
			raw := src[start:end]
			if len(raw) < 2 || raw[0] != '{' || raw[len(raw)-1] != '}' {
				return nil, fmt.Errorf("%w: malformed attribute expression in %s", ErrStudioNonLiteral, attrName)
			}
			inner := raw[1 : len(raw)-1]
			trimLeft := len(inner) - len(bytes.TrimLeft(inner, " \t\r\n"))
			innerTrimmed := bytes.TrimSpace(inner)
			if len(innerTrimmed) == 0 {
				return nil, fmt.Errorf("%w: empty attribute expression in %s", ErrStudioNonLiteral, attrName)
			}
			fset := token.NewFileSet()
			expr, err := parser.ParseExprFrom(fset, "", innerTrimmed, 0)
			if err != nil {
				return nil, fmt.Errorf("%w: %s expression is not a Go literal (%v)", ErrStudioNonLiteral, attrName, err)
			}
			exprStart := start + 1 + trimLeft + fset.Position(expr.Pos()).Offset
			exprEnd := start + 1 + trimLeft + studiomotion.PhysicalEnd(innerTrimmed, fset.File(expr.Pos()), expr)
			if exprStart < 0 || exprEnd > len(src) || exprStart >= exprEnd {
				return nil, fmt.Errorf("%w: invalid expression bounds for %s", ErrStudioNonLiteral, attrName)
			}
			replacement, oldVal, err := buildReplacementForExpr(expr, src[exprStart:exprEnd], want)
			if err != nil {
				return nil, err
			}
			return &gsxCandidate{
				match: studioByteMatch{
					start: exprStart,
					end:   exprEnd,
					line:  int(valNode.StartPoint().Row) + 1,
					expr:  expr,
					src:   src[exprStart:exprEnd],
				},
				replacement: replacement,
				oldVal:      oldVal,
			}, nil
		}
	}
	return nil, nil
}

func extractGSXAttrString(src []byte, lang *gotreesitter.Language, valNode *gotreesitter.Node) (string, bool) {
	start := int(valNode.StartByte())
	end := int(valNode.EndByte())
	if start < 0 || end > len(src) || start >= end {
		return "", false
	}
	switch valNode.Type(lang) {
	case "jsx_string_literal":
		s, err := strconv.Unquote(string(src[start:end]))
		return s, err == nil
	case "jsx_attribute_expression", "jsx_expression_container":
		raw := bytes.TrimSpace(src[start:end])
		if len(raw) >= 2 && raw[0] == '{' && raw[len(raw)-1] == '}' {
			inner := bytes.TrimSpace(raw[1 : len(raw)-1])
			expr, err := parser.ParseExpr(string(inner))
			if err == nil {
				return extractStringLiteral(expr)
			}
		}
	}
	return "", false
}

func matchGSXCompositeLiteral(src []byte, start, end int, file *token.File, lit *ast.CompositeLit, edit StudioEdit, want normalizedStudioValue) (*gsxCandidate, error) {
	for _, elt := range lit.Elts {
		kv, ok := elt.(*ast.KeyValueExpr)
		if !ok {
			continue
		}
		keyName := keyExprName(kv.Key)
		if keyName == "" || !studioFieldMatches(keyName, edit.Field) {
			continue
		}
		vStart := start + file.Offset(kv.Value.Pos())
		vEnd := start + studiomotion.PhysicalEnd(src[start:end], file, kv.Value)
		if vStart < 0 || vEnd > len(src) || vStart >= vEnd {
			continue
		}
		replacement, oldVal, err := buildReplacementForExpr(kv.Value, src[vStart:vEnd], want)
		if err != nil {
			return nil, err
		}
		line := 1 + bytes.Count(src[:vStart], []byte("\n"))
		return &gsxCandidate{
			match: studioByteMatch{
				start: vStart,
				end:   vEnd,
				line:  line,
				expr:  kv.Value,
				src:   src[vStart:vEnd],
			},
			replacement: replacement,
			oldVal:      oldVal,
		}, nil
	}
	return nil, nil
}
