//go:build !tinygo

package gosx

import (
	"bytes"
	"fmt"
	"go/build"
	"os"
	"sync"

	"m31labs.dev/gosx/internal/gsxparse"

	gotreesitter "github.com/odvcencio/gotreesitter"
	"m31labs.dev/gosx/ir"
)

// grammarRegenEnvVar opts into regenerating the GoSX grammar at runtime
// (~40s) when the blob loadGSXLanguageBlob was given fails to load or
// fails its smoke parse. Unset (the default), a bad blob fails loudly
// instead of silently paying that cost — see loadGSXLanguageBlob.
const grammarRegenEnvVar = "GOSX_ALLOW_GRAMMAR_REGEN"

// gosxGrammarCache holds the process-wide cached GoSX tree-sitter
// language, computed at most once. It is its own type — rather than
// three bare package vars — so tests can exercise SetGrammarBlob's
// already-initialized and idempotent-reload paths against a private
// instance instead of the shared gosxLang singleton every other test in
// this package also depends on staying warm.
type gosxGrammarCache struct {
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

// gosxLang is the shared cache SetGrammarBlob and Language operate on.
var gosxLang = &gosxGrammarCache{}

// setBlob preloads the cache's language from data, matching
// SetGrammarBlob's documented contract (see that function). embedded is
// the build's embedded grammar blob, injected as a parameter so tests
// can exercise this against a private cache instance without depending
// on the real embedded blob.
func (c *gosxGrammarCache) setBlob(data, embedded []byte) error {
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
func (c *gosxGrammarCache) language(embedded []byte) (*gotreesitter.Language, error) {
	c.once.Do(func() {
		if len(embedded) > 0 {
			c.blob = embedded
			c.lang, c.err = loadGSXLanguageBlob(embedded)
		} else {
			c.lang, c.err = generateGSXLanguage()
		}
		if c.err == nil && c.lang == nil {
			c.lang, c.err = generateGSXLanguage()
		}
		if c.err == nil && c.lang != nil && c.lang.ExternalScanner == nil {
			c.lang.ExternalScanner = newGSXScanner(c.lang)
		}
	})
	return c.lang, c.err
}

// SetGrammarBlob preloads the GoSX grammar from a pre-compiled binary blob.
// Call this before any Compile/Parse calls to skip the 40s grammar generation.
// The gosx library embeds a default blob, and callers may provide an override.
//
// An override that does not match the blob embedded in this gosx version is
// refused with an error and nothing is loaded, so a later Language() call
// falls back to the embedded blob. Parse tables from a different grammar
// version can mis-parse real source with no error node to point at
// (gosx#139: an app-staged dist/gosx-grammar.blob from an older checkout
// failed context-dependently on a multi-line self-closing svg path). The
// trivial smoke parse cannot catch that class, so the byte fingerprint is
// the gate. A rejected override costs nothing: the embedded blob carries the
// same grammar this module compiles against.
//
// Calling SetGrammarBlob after the grammar is already initialized (by an
// earlier SetGrammarBlob or Language() call) returns an error unless data
// is byte-identical to whatever already initialized it, in which case the
// call is a harmless no-op. The active language is never replaced.
func SetGrammarBlob(data []byte) error {
	return gosxLang.setBlob(data, embeddedGrammarBlob)
}

// Language returns the GoSX tree-sitter language, generating it on first call.
// If SetGrammarBlob was called first, returns the preloaded language instantly.
// Otherwise it loads the embedded library blob before falling back to generation.
func Language() (*gotreesitter.Language, error) {
	return gosxLang.language(embeddedGrammarBlob)
}

// loadGSXLanguageBlob loads a GoSX tree-sitter language from a
// pre-compiled blob and smoke-parses it to catch a stale or corrupt
// blob (gosx#139). A blob that fails to load or fails that smoke parse
// used to be silently discarded in favor of regenerating the grammar
// from source at runtime — a ~40s stall with no indication anything was
// wrong. Regeneration now requires the explicit opt-in
// GOSX_ALLOW_GRAMMAR_REGEN=1; without it, a bad blob fails loudly.
func loadGSXLanguageBlob(data []byte) (*gotreesitter.Language, error) {
	lang, loadErr := LoadLanguageBlob(data)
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

	return generateGSXLanguage()
}

// generateGSXLanguage builds the language from GosxGrammar. The result is
// always the same and takes seconds to build, so a process builds it once. This
// is a function and not a sync.OnceValues variable, which would make the linker
// keep the grammar generator in every app.
func generateGSXLanguage() (*gotreesitter.Language, error) {
	generatedGSX.once.Do(func() {
		lang, _, err := GenerateLanguageAndBlob(GosxGrammar())
		if err == nil && lang != nil {
			lang.ExternalScanner = newGSXScanner(lang)
		}
		generatedGSX.lang, generatedGSX.err = lang, err
	})
	return generatedGSX.lang, generatedGSX.err
}

var generatedGSX struct {
	once sync.Once
	lang *gotreesitter.Language
	err  error
}

// ValidateGrammarBlob decodes data as a GSX grammar blob, binds the GSX
// external scanner, and smoke-parses core GoSX constructs against it.
func ValidateGrammarBlob(data []byte) error {
	lang, err := LoadLanguageBlob(data)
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
	if err := validateCSTBounds(root, lang); err != nil {
		return fmt.Errorf("embedded gosx grammar blob failed CST integrity check: %w", err)
	}
	return nil
}

func validateCSTBounds(n *gotreesitter.Node, lang *gotreesitter.Language) error {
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
		if err := validateCSTBounds(c, lang); err != nil {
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

// Parse parses GoSX source into a tree-sitter tree. Callers must release a
// returned tree when finished, including when markup validation fails.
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

// Compile parses one self-contained GoSX source and produces the component IR.
// Callers lowering islands from a package should set Program.Dir to the source
// directory and Program.PackagePath to its import path before ir.LowerIsland;
// otherwise sibling Go and GoSX declarations are not available to resolve
// package types. File-based CLI, route, and development paths do this for you.
func Compile(source []byte) (*ir.Program, error) {
	tree, _, prog, err := ParseAndCompile(source)
	if tree != nil {
		defer tree.Release()
	}
	return prog, err
}

// ParseAndCompile validates GoSX and returns the syntax tree used to build
// its IR. Callers must release any returned tree, including on error.
func ParseAndCompile(source []byte) (*gotreesitter.Tree, *gotreesitter.Language, *ir.Program, error) {
	return ParseAndCompileFile("", source)
}

// ParseAndCompileFile validates a source snapshot with access to companion Go
// schemas beside path. Callers must release any returned tree.
func ParseAndCompileFile(path string, source []byte) (*gotreesitter.Tree, *gotreesitter.Language, *ir.Program, error) {
	return ParseAndCompileFileWithBuildContext(path, source, build.Default)
}

// ParseAndCompileFileWithBuildContext is ParseAndCompileFile with an explicit
// build context for companion Go schema selection.
func ParseAndCompileFileWithBuildContext(path string, source []byte, ctx build.Context) (*gotreesitter.Tree, *gotreesitter.Language, *ir.Program, error) {
	tree, lang, err := Parse(source)
	if err != nil {
		return tree, lang, nil, err
	}

	root := tree.RootNode()
	if root.HasError() {
		return tree, lang, nil, DescribeParseError(root, source, lang)
	}
	if err := requirePackageClause(root, lang); err != nil {
		return tree, lang, nil, err
	}

	prog, err := ir.LowerFileWithBuildContext(root, source, lang, path, ctx)
	if err != nil {
		return tree, lang, nil, err
	}

	diags := ir.Validate(prog)
	if len(diags) > 0 {
		return tree, lang, nil, ir.NewDiagnosticsError("validation", diags)
	}

	return tree, lang, prog, nil
}
