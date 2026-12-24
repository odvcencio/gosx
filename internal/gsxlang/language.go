//go:build !tinygo

// Package gsxlang holds the GSX language: the grammar, its precompiled parse
// tables, the external scanner, and the parse step with its syntax errors.
//
// It imports no other gosx package but gsxparse, so that package highlight can
// parse GSX without the compiler. Package gosx is the public face: Language,
// Parse, SetGrammarBlob and ParseError there forward to this package.
package gsxlang

import (
	"bytes"
	_ "embed"
	"fmt"
	"os"
	"sync"

	gotreesitter "github.com/odvcencio/gotreesitter"
	"github.com/odvcencio/gotreesitter/grammargen"
	"m31labs.dev/gosx/internal/gsxparse"
)

// embeddedBlob is the precompiled GoSX tree-sitter language blob.
//
// Refresh this file only when the grammar changes: go run ./cmd/gosx-grammar-blob
//
//go:embed gosx-grammar.blob
var embeddedBlob []byte

// Blob returns a copy of the embedded GoSX grammar blob.
func Blob() []byte {
	if len(embeddedBlob) == 0 {
		return nil
	}
	return bytes.Clone(embeddedBlob)
}

// grammarRegenEnvVar opts into regenerating the GoSX grammar at runtime
// (~40s) when the blob loadGSXLanguageBlob was given fails to load or
// fails its smoke parse. Unset (the default), a bad blob fails loudly
// instead of silently paying that cost — see loadGSXLanguageBlob.
const grammarRegenEnvVar = "GOSX_ALLOW_GRAMMAR_REGEN"

// languageCache holds the process-wide cached GoSX tree-sitter
// language, computed at most once. It is its own type — rather than
// three bare package vars — so tests can exercise SetGrammarBlob's
// already-initialized and idempotent-reload paths against a private
// instance instead of the shared singleton every other test in
// this package also depends on staying warm.
type languageCache struct {
	once sync.Once
	lang *gotreesitter.Language
	err  error
	// blob records the exact bytes that initialized lang via setBlob (or
	// via language's embedded-blob path). It is nil when lang was
	// produced by generating from grammar source instead of loading a
	// blob. A later setBlob call with byte-identical data is treated as
	// an idempotent no-op rather than an error.
	blob []byte
}

// shared is the one cache of this process. gosx.SetGrammarBlob and every parse,
// also one that package highlight starts, use it.
var shared = &languageCache{}

// setBlob preloads the cache's language from data, matching
// gosx.SetGrammarBlob's documented contract (see that function). embedded is
// the build's embedded grammar blob, injected as a parameter so tests
// can exercise this against a private cache instance without depending
// on the real embedded blob.
func (c *languageCache) setBlob(data, embedded []byte) error {
	if len(embedded) > 0 && !bytes.Equal(data, embedded) {
		return fmt.Errorf(
			"grammar blob override (%d bytes) does not match the blob embedded in this gosx version (%d bytes); ignoring the override — regenerate it with `go run ./cmd/gosx-grammar-blob` or delete it to use the embedded grammar",
			len(data), len(embedded))
	}
	var ranNow bool
	c.once.Do(func() {
		ranNow = true
		c.blob = bytes.Clone(data)
		c.lang, c.err = loadGSXLanguageBlob(c.blob)
	})
	if !ranNow {
		if c.blob != nil && bytes.Equal(data, c.blob) {
			// Idempotent: this exact blob already initialized the
			// cache (via an earlier setBlob call, or via language's own
			// embedded-blob load), so this call changes nothing.
			return nil
		}
		return fmt.Errorf(
			"SetGrammarBlob called after the gosx grammar was already initialized (by an earlier SetGrammarBlob or Language() call) with a different blob; the active language cannot be replaced — call SetGrammarBlob before the first Language()/Compile()/Parse() call")
	}
	return c.err
}

// language returns the cache's language, generating or loading it on
// first call. embedded is the build's embedded grammar blob.
func (c *languageCache) language(embedded []byte) (*gotreesitter.Language, error) {
	c.once.Do(func() {
		if len(embedded) > 0 {
			c.blob = embedded
			c.lang, c.err = loadGSXLanguageBlob(embedded)
		} else {
			c.lang, c.err = Generate()
		}
		if c.err == nil && c.lang == nil {
			c.lang, c.err = Generate()
		}
		if c.err == nil && c.lang != nil && c.lang.ExternalScanner == nil {
			c.lang.ExternalScanner = newGSXScanner(c.lang)
		}
	})
	return c.lang, c.err
}

// SetBlob implements gosx.SetGrammarBlob.
func SetBlob(data []byte) error { return shared.setBlob(data, embeddedBlob) }

// Language implements gosx.Language.
func Language() (*gotreesitter.Language, error) { return shared.language(embeddedBlob) }

// BindScanner gives lang the external scanner that GSX sources need.
func BindScanner(lang *gotreesitter.Language) { lang.ExternalScanner = newGSXScanner(lang) }

