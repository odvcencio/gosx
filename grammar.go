//go:build !tinygo

package gosx

import "m31labs.dev/gosx/internal/gsxlang"

// GosxGrammar returns a grammar extending Go with native GSX component syntax.
// File extension: .gsx
//
// Supported syntax:
//
//	component Card(props: CardProps) { return <article>{props.Title}</article> }
//	                                      -> strict, typed component declaration
//	<div class="counter">...</div>       -> element tags
//	<Counter count={n} />                -> component tags (capitalized)
//	{expression}                         -> expression holes
//	{cond ? a : b}                       -> ternary conditional (text or attribute)
//	<>...</>                             -> fragments
//	<div>{cond && <span>yes</span>}</div> -> conditional via Go expressions
func GosxGrammar() *Grammar { return gsxlang.Grammar() }

// GrammarBlob returns a copy of the embedded GoSX grammar blob.
func GrammarBlob() []byte { return gsxlang.Blob() }
