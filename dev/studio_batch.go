package dev

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"m31labs.dev/gosx/internal/studiomotion"
)

// StudioMotionTarget identifies a program and optionally a signal within it.
type StudioMotionTarget struct {
	ProgramID string `json:"programId"`
	SignalID  string `json:"signalId,omitempty"`
}

type studioPatch struct {
	start, end int
	text       string
	insertion  *studioFieldInsertion
}

type studioFieldInsertion struct {
	literal                   *ast.CompositeLit
	prefix, separator, suffix string
	key, wrapper, member      string
	value                     string
}

type studioFileEdits struct {
	path, rel, ext    string
	indices           []int
	original, updated []byte
	info              os.FileInfo
	digest            [sha256.Size]byte
}

type studioFileLock struct {
	sync.Mutex
	users int
}

var studioLocks = struct {
	sync.Mutex
	files map[string]*studioFileLock
}{files: make(map[string]*studioFileLock)}

func lockStudioFiles(paths []string) func() {
	studioLocks.Lock()
	locks := make([]*studioFileLock, len(paths))
	for i, path := range paths {
		lock := studioLocks.files[path]
		if lock == nil {
			lock = &studioFileLock{}
			studioLocks.files[path] = lock
		}
		lock.users++
		locks[i] = lock
	}
	studioLocks.Unlock()
	for _, lock := range locks {
		lock.Lock()
	}
	return func() {
		studioLocks.Lock()
		defer studioLocks.Unlock()
		for i := len(locks) - 1; i >= 0; i-- {
			lock := locks[i]
			lock.Unlock()
			lock.users--
			if lock.users == 0 {
				delete(studioLocks.files, paths[i])
			}
		}
	}
}

func studioSHA(src []byte) string {
	sum := sha256.Sum256(src)
	return hex.EncodeToString(sum[:])
}

const studioRetryLimit = 64

type studioRetryKey struct {
	root, key string
}

type studioBatchReply struct {
	status    int
	body      []byte
	revisions string
}

type studioRetryEntry struct {
	payload [sha256.Size]byte
	done    chan struct{}
	reply   studioBatchReply
}

var studioRetries = struct {
	sync.Mutex
	entries map[studioRetryKey]*studioRetryEntry
	order   []studioRetryKey
}{entries: make(map[studioRetryKey]*studioRetryEntry)}

func (s *Server) serveStudioBatch(w http.ResponseWriter, r *http.Request, batch StudioBatchRequest, body []byte) {
	if batch.IdempotencyKey == "" {
		s.runStudioBatch(batch.Edits).write(w)
		return
	}
	root, err := filepath.Abs(s.Dir)
	if err != nil {
		writeStudioHTTPError(w, err)
		return
	}
	if real, err := filepath.EvalSymlinks(root); err == nil {
		root = real
	}
	key := studioRetryKey{root: root, key: batch.IdempotencyKey}
	payload := sha256.Sum256(body)
	studioRetries.Lock()
	if entry := studioRetries.entries[key]; entry != nil {
		studioRetries.Unlock()
		if entry.payload != payload {
			writeStudioHTTPError(w, fmt.Errorf("%w: idempotency key was used with a different payload", ErrStudioConflict))
			return
		}
		select {
		case <-entry.done:
			entry.reply.write(w)
		case <-r.Context().Done():
		}
		return
	}
	entry := &studioRetryEntry{payload: payload, done: make(chan struct{})}
	studioRetries.entries[key] = entry
	studioRetries.Unlock()

	entry.reply = s.runStudioBatch(batch.Edits)

	studioRetries.Lock()
	studioRetries.order = append(studioRetries.order, key)
	if len(studioRetries.order) > studioRetryLimit {
		delete(studioRetries.entries, studioRetries.order[0])
		studioRetries.order = studioRetries.order[1:]
	}
	close(entry.done)
	studioRetries.Unlock()

	entry.reply.write(w)
}

func (s *Server) runStudioBatch(edits []StudioEdit) studioBatchReply {
	start := time.Now()
	revisions := make(map[string]string)
	results, err := applyStudioBatch(s.Dir, edits, revisions)
	var reply studioBatchReply
	if len(revisions) > 0 {
		data, _ := json.Marshal(revisions)
		reply.revisions = string(data)
	}
	for _, result := range results {
		if result.Changed {
			s.broadcast("studio-commit", result)
		}
	}
	var response any
	if err != nil {
		reply.status, response = studioHTTPError(err, results)
	} else {
		reply.status = http.StatusOK
		response = studioBatchResponse{OK: true, Results: results, DurationMS: float64(time.Since(start).Microseconds()) / 1000}
	}
	var body bytes.Buffer
	_ = json.NewEncoder(&body).Encode(response)
	reply.body = body.Bytes()
	return reply
}

