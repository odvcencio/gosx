package lsp

import (
	"go/ast"
	"go/types"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"
)

type signatureHelp struct {
	Signatures      []signatureInformation `json:"signatures"`
	ActiveSignature int                    `json:"activeSignature"`
	ActiveParameter int                    `json:"activeParameter"`
}

type signatureInformation struct {
	Label      string                 `json:"label"`
	Parameters []parameterInformation `json:"parameters"`
}

type parameterInformation struct {
	Label string `json:"label"`
}

// enclosingCall finds the unmatched "(" before offset and counts the commas
// between it and offset.
func enclosingCall(source string, offset int) (open, argument int, ok bool) {
	depth, commas := 0, 0
	for i := offset - 1; i >= 0 && offset-i < 4000; i-- {
		switch c := source[i]; c {
		case '"', '\'', '`':
			for i--; i >= 0 && !(source[i] == c && (i == 0 || source[i-1] != '\\')); i-- {
			}
		case ')', ']', '}':
			depth++
		case '[', '{':
			if depth == 0 {
				// Inside a composite or block: its commas are not arguments.
				commas = 0
				continue
			}
			depth--
		case '(':
			if depth == 0 {
				if i > 0 && (isIdentChar(source[i-1]) || source[i-1] == ']') {
					return i, commas, true
				}
				return 0, 0, false
			}
			depth--
		case ',':
			if depth == 0 {
				commas++
			}
		case ';':
			return 0, 0, false
		}
	}
	return 0, 0, false
}

func (w *wsIndex) signatureHelp(file string, pos Position) *signatureHelp {
	f := w.files[filepath.Clean(file)]
	if f == nil {
		return nil
	}
	offset := positionOffset(f.text, pos)
	open, argument, ok := enclosingCall(f.text, offset)
	if !ok {
		return nil
	}
	// A half-typed call may not parse. Then check a copy with it closed.
	for _, text := range []string{f.text, f.text[:open+1] + ")" + f.text[offset:], f.text[:offset] + ")" + f.text[offset:]} {
		if help := w.signatureIn(f, text, open); help != nil {
			help.ActiveParameter = argument
			if n := len(help.Signatures[0].Parameters); n > 0 && argument >= n && strings.Contains(help.Signatures[0].Label, "...") {
				help.ActiveParameter = n - 1
			}
			return help
		}
	}
	return nil
}

func (w *wsIndex) signatureIn(f *wsFile, text string, open int) *signatureHelp {
	original := w.files[f.path]
	if text != original.text {
		w.setText(f.path, text, false)
		defer func() { w.files[f.path], w.byPackage = original, nil }()
	}
	current := w.files[f.path]
	if current.broken {
		return nil
	}
	if text != original.text {
		// Keep the half-typed copy out of the cache.
		for _, key := range []string{current.pkgPath, current.pkgPath + "#test"} {
			saved := w.cache[key]
			defer func() { w.cache[key] = saved }()
		}
	}
	res := w.check(current.pkgPath, current.isTest(), checkRun{})
	if res == nil {
		return nil
	}
	var call *ast.CallExpr
	ast.Inspect(current.ast, func(n ast.Node) bool {
		if c, ok := n.(*ast.CallExpr); ok {
			if at, mapped := current.sourceOffset(w.fset, c.Lparen, 1); mapped && at == open {
				call = c
			}
		}
		return call == nil
	})
	if call == nil {
		return nil
	}
	signature, ok := res.info.Types[call.Fun].Type.(*types.Signature)
	if !ok {
		return nil
	}
	name := "func"
	switch fun := call.Fun.(type) {
	case *ast.Ident:
		name = fun.Name
	case *ast.SelectorExpr:
		name = fun.Sel.Name
	}
	qualifier := relativeQualifier(res.pkg)
	info := signatureInformation{Parameters: []parameterInformation{}}
	for i := 0; i < signature.Params().Len(); i++ {
		param := signature.Params().At(i)
		typ := types.TypeString(param.Type(), qualifier)
		if signature.Variadic() && i == signature.Params().Len()-1 {
			typ = "..." + strings.TrimPrefix(typ, "[]")
		}
		info.Parameters = append(info.Parameters, parameterInformation{Label: strings.TrimSpace(param.Name() + " " + typ)})
	}
	labels := make([]string, len(info.Parameters))
	for i, p := range info.Parameters {
		labels[i] = p.Label
	}
	info.Label = name + "(" + strings.Join(labels, ", ") + ")"
	if results := signature.Results(); results.Len() > 0 {
		parts := make([]string, results.Len())
		for i := range parts {
			parts[i] = types.TypeString(results.At(i).Type(), qualifier)
		}
		if len(parts) == 1 {
			info.Label += " " + parts[0]
		} else {
			info.Label += " (" + strings.Join(parts, ", ") + ")"
		}
	}
	return &signatureHelp{Signatures: []signatureInformation{info}}
}

type codeAction struct {
	Title       string         `json:"title"`
	Kind        string         `json:"kind"`
	Diagnostics []Diagnostic   `json:"diagnostics,omitempty"`
	IsPreferred bool           `json:"isPreferred"`
	Edit        *workspaceEdit `json:"edit"`
}

var (
	didYouMeanPattern = regexp.MustCompile(`^[^"]*"([^"]+)".*did you mean "([^"]+)"\?`)
	directivePattern  = regexp.MustCompile(`comment "((?:[^"\\]|\\.)*)" is not the \w+ directive \(write it exactly as (//gosx:island|//gosx:engine (?:worker|surface|video))`)
)

// codeActions offers a fix for the diagnostics that have exactly one.
func codeActions(uri, source string, diagnostics []Diagnostic) []codeAction {
	actions := []codeAction{}
	add := func(d Diagnostic, title string, start, end int, text string) {
		edit := textEdit{Range: Range{Start: positionForOffset(source, start), End: positionForOffset(source, end)}, NewText: text}
		actions = append(actions, codeAction{
			Title: title, Kind: "quickfix", IsPreferred: true, Diagnostics: []Diagnostic{d},
			Edit: &workspaceEdit{Changes: map[string][]textEdit{uri: {edit}}},
		})
	}
	for _, d := range diagnostics {
		start := positionOffset(source, d.Range.Start)
		end := positionOffset(source, d.Range.End)
		if start > end {
			continue
		}
		if m := didYouMeanPattern.FindStringSubmatch(d.Message); m != nil {
			// The attribute name sits inside the reported element.
			if at := indexAttribute(source[start:end], m[1]); at >= 0 {
				add(d, "Rename to "+m[2], start+at, start+at+len(m[1]), m[2])
			}
			continue
		}
		if m := directivePattern.FindStringSubmatch(d.Message); m != nil {
			// The misspelled comment is at or above the declaration.
			comment := strings.ReplaceAll(strings.ReplaceAll(m[1], `\"`, `"`), `\\`, `\`)
			lineEnd := start
			if i := strings.IndexByte(source[start:], '\n'); i >= 0 {
				lineEnd = start + i
			}
			if at := strings.LastIndex(source[:lineEnd], comment); at >= 0 && utf8.ValidString(comment) {
				add(d, "Write "+m[2], at, at+len(comment), m[2])
			}
		}
	}
	return actions
}

func indexAttribute(element, name string) int {
	for from := 0; from < len(element); {
		at := strings.Index(element[from:], name)
		if at < 0 {
			return -1
		}
		at += from
		end := at + len(name)
		if at > 0 && !isAttrChar(element[at-1]) && (end == len(element) || !isAttrChar(element[end])) {
			return at
		}
		from = at + 1
	}
	return -1
}
