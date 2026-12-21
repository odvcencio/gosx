package hydrate

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"reflect"
	"strings"
)

// Trigger describes when an island should be resumed on the client.
type Trigger string

const (
	TriggerImmediate   Trigger = "immediate"
	TriggerVisible     Trigger = "visible"
	TriggerIdle        Trigger = "idle"
	TriggerInteraction Trigger = "interaction"
	TriggerMedia       Trigger = "media"
)

// ResumablePolicy controls per-island client scheduling. Media is a CSS media
// query and is only meaningful for TriggerMedia.
type ResumablePolicy struct {
	Trigger Trigger `json:"trigger"`
	Media   string  `json:"media,omitempty"`
}

// Validate checks that the policy has a supported trigger and consistent media
// query configuration.
func (p ResumablePolicy) Validate() error {
	switch p.Trigger {
	case TriggerImmediate, TriggerVisible, TriggerIdle, TriggerInteraction:
		if strings.TrimSpace(p.Media) != "" {
			return errors.New("hydrate: media query is only valid for media trigger")
		}
	case TriggerMedia:
		if strings.TrimSpace(p.Media) == "" {
			return errors.New("hydrate: media trigger requires a media query")
		}
	default:
		return fmt.Errorf("hydrate: unsupported resumable trigger %q", p.Trigger)
	}
	return nil
}

// ValidateResumablePolicy is the function form of [ResumablePolicy.Validate].
func ValidateResumablePolicy(policy ResumablePolicy) error { return policy.Validate() }

// TriggerSignals are the browser-observed conditions used to decide whether a
// policy is ready to resume an island.
type TriggerSignals struct {
	Visible      bool
	Idle         bool
	Interaction  bool
	MediaMatches bool
}

// Ready reports whether the scheduling trigger is satisfied by signals.
func (p ResumablePolicy) Ready(signals TriggerSignals) bool {
	if p.Validate() != nil {
		return false
	}
	switch p.Trigger {
	case TriggerImmediate:
		return true
	case TriggerVisible:
		return signals.Visible
	case TriggerIdle:
		return signals.Idle
	case TriggerInteraction:
		return signals.Interaction
	case TriggerMedia:
		return signals.MediaMatches
	default:
		return false
	}
}

// StateSnapshotVersion is the current wire format version for resumable state.
const StateSnapshotVersion = 1

// StateSnapshot is the versioned envelope used for serialized island state.
type StateSnapshot struct {
	Version int             `json:"version"`
	State   json.RawMessage `json:"state"`
}

// SnapshotState serializes state into a compact, versioned JSON envelope.
// encoding/json sorts map keys, making equivalent state snapshots deterministic.
func SnapshotState(state any) ([]byte, error) {
	payload, err := json.Marshal(state)
	if err != nil {
		return nil, fmt.Errorf("hydrate: marshal state: %w", err)
	}
	return json.Marshal(StateSnapshot{Version: StateSnapshotVersion, State: payload})
}

// ResumeState restores state from a supported versioned snapshot. The target
// must be a non-nil pointer; unsupported versions and malformed envelopes fail
// without modifying it.
func ResumeState(snapshot []byte, target any) error {
	if target == nil {
		return errors.New("hydrate: resume target is nil")
	}
	v := reflectValue(target)
	if !v {
		return errors.New("hydrate: resume target must be a non-nil pointer")
	}
	dec := json.NewDecoder(bytes.NewReader(snapshot))
	dec.DisallowUnknownFields()
	var envelope StateSnapshot
	if err := dec.Decode(&envelope); err != nil {
		return fmt.Errorf("hydrate: decode state snapshot: %w", err)
	}
	if err := ensureEOF(dec); err != nil {
		return fmt.Errorf("hydrate: decode state snapshot: %w", err)
	}
	if envelope.Version != StateSnapshotVersion {
		return fmt.Errorf("hydrate: unsupported state snapshot version %d", envelope.Version)
	}
	if len(envelope.State) == 0 {
		return errors.New("hydrate: state snapshot has no state")
	}
	temporary := reflect.New(reflect.TypeOf(target).Elem())
	if err := json.Unmarshal(envelope.State, temporary.Interface()); err != nil {
		return fmt.Errorf("hydrate: restore state: %w", err)
	}
	reflect.ValueOf(target).Elem().Set(temporary.Elem())
	return nil
}

// MarshalStateSnapshot and UnmarshalStateSnapshot are descriptive aliases for
// [SnapshotState] and [ResumeState].
func MarshalStateSnapshot(state any) ([]byte, error) { return SnapshotState(state) }
func UnmarshalStateSnapshot(snapshot []byte, target any) error {
	return ResumeState(snapshot, target)
}

// SerializeStateSnapshot and ResumeStateSnapshot are alternate explicit names
// for the state snapshot encoding and resumption helpers.
func SerializeStateSnapshot(state any) ([]byte, error) { return SnapshotState(state) }
func ResumeStateSnapshot(snapshot []byte, target any) error {
	return ResumeState(snapshot, target)
}

// reflectValue checks pointer-ness without exposing reflection to callers.
func reflectValue(v any) bool {
	// json.Unmarshal provides the exact pointer validation semantics, but doing
	// this explicitly avoids treating typed nil pointers as valid targets.
	rv := reflect.ValueOf(v)
	return rv.IsValid() && rv.Kind() == reflect.Pointer && !rv.IsNil()
}

func ensureEOF(dec *json.Decoder) error {
	var extra any
	if err := dec.Decode(&extra); err == io.EOF {
		return nil
	} else if err != nil {
		return err
	}
	return errors.New("multiple JSON values")
}
