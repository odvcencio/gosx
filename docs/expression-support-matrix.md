# GoSX expression support matrix

Generated file. Do not edit by hand. Regenerate it with:

```
go test ./internal/evalparity/... -run TestSupportMatrixUpToDate -update
```

This matrix compares GoSX's three expression evaluators:

- **transpile**: real Go source, compiled by the Go compiler (`m31labs.dev/gosx/transpile`).
- **route**: the file router's per-request reflect interpreter (`m31labs.dev/gosx/route`). This is what `router.AddDir` serves.
- **client-vm**: the same compiled IR, lowered to island bytecode and walked by the client VM (`m31labs.dev/gosx/client/vm`) — the code that runs in the browser under WASM, run natively here.

Each row is one case from `internal/evalparity`'s differential test table (`cases_table.go`). "Agrees" means the backend produces the pinned expected value. "Diverges" means the backend runs without error but produces a different, pinned value. "Unsupported" means the backend cannot run the case at all (a compile or lower error). See each case's notes for why.

## Summary

| Backend | Agrees | Diverges | Unsupported | Total |
|---|---|---|---|---|
| transpile | 94 | 2 | 48 | 144 |
| route | 142 | 0 | 2 | 144 |
| client-vm | 142 | 0 | 2 | 144 |

## numeric

| Case | Expression | transpile | route | client-vm |
|---|---|---|---|---|
| `numeric_literal_legacy_octal` | `012` | agrees: `10` | agrees: `10` | agrees: `10` |
| `numeric_literal_octal` | `0o12` | agrees: `10` | agrees: `10` | agrees: `10` |
| `numeric_literal_hex` | `0xCAFE` | agrees: `51966` | agrees: `51966` | agrees: `51966` |
| `numeric_literal_binary` | `0b1010` | agrees: `10` | agrees: `10` | agrees: `10` |
| `numeric_literal_underscore` | `1_234` | agrees: `1234` | agrees: `1234` | agrees: `1234` |
| `numeric_literal_octal_underscore` | `0_12` | agrees: `10` | agrees: `10` | agrees: `10` |
| `numeric_literal_hex_underscore` | `0X_FF` | agrees: `255` | agrees: `255` | agrees: `255` |
| `numeric_literal_binary_underscore` | `0B_1010` | agrees: `10` | agrees: `10` | agrees: `10` |
| `numeric_literal_negative_octal` | `-0O_12` | agrees: `-10` | agrees: `-10` | agrees: `-10` |
| `numeric_int_add_literal` | `3 + 4` | agrees: `7` | agrees: `7` | agrees: `7` |
| `numeric_int_add_props` | `props.A + props.B` | agrees: `7` | agrees: `7` | agrees: `7` |
| `numeric_int_sub_props` | `props.A - props.B` | agrees: `-6` | agrees: `-6` | agrees: `-6` |
| `numeric_int_mul_props` | `props.A * props.B` | agrees: `42` | agrees: `42` | agrees: `42` |
| `numeric_int_div_literal` | `7 / 2` | agrees: `3` | agrees: `3` | agrees: `3` |
| `numeric_int_div_props` | `props.A / props.B` | agrees: `3` | agrees: `3` | agrees: `3` |
| `numeric_int_mod_props` | `props.A % props.B` | agrees: `1` | agrees: `1` | agrees: `1` |
| `numeric_float_div_props` | `props.A / props.B` | agrees: `3.75` | agrees: `3.75` | agrees: `3.75` |
| `numeric_mixed_literal_add` | `3 + 4.5` | agrees: `7.5` | agrees: `7.5` | agrees: `7.5` |
| `numeric_mixed_typed_add_props` | `props.A + props.F` | unsupported | agrees: `7.5` | agrees: `7.5` |
| `numeric_float_format_large` | `100000000.0` | agrees: `1e+08` | agrees: `1e+08` | agrees: `1e+08` |
| `numeric_float_format_small` | `0.0001` | agrees: `0.0001` | agrees: `0.0001` | agrees: `0.0001` |
| `numeric_float_negative` | `-3.5` | agrees: `-3.5` | agrees: `-3.5` | agrees: `-3.5` |
| `numeric_float_repeating` | `1.0 / 3.0` | agrees: `0.3333333333333333` | agrees: `0.3333333333333333` | agrees: `0.3333333333333333` |
| `numeric_precision_large_int` | `props.A + 0` | agrees: `9007199254740993` | agrees: `9007199254740993` | agrees: `9007199254740993` |
| `numeric_precision_sub` | `props.A - props.B` | agrees: `9007199254740992` | agrees: `9007199254740992` | agrees: `9007199254740992` |
| `numeric_precision_mul` | `props.A * props.B` | agrees: `27021597764222979` | agrees: `27021597764222979` | agrees: `27021597764222979` |
| `numeric_precision_div` | `props.A / props.B` | agrees: `3002399751580331` | agrees: `3002399751580331` | agrees: `3002399751580331` |
| `numeric_precision_mod` | `props.A % props.B` | agrees: `0` | agrees: `0` | agrees: `0` |
| `numeric_precision_order` | `props.A > props.B` | agrees: `true` | agrees: `true` | agrees: `true` |
| `numeric_precision_negative` | `-props.A` | agrees: `-9007199254740993` | agrees: `-9007199254740993` | agrees: `-9007199254740993` |
| `numeric_precision_overflow` | `props.A + props.B` | agrees: `-9223372036854775808` | agrees: `-9223372036854775808` | agrees: `-9223372036854775808` |
| `numeric_precision_min_div` | `props.A / props.B` | agrees: `-9223372036854775808` | agrees: `-9223372036854775808` | agrees: `-9223372036854775808` |
| `equality_large_integers` | `props.A == props.B` | agrees: `false` | agrees: `false` | agrees: `false` |
| `equality_number_nonnumeric_string` | `props.A == props.S` | unsupported | agrees: `false` | agrees: `false` |
| `equality_number_exact_string` | `props.A == props.S` | unsupported | agrees: `true` | agrees: `true` |
| `equality_fractional_float_string` | `props.F == props.S` | unsupported | agrees: `true` | agrees: `true` |
| `equality_bounded_hexadecimal_string` | `props.A == props.S` | unsupported | agrees: `false` | agrees: `false` |
| `numeric_unary_neg_props` | `-props.A` | agrees: `-5` | agrees: `-5` | agrees: `-5` |
| `numeric_negative_literal_div` | `-7 / 2` | agrees: `-3` | agrees: `-3` | agrees: `-3` |
| `equality_reversed_exact_string` | `props.S == props.A` | unsupported | agrees: `true` | agrees: `true` |
| `equality_fractional_integer_string` | `props.A == props.S` | unsupported | agrees: `false` | agrees: `false` |
| `numeric_zero_divisor` | `props.A / props.B` | agrees: `0` | agrees: `0` | agrees: `0` |
| `float_prop_whole_division` | `props.F / 2` | agrees: `3.5` | agrees: `3.5` | agrees: `3.5` |
| `float_list_whole` | `props.Items.map(_item / 2).Join(",")` | unsupported | agrees: `3.5,1.25` | agrees: `3.5,1.25` |

