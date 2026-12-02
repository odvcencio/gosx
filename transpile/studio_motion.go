package transpile

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"go/format"
	"go/token"
	"sort"
	"strings"

	"m31labs.dev/gosx/internal/studiomotion"
)

// studioMotionPositions ties source-indexed CST expressions to the same
// expression in generated Go. Duplicate projections are left unannotated
// when the expression and its owning program do not identify a unique span.
func studioMotionPositions(src []byte, filename, generated string) string {
	authored, err := studiomotion.Parse("source.gsx", src)
	if err != nil || len(authored.Sites) == 0 {
		return generated
	}
	lowered, err := studiomotion.Parse("generated.go", []byte(generated))
	if err != nil {
		return generated
	}
	signature := func(site studiomotion.Site) string {
		var buf bytes.Buffer
		if err := format.Node(&buf, token.NewFileSet(), site.Expr); err != nil {
			return ""
		}
		return site.ProgramID + "\x00" + site.SignalID + "\x00" + site.Builder + "\x00" + buf.String()
	}
	type span struct{ start, end int }
	origins := map[string]span{}
	for _, site := range authored.Sites {
		key := signature(site)
		if key == "" {
			continue
		}
		if _, duplicate := origins[key]; duplicate {
			origins[key] = span{}
			continue
		}
		origins[key] = span{authored.Offset(site.Expr.Pos()), authored.End(site.Expr.End())}
	}
	revision := fmt.Sprintf("%x", sha256.Sum256(src))
	var markers []struct {
		at   int
		open bool
		text string
	}
	seen := map[span]bool{}
	for _, site := range lowered.Sites {
		if origin := origins[signature(site)]; origin.end > origin.start {
			physical := span{lowered.Offset(site.Expr.Pos()), lowered.End(site.Expr.End())}
			if seen[physical] {
				continue
			}
			seen[physical] = true
			line, col := studiomotion.Position(src, origin.start)
			tag := studiomotion.Marker(filepathForLineDirective(filename), revision, origin.start, origin.end)
			markers = append(markers, struct {
				at   int
				open bool
				text string
			}{physical.start, true, fmt.Sprintf("/*line %s:%d:%d*/", tag, line, col)})
			position := lowered.Positions.PositionFor(site.Expr.End(), true)
			reset := filepathForLineDirective(filename)
			if strings.HasSuffix(position.Filename, ".gsx") && !strings.ContainsAny(position.Filename, "\r\n*") {
				reset = position.Filename
			}
			markers = append(markers, struct {
				at   int
				open bool
				text string
			}{physical.end, false, fmt.Sprintf("/*line %s:%d:%d*/", reset, position.Line, max(1, position.Column))})
		}
	}
	sort.SliceStable(markers, func(i, j int) bool {
		if markers[i].at == markers[j].at {
			return !markers[i].open && markers[j].open
		}
		return markers[i].at < markers[j].at
	})
	var out strings.Builder
	at := 0
	for _, marker := range markers {
		out.WriteString(generated[at:marker.at])
		out.WriteString(marker.text)
		at = marker.at
	}
	out.WriteString(generated[at:])
	return out.String()
}
