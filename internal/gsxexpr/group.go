package gsxexpr

import "strings"

// IfCall is the function that stands for a parenthesized ternary after
// RewriteGroupedTernaries. It takes the condition and both branches, and
// evaluates only one branch.
const IfCall = "gosx__if"

// RewriteGroupedTernaries replaces each conditional inside brackets (an
// argument, an index, a closure body or a parenthesized group) with a call of
// IfCall, so that go/parser can read the expression around it. A source without
// one comes back unchanged. A conditional outside all brackets stays.
func RewriteGroupedTernaries(source string) string {
	if strings.IndexByte(source, '?') < 0 {
		return source
	}
	var out strings.Builder
	copied := 0
	for i := 0; i < len(source); i++ {
		switch source[i] {
		case '"', '\'', '`':
			end := closingQuote(source, i)
			if end < 0 {
				return source
			}
			i = end
		case '(', '[', '{':
			end := closingBracket(source, i)
			if end < 0 {
				return source
			}
			parts := splitList(RewriteGroupedTernaries(source[i+1 : end]))
			for n, part := range parts {
				parts[n] = rewriteConditional(part)
			}
			out.WriteString(source[copied : i+1])
			out.WriteString(strings.Join(parts, ","))
			copied, i = end, end
		}
	}
	out.WriteString(source[copied:])
	return out.String()
}

// rewriteConditional turns one argument or statement that is a conditional into
// a call of IfCall, and returns anything else unchanged.
func rewriteConditional(source string) string {
	lead, rest := "", strings.TrimSpace(source)
	if after, ok := strings.CutPrefix(rest, "return "); ok {
		lead, rest = "return ", after
	}
	cond, yes, no, ok := SplitTernary(rest)
	if !ok {
		return source
	}
	parts := []string{cond, yes, no}
	for i := range parts {
		parts[i] = rewriteConditional(parts[i])
		if _, err := ParseExpr(parts[i]); err != nil {
			return source
		}
	}
	return lead + IfCall + "(" + strings.Join(parts, ", ") + ")"
}

// splitList splits on the commas that are outside every bracket and quote.
func splitList(source string) []string {
	var parts []string
	from := 0
	for i := 0; i < len(source); i++ {
		switch source[i] {
		case '"', '\'', '`':
			if end := closingQuote(source, i); end >= 0 {
				i = end
			}
		case '(', '[', '{':
			if end := closingBracket(source, i); end >= 0 {
				i = end
			}
		case ',':
			parts = append(parts, source[from:i])
			from = i + 1
		}
	}
	return append(parts, source[from:])
}

func closingBracket(source string, start int) int {
	depth := 0
	for i := start; i < len(source); i++ {
		switch source[i] {
		case '(', '[', '{':
			depth++
		case ')', ']', '}':
			if depth--; depth == 0 {
				return i
			}
		case '"', '\'', '`':
			end := closingQuote(source, i)
			if end < 0 {
				return -1
			}
			i = end
		}
	}
	return -1
}
