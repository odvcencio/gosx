package webgpulimits

import (
	"regexp"
	"strings"
)

// A decl is a named const, let, var or function in one source file.
type decl struct {
	name string
	file *file
	line int
	// expr is the value expression of a variable. For a function it is empty
	// and body holds the function body.
	expr   []token
	body   []token
	isFunc bool
}

type file struct {
	path  string // repository-relative, slash separated
	src   string
	toks  []token
	decls []*decl
	// byName groups every declaration of a name in this file. The scanner does
	// not track scopes, so a name that is declared twice resolves to both.
	byName map[string][]*decl
}

type corpus struct {
	files  []*file
	global map[string][]*decl // function names across all files
	consts map[string][]*decl // CONSTANT names across all files
}

// constName matches the names of shared constants, such as WGSL_COMMON_CONSTANTS.
// Other variables stay local to their file, because names such as code or src
// are used for something else in every file.
var constName = regexp.MustCompile(`^[A-Z][A-Z0-9_]*$`)

func newFile(path, src string) *file {
	f := &file{path: path, src: src, toks: lex(src), byName: map[string][]*decl{}}
	f.collect()
	return f
}

func (f *file) add(d *decl) {
	f.decls = append(f.decls, d)
	f.byName[d.name] = append(f.byName[d.name], d)
}

// collect finds variable and function declarations at any depth.
func (f *file) collect() {
	toks := f.toks
	for i := 0; i < len(toks); i++ {
		t := toks[i]
		if t.kind != tIdent {
			continue
		}
		if i > 0 && toks[i-1].kind == tPunct && toks[i-1].val == "." {
			continue
		}
		switch t.val {
		case "function":
			j := i + 1
			if j < len(toks) && toks[j].kind == tPunct && toks[j].val == "*" {
				j++
			}
			if j+1 >= len(toks) || toks[j].kind != tIdent || toks[j+1].val != "(" {
				continue
			}
			name := toks[j].val
			close := matching(toks, j+1)
			k := close + 1
			for k < len(toks) && !(toks[k].kind == tPunct && toks[k].val == "{") && !(toks[k].kind == tPunct && toks[k].val == ";") {
				k++
			}
			if k >= len(toks) || toks[k].val != "{" {
				continue
			}
			end := matching(toks, k)
			f.add(&decl{name: name, file: f, line: t.line, body: toks[k+1 : min(end, len(toks))], isFunc: true})
		case "const", "let", "var":
			j := i + 1
			if j >= len(toks) || toks[j].kind != tIdent {
				continue
			}
			name := toks[j].val
			j++
			// Skip a type annotation up to the "=" at depth 0.
			depth := 0
			for j < len(toks) {
				p := toks[j]
				if p.kind == tPunct {
					if isOpen(p.val) {
						depth++
					} else if isClose(p.val) {
						depth--
					} else if depth == 0 && (p.val == "=" || p.val == ";") {
						break
					}
				}
				if depth < 0 {
					break
				}
				j++
			}
			if j >= len(toks) || toks[j].val != "=" {
				continue
			}
			j++
			end := exprEnd(toks, j)
			expr := toks[j:end]
			if arrow := arrowIndex(expr); arrow >= 0 {
				body := expr[arrow+1:]
				if len(body) > 0 && body[0].val == "{" {
					body = body[1:max(1, matching(body, 0))]
					f.add(&decl{name: name, file: f, line: t.line, body: body, isFunc: true})
				} else {
					f.add(&decl{name: name, file: f, line: t.line, body: append([]token{{kind: tIdent, val: "return"}}, body...), isFunc: true})
				}
				continue
			}
			f.add(&decl{name: name, file: f, line: t.line, expr: expr})
		}
	}
}

func arrowIndex(expr []token) int {
	depth := 0
	for i, t := range expr {
		if t.kind != tPunct {
			continue
		}
		switch {
		case isOpen(t.val):
			depth++
		case isClose(t.val):
			depth--
		case depth == 0 && t.val == "=>":
			return i
		}
	}
	return -1
}

