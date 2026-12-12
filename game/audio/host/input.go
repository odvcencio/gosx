package audiohost

import (
	"errors"
	"fmt"
)

// InputDevice is one enumerated audio input. Label and GroupID are empty
// when the browser has not granted permission to reveal them; such devices
// are still listed, with their DeviceID, until permission is granted.
type InputDevice struct {
	DeviceID string
	Label    string
	GroupID  string
}

// InputSettings reports the settings a browser track actually delivered.
// A zero field, or a nil boolean pointer, means the browser did not report
// that setting; the host never invents a value for it.
type InputSettings struct {
	DeviceID         string
	GroupID          string
	ChannelCount     int
	SampleRate       int
	EchoCancellation *bool
	NoiseSuppression *bool
	AutoGainControl  *bool
}

// InputState is the lifecycle state of one opened input, or of an opening
// attempt reported through InputOptions.OnState.
type InputState string

// Input lifecycle states.
const (
	InputStateRequesting  InputState = "requesting"
	InputStateArmed       InputState = "armed"
	InputStateEnded       InputState = "ended"
	InputStateClosed      InputState = "closed"
	InputStateDenied      InputState = "denied"
	InputStateBusy        InputState = "busy"
	InputStateMissing     InputState = "missing"
	InputStateUnsupported InputState = "unsupported"
	InputStateFailed      InputState = "failed"
)

// InputErrorCode classifies an InputError.
type InputErrorCode string

// Input error codes.
const (
	InputErrorInvalid         InputErrorCode = "invalid"
	InputErrorInsecureContext InputErrorCode = "insecure-context"
	InputErrorUnsupported     InputErrorCode = "unsupported"
	InputErrorDenied          InputErrorCode = "denied"
	InputErrorNotFound        InputErrorCode = "not-found"
	InputErrorNotReadable     InputErrorCode = "not-readable"
	InputErrorOverconstrained InputErrorCode = "overconstrained"
	InputErrorAborted         InputErrorCode = "aborted"
	InputErrorFailed          InputErrorCode = "failed"
)

// InputError is a browser device error with a stable code. Constraint names
// the constraint the browser rejected, when it reported one.
type InputError struct {
	Code       InputErrorCode
	Constraint string
	cause      error
}

// Error returns a human-readable description of the input failure.
func (e *InputError) Error() string {
	message := "audio: input " + string(e.Code)
	if e.Constraint != "" {
		message += " constraint " + e.Constraint
	}
	if e.cause != nil {
		message += ": " + e.cause.Error()
	}
	return message
}

// Unwrap returns the underlying cancellation, cause, or sentinel error.
func (e *InputError) Unwrap() error { return e.cause }

// InputOptions requests one input device. Channels defaults to 1 and may be
// 1 or 2. Raw delivery is the default: the browser is asked to disable echo
// cancellation, noise suppression and automatic gain control, and a track
// that reports any of them active is refused. Processed opts in to the
// browser's processing instead. Raw and Processed cannot both be set.
// OnState, when set, receives Requesting and then Armed or a terminal state
// for the attempt.
type InputOptions struct {
	DeviceID  string
	Channels  int
	Raw       bool
	Processed bool
	OnState   func(InputState)
}

func inputError(code InputErrorCode, constraint string, cause error) *InputError {
	return &InputError{Code: code, Constraint: constraint, cause: cause}
}

func validateInputOptions(options InputOptions) (channels int, processed bool, err error) {
	if options.Raw && options.Processed {
		return 0, false, inputError(InputErrorInvalid, "", errors.New("audio: input cannot be both raw and processed"))
	}
	channels = options.Channels
	if options.Channels == 0 {
		channels = 1
	}
	if channels != 1 && channels != 2 {
		return 0, false, inputError(InputErrorInvalid, "", fmt.Errorf("audio: input channels must be 1 or 2, got %d", options.Channels))
	}
	return channels, options.Processed, nil
}
