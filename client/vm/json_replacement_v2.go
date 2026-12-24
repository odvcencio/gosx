//go:build goexperiment.jsonv2

package vm

// jsonReplacement is what encoding/json writes for a byte that is not UTF-8.
// Go 1.27 turned the jsonv2 experiment on, which writes the replacement
// character itself. Both forms decode to the same string.
const jsonReplacement = "\ufffd"
