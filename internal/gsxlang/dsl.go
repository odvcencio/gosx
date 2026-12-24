//go:build !tinygo

package gsxlang

import "github.com/odvcencio/gotreesitter/grammargen"

// Short names for the grammargen functions that Grammar is written with.
var (
	Str          = grammargen.Str
	Pat          = grammargen.Pat
	Sym          = grammargen.Sym
	Seq          = grammargen.Seq
	Choice       = grammargen.Choice
	Repeat       = grammargen.Repeat
	Optional     = grammargen.Optional
	Token        = grammargen.Token
	Field        = grammargen.Field
	Prec         = grammargen.Prec
	PrecRight    = grammargen.PrecRight
	PrecDynamic  = grammargen.PrecDynamic
	Alias        = grammargen.Alias
	Blank        = grammargen.Blank
	AppendChoice = grammargen.AppendChoice
)
