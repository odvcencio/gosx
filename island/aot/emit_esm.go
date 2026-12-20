package aot

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"

	"github.com/andybalholm/brotli"
	"m31labs.dev/gosx/internal/htmlattr"
	"m31labs.dev/gosx/island/program"
)

// ESModuleArtifact holds a compiled standalone ES module emitted for an
// AOT-eligible island under ESModuleV1.
type ESModuleArtifact struct {
	Code       []byte
	Brotli     []byte
	Component  string
	Digest     [32]byte
	RawSize    uint32
	BrotliSize uint32
}

// EmitESModule compiles a lowered island program directly to a self-contained
// ES module without invoking the TinyGo WASM VM.
func EmitESModule(p *program.Program) ([]byte, error) {
	if p == nil {
		return nil, fmt.Errorf("program is nil")
	}
	comp := p.Name
	if comp == "" {
		comp = "Island"
	}
	c, err := BuildESModuleContract(comp, p)
	if err != nil {
		return nil, err
	}
	u, err := NewUnit(comp, p, c)
	if err != nil {
		return nil, err
	}
	art, err := EmitUnitESModule(u)
	if err != nil {
		return nil, err
	}
	return art.Code, nil
}

// BuildESModuleContract synthesizes a deterministic ScalarContract for a
// program targeting ESModuleV1 when one was not produced by LowerIslandAOT.
func BuildESModuleContract(component string, p *program.Program) (ScalarContract, error) {
	if p == nil {
		return ScalarContract{}, fmt.Errorf("program is nil")
	}
	c := ScalarContract{
		Version:     1,
		Component:   component,
		Expressions: make([]ExpressionContract, len(p.Exprs)),
		Inputs:      []InputContract{},
		Signals:     make([]StateContract, len(p.Signals)),
		Computeds:   make([]StateContract, len(p.Computeds)),
	}
	for i, expr := range p.Exprs {
		c.Expressions[i] = ExpressionContract{
			Expr: program.ExprID(i),
			Kind: exprTypeToScalarKind(expr),
			Pure: esmExprIsPure(expr),
		}
	}
	for i, sig := range p.Signals {
		c.Signals[i] = StateContract{
			Slot: uint32(i),
			Name: sig.Name,
			Kind: exprTypeToScalarKindFromType(sig.Type, p, sig.Init),
		}
	}
	for i, comp := range p.Computeds {
		c.Computeds[i] = StateContract{
			Slot: uint32(i),
			Name: comp.Name,
			Kind: exprTypeToScalarKindFromType(comp.Type, p, comp.Expr),
		}
	}
	bindings, err := ContractBindings(p)
	if err != nil {
		// Fall back to empty bindings slice when structural nodes (If/Each/Fragment)
		// are present; ESModuleV1 classifies dynamic topologies cleanly.
		c.Bindings = []BindingContract{}
	} else {
		c.Bindings = bindings
	}
	return c, nil
}

func exprTypeToScalarKindFromType(typ program.ExprType, p *program.Program, exprID program.ExprID) ScalarKind {
	switch typ {
	case program.TypeInt:
		return Int
	case program.TypeFloat:
		return Float
	case program.TypeBool:
		return Bool
	case program.TypeString:
		return String
	}
	if int(exprID) < len(p.Exprs) {
		return exprTypeToScalarKind(p.Exprs[exprID])
	}
	return String
}

func exprTypeToScalarKind(e program.Expr) ScalarKind {
	switch e.Type {
	case program.TypeInt:
		return Int
	case program.TypeFloat:
		return Float
	case program.TypeBool:
		return Bool
	case program.TypeString:
		return String
	case program.TypeAny:
		switch e.Op {
		case program.OpComposite, program.OpRange, program.OpSlice, program.OpAppend, program.OpToRunes:
			return Slice
		case program.OpLen:
			return Int
		case program.OpLitFloat:
			return Float
		case program.OpLitInt:
			return Int
		case program.OpLitBool, program.OpEq, program.OpNeq, program.OpLt, program.OpGt, program.OpLte, program.OpGte, program.OpAnd, program.OpOr, program.OpNot, program.OpContains, program.OpStartsWith, program.OpEndsWith:
			return Bool
		case program.OpFormat, program.OpConcat, program.OpToString, program.OpLitString:
			return String
		}
		return Slice
	default:
		return String
	}
}

