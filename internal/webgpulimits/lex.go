package webgpulimits

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

type tokKind int

const (
	tIdent tokKind = iota
	tNum
	tString   // value is the decoded text
	tTemplate // value is the raw template body, with ${...} intact
	tPunct
)

type token struct {
	kind tokKind
	val  string
	line int
	// newline is true when a line break came between the previous token and
	// this one.
	newline bool
}

// lex splits TypeScript or JavaScript source into tokens. It drops comments and
// keeps string and template literals whole. It does not parse regular
// expression literals; a regex that holds a quote can end a string early, and
// strings end at a line break so the damage stays on one line.
func lex(src string) []token {
	var toks []token
	line := 1
	nl := false
	i := 0
	emit := func(k tokKind, v string, l int) {
		toks = append(toks, token{kind: k, val: v, line: l, newline: nl})
		nl = false
	}
	for i < len(src) {
		c := src[i]
		switch {
		case c == '\n':
			line++
			nl = true
			i++
		case c == ' ' || c == '\t' || c == '\r':
			i++
		case c == '/' && i+1 < len(src) && src[i+1] == '/':
			for i < len(src) && src[i] != '\n' {
				i++
			}
		case c == '/' && i+1 < len(src) && src[i+1] == '*':
			i += 2
			for i+1 < len(src) && !(src[i] == '*' && src[i+1] == '/') {
				if src[i] == '\n' {
					line++
					nl = true
				}
				i++
			}
			i += 2
		case c == '"' || c == '\'':
			start := line
			j := i + 1
			var b strings.Builder
			for j < len(src) && src[j] != c && src[j] != '\n' {
				if src[j] == '\\' && j+1 < len(src) {
					j++
					switch src[j] {
					case 'n':
						b.WriteByte('\n')
					case 't':
						b.WriteByte('\t')
					case 'r':
					default:
						b.WriteByte(src[j])
					}
					j++
					continue
				}
				b.WriteByte(src[j])
				j++
			}
			emit(tString, b.String(), start)
			i = j + 1
		case c == '`':
			start := line
			j := i + 1
			depth := 0
			for j < len(src) {
				if src[j] == '\\' {
					j += 2
					continue
				}
				if depth == 0 && src[j] == '`' {
					break
				}
				if src[j] == '$' && j+1 < len(src) && src[j+1] == '{' {
					depth++
					j += 2
					continue
				}
				if depth > 0 && src[j] == '}' {
					depth--
				}
				if src[j] == '\n' {
					line++
				}
				j++
			}
			if j > len(src) {
				j = len(src)
			}
			emit(tTemplate, src[i+1:min(j, len(src))], start)
			i = j + 1
		case isIdentStart(rune(c)):
			j := i
			for j < len(src) && isIdentPart(rune(src[j])) {
				j++
			}
			emit(tIdent, src[i:j], line)
			i = j
		case c >= '0' && c <= '9':
			j := i
			for j < len(src) && (isIdentPart(rune(src[j])) || src[j] == '.') {
				j++
			}
			emit(tNum, src[i:j], line)
			i = j
		default:
			if c >= 0x80 {
				_, n := utf8.DecodeRuneInString(src[i:])
				i += n
				continue
			}
			two := ""
			if i+1 < len(src) {
				two = src[i : i+2]
			}
			switch two {
			case "=>", "&&", "||", "??", "==", "!=", "<=", ">=", "++", "--", "?.":
				emit(tPunct, two, line)
				i += 2
			default:
				emit(tPunct, string(c), line)
				i++
			}
		}
	}
	return toks
}

func isIdentStart(r rune) bool { return r == '_' || r == '$' || unicode.IsLetter(r) }
func isIdentPart(r rune) bool  { return isIdentStart(r) || unicode.IsDigit(r) }

func isOpen(s string) bool  { return s == "(" || s == "[" || s == "{" }
func isClose(s string) bool { return s == ")" || s == "]" || s == "}" }

// matching returns the index of the bracket that closes the one at toks[i], or
// len(toks) when it is unbalanced.
func matching(toks []token, i int) int {
	depth := 0
	for j := i; j < len(toks); j++ {
		if toks[j].kind != tPunct {
			continue
		}
		if isOpen(toks[j].val) {
			depth++
		} else if isClose(toks[j].val) {
			depth--
			if depth == 0 {
				return j
			}
		}
	}
	return len(toks)
}

var stmtKeywords = map[string]bool{
	"const": true, "let": true, "var": true, "function": true, "return": true,
	"if": true, "for": true, "while": true, "class": true, "export": true,
	"import": true, "switch": true, "try": true, "throw": true, "type": true, "interface": true,
}

// exprEnd returns the index one past the expression that starts at toks[i]. An
// expression ends at a ";" or "," at depth 0, at a closing bracket that has no
// opener inside the expression, or at a statement keyword that starts a new
// line.
func exprEnd(toks []token, i int) int {
	depth := 0
	for j := i; j < len(toks); j++ {
		t := toks[j]
		if t.kind == tPunct {
			switch {
			case isOpen(t.val):
				depth++
			case isClose(t.val):
				if depth == 0 {
					return j
				}
				depth--
			case depth == 0 && (t.val == ";" || t.val == ","):
				return j
			}
		}
		if depth == 0 && j > i && t.newline && t.kind == tIdent && stmtKeywords[t.val] {
			return j
		}
	}
	return len(toks)
}

// splitTop splits toks on a punctuation token at depth 0.
func splitTop(toks []token, sep string) [][]token {
	var out [][]token
	depth, start := 0, 0
	for j, t := range toks {
		if t.kind != tPunct {
			continue
		}
		switch {
		case isOpen(t.val):
			depth++
		case isClose(t.val):
			depth--
		case depth == 0 && t.val == sep:
			out = append(out, toks[start:j])
			start = j + 1
		}
	}
	return append(out, toks[start:])
}
