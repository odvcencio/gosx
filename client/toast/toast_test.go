package toast_test

import (
	"context"
	"testing"

	"m31labs.dev/gosx/client/toast"
)

func TestToastStubAndToneNormalization(t *testing.T) {
	if got := toast.NormalizeTone("WARNING"); got != toast.ToneWarning {
		t.Fatalf("got %q", got)
	}
	if got := toast.NormalizeTone("unknown"); got != toast.ToneInfo {
		t.Fatalf("got %q", got)
	}
	ctrl := toast.Mount(context.Background(), toast.Config{EventName: "sbd:toast"})
	ctrl.Show(toast.Item{Message: "Saved", Tone: toast.ToneSuccess})
	toast.Emit("sbd:toast", toast.Item{Message: "Hello"})
	ctrl.DismissAll()
	ctrl.Dispose()
}