func newCorpus(files []*file) *corpus {
	c := &corpus{files: files, global: map[string][]*decl{}, consts: map[string][]*decl{}}
	for _, f := range files {
		for _, d := range f.decls {
			if d.isFunc {
				c.global[d.name] = append(c.global[d.name], d)
			} else if constName.MatchString(d.name) {
				c.consts[d.name] = append(c.consts[d.name], d)
			}
		}
	}
	return c
}

// text is a string held as the parts it was joined from. A name can resolve to
// hundreds of kilobytes through many calls, and copying them at each call was
// most of the scan.
type text struct {
	s     string // the whole value when there are no parts
	parts []text
	n     int
	at    bool // some part has an @, so it may hold a shader entry point
}

func (t *text) add(part text) {
	if part.n > 0 {
		t.parts = append(t.parts, part)
		t.n += part.n
		t.at = t.at || part.at
	}
}

func (t *text) addString(s string) { t.add(textOf(s)) }

func textOf(s string) text { return text{s: s, n: len(s), at: strings.Contains(s, "@")} }

func (t text) String() string {
	if t.parts == nil {
		return t.s[:t.n]
	}
	out := make([]byte, 0, t.n)
	return string(t.appendTo(out, t.n))
}

// appendTo appends at most limit bytes, because a cut value keeps its parts.
func (t text) appendTo(out []byte, limit int) []byte {
	limit = min(limit, t.n)
	if t.parts == nil {
		return append(out, t.s[:limit]...)
	}
	for _, part := range t.parts {
		if limit <= 0 {
			break
		}
		out = part.appendTo(out, limit)
		limit -= part.n
	}
	return out
}

// evaluator resolves string-valued expressions as far as the source allows.
// What it cannot resolve contributes nothing, so a count it reports is a floor.
type evaluator struct {
	c        *corpus
	visiting map[*decl]bool
	memo     map[*decl]text
	cycle    bool
}

func newEvaluator(c *corpus) *evaluator {
	return &evaluator{c: c, visiting: map[*decl]bool{}, memo: map[*decl]text{}}
}

// A function larger than this is a renderer factory, not a shader builder, and
// a text larger than maxTextBytes means a name resolved to far too much.
const (
	maxFuncTokens = 4000
	maxTextBytes  = 256 << 10
)

func (e *evaluator) evalDecl(d *decl) text {
	if s, ok := e.memo[d]; ok {
		return s
	}
	if e.visiting[d] || len(e.visiting) > 24 {
		e.cycle = true
		return text{}
	}
	e.visiting[d] = true
	outer := e.cycle
	e.cycle = false
	var out text
	if len(d.body) <= maxFuncTokens {
		out = e.evalDeclBody(d)
	}
	out.n = min(out.n, maxTextBytes)
	delete(e.visiting, d)
	// Cache even when a cycle cut the result short. A name that resolves to
	// itself through a same-named local would otherwise expand without end.
	e.memo[d] = out
	e.cycle = outer
	return out
}

func (e *evaluator) evalDeclBody(d *decl) text {
	if !d.isFunc {
		return e.eval(d.file, d.expr)
	}
	var out text
	body := d.body
	for i := 0; i < len(body); i++ {
		if body[i].kind == tIdent && body[i].val == "return" && (i == 0 || body[i-1].val != ".") {
			end := exprEnd(body, i+1)
			out.add(e.eval(d.file, body[i+1:end]))
			out.addString("\n")
		}
	}
	return out
}

