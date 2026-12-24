//go:build !tinygo

package gsxlang

import gotreesitter "github.com/odvcencio/gotreesitter"

// External token names. GosxGrammar appends the three jsx_* externals to the
// base Go grammar, which owns _automatic_semicolon.
//
// Resolve these names against the language at run time. Do not hard-code the
// external indices. GoGrammar declared no externals until gotreesitter
// v0.35.0, so the jsx_* tokens once sat at 0, 1, and 2. Go then gained real
// automatic semicolon insertion through _automatic_semicolon, which took
// index 0 and pushed every jsx_* token up by one. Fixed indices read the
// wrong validSymbols slot after that change and every parse failed, Go source
// included.
const (
	gsxExternalNameAttributeExpression = "jsx_attribute_expression"
	gsxExternalNameText                = "jsx_text"
	gsxExternalNameRawText             = "jsx_raw_text"
	gsxExternalNameRawStyleText        = "jsx_raw_style_text"
	gsxExternalNameAutoSemicolon       = "_automatic_semicolon"
)

// gsxScanner lexes GSX externals. The CST still exposes `jsx_*` token names
// for compatibility with the generated grammar, but the scanner behavior is
// GSX-specific and Go-native.
//
// The scanner also owns the base Go grammar's _automatic_semicolon token,
// because a language carries exactly one external scanner and GoSX extends Go.
type gsxScanner struct {
	lang *gotreesitter.Language

	// External token indices into validSymbols. A value of -1 means the
	// language does not declare that external.
	idxAttributeExpression int
	idxText                int
	idxRawText             int
	idxRawStyleText        int
	idxAutoSemicolon       int
}

// newGSXScanner binds a scanner to lang and resolves the external indices.
func newGSXScanner(lang *gotreesitter.Language) *gsxScanner {
	idxRawText := externalIndexByName(lang, gsxExternalNameRawText)
	idxRawStyleText := externalIndexByName(lang, gsxExternalNameRawStyleText)
	if idxRawStyleText < 0 && idxRawText >= 0 {
		// When grammargen folds the sole Alias(jsx_raw_style_text -> jsx_raw_text)
		// into SymbolNames, both script and style externals appear under
		// "jsx_raw_text" in declaration order (script first, style second).
		idxRawStyleText = externalIndexByNameAfter(lang, gsxExternalNameRawText, idxRawText+1)
	}
	return &gsxScanner{
		lang:                   lang,
		idxAttributeExpression: externalIndexByName(lang, gsxExternalNameAttributeExpression),
		idxText:                externalIndexByName(lang, gsxExternalNameText),
		idxRawText:             idxRawText,
		idxRawStyleText:        idxRawStyleText,
		idxAutoSemicolon:       externalIndexByName(lang, gsxExternalNameAutoSemicolon),
	}
}

// externalIndexByName returns the validSymbols index of the named external
// token, or -1 when the language does not declare it.
func externalIndexByName(lang *gotreesitter.Language, name string) int {
	return externalIndexByNameAfter(lang, name, 0)
}

func externalIndexByNameAfter(lang *gotreesitter.Language, name string, start int) int {
	if lang == nil || start < 0 {
		return -1
	}
	for i := start; i < len(lang.ExternalSymbols); i++ {
		sym := lang.ExternalSymbols[i]
		if int(sym) < len(lang.SymbolNames) && lang.SymbolNames[sym] == name {
			return i
		}
	}
	return -1
}

// externalSymbol returns the concrete symbol ID for an external index.
func (s *gsxScanner) externalSymbol(idx int) gotreesitter.Symbol {
	return s.lang.ExternalSymbols[idx]
}

func (s *gsxScanner) Create() any                           { return nil }
func (s *gsxScanner) Destroy(payload any)                   {}
func (s *gsxScanner) Serialize(payload any, buf []byte) int { return 0 }
func (s *gsxScanner) Deserialize(payload any, buf []byte)   {}

