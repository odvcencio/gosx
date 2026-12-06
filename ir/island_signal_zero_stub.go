//go:build tinygo || js

package ir

import "m31labs.dev/gosx/island/program"

// Package type resolution is unavailable on this target, so a struct signal
// keeps the initializer exactly as authored.
func (l *islandLowerer) completeSignalZero(_ program.ExprID, _ SignalInfo) error { return nil }
