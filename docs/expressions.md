# GoSX expression language

The `.gsx` expression language is the subset of Go-flavoured syntax
that may appear inside `{ ... }` interpolations and attribute values.
It compiles to the unified VM's opcode set (`island/program/program.go`)
and is evaluated by `client/vm/vm.go`.

This document specifies the **supported subset** and the
**explicit non-goals**. Anything not on the supported list is rejected
at parse time. Authors who hit the wall should
[file a follow-up](#when-you-hit-the-wall) rather than work around it.

---

## Methods on ordinary pages

The methods below, and the conversions `x.toString()`, `x.toInt()` and
`x.toFloat()`, work the same in islands and in file-routed pages.

On a page, a Go method, struct field or map key with the same name wins over the
built-in method.

A list printed on its own reads `[a, b]`, as in an island. A list of nodes
renders its nodes. A `nil` or empty list renders nothing.

Before this release a page joined a `[]string` with nothing between the items.
Write `x.Join("")` to keep that output.

A page also accepts `cond ? a : b` as an argument, an index, a closure result or
in parentheses, and a key or method named like a Go keyword, such as `row.type`,
in an attribute.

A `find` that matches nothing is `nil`. `x.length` reads like `x.len()`, except
on a chain that starts at `data`, which is a compile error. A built-in name
ignores case, and so does a type's own method or field of that name.

An island cannot read an outer closure's parameter from an inner closure; it
reports an error.

## What a page cannot run

`gosx check` and `gosx build` reject this syntax and give the file, line and
column:

| Syntax | Use instead |
|---|---|
| `x[a:b]` | `x.Slice(a, b)` |
| a map literal, a struct literal or a keyed slice literal | a value computed in `Load` |
| a func literal outside `map`, `filter` and `find` | a value computed in `Load` |
| a type assertion, `*p`, `&x`, bit operators, `f(x...)` | a value computed in `Load` |

Only the running page knows which names are bound. These fail the render in
development, with the file and line:

- a call of a name that is not bound, such as `helper(x)` or `strings.ToUpper(x)`;
- a method that neither Go nor the built-in table has;
- a call of a field that is not a function, or with the wrong arguments;
- a field that a struct does not have, or a method read without `()`;
- a built-in method with the wrong number of arguments;
- the syntax in the table above.

In production each one renders nothing and is logged once.

**A server that does not set `GOSX_ENV` counts as development.** It now answers
with an error where earlier versions rendered a blank. Set
`GOSX_ENV=production` on deployed servers.

A name that is not bound and is not called, such as a misspelled `{titel}`,
still renders nothing, because an optional prop looks the same.

Missing data is not an error. A field of a missing value, a method call on
`nil`, an index out of range and a field of a missed `find` render nothing or
the zero value.

---

## Supported array methods

Each form lowers to an existing opcode; the array methods add no opcodes.

| Form                                | Opcode      | Notes                                          |
|-------------------------------------|-------------|------------------------------------------------|
| `xs.filter(fn)`                     | `OpFilter`  | `fn` is a single-param closure or expression   |
| `xs.map(fn)`                        | `OpMap`     | Body may be any single expression              |
| `xs.find(fn)`                       | `OpFind`    | Returns the zero value when nothing matches    |
| `xs.slice(start, end)`              | `OpSlice`   | Both bounds required (positive ints)           |
| `xs.append(x)`                      | `OpAppend`  | Returns a new array; no mutation               |
| `xs.len()` or `xs.length`           | `OpLen`     | Equivalent forms                               |
| `xs.contains(x)`                    | `OpContains`| Returns bool                                   |

### Predicate / transformer arguments

The `xs.map(fn)`, `xs.filter(fn)`, and `xs.find(fn)` methods accept
either of two equivalent forms:

```gsx
// Bare-expression form (legacy; still supported).
items.map(_item * 2)

// Single-param closure form.
items.map(func(i){ return i * 2 })
items.map(func(i){ i * 2 })       // 'return' is optional for expression bodies
```

Both lower to the same opcode shape. The closure form binds its
parameter name to the magic `_item` prop for the duration of the body,
so authors may pick whichever reads better.

The closure body also has access to `_index` (the current iteration
position):

```gsx
items.map(func(i){ _index + 1 })  // 1, 2, 3, ...
```

---

## Supported string methods

| Form                            | Opcode         |
|---------------------------------|----------------|
| `s.toLower()`                   | `OpToLower`    |
| `s.toUpper()`                   | `OpToUpper`    |
| `s.trim()`                      | `OpTrim`       |
| `s.split(sep)`                  | `OpSplit`      |
| `s.contains(sub)`               | `OpContains`   |
| `s.startsWith(prefix)`          | `OpStartsWith` |
| `s.endsWith(suffix)`            | `OpEndsWith`   |
| `s.replace(old, new)`           | `OpReplace`    |
| `s.substring(start, end)`       | `OpSubstring`  |
| `xs.join(sep)`                  | `OpJoin`       |

Method names are matched case-insensitively, so `s.ToUpper()`,
`s.toUpper()`, and `s.TOUPPER()` all map to `OpToUpper`.

---

## Closures

The language has a tight subset of closure syntax for predicates and
transformers passed to `.map`, `.filter`, and `.find`.

### Allowed

- **Single parameter** only: `func(x){ ... }`.
- **Single expression body**: `func(x){ x.name }` or `func(x){ return x.name }`.
- The `return` keyword is optional for a one-expression body. Both
  forms produce identical IR.
- The parameter name is local to the closure body. Outer props,
  signals, and the magic `_item` / `_index` props remain visible.

### Not allowed (rejected at parse time with a clear error)

- **Multi-param closures**: `func(a, b){ ... }` —
  there is no second iteration variable in the runtime; if you need
  one, pre-shape the data Go-side or file a follow-up.
- **Zero-param closures**: `func(){ ... }` —
  ambiguous and not needed by any supported method.
- **Multi-statement bodies**: `func(i){ x := 1; return x }` —
  the VM has no statement evaluator inside expression context.
- **Closures outside `.map` / `.filter` / `.find` arguments** —
  rejected to keep the grammar unambiguous with Go's anonymous
  function syntax.
- **Captures by reference** — the closure body only reads props /
  signals / the magic iteration prop. There is no mutable shared
  state captured from the enclosing scope at parse time.

### Method-chain depth cap

Chains deeper than **four** `.foo(...)` levels are rejected with a
helpful error message that points the author to refactor the
expression or file a follow-up:

```gsx
// OK — four levels.
items.filter(func(i){ return i.a }).map(func(i){ return i.b }).filter(func(i){ return i.c }).map(func(i){ return i.d })

// Rejected — exceeds the 4-level cap.
items.filter(...).map(...).filter(...).map(...).filter(...)
```

This is a sanity cap, not a hard architectural limit. If a real-world
case needs deeper chains, open a GitHub issue that describes the
case and the cap you need.

---

## Non-goals

These are intentionally out of scope for the expression language.
Adding any of them is a language change and needs a GitHub issue first.

- **Multi-param lambdas** — `func(a, b){ ... }`.
- **Map / dict comprehensions** — `{k: v for k, v in m}`.
- **Generic functions** — `func[T any](x T){ ... }`.
- **Operator overloading** — defining `+` for custom types.
- **Method definitions** — `func (r Receiver) Name() { ... }`.
- **Control-flow keywords** beyond `return` — no `if`, `for`,
  `switch`, `defer`, `go`, `select`, channels.
- **Method chains** deeper than four levels.

If the grammar accepts a form, the runtime handles it. If the runtime
needs a form the grammar rejects, the grammar change is the work —
not a runtime hack.

---

## When you hit the wall

If a real `.gsx` use case demands something outside the supported
subset:

1. **Stop**. Don't silently expand the parser.
2. **Open a GitHub issue** on `odvcencio/gosx` that describes:
   - The use case, with the concrete `.gsx` snippet you wanted to write:

     ```gsx
     {items.reduce(func(acc){ return acc.total }, 0)}
     ```
   - Whether the runtime would need a new opcode.
   - Whether the grammar change is local or risks breaking existing
     valid `.gsx` files.
3. **Workaround until then**: pre-shape the data in the Go handler
   file companion to your `.gsx`. The "Go-side pre-shaping" pattern
   is always available and is the safe fallback.

The expression language is deliberately small. Keeping it small keeps
the VM small, keeps the WASM bundle small, and keeps the contract
between `.gsx` authors and runtime engineers narrow enough to fit in
this document.
