//go:build !goexperiment.jsonv2

package vm

// jsonReplacement is what encoding/json writes for a byte that is not UTF-8.
// Before Go 1.27 it is an escape, and TinyGo builds still use such a version.
const jsonReplacement = `\ufffd`