Notes:

- `numeric_literal_legacy_octal`: a leading zero denotes a Go octal integer
- `numeric_literal_octal`: the explicit Go octal prefix is accepted
- `numeric_literal_hex`: hexadecimal integer literals use Go rules
- `numeric_literal_binary`: binary integer literals use Go rules
- `numeric_literal_underscore`: integer digit separators are accepted
- `numeric_literal_octal_underscore`: a separator after the leading octal zero preserves the base
- `numeric_literal_hex_underscore`: an uppercase base prefix may be followed by a separator
- `numeric_literal_binary_underscore`: binary prefixes and separators use Go rules
- `numeric_literal_negative_octal`: negative integer literals preserve the Go base and separators
- `numeric_int_add_literal`: two int literals add the same everywhere
- `numeric_int_add_props`: int props fields add the same everywhere
- `numeric_int_sub_props`: int subtraction, including a negative result
- `numeric_int_mul_props`: int multiplication
- `numeric_int_div_literal`: literal int division truncates like Go
- `numeric_int_div_props`: int / int truncates like Go, not float division (see route/exprlower.go's QUO fix)
- `numeric_int_mod_props`: int modulo
- `numeric_float_div_props`: float / float keeps the fractional result
- `numeric_mixed_literal_add`: untyped int + untyped float constants promote to float, same everywhere
- `numeric_mixed_typed_add_props`: a declared int field + a declared float64 field is invalid Go (mismatched types); route/VM both coerce dynamically to float and agree
  - transpile unsupported: real Go rejects "invalid operation: props.A + props.F (mismatched types int and float64)"; route/VM erase the Go static type at props-transport time and add as float64 either way
- `numeric_float_format_large`: large float literal formats in scientific notation the same way in Go's fmt and strconv.FormatFloat('g', -1, 64)
- `numeric_float_format_small`: small float literal keeps decimal notation
- `numeric_float_negative`: negative float literal
- `numeric_float_repeating`: a repeating-decimal float division formats identically (shortest round-trip representation, both strconv and fmt)
- `numeric_precision_large_int`: all backends preserve signed int64 precision through props and integer arithmetic
- `numeric_precision_sub`: Signed 64-bit integer operations agree with native Go without floating-point conversion.
- `numeric_precision_mul`: Signed 64-bit integer operations agree with native Go without floating-point conversion.
- `numeric_precision_div`: Signed 64-bit integer operations agree with native Go without floating-point conversion.
- `numeric_precision_mod`: Signed 64-bit integer operations agree with native Go without floating-point conversion.
- `numeric_precision_order`: Signed 64-bit integer operations agree with native Go without floating-point conversion.
- `numeric_precision_negative`: Signed 64-bit integer operations agree with native Go without floating-point conversion.
- `numeric_precision_overflow`: Signed 64-bit integer operations agree with native Go without floating-point conversion.
- `numeric_precision_min_div`: Signed 64-bit integer operations agree with native Go without floating-point conversion.
- `equality_large_integers`: all backends compare integer identifiers without float64 rounding
- `equality_number_nonnumeric_string`: failed numeric string conversion cannot match a numeric identifier
  - transpile unsupported: Go rejects equality between int and string
- `equality_number_exact_string`: route accepts a fully parsed numeric string without losing integer precision
  - transpile unsupported: Go rejects equality between int64 and string
- `equality_fractional_float_string`: route converts a complete fractional numeric string at the float's precision
  - transpile unsupported: Go rejects equality between float64 and string
- `equality_bounded_hexadecimal_string`: route rejects hexadecimal exponents outside the request-data parsing limit
  - transpile unsupported: Go rejects equality between int and string
- `numeric_unary_neg_props`: unary minus on a direct int prop read (not a nested sub-expression) agrees everywhere
- `numeric_negative_literal_div`: Integer negation keeps its integer kind, so chained integer division truncates toward zero on every backend.
- `equality_reversed_exact_string`: numeric string equality is symmetric
  - transpile unsupported: generated Go requires compatible operand types
- `equality_fractional_integer_string`: integer/string equality does not round a fractional string into an integer
  - transpile unsupported: generated Go requires compatible operand types
- `numeric_zero_divisor`: a runtime zero divisor returns zero in every evaluator
- `float_prop_whole_division`: a whole float64 prop divides as a float
- `float_list_whole`: whole numbers in a float64 list stay floats
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.

## signals

| Case | Expression | transpile | route | client-vm |
|---|---|---|---|---|
| `signal_update_scalar_rejected` | `count.Update(props.Next)` | unsupported | unsupported | unsupported |

Notes:

- `signal_update_scalar_rejected`: The island parser cannot emit a transform function for Update. Lowering rejects Update explicitly; existing OpSignalUpdate bytecode reports unsupported_signal_update without evaluating its operand or changing the signal. Native Signal.Update still calls fn(cur).
  - transpile unsupported: Go requires a func(int) int transform and Update has no result value.
  - route unsupported: gosx.Compile validation lowers the island and rejects Update before route can render the compiled IR; use Set with a computed value.
  - client-vm unsupported: Signal.Update transforms cannot be emitted by the island parser; use Set with a computed value.

## string

| Case | Expression | transpile | route | client-vm |
|---|---|---|---|---|
| `string_concat_literal` | `"foo" + "bar"` | agrees: `foobar` | agrees: `foobar` | agrees: `foobar` |
| `string_concat_props_and_literal` | `props.S + "!"` | agrees: `hello!` | agrees: `hello!` | agrees: `hello!` |
| `string_eq_literal_true` | `"a" == "a"` | agrees: `true` | agrees: `true` | agrees: `true` |
| `string_eq_props_false` | `props.S == "z"` | agrees: `false` | agrees: `false` | agrees: `false` |
| `string_lt_lexicographic` | `"apple" < "banana"` | agrees: `true` | agrees: `true` | agrees: `true` |
| `string_neq_literal` | `"a" != "b"` | agrees: `true` | agrees: `true` | agrees: `true` |
| `string_empty_concat` | `"" + "x"` | agrees: `x` | agrees: `x` | agrees: `x` |
| `string_len_builtin` | `len(props.S)` | agrees: `5` | agrees: `5` | agrees: `5` |
| `string_concat_three_literals` | `"a" + "b" + "c"` | agrees: `abc` | agrees: `abc` | agrees: `abc` |
| `string_to_upper` | `props.S.ToUpper()` | unsupported | agrees: `GOSX` | agrees: `GOSX` |
| `string_to_lower` | `props.S.ToLower()` | unsupported | agrees: `gosx` | agrees: `gosx` |
| `string_trim` | `props.S.Trim()` | unsupported | agrees: `GoSX` | agrees: `GoSX` |
| `string_replace` | `props.S.Replace("an", "X")` | unsupported | agrees: `bXXa` | agrees: `bXXa` |
| `string_substring` | `props.S.Substring(1, 4)` | unsupported | agrees: `sla` | agrees: `sla` |
| `string_starts_with` | `props.S.StartsWith("Go")` | unsupported | agrees: `true` | agrees: `true` |
| `string_ends_with` | `props.S.EndsWith("SX")` | unsupported | agrees: `true` | agrees: `true` |
| `string_contains` | `props.S.Contains("oS")` | unsupported | agrees: `true` | agrees: `true` |
| `string_split` | `props.S.Split(",")[1]` | unsupported | agrees: `b` | agrees: `b` |
| `string_split_join` | `props.S.Split(",").Join(":")` | unsupported | agrees: `a:b:c` | agrees: `a:b:c` |
| `slice_empty_string` | `props.S.Slice(0, 80)` | unsupported | agrees: `(empty)` | agrees: `(empty)` |

Notes:

- `string_concat_literal`: plain string concatenation
- `string_concat_props_and_literal`: string prop concatenated with a literal
- `string_eq_literal_true`: string equality, literal true case
- `string_eq_props_false`: string equality, props false case
- `string_lt_lexicographic`: string < is lexicographic byte comparison
- `string_neq_literal`: string inequality
- `string_empty_concat`: concatenating with an empty string literal is a no-op
- `string_len_builtin`: len(string): all three backends treat len as a builtin — the island DSL's own parser lowers it to OpLen, transpile compiles to Go's real len(), and route/exprlower.go's CallExpr case now special-cases the "len" identifier the same way, instead of resolving it through the caller-supplied Funcs map
- `string_concat_three_literals`: chained + associates left to right the same way everywhere
- `string_to_upper`: island uppercase method
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `string_to_lower`: island lowercase method
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `string_trim`: trim removes leading and trailing whitespace
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `string_replace`: replace changes every occurrence
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `string_substring`: substring uses start-inclusive, end-exclusive bounds
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `string_starts_with`: prefix match
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `string_ends_with`: suffix match
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `string_contains`: substring membership
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `string_split`: split yields indexable fields
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `string_split_join`: split and join compose with different literal separators
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `slice_empty_string`: slicing empty text stays empty
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.

## comparison

| Case | Expression | transpile | route | client-vm |
|---|---|---|---|---|
| `comparison_int_eq_true` | `props.A == props.B` | agrees: `true` | agrees: `true` | agrees: `true` |
| `comparison_int_neq_true` | `props.A != props.B` | agrees: `true` | agrees: `true` | agrees: `true` |
| `comparison_int_lt_true` | `props.A < props.B` | agrees: `true` | agrees: `true` | agrees: `true` |
| `comparison_int_gt_false` | `props.A > props.B` | agrees: `false` | agrees: `false` | agrees: `false` |
| `comparison_int_gte_equal` | `props.A >= props.B` | agrees: `true` | agrees: `true` | agrees: `true` |
| `comparison_int_lte_equal` | `props.A <= props.B` | agrees: `true` | agrees: `true` | agrees: `true` |
| `comparison_float_eq_literal` | `7.0 == 7.0` | agrees: `true` | agrees: `true` | agrees: `true` |
| `comparison_bool_eq_props` | `props.Flag == true` | agrees: `true` | agrees: `true` | agrees: `true` |
| `comparison_string_case_sensitive` | `"Apple" == "apple"` | agrees: `false` | agrees: `false` | agrees: `false` |
| `comparison_float_neq_literal` | `7.0 != 8.0` | agrees: `true` | agrees: `true` | agrees: `true` |

Notes:

- `comparison_int_eq_true`: int equality
- `comparison_int_neq_true`: int inequality
- `comparison_int_lt_true`: int less-than
- `comparison_int_gt_false`: int greater-than, false case
- `comparison_int_gte_equal`: >= at the equal boundary
- `comparison_int_lte_equal`: <= at the equal boundary
- `comparison_float_eq_literal`: float equality
- `comparison_bool_eq_props`: bool equality
- `comparison_string_case_sensitive`: string equality is case-sensitive (byte comparison, not locale-aware) everywhere
- `comparison_float_neq_literal`: float inequality

## ternary

| Case | Expression | transpile | route | client-vm |
|---|---|---|---|---|
| `ternary_plain_value` | `props.Flag ? "yes" : "no"` | agrees: `yes` | agrees: `yes` | agrees: `yes` |
| `ternary_jsx_both_branches` | `props.Flag ? <span>yes</span> : <b>no</b>` | agrees: `<span>yes</span>` | agrees: `<span>yes</span>` | agrees: `<span>yes</span>` |
| `and_jsx_conditional_true` | `props.Flag && <span>yes</span>` | agrees: `<span>yes</span>` | agrees: `<span>yes</span>` | agrees: `<span>yes</span>` |
| `and_jsx_conditional_false` | `props.Flag && <span>yes</span>` | agrees: `(empty)` | agrees: `(empty)` | agrees: `(empty)` |
| `conditional_in_closure_body` | `props.Items.map(func(i){ return i > 10 ? "a" : "b" }).Join(",")` | unsupported | agrees: `b,a,a` | agrees: `b,a,a` |
| `conditional_as_argument` | `props.S.Replace(props.N > 1 ? "a" : "d", "o")` | unsupported | agrees: `odo` | agrees: `odo` |
| `conditional_as_index` | `props.Items[props.N > 1 ? 0 : 1]` | agrees: `10` | agrees: `10` | agrees: `10` |
| `conditional_chained` | `"x " + (props.N > 9 ? "1" : props.N > 3 ? "2" : "3")` | agrees: `x 2` | agrees: `x 2` | agrees: `x 2` |
| `ternary_grouped` | `"row" + (props.N > 0 ? " on" : "")` | agrees: `row on` | agrees: `row on` | agrees: `row on` |

Notes:

- `ternary_plain_value`: GSX-only ternary (Go has none) on a plain (non-JSX) value; route/exprternary.go now recognizes the syntax go/parser rejects, so all three backends agree
- `ternary_jsx_both_branches`: ternary with a JSX element on both branches lowers to two <If> subtrees (ir/lower.go's lowerConditionalExprContainer); all three backends agree
- `and_jsx_conditional_true`: GSX's `cond && <jsx>` sugar (not real Go's &&) mounts the element when true; all three backends agree
- `and_jsx_conditional_false`: same sugar, false case renders nothing
- `conditional_in_closure_body`: a conditional returned by a closure
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `conditional_as_argument`: a conditional as one of several arguments
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `conditional_as_index`: a conditional inside index brackets
- `conditional_chained`: a conditional as the else branch of another
- `ternary_grouped`: a parenthesized conditional inside a larger expression

## indexing

| Case | Expression | transpile | route | client-vm |
|---|---|---|---|---|
| `index_string_utf8_byte` | `props.S[0]` | agrees: `195` | agrees: `195` | agrees: `195` |
| `index_string_negative` | `props.S[props.I]` | agrees: `0` | agrees: `0` | agrees: `0` |
| `index_string_past_end` | `props.S[props.I]` | agrees: `0` | agrees: `0` | agrees: `0` |
| `index_bool_slice_negative` | `props.Items[props.I]` | agrees: `false` | agrees: `false` | agrees: `false` |
| `index_bool_slice_past_end` | `props.Items[props.I]` | agrees: `false` | agrees: `false` | agrees: `false` |
| `index_string_slice_negative` | `props.Items[props.I]` | agrees: `(empty)` | agrees: `(empty)` | agrees: `(empty)` |
| `index_string_slice_past_end` | `props.Items[props.I]` | agrees: `(empty)` | agrees: `(empty)` | agrees: `(empty)` |
| `index_bool_slice_nil` | `props.Items[0]` | agrees: `false` | agrees: `false` | agrees: `false` |
| `index_string_slice_empty` | `props.Items[0]` | agrees: `(empty)` | agrees: `(empty)` | agrees: `(empty)` |
| `index_slice_inbounds` | `props.Items[1]` | agrees: `20` | agrees: `20` | agrees: `20` |
| `index_map_present` | `props.M["k"]` | agrees: `42` | agrees: `42` | agrees: `42` |
| `index_slice_out_of_range` | `props.Items[9]` | agrees: `0` | agrees: `0` | agrees: `0` |
| `index_map_missing_key` | `props.M["missing"]` | agrees: `0` | agrees: `0` | agrees: `0` |
| `index_bool_map_missing_key` | `props.M["missing"]` | agrees: `false` | agrees: `false` | agrees: `false` |
| `index_bool_map_nil` | `props.M["missing"]` | agrees: `false` | agrees: `false` | agrees: `false` |
| `index_bool_map_present` | `props.M["k"]` | agrees: `true` | agrees: `true` | agrees: `true` |
| `index_string_map_missing_key` | `props.M["missing"]` | agrees: `(empty)` | agrees: `(empty)` | agrees: `(empty)` |
| `index_string_map_nil` | `props.M[props.Key]` | agrees: `(empty)` | agrees: `(empty)` | agrees: `(empty)` |
| `index_bool_map_dynamic_present_false` | `props.M[props.Key]` | agrees: `false` | agrees: `false` | agrees: `false` |
| `index_nested_struct_field` | `props.Nested.X` | agrees: `5` | agrees: `5` | agrees: `5` |
| `index_slice_negative` | `props.Items[props.I]` | agrees: `0` | agrees: `0` | agrees: `0` |
| `index_slice_wide` | `props.Items[props.I]` | agrees: `0` | agrees: `0` | agrees: `0` |

Notes:

- `index_string_utf8_byte`: string indexing returns the first UTF-8 byte as a number, not a one-byte string or a rune
- `index_string_negative`: a negative string index returns byte zero without panicking
- `index_string_past_end`: a string index at its length returns byte zero without panicking
- `index_bool_slice_negative`: a negative bool slice index returns false
- `index_bool_slice_past_end`: an oversized bool slice index returns false
- `index_string_slice_negative`: a negative string slice index returns the empty string
- `index_string_slice_past_end`: an oversized string slice index returns the empty string
- `index_bool_slice_nil`: a nil bool slice retains its element zero type without a sample element
- `index_string_slice_empty`: an empty string slice retains its element zero type without a sample element
- `index_slice_inbounds`: slice indexing in bounds
- `index_map_present`: map indexing, present key
- `index_slice_out_of_range`: out-of-range slice indexing yields the element zero through the shared kernel on every supported backend
- `index_map_missing_key`: missing integer map key returns the element type's zero value across the compiled Go, route, and VM backends. File routes preserve other element zero types; dynamically nil values render as empty text and compare equal to nil
- `index_bool_map_missing_key`: a missing boolean map key has the Go zero value false
- `index_bool_map_nil`: a nil boolean map also returns false for a missing key
- `index_bool_map_present`: a present boolean map key retains its value
- `index_string_map_missing_key`: a missing string map key has the empty string zero value
- `index_string_map_nil`: a nil string map returns the empty string
- `index_bool_map_dynamic_present_false`: a dynamic key preserves a present false map value
- `index_nested_struct_field`: field access on a nested named-struct props field
- `index_slice_negative`: a negative slice index returns the element zero
- `index_slice_wide`: an index wider than the browser int width cannot wrap into a valid element

## bool-coercion

| Case | Expression | transpile | route | client-vm |
|---|---|---|---|---|
| `bool_and_nonbool_int_truthy` | `props.A && props.B` | unsupported | agrees: `true` | agrees: `true` |
| `bool_and_nonbool_int_falsy` | `props.A && props.B` | unsupported | agrees: `false` | agrees: `false` |
| `bool_not_nonbool_string_empty` | `!props.S` | unsupported | agrees: `true` | agrees: `true` |
| `bool_not_nonbool_string_nonempty` | `!props.S` | unsupported | agrees: `false` | agrees: `false` |
| `bool_or_nonbool_string_fallback` | `props.S \|\| "fallback"` | unsupported | agrees: `true` | agrees: `true` |
| `bool_not_nonbool_string_word_false` | `!props.S` | unsupported | agrees: `true` | agrees: `true` |
| `bool_and_nonbool_string_zero_literal` | `props.S && props.T` | unsupported | agrees: `false` | agrees: `false` |
| `bool_literal_true` | `true` | agrees: `true` | agrees: `true` | agrees: `true` |
| `bool_not_literal_false` | `!false` | agrees: `true` | agrees: `true` | agrees: `true` |

Notes:

- `bool_and_nonbool_int_truthy`: && on two nonzero int props: Go's && requires bool operands, but the GSX grammar does not. route coerces via truthy(); VM's Value.truth() used to answer false for every non-bool kind (only BoolVal(true) ever set the tag bit) — fixed in client/vm/value.go, locked by TestValueTruthNonBoolKinds
  - transpile unsupported: real Go rejects "invalid operation: operator && not defined on props.A (variable of type int)"
- `bool_and_nonbool_int_falsy`: && with one zero int operand
  - transpile unsupported: same as bool_and_nonbool_int_truthy: real Go rejects && on int operands
- `bool_not_nonbool_string_empty`: ! on an empty string prop
  - transpile unsupported: real Go rejects "invalid operation: operator ! not defined on props.S (variable of type string)"
- `bool_not_nonbool_string_nonempty`: ! on a non-empty string prop
  - transpile unsupported: same as bool_not_nonbool_string_empty: real Go rejects ! on a string operand
- `bool_or_nonbool_string_fallback`: || on a non-empty string prop short-circuits to that prop, JS-template style
  - transpile unsupported: real Go rejects "invalid operation: operator || not defined on props.S (variable of type string)"
- `bool_not_nonbool_string_word_false`: ! on a string prop holding the word "false": route's truthy() (route/fileeval.go) and the VM's valueTruthy (client/vm/vm.go) both fold "0" and "false" to false, not just "". Value.truth()'s kindString case (client/vm/value.go) used to check only string length, so a non-empty "false" prop stayed truthy through &&/||/! — fixed alongside bool_and_nonbool_string_zero_literal.
  - transpile unsupported: same as bool_not_nonbool_string_empty: real Go rejects ! on a string operand
- `bool_and_nonbool_string_zero_literal`: && where the left string prop holds "0" (falsy, same rule as bool_not_nonbool_string_word_false) and the right holds a truthy string: the whole expression must be false, not short-circuit true on left operand length alone.
  - transpile unsupported: same as bool_and_nonbool_int_truthy: real Go rejects && on string operands
- `bool_literal_true`: bare bool literal
- `bool_not_literal_false`: ! on a literal bool is ordinary Go, agrees everywhere

## nil

| Case | Expression | transpile | route | client-vm |
|---|---|---|---|---|
| `nil_eq_empty_string` | `props.S == nil` | unsupported | agrees: `true` | agrees: `true` |
| `nil_eq_nonempty_string` | `props.S == nil` | unsupported | agrees: `false` | agrees: `false` |
| `nil_neq_string` | `props.S != nil` | unsupported | agrees: `true` | agrees: `true` |

Notes:

- `nil_eq_empty_string`: route treats nil as == "" for a string comparison (route/fileeval.go's equalValues doc comment); the VM's island DSL parser accepts a bare "nil" identifier and evaluates it the same way in practice
  - transpile unsupported: real Go rejects "invalid operation: props.S == nil (mismatched types string and untyped nil)"
- `nil_eq_nonempty_string`: same rule, false case
  - transpile unsupported: same as nil_eq_empty_string: real Go rejects comparing a string to untyped nil
- `nil_neq_string`: != nil is the complement of == nil
  - transpile unsupported: same as nil_eq_empty_string: real Go rejects comparing a string to untyped nil

## html-escape

| Case | Expression | transpile | route | client-vm |
|---|---|---|---|---|
| `escape_angle_brackets` | `props.S` | agrees: `&lt;script&gt;` | agrees: `&lt;script&gt;` | agrees: `&lt;script&gt;` |
| `escape_ampersand` | `props.S` | agrees: `Q&amp;A` | agrees: `Q&amp;A` | agrees: `Q&amp;A` |
| `escape_double_quote` | `props.S` | agrees: `say &#34;hi&#34;` | agrees: `say &#34;hi&#34;` | agrees: `say &#34;hi&#34;` |
| `escape_apostrophe` | `props.S` | agrees: `it&#39;s` | agrees: `it&#39;s` | agrees: `it&#39;s` |
| `escape_concat_result` | `"<" + "b" + ">"` | agrees: `&lt;b&gt;` | agrees: `&lt;b&gt;` | agrees: `&lt;b&gt;` |

Notes:

- `escape_angle_brackets`: < and > escape identically everywhere (gosx.RenderHTML, route's renderFileEvaluatedExpr, and island.RenderResolvedHTML all call html.EscapeString on scalar expression text)
- `escape_ampersand`: & escapes to &amp;
- `escape_double_quote`: double quote escapes to &#34;
- `escape_apostrophe`: apostrophe escapes to &#39;
- `escape_concat_result`: an expression's computed (not just a bare prop's) result still escapes

## collections

| Case | Expression | transpile | route | client-vm |
|---|---|---|---|---|
| `collection_join` | `props.Items.Join(":")` | unsupported | agrees: `a:b:c` | agrees: `a:b:c` |
| `collection_slice` | `props.Items.Slice(1, 3)[0]` | unsupported | agrees: `20` | agrees: `20` |
| `collection_contains` | `props.Items.Contains(20)` | unsupported | agrees: `true` | agrees: `true` |
| `collection_map` | `props.Items.map(_item * 2)[1]` | unsupported | agrees: `40` | agrees: `40` |
| `collection_filter` | `props.Items.filter(_item > 15)[0]` | unsupported | agrees: `20` | agrees: `20` |
| `collection_find` | `props.Items.find(_item > 15)` | unsupported | agrees: `20` | agrees: `20` |
| `collection_find_missing` | `props.Items.find(_item > 30)` | unsupported | agrees: `(empty)` | agrees: `(empty)` |
| `find_missing_equals_nil` | `props.Items.find(_item > 30) == nil` | unsupported | agrees: `true` | agrees: `true` |
| `find_missing_not_nil` | `props.Items.find(_item > 30) != nil` | unsupported | agrees: `false` | agrees: `false` |
| `slice_text_bound` | `props.Items.Slice(0, props.N).Join(",")` | unsupported | agrees: `a,b` | agrees: `a,b` |
| `list_empty_bare` | `props.Items` | diverges: `[]` | agrees: `(empty)` | agrees: `(empty)` |
| `closure_nested_outer_param` | `props.Rows.map(func(r){ return r.Cells.filter(func(c){ return c > r.Min }).len() }).Join(",")` | unsupported | unsupported | unsupported |
| `collection_find_missing_field` | `props.Items.find(_item.ID > 30).Name` | unsupported | agrees: `(empty)` | agrees: `(empty)` |
| `collection_list_bare` | `props.Items` | diverges: `[a b]` | agrees: `[a, b]` | agrees: `[a, b]` |
| `collection_append` | `append(props.Items, 40, 50)[4]` | agrees: `50` | agrees: `50` | agrees: `50` |
| `collection_append_empty` | `len(append(props.Items, 7))` | agrees: `1` | agrees: `1` | agrees: `1` |
| `collection_composite_slice` | `len([]int{2, 4, 6})` | agrees: `3` | agrees: `3` | agrees: `3` |

Notes:

- `collection_join`: join inserts a separator between string elements
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `collection_slice`: slice retains the requested interval
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `collection_contains`: slice membership compares element values
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `collection_map`: map binds _item and evaluates its transform for each element
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `collection_filter`: filter binds _item and retains matching elements
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `collection_find`: find returns the first matching element
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `collection_find_missing`: find returns nil when no element matches
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `find_missing_equals_nil`: a missed find equals nil
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `find_missing_not_nil`: a missed find is not a value
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `slice_text_bound`: a bound given as text
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `list_empty_bare`: an empty list prints nothing
  - transpile diverges: gosx.Expr formats a Go slice with fmt.Sprint.
- `closure_nested_outer_param`: an inner closure reads the outer parameter
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
  - route unsupported: The harness compiles the case as an island. Pages run it: route/expr_review_test.go.
  - client-vm unsupported: Lowering rejects it: an island would read the inner element.
- `collection_find_missing_field`: a field of a missed find is missing data and renders nothing
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `collection_list_bare`: a list printed on its own reads the same on pages and islands
  - transpile diverges: gosx.Expr formats a Go slice with fmt.Sprint.
- `collection_append`: Go append lowers to OpAppend and preserves appended elements
- `collection_append_empty`: append grows an empty slice
- `collection_composite_slice`: typed slice literal materializes all elements

## conversion

| Case | Expression | transpile | route | client-vm |
|---|---|---|---|---|
| `conversion_to_string` | `props.N.ToString()` | unsupported | agrees: `42` | agrees: `42` |
| `conversion_string_to_int` | `props.S.ToInt()` | unsupported | agrees: `-12` | agrees: `-12` |
| `conversion_float_to_int` | `props.N.ToInt()` | unsupported | agrees: `-3` | agrees: `-3` |
| `conversion_to_float` | `props.S.ToFloat()` | unsupported | agrees: `3.25` | agrees: `3.25` |

Notes:

- `conversion_to_string`: integer-to-decimal-string conversion
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `conversion_string_to_int`: parse a signed decimal integer
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `conversion_float_to_int`: float-to-int truncates toward zero
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
- `conversion_to_float`: parse a decimal floating-point value
  - transpile unsupported: The island DSL method or closure is not valid Go on this prop type.