func esmExprIsPure(e program.Expr) bool {
	switch e.Op {
	case program.OpSignalSet, program.OpSignalUpdate, program.OpEventGet, program.OpAssign, program.OpSeq:
		return false
	default:
		return true
	}
}

type esmReachability struct {
	nodes     []bool
	exprs     []bool
	signals   []bool
	computeds []bool
	handlers  []bool
	props     map[string]bool
}

// esmReachabilityFor follows everything the rendered root can execute. IDs are
// kept stable in emitted switches; unreachable entries are simply omitted.
func esmReachabilityFor(p *program.Program) esmReachability {
	r := esmReachability{
		nodes: make([]bool, len(p.Nodes)), exprs: make([]bool, len(p.Exprs)),
		signals: make([]bool, len(p.Signals)), computeds: make([]bool, len(p.Computeds)),
		handlers: make([]bool, len(p.Handlers)), props: make(map[string]bool),
	}
	signals := make(map[string]int, len(p.Signals))
	for i, s := range p.Signals {
		signals[s.Name] = i
	}
	computeds := make(map[string]int, len(p.Computeds))
	for i, c := range p.Computeds {
		computeds[c.Name] = i
	}
	handlers := make(map[string]int, len(p.Handlers))
	for i, h := range p.Handlers {
		handlers[h.Name] = i
	}
	var markExpr func(program.ExprID)
	var markSignal func(int)
	var markComputed func(int)
	markSignal = func(i int) {
		if i < 0 || i >= len(p.Signals) || r.signals[i] {
			return
		}
		r.signals[i] = true
		markExpr(p.Signals[i].Init)
	}
	markComputed = func(i int) {
		if i < 0 || i >= len(p.Computeds) || r.computeds[i] {
			return
		}
		r.computeds[i] = true
		markExpr(p.Computeds[i].Expr)
	}
	markExpr = func(id program.ExprID) {
		if int(id) >= len(p.Exprs) || r.exprs[id] {
			return
		}
		r.exprs[id] = true
		e := p.Exprs[id]
		for _, operand := range e.Operands {
			markExpr(operand)
		}
		switch e.Op {
		case program.OpPropGet:
			if e.Value == "props" {
				for _, prop := range p.Props {
					r.props[prop.Name] = true
				}
			} else if e.Value != "" {
				r.props[strings.SplitN(e.Value, ".", 2)[0]] = true
			}
		case program.OpSignalGet:
			if i, ok := computeds[e.Value]; ok {
				markComputed(i)
			} else if i, ok := signals[e.Value]; ok {
				markSignal(i)
			}
		case program.OpSignalSet:
			if i, ok := signals[e.Value]; ok {
				markSignal(i)
			}
		}
	}
	var markNode func(program.NodeID)
	markNode = func(id program.NodeID) {
		if int(id) >= len(p.Nodes) || r.nodes[id] {
			return
		}
		r.nodes[id] = true
		n := p.Nodes[id]
		switch n.Kind {
		case program.NodeExpr, program.NodeConditional, program.NodeForEach:
			markExpr(n.Expr)
		}
		for _, a := range n.Attrs {
			if a.Kind == program.AttrExpr {
				markExpr(a.Expr)
			} else if a.Kind == program.AttrEvent {
				if i, ok := handlers[a.Event]; ok && !r.handlers[i] {
					r.handlers[i] = true
					for _, expr := range p.Handlers[i].Body {
						markExpr(expr)
					}
				}
			}
		}
		for _, child := range n.Children {
			markNode(child)
		}
	}
	if len(p.Nodes) != 0 && int(p.Root) < len(p.Nodes) {
		markNode(p.Root)
	}
	return r
}

