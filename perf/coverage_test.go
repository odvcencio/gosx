package perf

import (
	"testing"

	"github.com/chromedp/cdproto/profiler"
)

func utf16Len(s string) int {
	n := 0
	for _, r := range s {
		if r > 0xFFFF {
			n += 2
		} else {
			n++
		}
	}
	return n
}

func TestCoverageUsedBytesCountsUTF8BytesFromUTF16Offsets(t *testing.T) {
	// One uncalled function whose body holds a BMP character (1 UTF-16
	// unit, 3 UTF-8 bytes) and a supplementary character (surrogate pair,
	// 4 UTF-8 bytes). The whole script is one count=0 range in UTF-16
	// units, so no byte of it may read as used.
	src := "function unused(){ return '猫😀'; }"
	functions := []*profiler.FunctionCoverage{{
		Ranges: []*profiler.CoverageRange{
			{StartOffset: 0, EndOffset: int64(utf16Len(src)), Count: 0},
		},
	}}
	total, used := coverageUsedBytes(src, functions)
	if total != len(src) {
		t.Fatalf("total = %d, want %d UTF-8 bytes", total, len(src))
	}
	if used != 0 {
		t.Fatalf("used = %d, want 0 (unused bytes = %d)", used, total-used)
	}
}

func TestCoverageUsedBytesPartialRangeWithNonASCII(t *testing.T) {
	// Only the ASCII prefix ran; the unused tail (including 猫) must be
	// subtracted in UTF-8 bytes.
	src := "run('猫');"
	prefixUnits := int64(utf16Len("run('"))
	functions := []*profiler.FunctionCoverage{{
		Ranges: []*profiler.CoverageRange{
			{StartOffset: 0, EndOffset: prefixUnits, Count: 1},
			{StartOffset: prefixUnits, EndOffset: int64(utf16Len(src)), Count: 0},
		},
	}}
	total, used := coverageUsedBytes(src, functions)
	wantUnused := len(src) - len("run('")
	if total-used != wantUnused {
		t.Fatalf("unused = %d, want %d", total-used, wantUnused)
	}
}
