package main

import "testing"

func TestPartialPanSamplesOnlyExistingFrames(t *testing.T) {
	for duration := stressDuration; duration <= stressDuration+3; duration++ {
		frames := frameRequests(duration)
		if len(frames) != duration*fps {
			t.Fatalf("%ds: %d frames", duration, len(frames))
		}
		for sec := stressDuration + 1; sec < duration; sec++ {
			if !frames[sec*fps].Still {
				t.Errorf("%ds: missing still at %ds", duration, sec)
			}
		}
	}
}