func (reply studioBatchReply) write(w http.ResponseWriter) {
	if reply.revisions != "" {
		w.Header().Set("X-GoSX-Studio-Revisions", reply.revisions)
	}
	w.WriteHeader(reply.status)
	_, _ = w.Write(reply.body)
}

// ApplyStudioBatch preflights all source edits before committing any file.
// If a write fails, the returned results acknowledge the earlier commits.
func ApplyStudioBatch(rootDir string, edits []StudioEdit) ([]StudioEditResult, error) {
	return applyStudioBatch(rootDir, edits, nil)
}

func applyStudioBatch(rootDir string, edits []StudioEdit, revisions map[string]string) ([]StudioEditResult, error) {
	start := time.Now()
	if len(edits) == 0 {
		return nil, errors.New("dev studio: at least one edit is required")
	}
	files := make(map[string]*studioFileEdits)
	paths := make([]string, 0)
	for i, edit := range edits {
		path, rel, ext, err := resolveStudioSourcePath(rootDir, edit.File)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				err = fmt.Errorf("%w: %v", ErrStudioTargetNotFound, err)
			}
			return nil, err
		}
		file := files[path]
		if file == nil {
			file = &studioFileEdits{path: path, rel: rel, ext: ext}
			files[path] = file
			paths = append(paths, path)
		}
		file.indices = append(file.indices, i)
	}
	sort.Strings(paths)
	defer lockStudioFiles(paths)()

	results := make([]StudioEditResult, len(edits))
	for _, path := range paths {
		if err := files[path].preflight(edits, results); err != nil {
			return nil, err
		}
	}
	for _, path := range paths {
		if err := files[path].checkRevision(); err != nil {
			return nil, err
		}
	}
	committed := make([]StudioEditResult, 0, len(edits))
	for _, path := range paths {
		file := files[path]
		if !bytes.Equal(file.original, file.updated) {
			if err := file.write(); err != nil {
				return committed, fmt.Errorf("dev studio: write %s: %w", file.rel, err)
			}
		} else if err := file.checkRevision(); err != nil {
			return committed, err
		}
		if revisions != nil {
			revisions[file.rel] = studioSHA(file.updated)
		}
		for _, i := range file.indices {
			results[i].DurationMS = float64(time.Since(start).Microseconds()) / 1000
			committed = append(committed, results[i])
		}
	}
	return results, nil
}

func (f *studioFileEdits) write() error {
	staged, err := stageStudioFile(f.path, f.updated, f.info.Mode().Perm())
	if err != nil {
		return err
	}
	return f.commitStaged(staged)
}

func (f *studioFileEdits) commitStaged(staged string) error {
	defer os.Remove(staged)
	// The Studio mutex covers preflight through rename. Check the editor's
	// current inode, timestamps and content after the slow staging work.
	if err := f.checkRevision(); err != nil {
		return err
	}
	return os.Rename(staged, f.path)
}

func (f *studioFileEdits) checkRevision() error {
	_, _, digest, err := readStudioRevision(f.path, f.info)
	if err != nil || digest != f.digest {
		return studioRevisionConflict(f.rel)
	}
	return nil
}

func studioRevisionConflict(path string) error {
	return fmt.Errorf("%w: %s changed during commit", ErrStudioConflict, path)
}

func readStudioRevision(path string, expected os.FileInfo) ([]byte, os.FileInfo, [sha256.Size]byte, error) {
	var digest [sha256.Size]byte
	file, err := os.Open(path)
	if err != nil {
		return nil, nil, digest, err
	}
	defer file.Close()
	before, err := file.Stat()
	if err != nil {
		return nil, nil, digest, err
	}
	if !before.Mode().IsRegular() {
		return nil, nil, digest, fmt.Errorf("dev studio: %s is not a regular file", path)
	}
	if expected != nil && !sameStudioRevision(expected, before) {
		return nil, nil, digest, studioRevisionConflict(path)
	}
	data, err := io.ReadAll(file)
	if err != nil {
		return nil, nil, digest, err
	}
	digest = sha256.Sum256(data)
	after, err := os.Lstat(path)
	if err != nil || !sameStudioRevision(before, after) {
		return nil, nil, digest, studioRevisionConflict(path)
	}
	return data, after, digest, nil
}

func sameStudioRevision(a, b os.FileInfo) bool {
	return os.SameFile(a, b) && a.Mode() == b.Mode() && a.Size() == b.Size() && a.ModTime().Equal(b.ModTime())
}

