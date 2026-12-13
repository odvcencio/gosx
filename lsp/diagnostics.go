package lsp

import (
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"strings"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/format"
	"m31labs.dev/gosx/ir"
)

// Severity values follow the LSP DiagnosticSeverity enum (textDocument/
// publishDiagnostics): 1 is Error, 2 is Warning. Only these two are used
// today; gosx has no Information (3) or Hint (4) diagnostics.
const (
	SeverityError   = 1
	SeverityWarning = 2
)

// severityFromIR maps an ir.Severity onto the matching LSP severity value.
// ir.SeverityError (the zero value) maps to SeverityError, so every
// existing built-in diagnostic — none of which sets ir.Diagnostic.Severity
// — keeps its current LSP severity unchanged.
func severityFromIR(sev ir.Severity) int {
	if sev == ir.SeverityWarning {
		return SeverityWarning
	}
	return SeverityError
}

// Position is an LSP line/character coordinate.
type Position struct {
	Line      int `json:"line"`
	Character int `json:"character"`
}

// Range is an LSP range.
type Range struct {
	Start Position `json:"start"`
	End   Position `json:"end"`
}

// Diagnostic is an LSP-compatible diagnostic payload.
type Diagnostic struct {
	Range    Range  `json:"range"`
	Severity int    `json:"severity,omitempty"`
	Source   string `json:"source,omitempty"`
	Message  string `json:"message"`
}

// Analyze parses and validates GoSX source, returning editor diagnostics.
func Analyze(path string, source []byte) []Diagnostic {
	_, diags := indexSource(path, source)
	return diags
}

func diagnosticsForError(source string, err error) []Diagnostic {
	var diagErr *ir.DiagnosticsError
	if errors.As(err, &diagErr) && diagErr != nil && len(diagErr.Diagnostics) > 0 {
		diags := make([]Diagnostic, 0, len(diagErr.Diagnostics))
		for _, raw := range diagErr.Diagnostics {
			diags = append(diags, Diagnostic{
				Range:    rangeFromSpan(source, raw.Span),
				Severity: SeverityError,
				Source:   "gosx",
				Message:  diagnosticMessage(raw),
			})
		}
		return diags
	}
	return []Diagnostic{diagnosticForError(err)}
}

// FormatSource runs the canonical GoSX formatter.
func FormatSource(source []byte) ([]byte, error) {
	return format.Source(source)
}

func diagnosticForError(err error) Diagnostic {
	if err == nil {
		return Diagnostic{
			Range:    zeroRange(),
			Severity: SeverityError,
			Source:   "gosx",
			Message:  "unknown error",
		}
	}

	var parseErr *gosx.ParseError
	if errors.As(err, &parseErr) {
		line := clampZeroBased(parseErr.Line - 1)
		col := clampZeroBased(parseErr.Column - 1)
		message := parseErr.Message
		if parseErr.Hint != "" {
			message += " (hint: " + parseErr.Hint + ")"
		}
		return Diagnostic{
			Range: Range{
				Start: Position{Line: line, Character: col},
				End:   Position{Line: line, Character: col + 1},
			},
			Severity: SeverityError,
			Source:   "gosx",
			Message:  message,
		}
	}

	return Diagnostic{
		Range:    zeroRange(),
		Severity: SeverityError,
		Source:   "gosx",
		Message:  err.Error(),
	}
}

func diagnosticMessage(diag ir.Diagnostic) string {
	if diag.Hint == "" {
		return diag.Message
	}
	return fmt.Sprintf("%s (%s)", diag.Message, diag.Hint)
}

// byteOffsetForColumn resolves a 1-based IR span line/column, whose column
// is a byte offset within the line (Tree-sitter byte columns), to a byte
// offset in source.
func byteOffsetForColumn(source string, line1, col1 int) int {
	line := clampZeroBased(line1 - 1)
	col := clampZeroBased(col1 - 1)
	lineStart := 0
	for l := 0; l < line; l++ {
		nl := strings.IndexByte(source[lineStart:], '\n')
		if nl < 0 {
			return len(source)
		}
		lineStart += nl + 1
	}
	lineEnd := len(source)
	if nl := strings.IndexByte(source[lineStart:], '\n'); nl >= 0 {
		lineEnd = lineStart + nl
	}
	off := lineStart + col
	if off > lineEnd {
		off = lineEnd
	}
	if off < lineStart {
		off = lineStart
	}
	return off
}

func rangeFromSpan(source string, span ir.Span) Range {
	if source == "" {
		startLine := clampZeroBased(span.StartLine - 1)
		startCol := clampZeroBased(span.StartCol - 1)
		endLine := startLine
		if span.EndLine > 0 {
			endLine = clampZeroBased(span.EndLine - 1)
		}
		endCol := startCol + 1
		if span.EndCol > 0 {
			endCol = clampZeroBased(span.EndCol - 1)
			if endLine == startLine && endCol <= startCol {
				endCol = startCol + 1
			}
		}
		return Range{
			Start: Position{Line: startLine, Character: startCol},
			End:   Position{Line: endLine, Character: endCol},
		}
	}
	startOff := byteOffsetForColumn(source, span.StartLine, span.StartCol)
	endOff := startOff + 1
	if span.EndCol > 0 {
		endLine1 := span.EndLine
		if endLine1 <= 0 {
			endLine1 = span.StartLine
		}
		endOff = byteOffsetForColumn(source, endLine1, span.EndCol)
	}
	if endOff <= startOff {
		endOff = startOff + 1
	}
	return Range{
		Start: positionForOffset(source, startOff),
		End:   positionForOffset(source, endOff),
	}
}

func zeroRange() Range {
	return Range{
		Start: Position{},
		End:   Position{Character: 1},
	}
}

func clampZeroBased(v int) int {
	if v < 0 {
		return 0
	}
	return v
}

func diagnosticSource(path string) string {
	if path == "" {
		return "gosx"
	}
	return "gosx"
}

// URIToPath converts a file URI into a local filesystem path.
func URIToPath(uri string) string {
	if uri == "" {
		return ""
	}
	if strings.HasPrefix(uri, "file://") {
		parsed, err := url.Parse(uri)
		if err == nil {
			path := parsed.Path
			if filepath.Separator == '\\' {
				if parsed.Host != "" && !strings.EqualFold(parsed.Host, "localhost") {
					path = "//" + parsed.Host + path
				} else if strings.HasPrefix(path, "/") && filepath.VolumeName(path[1:]) != "" {
					path = path[1:]
				}
			}
			return filepath.FromSlash(path)
		}
	}
	return uri
}