// EmitUnitESModule compiles an ESModuleV1-eligible Unit to a tiny standalone ES module.
func EmitUnitESModule(u Unit) (ESModuleArtifact, error) {
	if r := Classify(u, ESModuleV1); !r.Eligible {
		return ESModuleArtifact{}, fmt.Errorf("aot esm profile: %s[%d]: %s", r.Table, r.Index, r.Reason)
	}
	p := u.Program
	reach := esmReachabilityFor(p)
	var b strings.Builder

	fmt.Fprintf(&b, "export const component=%s;\n", jsJSON(u.Component))
	fmt.Fprintf(&b, "export const digest=%q;\n", fmt.Sprintf("%x", u.Digest[:8]))

	b.WriteString("const _G=(globalThis.__gosxSharedSignals||(globalThis.__gosxSharedSignals={v:Object.create(null),s:new Map()}));\n")
	b.WriteString("function _sub(k,f){let m=_G.s.get(k);if(!m){m=new Set();_G.s.set(k,m);}m.add(f);return()=>m.delete(f);}\n")
	b.WriteString("function _pub(k){const m=_G.s.get(k);if(m)for(const f of m)f();}\n")
	b.WriteString("function _prop(o,p){let c=o;for(const k of p){if(c==null)return undefined;c=c[k];}return c;}\n")
	b.WriteString("function _bytes(s){const o=[];for(const c of String(s)){const p=c.codePointAt(0);if(p<128)o.push(p);else if(p<2048)o.push(192|(p>>6),128|(p&63));else if(p<65536)o.push(224|(p>>12),128|((p>>6)&63),128|(p&63));else o.push(240|(p>>18),128|((p>>12)&63),128|((p>>6)&63),128|(p&63));}return o;}\n")
	b.WriteString("function _idx(c,i){if(c==null)return undefined;if(typeof c==='string'){const b=_bytes(c);const n=i|0;return n>=0&&n<b.length?b[n]:0;}if(Array.isArray(c))return c[i|0];return c[i];}\n")
	b.WriteString("function _rng(a,b){const r=[];for(let i=a|0;i<(b|0);i++)r.push(i);return r;}\n")
	b.WriteString("function _truth(v){if(v==null)return false;if(typeof v==='boolean')return v;if(typeof v==='number')return v!==0;if(typeof v==='string')return v!==''&&v!=='0'&&v!=='false';if(Array.isArray(v))return v.length>0;if(typeof v==='object')return Object.keys(v).length>0;return true;}\n")
	b.WriteString("function _str(v){if(v==null)return '';if(Array.isArray(v))return '['+v.map(_str).join(', ')+']';if(typeof v==='object')return '{'+Object.keys(v).sort().map(k=>k+':'+_str(v[k])).join(', ')+'}';return String(v);}\n")
	b.WriteString("function _url(v){const raw=String(v);const n=raw.replace(/[\\u0000-\\u001f\\u007f]/g,'').trim();const c=n.indexOf(':');if(c>=0&&!/[/?#]/.test(n.slice(0,c))){const p=n.slice(0,c).toLowerCase();if(p!=='http'&&p!=='https'&&p!=='mailto'&&p!=='tel')return'#';}return raw;}\n")
	b.WriteString("function _ev(e,k,ct){if(!e)return '';const t=e.target;switch(k){case 'value':return t&&'value'in t?String(t.value):'';case 'checked':return !!(t&&t.checked);case 'key':return e.key||'';case 'targetID':return t&&t.id?String(t.id):'';case 'currentTargetID':{const c=ct||e.currentTarget;return c&&c.id?String(c.id):'';}default:if(k in e)return e[k]==null?'':e[k];return t&&k in t?t[k]:'';}}\n")

	b.WriteString("export function mount(root,props={},opts={}){\n")
	b.WriteString("let P=props||{};\n")
	b.WriteString("const sig=Object.create(null),unsubs=[];\n")
	b.WriteString("let _q=0,_dead=false;\n")
	b.WriteString("function dirty(){if(_dead||_q)return;_q=1;queueMicrotask(()=>{_q=0;if(!_dead)render();});}\n")
	b.WriteString("function get(k){return k[0]==='$'?_G.v[k]:sig[k];}\n")
	b.WriteString("function set(k,v){if(k[0]==='$'){if(_G.v[k]===v)return v;_G.v[k]=v;_pub(k);return v;}if(sig[k]===v)return v;sig[k]=v;dirty();return v;}\n")

	// Collect shared signals referenced anywhere in expressions for subscriptions + init.
	sharedSet := map[string]bool{}
	for i, s := range p.Signals {
		if !reach.signals[i] {
			continue
		}
		if strings.HasPrefix(s.Name, "$") {
			sharedSet[s.Name] = true
		}
	}
	for i, e := range p.Exprs {
		if !reach.exprs[i] {
			continue
		}
		if (e.Op == program.OpSignalGet || e.Op == program.OpSignalSet) && strings.HasPrefix(e.Value, "$") {
			sharedSet[e.Value] = true
		}
	}
	sharedNames := make([]string, 0, len(sharedSet))
	for name := range sharedSet {
		sharedNames = append(sharedNames, name)
	}
	sort.Strings(sharedNames)
	for _, name := range sharedNames {
		fmt.Fprintf(&b, "unsubs.push(_sub(%s,dirty));\n", jsJSON(name))
	}

	// Declare expression evaluator helper E(id, ev, scope)
	b.WriteString("function E(id,ev,sc,ct){\n")
	b.WriteString("switch(id){\n")
	for i, expr := range p.Exprs {
		if !reach.exprs[i] {
			continue
		}
		jsExpr := emitESMExpr(p, expr)
		fmt.Fprintf(&b, "case %d:return %s;\n", i, jsExpr)
	}
	b.WriteString("default:return '';\n}\n}\n")

	// Emit computeds
	b.WriteString("function C(k,ev,sc,ct){\nswitch(k){\n")
	for i, comp := range p.Computeds {
		if !reach.computeds[i] {
			continue
		}
		fmt.Fprintf(&b, "case %s:return E(%d,ev,sc,ct);\n", jsJSON(comp.Name), comp.Expr)
	}
	b.WriteString("default:return get(k);\n}\n}\n")

	// Initialize signals (local and shared defaults if absent)
	for i, s := range p.Signals {
		if !reach.signals[i] {
			continue
		}
		if strings.HasPrefix(s.Name, "$") {
			fmt.Fprintf(&b, "if(!(%s in _G.v))_G.v[%s]=E(%d,null,null);\n", jsJSON(s.Name), jsJSON(s.Name), s.Init)
		} else {
			fmt.Fprintf(&b, "sig[%s]=E(%d,null,null);\n", jsJSON(s.Name), s.Init)
		}
	}

	// Emit handlers
	b.WriteString("const H={\n")
	for i, h := range p.Handlers {
		if !reach.handlers[i] {
			continue
		}
		fmt.Fprintf(&b, "%s:(ev,sc,ct)=>{", jsJSON(h.Name))
		for _, exprID := range h.Body {
			fmt.Fprintf(&b, "E(%d,ev,sc,ct);", exprID)
		}
		b.WriteString("},\n")
	}
	b.WriteString("};\n")

	// Emit DOM tree builder using recursive N(id, sc) returning DOM Node(s) or fragment.
	b.WriteString("function S(id,sc){\n")
	b.WriteString("const doc=root.ownerDocument||document;\n")
	b.WriteString("switch(id){\n")
	for id, node := range p.Nodes {
		if !reach.nodes[id] {
			continue
		}
		fmt.Fprintf(&b, "case %d:{\n", id)
		emitESMNodeCase(&b, p, node)
		b.WriteString("}\n")
	}
	b.WriteString("default:return doc.createTextNode('');\n}\n}\n")

	fmt.Fprintf(&b, "function render(){const _doc=root.ownerDocument||document;const _ae=_doc.activeElement;let _ap=null,_as=null,_at=null;if(_ae&&root.contains&&root.contains(_ae)){_ap=[];let _n=_ae;while(_n&&_n!==root){_ap.unshift(Array.prototype.indexOf.call(_n.parentNode.childNodes,_n));_n=_n.parentNode;}if(_n!==root)_ap=null;else{_at=_ae.tagName;try{_as=[_ae.selectionStart,_ae.selectionEnd];}catch(err){}}}const f=S(%d,null);while(root.firstChild)root.removeChild(root.firstChild);root.appendChild(f);if(_ap){let _t=root;for(const _i of _ap){_t=_t&&_t.childNodes?_t.childNodes[_i]:null;if(!_t)break;}if(_t&&_t.tagName===_at){try{_t.focus({preventScroll:true});}catch(err){try{_t.focus();}catch(err2){}}if(_as&&typeof _t.setSelectionRange==='function'){try{_t.setSelectionRange(_as[0],_as[1]);}catch(err){}}}}if(opts.onRender)opts.onRender(root);}\n", p.Root)
	b.WriteString("render();\n")
	b.WriteString("return{render,update(np){P=np||{};render();},signal(k){return C(k,null,null);},unmount(){_dead=true;for(const u of unsubs)u();}};\n")
	b.WriteString("}\n")

	code := []byte(b.String())
	var compressed bytes.Buffer
	bw := brotli.NewWriterLevel(&compressed, 11)
	if _, err := bw.Write(code); err != nil {
		return ESModuleArtifact{}, err
	}
	if err := bw.Close(); err != nil {
		return ESModuleArtifact{}, err
	}
	br := compressed.Bytes()
	return ESModuleArtifact{
		Code:       code,
		Brotli:     br,
		Component:  u.Component,
		Digest:     sha256.Sum256(code),
		RawSize:    uint32(len(code)),
		BrotliSize: uint32(len(br)),
	}, nil
}