func (s *gsxScanner) Scan(payload any, lexer *gotreesitter.ExternalLexer, validSymbols []bool) bool {
	if s == nil || s.lang == nil {
		return false
	}
	// Raw text is only valid immediately inside <script>/<style>, so the
	// parser's validSymbols tells us when to swallow the body verbatim.
	// Check each tag-specific raw-text token before ordinary text so
	// `<script>` only closes on `</script>` and `<style>` only on `</style>`.
	if gsxValid(validSymbols, s.idxRawText) {
		if s.scanRawText(lexer, "script", s.idxRawText) {
			return true
		}
	}
	if gsxValid(validSymbols, s.idxRawStyleText) {
		if s.scanRawText(lexer, "style", s.idxRawStyleText) {
			return true
		}
	}
	if gsxValid(validSymbols, s.idxAttributeExpression) && lexer.Lookahead() == '{' {
		return s.scanAttributeExpression(lexer)
	}
	if gsxValid(validSymbols, s.idxText) {
		if s.scanGSXText(lexer) {
			return true
		}
	}
	if gsxValid(validSymbols, s.idxAutoSemicolon) {
		if s.scanAutomaticSemicolon(lexer) {
			return true
		}
	}
	return false
}

// scanAutomaticSemicolon resolves Go's automatic semicolon insertion.
//
// The base Go grammar routes its `terminator` rule through this external
// token. A shared lexer DFA cannot choose between the zero-width end-of-file
// sentinel and the one-byte newline pattern, so it always takes the zero-width
// accept and drops the trailing newline from the enclosing statement. An
// external scanner reads the raw bytes and decides without a tie-break.
//
// This mirrors grammars.GoExternalScanner. GoSX cannot call that scanner,
// because it writes a Go-grammar symbol ID that the extended GSX grammar
// renumbers.
func (s *gsxScanner) scanAutomaticSemicolon(lexer *gotreesitter.ExternalLexer) bool {
	// Skip horizontal whitespace. The newline itself decides the match.
	// Leave comments alone: decline instead, and the parser matches the
	// comment as an extra and then calls this scanner again.
	for {
		switch lexer.Lookahead() {
		case ' ', '\t':
			lexer.Advance(true)
			continue
		}
		break
	}

	switch lexer.Lookahead() {
	case '\r':
		lexer.Advance(false)
		if lexer.Lookahead() != '\n' {
			return false
		}
		lexer.Advance(false)
		lexer.MarkEnd()
		lexer.SetResultSymbol(s.externalSymbol(s.idxAutoSemicolon))
		return true
	case '\n':
		// Take the newline as the token span, as the `/\n/` alternative does.
		lexer.Advance(false)
		lexer.MarkEnd()
		lexer.SetResultSymbol(s.externalSymbol(s.idxAutoSemicolon))
		return true
	case 0:
		// End of file. Match zero width, as the `'\0'` alternative does.
		lexer.MarkEnd()
		lexer.SetResultSymbol(s.externalSymbol(s.idxAutoSemicolon))
		return true
	default:
		// An explicit `;`, a comment start, or a syntax error. Decline and
		// let the DFA match it.
		return false
	}
}

// scanRawText consumes a <script> or <style> body together with its matching
// closing tag, emitting the whole span as one raw-text token. `<` and `{` carry
// no GSX meaning here — `if (a < b) { f(); }` is script source, not an element
// followed by an expression hole, and `</style>` inside `<script>` (or
// `</script>` inside `<style>`) does not close the outer element.
func (s *gsxScanner) scanRawText(lexer *gotreesitter.ExternalLexer, closeTag string, symIdx int) bool {
	// A body whose first non-space character is `{` is a GSX expression hole,
	// not script source: `<script>{ClientScript()}</script>` injects the value
	// of a Go call. Declining here hands the position to
	// jsx_expression_container. Returning false discards whatever this scan
	// advanced over, so the parser re-reads from the same place.
	for {
		ch := lexer.Lookahead()
		if ch == 0 {
			return false
		}
		if ch == ' ' || ch == '\t' || ch == '\n' || ch == '\r' {
			lexer.Advance(false)
			continue
		}
		if ch == '{' {
			return false
		}
		break
	}

	for {
		ch := lexer.Lookahead()
		if ch == 0 {
			return false
		}
		if ch == '<' {
			if s.consumeRawTextCloseTag(lexer, closeTag) {
				lexer.MarkEnd()
				lexer.SetResultSymbol(s.externalSymbol(symIdx))
				return true
			}
			continue
		}
		lexer.Advance(false)
	}
}

