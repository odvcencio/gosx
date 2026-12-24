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

Only the running page knows which names are bound. These are errors that name the
file and line:

- a call of a name that is not bound, such as `helper(x)` or `strings.ToUpper(x)`;
- a func, const, variable or import of the same file that nothing binds, and a
  Go parameter that nothing sets;
- a method that neither Go nor the built-in table has;
- a call of a field that is not a function, or with the wrong arguments;
- a field that a struct does not have, or a method read without `()`;
- a built-in method with the wrong number of arguments;
- the syntax in the table above.

In development each one fails the page. In production the page fails where the
value decides something, because a missing value would count as false, and its
negation as true:

- in a condition, such as `<If when={...}>` or `a ? b : c`;
- next to `!`, `&&`, `||` or a comparison;
- as an argument of a call, a built-in method included;
- in the body of `filter` or `find`, and in an index;
- in an attribute of a component that a `.gsx` file declares or `Bindings`
  provide.

Everywhere else, as in `{helper(x)}`, `class={helper(x)}` on an element or
`href={helper(x)}` on a built-in tag, it renders nothing in production and is
logged once.

A bound function that returns an error fails the page in the same places, in
development too. Elsewhere it renders nothing and is logged once.

**A server that does not set `GOSX_ENV` counts as development.** It now answers
with an error where earlier versions rendered a blank. Set
`GOSX_ENV=production` on deployed servers.

### Names and functions

A Go parameter of a `func` component takes the attribute of its name, so
`item={x}` sets `item`, and `children` holds what the tag contains. Without such
an attribute it reads the page's value of that name; when neither exists,
reading it is an error, as for a Go name of the file.

On a page or layout written as `func`, `props` holds nothing, so reading it is
an error unless `Bindings` provide it. Such a page reads `data`.

A Go name of the file wins over the page's built-in names (`data`, `params`,
`query`, `session`, `flash`, `flashes`, `actions`, `action`, `csrf`, `user`,
`page` and `request`), so a package called `user` is not the signed-in user.
`Bindings` still win over it. The same goes for a file's own `len` and `append`.
`true`, `false` and `nil` always mean the literals, so a file that declares one
of these names is refused.

A function read without its call is an error when it is a condition, an operand
of `!`, `&&` or `||`, or compared with anything but `nil`.

Only the first result of a bound function counts. An empty struct with `false`,
as from a lookup that found nothing, is a missing value. In a condition, an
error that is the only result fails unless it is `nil`, and three or more
results always fail. Passed on as an attribute, such an error counts as true,
like any other value that is not empty; compare it with `nil`.

### Component tags and the page's component

A tag means the first of these that exists:

1. a component of the same file. Inside a `func` component its own name means
   the built-in, so `func Link` can use `<Link>`;
2. for the name of a built-in, a component of another `.gsx` file in the folder;
3. the built-in;
4. a component of an imported `.gsx` package, such as `<ui.Card>`;
5. a bound component;
6. a component of another `.gsx` file in the folder.

`<Slot>` and `<Outlet>` stay layout tags, unless the layout's file declares a
`component` of that name. Components nested without end fail the page. The tag
of an engine (`//gosx:engine`) is a placeholder that does not run the engine's
code, so content inside it fails the page.

When no component is called `Page` (or `Layout` in a layout; or `NotFound`,
`NotFoundPage`, `Error` or `ErrorPage` in those files), the first component is
the page, and the file is refused if any of its components is refused.

Files that `route.LoadFileProgram` loaded find the components of their folder
too. When one of the folder's files cannot be read, a tag that no other file
declares fails the page.

### Islands and package setup

An island cannot read a const, variable, func or import of its file, because the
browser has no value for it. Pass the value in as a prop. A Go parameter of an
island is the prop of its name, so call the parameter for all props `props`.

`func init` and a `var _ = f()` in a `.gsx` file never run when the page is
interpreted. `gosx check` reports them; move them into a `.go` file.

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