// eval evaluates one expression. It joins the operands of +, ?:, || and &&,
// because the scanner cannot tell which branch runs and a union is the safe
// reading when counting declared bindings.
func (e *evaluator) eval(f *file, toks []token) text {
	if len(toks) == 0 {
		return text{}
	}
	for _, sep := range []string{"?", "||", "&&", "??", ":", "+"} {
		if parts := splitTop(toks, sep); len(parts) > 1 {
			var out text
			for _, p := range parts {
				out.add(e.eval(f, p))
				if sep != "+" {
					out.addString("\n")
				}
			}
			return out
		}
	}
	// Strip TS casts and non-null marks that do not change the value.
	for len(toks) > 0 && toks[len(toks)-1].kind == tPunct && toks[len(toks)-1].val == "!" {
		toks = toks[:len(toks)-1]
	}
	if len(toks) >= 2 && toks[len(toks)-2].kind == tIdent && toks[len(toks)-2].val == "as" {
		toks = toks[:len(toks)-2]
	}
	t := toks[0]
	switch {
	case t.kind == tString && len(toks) == 1:
		return textOf(t.val)
	case t.kind == tTemplate && len(toks) == 1:
		return textOf(e.evalTemplate(f, t.val))
	case t.kind == tPunct && t.val == "(":
		end := matching(toks, 0)
		inner := e.eval(f, toks[1:min(end, len(toks))])
		if end+1 < len(toks) && toks[end+1].val == "." {
			return inner
		}
		return inner
	case t.kind == tPunct && t.val == "[":
		end := matching(toks, 0)
		if end >= len(toks) {
			return text{}
		}
		sep := "\n"
		rest := toks[end+1:]
		if len(rest) >= 4 && rest[0].val == "." && rest[1].val == "join" && rest[2].val == "(" {
			arg := rest[3:min(matching(rest, 2), len(rest))]
			if len(arg) == 1 && arg[0].kind == tString {
				sep = arg[0].val
			} else if len(arg) == 0 {
				sep = ","
			}
		} else if len(rest) > 0 {
			// An array used some other way, such as .map(...), is not text.
			return text{}
		}
		var out text
		for i, el := range splitTop(toks[1:end], ",") {
			if i > 0 {
				out.addString(sep)
			}
			out.add(e.eval(f, el))
		}
		return out
	case t.kind == tIdent:
		return e.evalIdentChain(f, toks)
	}
	return text{}
}

// evalIdentChain handles NAME, a.b.NAME, NAME(args) and a.b.NAME(args).
func (e *evaluator) evalIdentChain(f *file, toks []token) text {
	i := 0
	last := toks[0].val
	for i+2 < len(toks) && toks[i+1].val == "." && toks[i+2].kind == tIdent {
		i += 2
		last = toks[i].val
	}
	if last == "join" || last == "trim" || last == "slice" {
		return text{}
	}
	if i+1 < len(toks) && toks[i+1].val == "(" {
		var out text
		if decls := e.c.global[last]; len(decls) > 0 {
			for _, d := range decls {
				out.add(e.evalDecl(d))
				out.addString("\n")
			}
		}
		// A call chain such as makeLines(...).join("\n") keeps the text.
		return out
	}
	if i != 0 {
		// A property read, such as limits.maxStorageBuffersPerShaderStage.
		return text{}
	}
	// The sources of a chunk share one scope, so a constant can sit in another file.
	decls := f.byName[last]
	if len(decls) == 0 {
		decls = e.c.consts[last]
	}
	if len(decls) > 0 {
		var out text
		for _, d := range decls {
			if !d.isFunc {
				out.add(e.evalDecl(d))
				out.addString("\n")
			}
		}
		return out
	}
	return text{}
}

func (e *evaluator) evalTemplate(f *file, raw string) string {
	var b strings.Builder
	for i := 0; i < len(raw); i++ {
		if raw[i] == '\\' && i+1 < len(raw) {
			i++
			switch raw[i] {
			case 'n':
				b.WriteByte('\n')
			default:
				b.WriteByte(raw[i])
			}
			continue
		}
		if raw[i] == '$' && i+1 < len(raw) && raw[i+1] == '{' {
			depth, j := 1, i+2
			for j < len(raw) && depth > 0 {
				switch raw[j] {
				case '{':
					depth++
				case '}':
					depth--
				}
				j++
			}
			sub := e.eval(f, lex(raw[i+2:max(i+2, j-1)])).String()
			if strings.TrimSpace(sub) == "" || strings.ContainsAny(sub, "\n") && len(sub) > 80 && !strings.Contains(sub, "@") {
				sub = "0"
			}
			b.WriteString(sub)
			i = j - 1
			continue
		}
		b.WriteByte(raw[i])
	}
	return b.String()
}