func (f *studioFileEdits) preflight(edits []StudioEdit, results []StudioEditResult) error {
	var err error
	f.original, f.info, f.digest, err = readStudioRevision(f.path, nil)
	if err != nil {
		return err
	}
	revision := hex.EncodeToString(f.digest[:])
	var source *studiomotion.Source
	var patches, claims []studioPatch
	for _, i := range f.indices {
		edit := edits[i]
		if edit.BaseSHA256 != "" && edit.BaseSHA256 != revision {
			return fmt.Errorf("%w: stale revision of %s", ErrStudioConflict, f.rel)
		}
		var result StudioEditResult
		var changes []studioPatch
		if edit.Motion == nil {
			_, result, err = ApplySourceEdit(f.original, f.ext, edit)
			if err == nil && result.Changed {
				patches = append(patches, studioPatch{start: result.ByteStart, end: result.ByteEnd, text: result.NewText})
			}
		} else {
			if source == nil {
				source, err = studiomotion.Parse(f.path, f.original)
				if err != nil {
					return fmt.Errorf("%w: %s: %v", ErrStudioNonLiteral, f.rel, err)
				}
			}
			changes, result, err = motionPatches(source, edit)
			patches = append(patches, changes...)
		}
		if err != nil {
			return err
		}
		claim := studioPatch{start: result.ByteStart, end: result.ByteEnd}
		if claim.start == claim.end && len(changes) == 1 {
			claim.insertion = changes[0].insertion
		}
		claims = append(claims, claim)
		result.File = f.rel
		results[i] = result
	}
	if _, err := normalizeStudioPatches(claims); err != nil {
		return err
	}
	patches, err = normalizeStudioPatches(patches)
	if err != nil {
		return err
	}
	f.updated = applyStudioPatches(f.original, patches)
	if len(patches) > 0 {
		return validateStudioSyntax(f.rel, f.ext, f.updated)
	}
	return nil
}

func normalizeStudioPatches(patches []studioPatch) ([]studioPatch, error) {
	out := make([]studioPatch, 0, len(patches))
	groups := make(map[*ast.CompositeLit][]*studioFieldInsertion)
	for _, patch := range patches {
		if field := patch.insertion; field != nil {
			if _, exists := groups[field.literal]; exists {
				groups[field.literal] = append(groups[field.literal], field)
				continue
			}
			groups[field.literal] = []*studioFieldInsertion{field}
		}
		out = append(out, patch)
	}
	for i, patch := range out {
		if field := patch.insertion; field != nil {
			text, err := formatStudioInsertions(groups[field.literal])
			if err != nil {
				return nil, err
			}
			out[i].text = text
		}
	}
	if err := orderStudioPatches(out); err != nil {
		return nil, err
	}
	return out, nil
}

func formatStudioInsertions(fields []*studioFieldInsertion) (string, error) {
	first := fields[0]
	var keys []string
	members := make(map[string][]*studioFieldInsertion)
	for _, field := range fields {
		group := members[field.key]
		if len(group) == 0 {
			keys = append(keys, field.key)
		} else {
			for _, existing := range group {
				if field.wrapper == "" || field.wrapper != existing.wrapper || field.member == existing.member {
					return "", fmt.Errorf("%w: duplicate insertion for %s", ErrStudioConflict, field.key)
				}
			}
		}
		members[field.key] = append(group, field)
	}
	var values []string
	for _, key := range keys {
		group := members[key]
		value := group[0].value
		if wrapper := group[0].wrapper; wrapper != "" {
			parts := make([]string, 0, len(group))
			for _, field := range group {
				parts = append(parts, field.member+": "+field.value)
			}
			value = wrapper + "{" + strings.Join(parts, ", ") + "}"
		}
		values = append(values, key+": "+value)
	}
	return first.prefix + strings.Join(values, first.separator) + first.suffix, nil
}

func orderStudioPatches(patches []studioPatch) error {
	sort.Slice(patches, func(i, j int) bool {
		return patches[i].start > patches[j].start
	})
	for i := 1; i < len(patches); i++ {
		a, b := patches[i-1], patches[i]
		if a.start < b.end || a.start == b.start {
			return fmt.Errorf("%w: overlapping source edits", ErrStudioConflict)
		}
	}
	return nil
}

func applyStudioPatches(src []byte, patches []studioPatch) []byte {
	if len(patches) == 0 {
		return src
	}
	out := bytes.Clone(src)
	for _, patch := range patches {
		suffix := bytes.Clone(out[patch.end:])
		out = append(out[:patch.start], patch.text...)
		out = append(out, suffix...)
	}
	return out
}

func validateStudioSyntax(name, ext string, src []byte) error {
	var err error
	if ext == ".gsx" {
		err = studiomotion.ValidateGSX(src)
	} else {
		_, err = parser.ParseFile(token.NewFileSet(), name, src, parser.ParseComments|parser.SkipObjectResolution)
	}
	if err != nil {
		return fmt.Errorf("%w: post-edit parse: %v", ErrStudioNonLiteral, err)
	}
	return nil
}
