package dev

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"go/parser"
	"go/token"
	"os"
	"sort"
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
}

type studioFileEdits struct {
	path, rel, ext    string
	indices           []int
	original, updated []byte
	mode              os.FileMode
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
			if err := file.checkRevision(); err != nil {
				return committed, err
			}
			if err := writeFileAtomic(file.path, file.updated, file.mode); err != nil {
				return committed, fmt.Errorf("dev studio: write %s: %w", file.rel, err)
			}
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

func (f *studioFileEdits) checkRevision() error {
	current, err := os.ReadFile(f.path)
	if err != nil || sha256.Sum256(current) != sha256.Sum256(f.original) {
		return fmt.Errorf("%w: %s changed during commit", ErrStudioConflict, f.rel)
	}
	return nil
}

func (f *studioFileEdits) preflight(edits []StudioEdit, results []StudioEditResult) error {
	info, err := os.Stat(f.path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("dev studio: %s is not a regular file", f.rel)
	}
	f.mode = info.Mode().Perm()
	f.original, err = os.ReadFile(f.path)
	if err != nil {
		return err
	}
	revision := studioSHA(f.original)
	var source *studiomotion.Source
	var patches, claims []studioPatch
	for _, i := range f.indices {
		edit := edits[i]
		if edit.BaseSHA256 != "" && edit.BaseSHA256 != revision {
			return fmt.Errorf("%w: stale revision of %s", ErrStudioConflict, f.rel)
		}
		var result StudioEditResult
		if edit.Motion == nil {
			_, result, err = ApplySourceEdit(f.original, f.ext, edit)
			if err == nil && result.Changed {
				patches = append(patches, studioPatch{result.ByteStart, result.ByteEnd, result.NewText})
			}
		} else {
			if source == nil {
				source, err = studiomotion.Parse(f.path, f.original)
				if err != nil {
					return fmt.Errorf("%w: %s: %v", ErrStudioNonLiteral, f.rel, err)
				}
			}
			var changes []studioPatch
			changes, result, err = motionPatches(source, edit)
			patches = append(patches, changes...)
		}
		if err != nil {
			return err
		}
		claims = append(claims, studioPatch{start: result.ByteStart, end: result.ByteEnd})
		result.File = f.rel
		results[i] = result
	}
	if err := orderStudioPatches(claims); err != nil {
		return err
	}
	if err := orderStudioPatches(patches); err != nil {
		return err
	}
	f.updated = applyStudioPatches(f.original, patches)
	if len(patches) > 0 {
		return validateStudioSyntax(f.rel, f.ext, f.updated)
	}
	return nil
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
