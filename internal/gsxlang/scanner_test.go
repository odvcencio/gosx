//go:build !tinygo

package gsxlang

import "testing"

// TestExternalTokenIndicesResolveByName pins the scanner's index resolution.
//
// gsxScanner once hard-coded the external token indices 0, 1, and 2. The base
// Go grammar declared no externals then. Go later gained _automatic_semicolon,
// which took index 0 and moved every jsx_* token up by one. The fixed indices
// then read the wrong validSymbols slot and every parse failed.
func TestExternalTokenIndicesResolveByName(t *testing.T) {
	lang, err := Language()
	if err != nil {
		t.Fatalf("Language(): %v", err)
	}
	s := newGSXScanner(lang)

	for _, tc := range []struct {
		name string
		idx  int
	}{
		{gsxExternalNameAttributeExpression, s.idxAttributeExpression},
		{gsxExternalNameText, s.idxText},
		{gsxExternalNameRawText, s.idxRawText},
		{gsxExternalNameAutoSemicolon, s.idxAutoSemicolon},
	} {
		if tc.idx < 0 {
			t.Errorf("external %q not found in the language", tc.name)
			continue
		}
		if tc.idx >= len(lang.ExternalSymbols) {
			t.Errorf("external %q index %d is out of range", tc.name, tc.idx)
			continue
		}
		got := lang.SymbolNames[lang.ExternalSymbols[tc.idx]]
		if got != tc.name {
			t.Errorf("external index %d holds %q, want %q", tc.idx, got, tc.name)
		}
	}
}

// TestExternalLexStatesKeepGoAndGSXTokensDisjoint pins the gotreesitter v1
// C-faithful lookahead invariant: no parser state may accept both Go's
// _automatic_semicolon and GSX's jsx_text, and script/style raw-text tokens
// must never overlap with each other or jsx_text.
func TestExternalLexStatesKeepGoAndGSXTokensDisjoint(t *testing.T) {
	lang, err := Language()
	if err != nil {
		t.Fatalf("Language(): %v", err)
	}
	s := newGSXScanner(lang)
	if s.idxRawStyleText < 0 {
		t.Fatal("style raw-text external token was not resolved")
	}
	for rowIdx, row := range lang.ExternalLexStates {
		active := 0
		for _, v := range row {
			if v {
				active++
			}
		}
		if active > 1 {
			t.Errorf("ExternalLexStates[%d] enables %d external tokens simultaneously (%v); want mutually disjoint external states",
				rowIdx, active, row)
		}
	}
}