// loadGSXLanguageBlob loads a GoSX tree-sitter language from a
// pre-compiled blob and smoke-parses it to catch a stale or corrupt
// blob (gosx#139). A blob that fails to load or fails that smoke parse
// used to be silently discarded in favor of regenerating the grammar
// from source at runtime — a ~40s stall with no indication anything was
// wrong. Regeneration now requires the explicit opt-in
// GOSX_ALLOW_GRAMMAR_REGEN=1; without it, a bad blob fails loudly.
func loadGSXLanguageBlob(data []byte) (*gotreesitter.Language, error) {
	lang, loadErr := gotreesitter.LoadLanguage(data)
	switch {
	case loadErr == nil && lang != nil:
		lang.ExternalScanner = newGSXScanner(lang)
		if err := validateGSXLanguage(lang); err == nil {
			return lang, nil
		} else {
			loadErr = err
		}
	case loadErr == nil:
		loadErr = fmt.Errorf("LoadLanguageBlob returned no language and no error")
	}

	if os.Getenv(grammarRegenEnvVar) != "1" {
		return nil, fmt.Errorf(
			"gosx grammar blob is invalid: %w; regenerating it at runtime costs about 40s, so this fails instead of doing that silently — set %s=1 to allow runtime regeneration, or run `go run ./cmd/gosx-grammar-blob` to refresh the embedded blob ahead of time",
			loadErr, grammarRegenEnvVar)
	}

	return Generate()
}

// Generate builds the language from Grammar. The result is always the same and
// takes seconds to build, so a process builds it once. This is a function and
// not a sync.OnceValues variable, which would make the linker keep the grammar
// generator in every app.
func Generate() (*gotreesitter.Language, error) {
	generated.once.Do(func() {
		lang, _, err := grammargen.GenerateLanguageAndBlob(Grammar())
		if err == nil && lang != nil {
			lang.ExternalScanner = newGSXScanner(lang)
		}
		generated.lang, generated.err = lang, err
	})
	return generated.lang, generated.err
}

var generated struct {
	once sync.Once
	lang *gotreesitter.Language
	err  error
}

// ValidateBlob implements gosx.ValidateGrammarBlob.
func ValidateBlob(data []byte) error {
	lang, err := gotreesitter.LoadLanguage(data)
	if err != nil {
		return err
	}
	if lang == nil {
		return fmt.Errorf("LoadLanguageBlob returned nil language")
	}
	lang.ExternalScanner = newGSXScanner(lang)
	return validateGSXLanguage(lang)
}

func validateGSXLanguage(lang *gotreesitter.Language) error {
	// Smoke-parse core GSX shapes: expression-level element, nested elements
	// with adjacent text, self-closing tag, fragment, raw-text script/style
	// (including cross-tag closing literals), strict component, ternary, and
	// 6+ repeated items (struct fields, attributes, children, escapes) that
	// exercise internal/ccore's repeat-tree balancing.
	const smoke = `package app
type Coords struct{ A, B, C, D, E, F float64 }
func Page(ok bool) Node {
	_ = "a\nb\tc\"d\\e\nf\tg"
	_ = <br a1="1" a2="2" a3="3" a4="4" a5="5" a6="6" />
	_ = <>hi</>
	return <div><p>a<span>{ok ? "b" : "c"}</span>d</p><script>if (a < b) { f("</style>"); }</script><style>/* </script> */ .x > .y { color: red; }</style></div>
}
component Card(props: CardProps) {
	return <section class={props.Class}>{props.Title}</section>
}
`
	parser := gotreesitter.NewParser(lang)
	tree, err := parser.Parse([]byte(smoke))
	defer tree.Release()
	if err != nil {
		return err
	}
	root := tree.RootNode()
	if root == nil || root.HasErrorOrMissing() || tree.ParseStoppedEarly() {
		return fmt.Errorf("embedded gosx grammar blob failed smoke parse")
	}
	if err := ValidateCSTBounds(root, lang); err != nil {
		return fmt.Errorf("embedded gosx grammar blob failed CST integrity check: %w", err)
	}
	return nil
}

// ValidateCSTBounds reports the first node whose children are missing, out of
// order or outside their parent.
func ValidateCSTBounds(n *gotreesitter.Node, lang *gotreesitter.Language) error {
	if n == nil {
		return fmt.Errorf("nil node")
	}
	prevEnd := n.StartByte()
	for i := 0; i < n.ChildCount(); i++ {
		c := n.Child(i)
		if c == nil {
			return fmt.Errorf("%s[%d:%d] has nil Child(%d/%d)", n.Type(lang), n.StartByte(), n.EndByte(), i, n.ChildCount())
		}
		if c.StartByte() < prevEnd || c.EndByte() < c.StartByte() || c.StartByte() < n.StartByte() || c.EndByte() > n.EndByte() {
			return fmt.Errorf("%s[%d:%d] has out-of-order Child(%d)=%s[%d:%d] (prevEnd=%d)", n.Type(lang), n.StartByte(), n.EndByte(), i, c.Type(lang), c.StartByte(), c.EndByte(), prevEnd)
		}
		prevEnd = c.EndByte()
		if err := ValidateCSTBounds(c, lang); err != nil {
			return err
		}
	}
	for i := 0; i < n.NamedChildCount(); i++ {
		if n.NamedChild(i) == nil {
			return fmt.Errorf("%s[%d:%d] has nil NamedChild(%d/%d)", n.Type(lang), n.StartByte(), n.EndByte(), i, n.NamedChildCount())
		}
	}
	return nil
}

// Parse implements gosx.Parse. A markup problem comes back as a *SyntaxError
// together with the tree. Callers must release a returned tree when finished,
// including when markup validation fails.
func Parse(source []byte) (*gotreesitter.Tree, *gotreesitter.Language, error) {
	lang, err := Language()
	if err != nil {
		return nil, nil, fmt.Errorf("generate gosx language: %w", err)
	}

	tree, err := gsxparse.Parse(lang, source)
	if err != nil {
		tree.Release()
		return nil, nil, fmt.Errorf("parse: %w", err)
	}
	if err := validateMarkup(tree.RootNode(), source, lang); err != nil {
		return tree, lang, err
	}

	return tree, lang, nil
}
