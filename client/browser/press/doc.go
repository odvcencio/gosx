// Package press acts on a press of an on-screen control even when the app
// redraws the control while the pointer is down.
//
// A browser sends click only when a press ends on the element it began on. If
// the app replaces the markup of a control panel between pointer down and
// pointer up, the element that was pressed is gone, no click arrives, and the
// player's press does nothing. This package names a control by a stable key
// (the value of an attribute such as data-control) instead of by element
// identity:
//
//   - On pointer down it records the key of the control under the pointer.
//   - On pointer up, if that element was replaced, it finds the element that
//     now carries the same key and acts on it when the pointer is still, or is
//     on the replacement.
//   - If the element survived, it does nothing on pointer up and acts on the
//     browser's click, so one press is one action.
//   - If the element was replaced and the release acted, it drops the click
//     that a browser may still send for that press.
//   - Pointer cancel drops the press. Each pointer is tracked on its own.
//
// The decision logic is Tracker. It is plain Go over the small Control
// interface and runs in an ordinary go test with fake controls. Bind is the
// thin DOM binding for js/wasm builds; on other platforms it returns an inert
// Binding.
package press
