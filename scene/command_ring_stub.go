//go:build !(js && wasm)

package scene

// DispatchCommandRing sends pending records in ring directly to the Scene3D
// browser runtime on js/wasm targets, falling back to fallbackCommands when
// binary ring dispatch is unavailable. Outside js/wasm it returns
// errSurfaceBrowser.
func DispatchCommandRing(target string, ring *CommandRing, fallbackCommands []Command) error {
	_ = target
	_ = ring
	_ = fallbackCommands
	return errSurfaceBrowser
}
