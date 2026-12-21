package lsp

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/strictcheck"
)

// AnalyzeProject runs the whole-project checks (gosx#249's form-action,
// required-reachability, and data-loader-key checks) against the package
// containing path, reading whatever "*.server.go" siblings and
// "public/*.css" files are on disk. Unlike Analyze, this performs file
// I/O and must never run on every keystroke -- see the didSave handler in
// server.go, the one cadence this package affords it, and Analyze's own
// doc comment for the fast, no-I/O half of the split.
//
// In addition to *ir.DiagnosticsError findings, any non-DiagnosticsError Go
// compile or import-resolution error returned by strictcheck is surfaced as a
// SeverityError Diagnostic so strict Go type/import mistakes appear in the
// editor on save rather than being silently dropped.
func AnalyzeProject(path string) []Diagnostic {
	return AnalyzeProjectContext(context.Background(), path)
}

// AnalyzeProjectContext runs the disk-backed project checks until ctx is
// canceled. The LSP uses this for save-time work so newer saves can supersede
// an in-flight analysis without blocking request dispatch.
func AnalyzeProjectContext(ctx context.Context, path string) []Diagnostic {
	if ctx == nil {
		ctx = context.Background()
	}
	var warnings []ir.Diagnostic
	err := strictcheck.CheckFileWithOptions(ctx, path, strictcheck.Options{Warnings: &warnings})
	if ctx.Err() != nil {
		return nil
	}
	sourceBytes, _ := os.ReadFile(path)
	source := string(sourceBytes)

	diags := make([]Diagnostic, 0, len(warnings))
	if err != nil {
		diags = append(diags, diagnosticsFromProjectErr(path, source, err)...)
	}
	for _, diag := range warnings {
		if diag.Span.File != "" && !sameDiagnosticFile(diag.Span.File, path) {
			continue
		}
		diags = append(diags, Diagnostic{
			Range:    rangeFromSpan(source, diag.Span),
			Severity: SeverityWarning,
			Source:   diagnosticSource(path),
			Message:  diagnosticMessage(diag),
		})
	}
	return diags
}

func diagnosticsFromProjectErr(path, source string, err error) []Diagnostic {
	if err == nil {
		return nil
	}
	var diagErr *ir.DiagnosticsError
	if errors.As(err, &diagErr) && diagErr != nil {
		// If err is a joined error containing both *ir.DiagnosticsError and
		// non-DiagnosticsError leaves, process each leaf independently so no
		// Go compile/import error is dropped.
		if joined, ok := err.(interface{ Unwrap() []error }); ok {
			var out []Diagnostic
			for _, sub := range joined.Unwrap() {
				out = append(out, diagnosticsFromProjectErr(path, source, sub)...)
			}
			return out
		}
		var out []Diagnostic
		for _, raw := range diagErr.Diagnostics {
			if raw.Span.File != "" && !sameDiagnosticFile(raw.Span.File, path) {
				continue
			}
			out = append(out, Diagnostic{
				Range:    rangeFromSpan(source, raw.Span),
				Severity: SeverityError,
				Source:   diagnosticSource(path),
				Message:  diagnosticMessage(raw),
			})
		}
		return out
	}

	if joined, ok := err.(interface{ Unwrap() []error }); ok {
		var out []Diagnostic
		for _, sub := range joined.Unwrap() {
			out = append(out, diagnosticsFromProjectErr(path, source, sub)...)
		}
		return out
	}

	return parseNonDiagnosticProjectError(path, err)
}

func parseNonDiagnosticProjectError(path string, err error) []Diagnostic {
	msg := strings.TrimSpace(err.Error())
	if msg == "" {
		return nil
	}
	lines := strings.Split(msg, "\n")
	var (
		matchedTarget []Diagnostic
		sawSiblingGSX bool
	)
	for _, rawLine := range lines {
		line := strings.TrimSpace(rawLine)
		line = strings.TrimPrefix(line, "strict Go type check:")
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "# ") {
			continue
		}
		if colon := strings.Index(line, ":"); colon > 0 {
			filePart, rest, hasCoords := splitCompilerLine(line)
			if hasCoords {
				if sameDiagnosticFile(filePart, path) {
					matchedTarget = append(matchedTarget, Diagnostic{
						Range:    rest.r,
						Severity: SeverityError,
						Source:   diagnosticSource(path),
						Message:  rest.msg,
					})
					continue
				}
				if strings.EqualFold(filepath.Ext(filePart), ".gsx") {
					sawSiblingGSX = true
					continue
				}
			}
		}
	}
	if len(matchedTarget) > 0 {
		return matchedTarget
	}
	if sawSiblingGSX {
		return nil
	}
	return []Diagnostic{{
		Range:    zeroRange(),
		Severity: SeverityError,
		Source:   diagnosticSource(path),
		Message:  msg,
	}}
}

type compilerLocMsg struct {
	r   Range
	msg string
}

func splitCompilerLine(line string) (string, compilerLocMsg, bool) {
	// Parse `<file>:<line>[:<col>]: <message>` from the first `:<digits>` marker.
	for i := 0; i < len(line); i++ {
		if line[i] != ':' {
			continue
		}
		// Skip Windows drive letter like C:\
		if i == 1 && ((line[0] >= 'a' && line[0] <= 'z') || (line[0] >= 'A' && line[0] <= 'Z')) {
			continue
		}
		rest := line[i+1:]
		colon2 := strings.IndexByte(rest, ':')
		if colon2 <= 0 {
			continue
		}
		lineNum, err := strconv.Atoi(rest[:colon2])
		if err != nil || lineNum <= 0 {
			continue
		}
		afterLine := rest[colon2+1:]
		colNum := 1
		msgStr := strings.TrimSpace(afterLine)
		if colon3 := strings.IndexByte(afterLine, ':'); colon3 > 0 {
			if c, err := strconv.Atoi(afterLine[:colon3]); err == nil && c > 0 {
				colNum = c
				msgStr = strings.TrimSpace(afterLine[colon3+1:])
			}
		}
		if msgStr == "" {
			continue
		}
		filePart := strings.TrimSpace(line[:i])
		l := clampZeroBased(lineNum - 1)
		c := clampZeroBased(colNum - 1)
		return filePart, compilerLocMsg{
			r:   Range{Start: Position{Line: l, Character: c}, End: Position{Line: l, Character: c + 1}},
			msg: msgStr,
		}, true
	}
	return "", compilerLocMsg{}, false
}

func sameDiagnosticFile(spanFile, targetPath string) bool {
	if spanFile == targetPath {
		return true
	}
	absSpan, errA := filepath.Abs(filepath.Clean(spanFile))
	absTarget, errB := filepath.Abs(filepath.Clean(targetPath))
	if errA == nil && errB == nil {
		return absSpan == absTarget
	}
	return filepath.Clean(spanFile) == filepath.Clean(targetPath)
}