func emitESMNodeCase(b *strings.Builder, p *program.Program, n program.Node) {
	switch n.Kind {
	case program.NodeText:
		fmt.Fprintf(b, "return doc.createTextNode(%s);\n", jsJSON(n.Text))
	case program.NodeExpr:
		fmt.Fprintf(b, "const v=E(%d,null,sc);return doc.createTextNode(v==null?'':String(v));\n", n.Expr)
	case program.NodeFragment:
		b.WriteString("const f=doc.createDocumentFragment();\n")
		for _, child := range n.Children {
			fmt.Fprintf(b, "f.appendChild(S(%d,sc));\n", child)
		}
		b.WriteString("return f;\n")
	case program.NodeConditional:
		b.WriteString("if(_truth(E(" + strconv.Itoa(int(n.Expr)) + ",null,sc))){\n")
		if len(n.Children) == 1 {
			fmt.Fprintf(b, "return S(%d,sc);\n", n.Children[0])
		} else {
			b.WriteString("const f=doc.createDocumentFragment();\n")
			for _, child := range n.Children {
				fmt.Fprintf(b, "f.appendChild(S(%d,sc));\n", child)
			}
			b.WriteString("return f;\n")
		}
		b.WriteString("}\n")
		for _, a := range n.Attrs {
			if a.Name == "fallback" && a.Kind == program.AttrExpr {
				fmt.Fprintf(b, "const fb=E(%d,null,sc);return doc.createTextNode(fb==null?'':String(fb));\n", a.Expr)
				return
			}
		}
		b.WriteString("return doc.createComment('if');\n")
	case program.NodeForEach:
		itemName := "item"
		indexName := ""
		fallbackExpr := int(-1)
		for _, a := range n.Attrs {
			if a.Name == "as" && a.Value != "" {
				itemName = a.Value
			} else if a.Name == "index" && a.Value != "" {
				indexName = a.Value
			} else if a.Name == "fallback" && a.Kind == program.AttrExpr {
				fallbackExpr = int(a.Expr)
			}
		}
		fmt.Fprintf(b, "const col=E(%d,null,sc);const f=doc.createDocumentFragment();\n", n.Expr)
		b.WriteString("if(!col||(Array.isArray(col)?col.length===0:Object.keys(col).length===0)){\n")
		if fallbackExpr >= 0 {
			fmt.Fprintf(b, "const fb=E(%d,null,sc);return doc.createTextNode(fb==null?'':String(fb));\n", fallbackExpr)
		} else {
			b.WriteString("return doc.createComment('each');\n")
		}
		b.WriteString("}\n")
		b.WriteString("const entries=Array.isArray(col)?col.map((v,i)=>[i,i,v]):Object.keys(col).sort((x,y)=>{const bx=_bytes(x),by=_bytes(y);for(let q=0;q<Math.min(bx.length,by.length);q++){if(bx[q]!==by[q])return bx[q]-by[q];}return bx.length-by.length;}).map((k,i)=>[k,i,col[k]]);\n")
		b.WriteString("for(const [k,ord,v] of entries){\n")
		b.WriteString("const ls=Object.assign({},sc||{},{_item:v,_key:k,_index:ord")
		fmt.Fprintf(b, ",%s:v,%s:k", jsJSON(itemName), jsJSON(itemName+"Key"))
		if indexName != "" {
			fmt.Fprintf(b, ",%s:ord", jsJSON(indexName))
		}
		b.WriteString("});\n")
		for _, child := range n.Children {
			fmt.Fprintf(b, "f.appendChild(S(%d,ls));\n", child)
		}
		b.WriteString("}\nreturn f;\n")
	case program.NodeElement:
		fmt.Fprintf(b, "const el=doc.createElement(%s);\n", jsJSON(n.Tag))
		hasTypeAttr := false
		hasSelVal := false
		if strings.EqualFold(n.Tag, "select") {
			for _, a := range n.Attrs {
				if a.Kind == program.AttrExpr && strings.EqualFold(a.Name, "value") {
					hasSelVal = true
				}
			}
		}
		if hasSelVal {
			b.WriteString("let _selVal='';\n")
		}
		for _, a := range n.Attrs {
			if a.Kind == program.AttrEvent {
				evType := bindingEventType(a.Name)
				handlerLit := jsJSON(a.Event)
				if strings.EqualFold(n.Tag, "form") && evType == "submit" {
					fmt.Fprintf(b, "el.addEventListener('submit',ev=>{if(ev&&ev.preventDefault)ev.preventDefault();H[%s](ev,sc,el);});\n", handlerLit)
				} else {
					fmt.Fprintf(b, "el.addEventListener(%s,ev=>H[%s](ev,sc,el));\n", jsJSON(evType), handlerLit)
				}
				continue
			}
			if strings.EqualFold(a.Name, "type") {
				hasTypeAttr = true
			}
			attrName := jsJSON(a.Name)
			switch a.Kind {
			case program.AttrStatic:
				val := htmlattr.FilterURL(a.Name, a.Value)
				fmt.Fprintf(b, "el.setAttribute(%s,%s);\n", attrName, jsJSON(val))
			case program.AttrBool:
				fmt.Fprintf(b, "el.setAttribute(%s,'');\n", attrName)
			case program.AttrExpr:
				fmt.Fprintf(b, "{const av=E(%d,null,sc);", a.Expr)
				if a.Name == "value" && (n.Tag == "input" || n.Tag == "textarea" || n.Tag == "select") {
					if n.Tag == "select" {
						b.WriteString("const sv=av==null?'':String(av);_selVal=sv;el.setAttribute('value',sv);")
					} else {
						b.WriteString("const sv=av==null?'':String(av);el.value=sv;el.setAttribute('value',sv);")
					}
				} else if isBooleanHTMLAttr(a.Name) {
					fmt.Fprintf(b, "if(av)el.setAttribute(%s,'');else el.removeAttribute(%s);", attrName, attrName)
				} else if htmlattr.IsURLAttr(a.Name) {
					fmt.Fprintf(b, "if(av===false||av==null)el.removeAttribute(%s);else el.setAttribute(%s,_url(av));", attrName, attrName)
				} else {
					fmt.Fprintf(b, "if(av===false||av==null)el.removeAttribute(%s);else el.setAttribute(%s,String(av));", attrName, attrName)
				}
				b.WriteString("}\n")
			}
		}
		if strings.EqualFold(n.Tag, "button") && !hasTypeAttr {
			b.WriteString("el.setAttribute('type','button');\n")
		}
		for _, child := range n.Children {
			fmt.Fprintf(b, "el.appendChild(S(%d,sc));\n", child)
		}
		if hasSelVal {
			b.WriteString("el.value=_selVal;\n")
		}
		b.WriteString("return el;\n")
	}
}

