package action

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
)

// FormDecoder can be implemented by typed action input structs to decode
// form submissions without reflection.
type FormDecoder interface {
	DecodeForm(FormValues) error
}

// TypedHandler handles a compile-time typed action RPC with input In and output Out.
type TypedHandler[In, Out any] func(ctx *Context, in In) (Out, error)

// TypedOption configures a [Typed] action RPC.
type TypedOption[In, Out any] func(*Typed[In, Out])

// WithTypedTags configures cache/ISR tags automatically invalidated when this
// action commits successfully.
func WithTypedTags[In, Out any](tags ...string) TypedOption[In, Out] {
	return func(a *Typed[In, Out]) {
		a.tags = compactActionTags(tags)
	}
}

// WithTypedInvalidator wires a [TagInvalidator] (such as *server.App or
// *server.Revalidator) notified upon action commit.
func WithTypedInvalidator[In, Out any](inv TagInvalidator) TypedOption[In, Out] {
	return func(a *Typed[In, Out]) {
		a.invalidator = inv
	}
}

// WithTypedFormDecoder registers a reflection-free form decoder for In.
func WithTypedFormDecoder[In, Out any](fn func(FormValues) (In, error)) TypedOption[In, Out] {
	return func(a *Typed[In, Out]) {
		a.formDecoder = fn
	}
}

// WithTypedValidator registers a compile-time typed input validator.
func WithTypedValidator[In, Out any](fn func(In) error) TypedOption[In, Out] {
	return func(a *Typed[In, Out]) {
		a.validate = fn
	}
}

// WithTypedMaxBodyBytes overrides the maximum request body size in bytes.
func WithTypedMaxBodyBytes[In, Out any](n int64) TypedOption[In, Out] {
	return func(a *Typed[In, Out]) {
		if n > 0 {
			a.maxBodyBytes = n
		}
	}
}

// WithTypedMessage formats the completion message emitted in Result.Message.
func WithTypedMessage[In, Out any](fn func(Out) string) TypedOption[In, Out] {
	return func(a *Typed[In, Out]) {
		a.messageFn = fn
	}
}

// Typed defines a compile-time typed, zero-reflect action RPC endpoint.
type Typed[In, Out any] struct {
	name         string
	handler      TypedHandler[In, Out]
	tags         []string
	invalidator  TagInvalidator
	formDecoder  func(FormValues) (In, error)
	validate     func(In) error
	maxBodyBytes int64
	messageFn    func(Out) string
}

// NewTyped constructs a compile-time typed, reflection-free action RPC.
func NewTyped[In, Out any](name string, handler TypedHandler[In, Out], opts ...TypedOption[In, Out]) *Typed[In, Out] {
	a := &Typed[In, Out]{
		name:    strings.TrimSpace(name),
		handler: handler,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(a)
		}
	}
	return a
}

// Name returns the action's registered name.
func (a *Typed[In, Out]) Name() string {
	if a == nil {
		return ""
	}
	return a.name
}

// Tags returns a copy of the tags invalidated when this action commits.
func (a *Typed[In, Out]) Tags() []string {
	if a == nil || len(a.tags) == 0 {
		return nil
	}
	out := make([]string, len(a.tags))
	copy(out, a.tags)
	return out
}

// SetInvalidator attaches or replaces the TagInvalidator notified on commit.
func (a *Typed[In, Out]) SetInvalidator(inv TagInvalidator) {
	if a == nil {
		return
	}
	a.invalidator = inv
}

// Call invokes the typed action directly in Go without HTTP/JSON overhead and
// triggers tag invalidation on commit.
func (a *Typed[In, Out]) Call(ctx *Context, in In) (Out, error) {
	var zero Out
	if a == nil || a.handler == nil {
		return zero, errors.New("action: typed handler is nil")
	}
	if ctx == nil {
		ctx = &Context{FormData: make(map[string]string)}
	}
	if a.validate != nil {
		if err := a.validate(in); err != nil {
			return zero, Error(http.StatusUnprocessableEntity, err.Error())
		}
	}
	out, err := a.handler(ctx, in)
	if err != nil {
		var resErr *ResultError
		if errors.As(err, &resErr) && resErr.Result.OK {
			a.commitTags(ctx)
		}
		return out, err
	}
	a.commitTags(ctx)
	return out, nil
}

