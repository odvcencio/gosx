//go:build !(linux && (amd64 || arm64)) && !(windows && (amd64 || arm64)) && !(darwin && (amd64 || arm64))

package window

func openNative(Options) (Window, error) {
	return nil, ErrUnsupported
}

func platformGetClipboard() string {
	return getInProcessClipboard()
}

func platformSetClipboard(string) {}