func isBooleanHTMLAttr(name string) bool {
	return strings.Contains(" checked disabled hidden selected required readonly multiple ", " "+strings.ToLower(name)+" ")
}

func emitESMExpr(p *program.Program, e program.Expr) string {
	op := func(i int) string {
		return fmt.Sprintf("E(%d,ev,sc,ct)", e.Operands[i])
	}
	switch e.Op {
	case program.OpLitString:
		return jsJSON(e.Value)
	case program.OpLitInt:
		if n, err := strconv.ParseInt(e.Value, 0, 64); err == nil {
			return strconv.FormatInt(n, 10)
		}
		return "0"
	case program.OpLitFloat:
		if _, err := strconv.ParseFloat(e.Value, 64); err == nil {
			return e.Value
		}
		return "0"
	case program.OpLitBool:
		if e.Value == "true" {
			return "true"
		}
		return "false"
	case program.OpPropGet:
		if e.Value == "props" {
			return `(sc&&"props" in sc?sc["props"]:P)`
		}
		parts := strings.Split(e.Value, ".")
		if len(parts) == 1 {
			return fmt.Sprintf("(sc&&%s in sc?sc[%s]:P[%s])", jsJSON(parts[0]), jsJSON(parts[0]), jsJSON(parts[0]))
		}
		pathJSON := jsJSON(parts)
		return fmt.Sprintf("_prop(sc&&%s in sc?sc:P,%s)", jsJSON(parts[0]), pathJSON)
	case program.OpSignalGet:
		for _, comp := range p.Computeds {
			if comp.Name == e.Value {
				return fmt.Sprintf("C(%s,ev,sc,ct)", jsJSON(e.Value))
			}
		}
		return fmt.Sprintf("get(%s)", jsJSON(e.Value))
	case program.OpSignalSet:
		return fmt.Sprintf("set(%s,%s)", jsJSON(e.Value), op(0))
	case program.OpEventGet:
		return fmt.Sprintf("_ev(ev,%s,ct)", jsJSON(e.Value))
	case program.OpAdd:
		if e.Type == program.TypeString {
			return fmt.Sprintf("(String(%s)+String(%s))", op(0), op(1))
		}
		return fmt.Sprintf("(%s+%s)", op(0), op(1))
	case program.OpSub:
		return fmt.Sprintf("(%s-%s)", op(0), op(1))
	case program.OpMul:
		return fmt.Sprintf("(%s*%s)", op(0), op(1))
	case program.OpDiv:
		if e.Type == program.TypeFloat {
			return fmt.Sprintf("((()=>{const a=%s,b=%s;return b===0?0:a/b;})())", op(0), op(1))
		}
		return fmt.Sprintf("((()=>{const a=%s,b=%s;return b===0?0:Math.trunc(a/b);})())", op(0), op(1))
	case program.OpMod:
		return fmt.Sprintf("((()=>{const a=%s,b=%s;return b===0?0:(a%%b);})())", op(0), op(1))
	case program.OpNeg:
		return fmt.Sprintf("(-(%s))", op(0))
	case program.OpEq:
		return fmt.Sprintf("(%s===%s)", op(0), op(1))
	case program.OpNeq:
		return fmt.Sprintf("(%s!==%s)", op(0), op(1))
	case program.OpLt:
		return fmt.Sprintf("(%s<%s)", op(0), op(1))
	case program.OpGt:
		return fmt.Sprintf("(%s>%s)", op(0), op(1))
	case program.OpLte:
		return fmt.Sprintf("(%s<=%s)", op(0), op(1))
	case program.OpGte:
		return fmt.Sprintf("(%s>=%s)", op(0), op(1))
	case program.OpAnd:
		return fmt.Sprintf("(_truth(%s)?_truth(%s):false)", op(0), op(1))
	case program.OpOr:
		return fmt.Sprintf("(_truth(%s)?true:_truth(%s))", op(0), op(1))
	case program.OpNot:
		return fmt.Sprintf("(!_truth(%s))", op(0))
	case program.OpConcat:
		return fmt.Sprintf("(String(%s)+String(%s))", op(0), op(1))
	case program.OpFormat:
		parts := []string{jsJSON(e.Value)}
		for i := range e.Operands {
			parts = append(parts, "_str("+op(i)+")")
		}
		return "(" + strings.Join(parts, "+") + ")"
	case program.OpCond:
		return fmt.Sprintf("(_truth(%s)?%s:%s)", op(0), op(1), op(2))
	case program.OpLen:
		return fmt.Sprintf("((()=>{const c=%s;return c==null?0:typeof c==='string'?_bytes(c).length:Array.isArray(c)?c.length:Object.keys(c).length;})())", op(0))
	case program.OpIndex:
		if len(e.Operands) == 2 {
			return fmt.Sprintf("_idx(%s,%s)", op(0), op(1))
		}
		return "undefined"
	case program.OpRange:
		return fmt.Sprintf("_rng(%s,%s)", op(0), op(1))
	case program.OpSlice:
		return fmt.Sprintf("((()=>{const c=%s;return Array.isArray(c)||typeof c==='string'?c.slice(%s,%s):[];})())", op(0), op(1), op(2))
	case program.OpAppend:
		return fmt.Sprintf("[...(%s||[]),%s]", op(0), op(1))
	case program.OpContains:
		return fmt.Sprintf("((()=>{const c=%s,v=%s;return Array.isArray(c)||typeof c==='string'?c.includes(v):false;})())", op(0), op(1))
	case program.OpToString:
		return fmt.Sprintf("String(%s)", op(0))
	case program.OpToInt:
		return fmt.Sprintf("(Math.trunc(Number(%s))||0)", op(0))
	case program.OpToFloat:
		return fmt.Sprintf("Number(%s)", op(0))
	case program.OpToUpper:
		return fmt.Sprintf("String(%s).toUpperCase()", op(0))
	case program.OpToLower:
		return fmt.Sprintf("String(%s).toLowerCase()", op(0))
	case program.OpTrim:
		return fmt.Sprintf("String(%s).trim()", op(0))
	case program.OpStartsWith:
		return fmt.Sprintf("String(%s).startsWith(String(%s))", op(0), op(1))
	case program.OpEndsWith:
		return fmt.Sprintf("String(%s).endsWith(String(%s))", op(0), op(1))
	case program.OpSubstring:
		return fmt.Sprintf("String(%s).slice(%s,%s)", op(0), op(1), op(2))
	case program.OpReplace:
		return fmt.Sprintf("String(%s).replaceAll(String(%s),String(%s))", op(0), op(1), op(2))
	case program.OpSeq:
		if len(e.Operands) == 0 {
			return "undefined"
		}
		parts := make([]string, len(e.Operands))
		for i := range e.Operands {
			parts[i] = op(i)
		}
		return "(" + strings.Join(parts, ",") + ")"
	case program.OpComposite:
		if e.Value == "slice" {
			items := make([]string, 0, len(e.Operands)/2)
			for i := 1; i < len(e.Operands); i += 2 {
				items = append(items, op(i))
			}
			return "[" + strings.Join(items, ",") + "]"
		}
		pairs := make([]string, 0, len(e.Operands)/2)
		for i := 0; i+1 < len(e.Operands); i += 2 {
			pairs = append(pairs, fmt.Sprintf("[String(%s)]:%s", op(i), op(i+1)))
		}
		return "({" + strings.Join(pairs, ",") + "})"
	default:
		return "undefined"
	}
}

func jsJSON(v any) string {
	data, _ := json.Marshal(v)
	return string(data)
}
