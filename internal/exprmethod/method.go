// Package exprmethod defines the built-in methods of GoSX expressions, such as
// .ToUpper(), .Join(",") and .filter(...).
//
// The route renderer (Go values) and the client VM (island values) both call
// these functions, so one method cannot mean two things. The package stays
// free of reflection because it is compiled into browser runtimes.
package exprmethod

import (
	"math"
	"strconv"
	"strings"
)

// Op names one built-in method.
type Op uint8

const (
	ToUpper Op = iota + 1
	ToLower
	Trim
	Replace
	Substring
	StartsWith
	EndsWith
	Contains
	Split
	Join
	Slice
	Append
	Map
	Filter
	Find
	ToString
	ToInt
	ToFloat
	Len
)

// Method describes one built-in method.
type Method struct {
	Op Op
	// Arity is the exact number of arguments.
	Arity int
	// Predicate reports that the argument is evaluated once per element, with
	// _item and _index bound.
	Predicate bool
}

// Lookup returns the built-in method with this name. Names ignore case, as
// island expressions always have. A switch, not a map, so that builds which
// never look a name up do not carry the table.
func Lookup(name string) (Method, bool) {
	switch strings.ToLower(name) {
	case "toupper":
		return Method{Op: ToUpper}, true
	case "tolower":
		return Method{Op: ToLower}, true
	case "trim":
		return Method{Op: Trim}, true
	case "replace":
		return Method{Op: Replace, Arity: 2}, true
	case "substring":
		return Method{Op: Substring, Arity: 2}, true
	case "startswith":
		return Method{Op: StartsWith, Arity: 1}, true
	case "endswith":
		return Method{Op: EndsWith, Arity: 1}, true
	case "contains":
		return Method{Op: Contains, Arity: 1}, true
	case "split":
		return Method{Op: Split, Arity: 1}, true
	case "join":
		return Method{Op: Join, Arity: 1}, true
	case "slice":
		return Method{Op: Slice, Arity: 2}, true
	case "append":
		return Method{Op: Append, Arity: 1}, true
	case "map":
		return Method{Op: Map, Arity: 1, Predicate: true}, true
	case "filter":
		return Method{Op: Filter, Arity: 1, Predicate: true}, true
	case "find":
		return Method{Op: Find, Arity: 1, Predicate: true}, true
	case "tostring":
		return Method{Op: ToString}, true
	case "toint":
		return Method{Op: ToInt}, true
	case "tofloat":
		return Method{Op: ToFloat}, true
	case "len":
		return Method{Op: Len}, true
	case "length":
		return Method{Op: Len}, true
	}
	return Method{}, false
}

// Names returns every built-in method name in lower case.
func Names() []string {
	return []string{"toupper", "tolower", "trim", "replace", "substring", "startswith", "endswith", "contains", "split", "join", "slice", "append", "map", "filter", "find", "tostring", "toint", "tofloat", "len", "length"}
}

// Upper implements ToUpper.
func Upper(s string) string { return strings.ToUpper(s) }

// Lower implements ToLower.
func Lower(s string) string { return strings.ToLower(s) }

// TrimSpace implements Trim.
func TrimSpace(s string) string { return strings.TrimSpace(s) }

// ReplaceAll implements Replace.
func ReplaceAll(s, old, new string) string { return strings.ReplaceAll(s, old, new) }

// HasPrefix implements StartsWith.
func HasPrefix(s, prefix string) bool { return strings.HasPrefix(s, prefix) }

// HasSuffix implements EndsWith.
func HasSuffix(s, suffix string) bool { return strings.HasSuffix(s, suffix) }

// ContainsText implements Contains on a string.
func ContainsText(s, part string) bool { return strings.Contains(s, part) }

// SplitText implements Split.
func SplitText(s, sep string) []string { return strings.Split(s, sep) }

// JoinText implements Join over already formatted elements.
func JoinText(parts []string, sep string) string { return strings.Join(parts, sep) }

// Bound converts a numeric slice bound to an int without the undefined
// conversions of NaN and very large floats.
func Bound(f float64) int {
	switch {
	case math.IsNaN(f):
		return 0
	case f > math.MaxInt32:
		return math.MaxInt32
	case f < math.MinInt32:
		return math.MinInt32
	}
	return int(f)
}

// Bounds clamps start and end into [0, length] with start <= end, for Slice and
// Substring.
func Bounds(length, start, end int) (int, int) {
	start = min(max(start, 0), length)
	end = min(max(end, 0), length)
	return min(start, end), end
}

// Cut implements Substring.
func Cut(s string, start, end int) string {
	start, end = Bounds(len(s), start, end)
	return s[start:end]
}

// ParseInt implements ToInt on text. A float spelling truncates toward zero and
// any other text is zero.
func ParseInt(s string) int64 {
	if n, err := strconv.ParseInt(s, 10, 64); err == nil {
		return n
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return 0
	}
	return int64(f)
}

// ParseFloat implements ToFloat on text. Text that is not a number is zero.
func ParseFloat(s string) float64 {
	f, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return 0
	}
	return f
}

// List formats a list for ToString and for printing.
// An empty list prints nothing.
func List(parts []string) string {
	if len(parts) == 0 {
		return ""
	}
	return "[" + strings.Join(parts, ", ") + "]"
}

// Object formats a keyed value for ToString and for printing. The caller sorts
// keys; keys and values are parallel.
func Object(keys, values []string) string {
	var b strings.Builder
	b.WriteByte('{')
	for i, key := range keys {
		if i > 0 {
			b.WriteString(", ")
		}
		b.WriteString(key)
		b.WriteByte(':')
		b.WriteString(values[i])
	}
	b.WriteByte('}')
	return b.String()
}