func (a *Typed[In, Out]) commitTags(ctx *Context) {
	var ctxTags []string
	if ctx != nil {
		ctxTags = ctx.invalidateTags
	}
	merged := mergeActionTags(a.tags, ctxTags)
	if len(merged) == 0 {
		return
	}
	if ctx != nil {
		ctx.InvalidateTags(merged...)
	}
	if a.invalidator != nil {
		for _, tag := range merged {
			a.invalidator.RevalidateTag(tag)
		}
	}
}

// DecodeContext parses In from ctx without using reflect.
func (a *Typed[In, Out]) DecodeContext(ctx *Context) (In, error) {
	var in In
	if ctx == nil {
		return in, nil
	}
	if len(ctx.Payload) > 0 {
		if err := json.Unmarshal(ctx.Payload, &in); err != nil {
			return in, Error(http.StatusBadRequest, fmt.Sprintf("invalid json payload: %v", err))
		}
		return in, nil
	}
	form := NewFormValues(ctx.FormData)
	if a != nil && a.formDecoder != nil {
		decoded, err := a.formDecoder(form)
		if err != nil {
			return in, Error(http.StatusUnprocessableEntity, err.Error())
		}
		return decoded, nil
	}
	if dec, ok := any(&in).(FormDecoder); ok {
		if err := dec.DecodeForm(form); err != nil {
			return in, Error(http.StatusUnprocessableEntity, err.Error())
		}
		return in, nil
	}
	return in, nil
}

// Handler returns an untyped [Handler] adapter for [Registry] or route modules.
func (a *Typed[In, Out]) Handler() Handler {
	return func(ctx *Context) error {
		if a == nil || a.handler == nil {
			return Error(http.StatusNotFound, "action handler not configured")
		}
		in, err := a.DecodeContext(ctx)
		if err != nil {
			return err
		}
		if a.validate != nil {
			if err := a.validate(in); err != nil {
				return Error(http.StatusUnprocessableEntity, err.Error())
			}
		}
		out, err := a.handler(ctx, in)
		if err != nil {
			// A redirect (action.Redirect) is a successful commit returned as
			// an error. Queue the declared tags so the redirect response
			// invalidates them, as Call does.
			var resErr *ResultError
			if ctx != nil && len(a.tags) > 0 && errors.As(err, &resErr) && resErr.Result.OK {
				ctx.InvalidateTags(a.tags...)
			}
			return err
		}
		if ctx != nil && len(a.tags) > 0 {
			ctx.InvalidateTags(a.tags...)
		}
		if ctx != nil && ctx.result == nil {
			msg := ""
			if a.messageFn != nil {
				msg = a.messageFn(out)
			}
			return ctx.Success(msg, out)
		}
		return nil
	}
}

// RegisterOn registers this typed action on r with its configured tags.
func (a *Typed[In, Out]) RegisterOn(r *Registry) {
	if r == nil || a == nil || a.name == "" {
		return
	}
	r.registerTyped(a.name, a.Handler(), a.tags, a.maxBodyBytes, a.invalidator)
}

// ServeHTTP serves POST HTTP requests for the typed action RPC.
func (a *Typed[In, Out]) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	if req == nil {
		http.Error(w, "request required", http.StatusBadRequest)
		return
	}
	if req.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if a == nil || a.handler == nil {
		http.Error(w, "action handler not found", http.StatusNotFound)
		return
	}
	ServeHandlerWithOptions(w, req, a.Handler(), ServeHandlerOptions{
		MaxBodyBytes:   a.maxBodyBytes,
		Invalidator:    a.invalidator,
		InvalidateTags: a.tags,
	})
}
