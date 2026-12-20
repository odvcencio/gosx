//go:build !darwin

package metal

func platformSupportsMetal() bool { return false }