// consumeRawTextCloseTag advances over `</<closeTag>>` (case-insensitive in
// HTML) and reports whether it matched. On a non-match the lexer has still
// advanced; scanRawText treats those characters as body text.
func (s *gsxScanner) consumeRawTextCloseTag(lexer *gotreesitter.ExternalLexer, closeTag string) bool {
	lexer.Advance(false) // '<'
	if lexer.Lookahead() != '/' {
		return false
	}
	lexer.Advance(false)

	var name []rune
	for {
		ch := lexer.Lookahead()
		if ch >= 'A' && ch <= 'Z' {
			ch += 'a' - 'A'
		}
		if ch < 'a' || ch > 'z' {
			break
		}
		name = append(name, ch)
		if len(name) > len(closeTag) {
			return false
		}
		lexer.Advance(false)
	}

	if string(name) != closeTag {
		return false
	}
	// Allow whitespace before `>`, as HTML does: `</script >`.
	for {
		ch := lexer.Lookahead()
		if ch != ' ' && ch != '\t' && ch != '\n' && ch != '\r' {
			break
		}
		lexer.Advance(false)
	}
	if lexer.Lookahead() != '>' {
		return false
	}
	lexer.Advance(false)
	return true
}

// scanGSXText consumes characters that are valid inside GSX text (anything
// other than `{`, `<`, or end-of-input) and emits the jsx_text CST token.
// Unlike the regex-based internal lexer, the scanner can begin a text token
// immediately after a closing tag without requiring leading whitespace, which
// fixes parses like `<p>a<span>b</span>c</p>`.
func (s *gsxScanner) scanGSXText(lexer *gotreesitter.ExternalLexer) bool {
	consumed := 0
	for {
		ch := lexer.Lookahead()
		if ch == 0 || ch == '<' || ch == '{' {
			break
		}
		lexer.Advance(false)
		consumed++
	}
	if consumed == 0 {
		return false
	}
	lexer.MarkEnd()
	lexer.SetResultSymbol(s.externalSymbol(s.idxText))
	return true
}

func (s *gsxScanner) scanAttributeExpression(lexer *gotreesitter.ExternalLexer) bool {
	depth := 0
	for {
		ch := lexer.Lookahead()
		if ch == 0 {
			return false
		}
		switch ch {
		case '{':
			depth++
			lexer.Advance(false)
		case '}':
			depth--
			lexer.Advance(false)
			if depth == 0 {
				lexer.MarkEnd()
				lexer.SetResultSymbol(s.externalSymbol(s.idxAttributeExpression))
				return true
			}
		case '"':
			scanQuotedGoLiteral(lexer, '"')
		case '\'':
			scanQuotedGoLiteral(lexer, '\'')
		case '`':
			scanRawGoString(lexer)
		case '/':
			lexer.Advance(false)
			switch lexer.Lookahead() {
			case '/':
				scanGoLineComment(lexer)
			case '*':
				if !scanGoBlockComment(lexer) {
					return false
				}
			}
		default:
			lexer.Advance(false)
		}
	}
}

// gsxValid reports whether the parser accepts the external token at idx.
// An idx of -1 means the language does not declare that external.
func gsxValid(vs []bool, idx int) bool { return idx >= 0 && idx < len(vs) && vs[idx] }

func scanQuotedGoLiteral(lexer *gotreesitter.ExternalLexer, quote rune) {
	lexer.Advance(false)
	for {
		ch := lexer.Lookahead()
		if ch == 0 {
			return
		}
		lexer.Advance(false)
		if ch == '\\' {
			if lexer.Lookahead() != 0 {
				lexer.Advance(false)
			}
			continue
		}
		if ch == quote {
			return
		}
	}
}

func scanRawGoString(lexer *gotreesitter.ExternalLexer) {
	lexer.Advance(false)
	for {
		ch := lexer.Lookahead()
		if ch == 0 {
			return
		}
		lexer.Advance(false)
		if ch == '`' {
			return
		}
	}
}

func scanGoLineComment(lexer *gotreesitter.ExternalLexer) {
	lexer.Advance(false)
	for {
		ch := lexer.Lookahead()
		if ch == 0 || ch == '\n' {
			return
		}
		lexer.Advance(false)
	}
}

func scanGoBlockComment(lexer *gotreesitter.ExternalLexer) bool {
	lexer.Advance(false)
	for {
		ch := lexer.Lookahead()
		if ch == 0 {
			return false
		}
		lexer.Advance(false)
		if ch == '*' && lexer.Lookahead() == '/' {
			lexer.Advance(false)
			return true
		}
	}
}
