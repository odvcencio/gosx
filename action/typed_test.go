package action

import (
	"encoding/json"
	"errors"
	"go/parser"
	"go/token"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

type spyInvalidator struct {
	counts map[string]uint64
	order  []string
}

func (s *spyInvalidator) RevalidateTag(tag string) uint64 {
	if s.counts == nil {
		s.counts = make(map[string]uint64)
	}
	s.counts[tag]++
	s.order = append(s.order, tag)
	return s.counts[tag]
}

type likeInput struct {
	PostID string `json:"postId"`
	Delta  int    `json:"delta"`
}

func (l *likeInput) DecodeForm(f FormValues) error {
	l.PostID = strings.TrimSpace(f.Get("postId"))
	if l.PostID == "" {
		return errors.New("postId is required")
	}
	if f.Get("delta") == "-1" {
		l.Delta = -1
	} else {
		l.Delta = 1
	}
	return nil
}

type likeOutput struct {
	PostID string `json:"postId"`
	Likes  int    `json:"likes"`
}

func TestActionFilesDoNotImportReflect(t *testing.T) {
	fset := token.NewFileSet()
	for _, filename := range []string{"action.go", "typed.go"} {
		file, err := parser.ParseFile(fset, filename, nil, parser.ImportsOnly)
		if err != nil {
			t.Fatalf("parse %s: %v", filename, err)
		}
		for _, imp := range file.Imports {
			if strings.Trim(imp.Path.Value, `"`) == "reflect" {
				t.Fatalf("action/%s must not import reflect", filename)
			}
		}
	}
}

func TestTypedActionCallHTTPAndTagInvalidation(t *testing.T) {
	inv := &spyInvalidator{}
	act := NewTyped[likeInput, likeOutput](
		"toggle-like",
		func(ctx *Context, in likeInput) (likeOutput, error) {
			if in.PostID == "fail" {
				return likeOutput{}, Error(http.StatusConflict, "cannot like")
			}
			ctx.InvalidateTags("post:" + in.PostID)
			return likeOutput{PostID: in.PostID, Likes: 41 + in.Delta}, nil
		},
		WithTypedTags[likeInput, likeOutput]("feed", "posts"),
		WithTypedInvalidator[likeInput, likeOutput](inv),
		WithTypedValidator[likeInput, likeOutput](func(in likeInput) error {
			if in.PostID == "" {
				return errors.New("postId required")
			}
			return nil
		}),
		WithTypedMessage[likeInput, likeOutput](func(out likeOutput) string {
			return "liked " + out.PostID
		}),
	)

	// 1. Direct typed Call invalidates static + dynamic tags.
	out, err := act.Call(nil, likeInput{PostID: "p1", Delta: 1})
	if err != nil {
		t.Fatalf("Call failed: %v", err)
	}
	if out.Likes != 42 || inv.counts["feed"] != 1 || inv.counts["posts"] != 1 || inv.counts["post:p1"] != 1 {
		t.Fatalf("unexpected direct call state: out=%+v counts=%+v", out, inv.counts)
	}

	// 2. Failed action does NOT invalidate tags.
	if _, err := act.Call(nil, likeInput{PostID: "fail", Delta: 1}); err == nil {
		t.Fatal("expected error for fail postId")
	}
	if inv.counts["feed"] != 1 {
		t.Fatalf("failed action must not invalidate tags, counts=%+v", inv.counts)
	}

	// 3. HTTP JSON invocation via ServeHTTP.
	req := httptest.NewRequest(http.MethodPost, "/gosx/action/toggle-like", strings.NewReader(`{"postId":"p2","delta":1}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	w := httptest.NewRecorder()
	act.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("HTTP status = %d body=%s", w.Code, w.Body.String())
	}
	if gotHdr := w.Header().Get(InvalidateTagsHeader); gotHdr != "feed,posts,post:p2" {
		t.Fatalf("InvalidateTagsHeader = %q, want %q", gotHdr, "feed,posts,post:p2")
	}
	var res Result
	if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil {
		t.Fatalf("unmarshal Result: %v", err)
	}
	if !res.OK || res.Message != "liked p2" || !reflect.DeepEqual(res.InvalidateTags, []string{"feed", "posts", "post:p2"}) {
		t.Fatalf("unexpected Result: %+v", res)
	}
	var gotData likeOutput
	if err := json.Unmarshal(res.Data, &gotData); err != nil {
		t.Fatalf("unmarshal Result.Data: %v", err)
	}
	if gotData.Likes != 42 {
		t.Fatalf("Result.Data.Likes = %d, want 42", gotData.Likes)
	}

	// 4. Form submission via Registry with FormDecoder.
	reg := NewRegistry()
	reg.SetInvalidator(inv)
	act.RegisterOn(reg)

	formReq := httptest.NewRequest(http.MethodPost, "/gosx/action/toggle-like", strings.NewReader("postId=p3&delta=-1"))
	formReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	formReq.Header.Set("Accept", "application/json")
	wForm := httptest.NewRecorder()
	reg.ServeHTTP(wForm, formReq)
	if wForm.Code != http.StatusOK {
		t.Fatalf("form POST status = %d body=%s", wForm.Code, wForm.Body.String())
	}
	if inv.counts["post:p3"] != 1 || inv.counts["feed"] != 3 {
		t.Fatalf("expected registry invalidation, got %+v", inv.counts)
	}
}

func TestTypedHandlerRedirectErrorQueuesDeclaredTags(t *testing.T) {
	a := NewTyped[likeInput, likeOutput]("like", func(ctx *Context, in likeInput) (likeOutput, error) {
		return likeOutput{}, Redirect("/posts/" + in.PostID)
	}, WithTypedTags[likeInput, likeOutput]("posts", "post:1"))
	ctx := &Context{FormData: map[string]string{"postId": "1"}}
	err := a.Handler()(ctx)
	if err == nil {
		t.Fatal("expected redirect error")
	}
	if got, want := ctx.InvalidatedTags(), []string{"posts", "post:1"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("InvalidatedTags = %v, want %v", got, want)
	}
}

func TestTypedServeHTTPRedirectErrorInvalidatesTags(t *testing.T) {
	inv := &spyInvalidator{}
	a := NewTyped[likeInput, likeOutput]("like", func(ctx *Context, in likeInput) (likeOutput, error) {
		return likeOutput{}, Redirect("/posts/" + in.PostID)
	}, WithTypedTags[likeInput, likeOutput]("posts"))
	a.SetInvalidator(inv)
	req := httptest.NewRequest(http.MethodPost, "/", strings.NewReader("postId=1"))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec := httptest.NewRecorder()
	a.ServeHTTP(rec, req)
	if rec.Code != http.StatusSeeOther {
		t.Fatalf("status = %d", rec.Code)
	}
	if inv.counts["posts"] != 1 {
		t.Fatalf("revalidations = %v", inv.counts)
	}
}

func TestTypedRegisterOnRetainsBodyLimitAndInvalidator(t *testing.T) {
	inv := &spyInvalidator{}
	act := NewTyped[likeInput, likeOutput]("limited", func(ctx *Context, in likeInput) (likeOutput, error) {
		return likeOutput{PostID: in.PostID, Likes: 1}, nil
	},
		WithTypedTags[likeInput, likeOutput]("feed"),
		WithTypedInvalidator[likeInput, likeOutput](inv),
		WithTypedMaxBodyBytes[likeInput, likeOutput](128),
	)
	reg := NewRegistry()
	act.RegisterOn(reg)

	oversized := `{"postId":"` + strings.Repeat("a", 200) + `","delta":1}`
	for name, serve := range map[string]func(http.ResponseWriter, *http.Request){
		"direct":   act.ServeHTTP,
		"registry": reg.ServeHTTP,
	} {
		req := httptest.NewRequest(http.MethodPost, "/gosx/action/limited", strings.NewReader(oversized))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json")
		w := httptest.NewRecorder()
		serve(w, req)
		if w.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("%s oversized status = %d, want 413", name, w.Code)
		}
	}
	if inv.counts["feed"] != 0 {
		t.Fatalf("oversized requests invalidated tags: %+v", inv.counts)
	}

	req := httptest.NewRequest(http.MethodPost, "/gosx/action/limited", strings.NewReader(`{"postId":"p1","delta":1}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	w := httptest.NewRecorder()
	reg.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("registry valid status = %d body=%s", w.Code, w.Body.String())
	}
	if inv.counts["feed"] != 1 {
		t.Fatalf("per-action invalidator counts = %+v, want feed=1", inv.counts)
	}
}

type syncInvalidator struct {
	mu     sync.Mutex
	counts map[string]int
}

func (s *syncInvalidator) RevalidateTag(tag string) uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.counts == nil {
		s.counts = make(map[string]int)
	}
	s.counts[tag]++
	return uint64(s.counts[tag])
}

func (s *syncInvalidator) snapshot() map[string]int {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make(map[string]int, len(s.counts))
	for k, v := range s.counts {
		out[k] = v
	}
	return out
}

func TestTypedRegisterOnConcurrentReplacementIsAtomic(t *testing.T) {
	invA := &syncInvalidator{}
	invB := &syncInvalidator{}
	newAct := func(who, tag string, inv TagInvalidator) *Typed[likeInput, likeOutput] {
		return NewTyped[likeInput, likeOutput](
			"race-act",
			func(ctx *Context, in likeInput) (likeOutput, error) {
				return likeOutput{PostID: who, Likes: 1}, nil
			},
			WithTypedTags[likeInput, likeOutput](tag),
			WithTypedInvalidator[likeInput, likeOutput](inv),
			WithTypedMessage[likeInput, likeOutput](func(out likeOutput) string { return out.PostID }),
		)
	}
	actA := newAct("A", "tag-a", invA)
	actB := newAct("B", "tag-b", invB)
	reg := NewRegistry()
	actA.RegisterOn(reg)

	var stop atomic.Bool
	var countA, countB atomic.Int64
	var badStatus atomic.Int64
	var wg sync.WaitGroup
	// Registrars repeatedly replace the same action name.
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for !stop.Load() {
				actA.RegisterOn(reg)
				actB.RegisterOn(reg)
			}
		}()
	}
	// Servers exercise complete registrations only: handler A's tags must
	// reach A's invalidator and handler B's tags B's, never the other way
	// (and never nobody, which the intermediate state would produce).
	var serveWG sync.WaitGroup
	for range 4 {
		serveWG.Add(1)
		go func() {
			defer serveWG.Done()
			for range 600 {
				req := httptest.NewRequest(http.MethodPost, "/gosx/action/race-act", strings.NewReader(`{"postId":"p","delta":1}`))
				req.Header.Set("Content-Type", "application/json")
				req.Header.Set("Accept", "application/json")
				req.SetPathValue("name", "race-act")
				w := httptest.NewRecorder()
				reg.ServeHTTP(w, req)
				if w.Code != http.StatusOK {
					badStatus.Add(1)
					continue
				}
				var res Result
				if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil {
					badStatus.Add(1)
					continue
				}
				switch res.Message {
				case "A":
					countA.Add(1)
				case "B":
					countB.Add(1)
				default:
					badStatus.Add(1)
				}
			}
		}()
	}
	serveWG.Wait()
	stop.Store(true)
	wg.Wait()

	if badStatus.Load() != 0 {
		t.Fatalf("unexpected responses during concurrent replacement: %d", badStatus.Load())
	}
	if countA.Load() == 0 || countB.Load() == 0 {
		t.Fatalf("expected both handlers to serve, got A=%d B=%d", countA.Load(), countB.Load())
	}
	gotA := invA.snapshot()
	gotB := invB.snapshot()
	if gotA["tag-b"] != 0 || gotB["tag-a"] != 0 {
		t.Fatalf("invalidator received another handler's tags: A=%v B=%v", gotA, gotB)
	}
	if int64(gotA["tag-a"]) != countA.Load() {
		t.Fatalf("handler A served %d requests but its invalidator saw tag-a %d times (B=%v)", countA.Load(), gotA["tag-a"], gotB)
	}
	if int64(gotB["tag-b"]) != countB.Load() {
		t.Fatalf("handler B served %d requests but its invalidator saw tag-b %d times (A=%v)", countB.Load(), gotB["tag-b"], gotA)
	}
}
