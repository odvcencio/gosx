package docs

import (
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"m31labs.dev/gosx/action"
	docsapp "m31labs.dev/gosx/examples/gosx-docs/app"
	"m31labs.dev/gosx/examples/gosx-docs/app/demos/democtl"
	"m31labs.dev/gosx/route"
)

// cmsMaxBlocks caps how many blocks a single publish request may submit.
// Defense in depth only: the demo has no server-side reordering or removal,
// and normal use (clicking the palette a reasonable number of times) never
// approaches this. A submission above the cap is a validation error rather
// than a silent truncation, which would lose content the publisher believes
// was saved.
const cmsMaxBlocks = 60

// publishStore is an in-memory store for the last published CMS state.
type publishStore struct {
	mu     sync.Mutex
	count  int
	at     time.Time
	blocks []map[string]string
}

// snapshot returns the last-publish count and a human-readable timestamp.
// Returns (0, "Never published") if nothing has been published yet.
func (s *publishStore) snapshot() ([]map[string]string, int, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.at.IsZero() {
		return cloneCMSBlocks(defaultCMSBlocks()), 0, "Not published yet"
	}
	return cloneCMSBlocks(s.blocks), s.count, s.at.Format("15:04:05")
}

// save records a new publish event with the given blocks and returns the
// count and timestamp recorded under the same lock acquisition, so a
// concurrent publish cannot swap the receipt this caller reports.
func (s *publishStore) save(blocks []map[string]string) (int, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.blocks = cloneCMSBlocks(blocks)
	s.count = len(blocks)
	s.at = time.Now()
	return s.count, s.at.Format("15:04:05")
}

var (
	cmsStore   publishStore
	cmsLimiter = democtl.NewLimiter(2, 10)
)

// cmsClientIP extracts a stable rate-limiting key from the HTTP server's
// RemoteAddr. Forwarding headers are deliberately ignored because this public
// demo has no trusted-proxy parser; a caller can otherwise rotate
// X-Forwarded-For and receive a fresh burst for every publish.
func cmsClientIP(r *http.Request) string {
	if r == nil {
		return "cms"
	}
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		return host
	}
	if r.RemoteAddr == "" {
		return "cms"
	}
	return r.RemoteAddr
}

func init() {
	docsapp.RegisterStaticDocsPage("CMS Editor",
		"Edit structured blocks and publish the validated document through a GoSX server Action.",
		route.FileModuleOptions{
			Load: func(ctx *route.RouteContext, page route.FilePage) (any, error) {
				blocks, count, at := cmsStore.snapshot()
				return map[string]any{
					"blocks": blocks,
					"status": map[string]any{
						"count": count,
						"at":    at,
					},
				}, nil
			},
			Actions: route.FileActions{
				"publish": func(ctx *action.Context) error {
					if !cmsLimiter.Allow(cmsClientIP(ctx.Request)) {
						ctx.ValidationFailure("Slow down — try again in a moment.", nil)
						return nil
					}
					blocks, fieldErrors := cmsBlocksFromForm(ctx.FormData)
					if len(fieldErrors) > 0 {
						ctx.ValidationFailure("Fix the highlighted content before publishing.", fieldErrors)
						return nil
					}
					n, at := cmsStore.save(blocks)
					return ctx.Success(
						fmt.Sprintf("Published %d blocks", n),
						map[string]any{
							"count":  n,
							"at":     at,
							"byKind": cmsSummarizeBlocks(blocks),
						},
					)
				},
			},
		},
	)
}

// cmsBlocksFromForm reconstructs the submitted draft from indexed form
// fields: a "block_count" field gives the number of blocks, and each block i
// carries "block_<i>_kind" plus kind-specific fields ("block_<i>_title" /
// "_subtitle" for hero, "_title" / "_body" for feature, "_text" / "_author"
// for quote). This indexed scheme — rather than the single fixed hero/
// feature/quote field set the demo shipped with originally — is what lets
// the client add any number of blocks of any kind and have them all survive
// a real publish.
func cmsBlocksFromForm(values map[string]string) ([]map[string]string, map[string]string) {
	value := func(name string) string { return strings.TrimSpace(values[name]) }
	errs := map[string]string{}

	count, convErr := strconv.Atoi(value("block_count"))
	if convErr != nil || count < 0 {
		count = 0
	}
	if count > cmsMaxBlocks {
		errs["block_count"] = fmt.Sprintf("A document may contain at most %d blocks.", cmsMaxBlocks)
		return nil, errs
	}
	if count == 0 {
		errs["block_count"] = "Add at least one block before publishing."
		return nil, errs
	}

	limits := map[string]int{"title": 120, "subtitle": 240, "body": 1000, "text": 500, "author": 120}
	checkField := func(field, role string, required bool) string {
		v := value(field)
		if required && v == "" {
			errs[field] = "Required"
		}
		if limit, ok := limits[role]; ok && utf16UnitCount(v) > limit {
			errs[field] = fmt.Sprintf("Must be %d characters or fewer", limit)
		}
		return v
	}

	blocks := make([]map[string]string, 0, count)
	for i := 0; i < count; i++ {
		prefix := fmt.Sprintf("block_%d_", i)
		switch value(prefix + "kind") {
		case "hero":
			title := checkField(prefix+"title", "title", true)
			subtitle := checkField(prefix+"subtitle", "subtitle", false)
			blocks = append(blocks, map[string]string{"kind": "hero", "title": title, "subtitle": subtitle})
		case "feature":
			title := checkField(prefix+"title", "title", true)
			body := checkField(prefix+"body", "body", false)
			blocks = append(blocks, map[string]string{"kind": "feature", "title": title, "body": body})
		case "quote":
			text := checkField(prefix+"text", "text", true)
			author := checkField(prefix+"author", "author", false)
			blocks = append(blocks, map[string]string{"kind": "quote", "text": text, "author": author})
		default:
			errs[prefix+"kind"] = "Unknown block type"
		}
	}
	return blocks, errs
}

// utf16UnitCount counts UTF-16 code units, matching the browser's
// maxlength semantics: characters outside the BMP occupy a surrogate pair.
func utf16UnitCount(s string) int {
	n := 0
	for _, r := range s {
		n++
		if r > 0xffff {
			n++
		}
	}
	return n
}

// cmsSummarizeBlocks counts published blocks by kind, always reporting the
// three known kinds (even at zero) so the client can render a stable summary.
func cmsSummarizeBlocks(blocks []map[string]string) map[string]int {
	summary := map[string]int{"hero": 0, "feature": 0, "quote": 0}
	for _, block := range blocks {
		summary[block["kind"]]++
	}
	return summary
}

func cloneCMSBlocks(blocks []map[string]string) []map[string]string {
	out := make([]map[string]string, len(blocks))
	for i, block := range blocks {
		out[i] = make(map[string]string, len(block))
		for key, value := range block {
			out[i][key] = value
		}
	}
	return out
}

// defaultCMSBlocks returns the seed content shown in the editor on load.
// Note: key is "kind" instead of "type" because "type" is a Go keyword and
// cannot be accessed via selector syntax (block.type) in GSX file-mode templates
// which use go/parser to evaluate expressions.
func defaultCMSBlocks() []map[string]string {
	return []map[string]string{
		{"kind": "hero", "title": "Coastal Field Notes", "subtitle": "A record of places worth slowing down for."},
		{"kind": "feature", "title": "North Head Trail", "body": "A short path runs above the water. At dusk, the grass moves before the tide turns."},
		{"kind": "quote", "text": "The coast asks you to pay attention.", "author": "Field Notes"},
	}
}
