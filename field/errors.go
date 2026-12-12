package field

import (
	"fmt"
	"math"
)

func fieldError(op, format string, args ...any) error {
	return fmt.Errorf(op+": "+format, args...)
}

// maxFieldElements bounds a field's element count to what an allocation can
// plausibly hold (2^31-1 float32 values is already 8 GiB).
const maxFieldElements = math.MaxInt32

// checkedElementCount returns resolution*components computed with overflow
// checks, or false when the product overflows or exceeds maxFieldElements.
// A hostile wire header can name axes whose product wraps int, so every
// shape computation must go through here before allocating.
func checkedElementCount(resolution [3]int, components int) (int64, bool) {
	n := int64(components)
	for _, axis := range resolution {
		if axis < 0 {
			return 0, false
		}
		if n != 0 && int64(axis) > math.MaxInt64/n {
			return 0, false
		}
		n *= int64(axis)
	}
	if n > maxFieldElements {
		return 0, false
	}
	return n, true
}

func validateNewArgs(op string, resolution [3]int, components int) error {
	if components < 1 || components > 4 {
		return fieldError(op, "components must be 1..4, got %d", components)
	}
	if resolution[0] < 1 || resolution[1] < 1 || resolution[2] < 1 {
		return fieldError(op, "resolution must be >= 1 on every axis, got %v", resolution)
	}
	if _, ok := checkedElementCount(resolution, components); !ok {
		return fieldError(op, "resolution %v with %d components overflows the element count", resolution, components)
	}
	return nil
}

func validateField(op string, f *Field) error {
	if f == nil {
		return fieldError(op, "field is nil")
	}
	if err := validateNewArgs(op, f.Resolution, f.Components); err != nil {
		return err
	}
	want, _ := checkedElementCount(f.Resolution, f.Components)
	if int64(len(f.Data)) < want {
		return fieldError(op, "data length %d is smaller than required shape length %d", len(f.Data), want)
	}
	return nil
}

func validateFieldComponents(op string, f *Field, components int) error {
	if err := validateField(op, f); err != nil {
		return err
	}
	if f.Components != components {
		return fieldError(op, "field must have Components == %d, got %d", components, f.Components)
	}
	return nil
}

func validateSameShape(op string, a, b *Field) error {
	if err := validateField(op, a); err != nil {
		return err
	}
	if err := validateField(op, b); err != nil {
		return err
	}
	if a.Resolution != b.Resolution || a.Components != b.Components {
		return fieldError(op, "shape mismatch: %v/%d != %v/%d", a.Resolution, a.Components, b.Resolution, b.Components)
	}
	return nil
}
