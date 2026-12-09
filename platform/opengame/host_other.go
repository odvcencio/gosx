//go:build !(js && wasm)

package opengame

// platformHost has no browser here: every call is a no-op.
func platformHost() Host { return nil }
