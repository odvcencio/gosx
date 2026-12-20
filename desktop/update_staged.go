package desktop

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// StagedUpdateOptions applies a downloaded file as an update. ExpectedSHA256
// must come from the verified signed update manifest. HealthCheck runs against
// the new target after replacement; an error or cancellation restores the old
// target automatically.
type StagedUpdateOptions struct {
	CandidatePath  string
	TargetPath     string
	ExpectedSHA256 string
	HealthCheck    func(context.Context, string) error
}

// StagedUpdateResult records the completed transaction. RolledBack is true
// when the new target failed its health check and the previous target restored.
type StagedUpdateResult struct {
	SHA256     string
	Committed  bool
	RolledBack bool
}

// ApplyStagedUpdate verifies a candidate, atomically replaces the target, then
// commits only after the health check succeeds. Candidate and target must be
// files on the same filesystem (the staging and backup files are target siblings).
func ApplyStagedUpdate(ctx context.Context, options StagedUpdateOptions) (StagedUpdateResult, error) {
	if ctx == nil {
		return StagedUpdateResult{}, fmt.Errorf("%w: staged update context is nil", ErrInvalidOptions)
	}
	if err := ctx.Err(); err != nil {
		return StagedUpdateResult{}, err
	}
	if strings.TrimSpace(options.CandidatePath) == "" || strings.TrimSpace(options.TargetPath) == "" {
		return StagedUpdateResult{}, fmt.Errorf("%w: staged update candidate and target paths are required", ErrInvalidOptions)
	}
	want, err := hex.DecodeString(strings.TrimPrefix(strings.TrimSpace(options.ExpectedSHA256), "sha256:"))
	if err != nil || len(want) != sha256.Size {
		return StagedUpdateResult{}, fmt.Errorf("%w: staged update expected SHA-256 is invalid", ErrInvalidOptions)
	}

	candidate, err := os.Open(options.CandidatePath)
	if err != nil {
		return StagedUpdateResult{}, fmt.Errorf("open staged update candidate: %w", err)
	}
	defer candidate.Close()
	candidateInfo, err := candidate.Stat()
	if err != nil {
		return StagedUpdateResult{}, fmt.Errorf("stat staged update candidate: %w", err)
	}
	if !candidateInfo.Mode().IsRegular() {
		return StagedUpdateResult{}, fmt.Errorf("staged update candidate must be a regular file")
	}
	target := filepath.Clean(options.TargetPath)
	if filepath.Clean(options.CandidatePath) == target {
		return StagedUpdateResult{}, fmt.Errorf("%w: staged update candidate equals target", ErrInvalidOptions)
	}
	directory := filepath.Dir(target)
	if err := os.MkdirAll(directory, 0755); err != nil {
		return StagedUpdateResult{}, fmt.Errorf("create staged update target directory: %w", err)
	}
	staged, err := os.CreateTemp(directory, ".gosx-update-stage-*")
	if err != nil {
		return StagedUpdateResult{}, fmt.Errorf("create staged update file: %w", err)
	}
	stagedPath := staged.Name()
	defer os.Remove(stagedPath)
	if err := staged.Chmod(candidateInfo.Mode().Perm()); err != nil {
		_ = staged.Close()
		return StagedUpdateResult{}, fmt.Errorf("set staged update permissions: %w", err)
	}
	hash := sha256.New()
	if _, err := io.Copy(io.MultiWriter(staged, hash), candidate); err != nil {
		_ = staged.Close()
		return StagedUpdateResult{}, fmt.Errorf("copy staged update candidate: %w", err)
	}
	if err := staged.Sync(); err != nil {
		_ = staged.Close()
		return StagedUpdateResult{}, fmt.Errorf("sync staged update candidate: %w", err)
	}
	if err := staged.Close(); err != nil {
		return StagedUpdateResult{}, fmt.Errorf("close staged update candidate: %w", err)
	}
	digest := hash.Sum(nil)
	if !equalUpdateDigest(digest, want) {
		return StagedUpdateResult{}, fmt.Errorf("staged update SHA-256 mismatch: got %s", hex.EncodeToString(digest))
	}
	if err := ctx.Err(); err != nil {
		return StagedUpdateResult{}, err
	}

	backup, err := os.CreateTemp(directory, ".gosx-update-backup-*")
	if err != nil {
		return StagedUpdateResult{}, fmt.Errorf("create staged update backup: %w", err)
	}
	backupPath := backup.Name()
	defer os.Remove(backupPath)
	backupInfo, statErr := os.Stat(target)
	if statErr == nil {
		if err := backup.Chmod(backupInfo.Mode().Perm()); err != nil {
			_ = backup.Close()
			return StagedUpdateResult{}, fmt.Errorf("set staged update backup permissions: %w", err)
		}
		oldFile, err := os.Open(target)
		if err != nil {
			_ = backup.Close()
			return StagedUpdateResult{}, fmt.Errorf("open previous update target: %w", err)
		}
		_, copyErr := io.Copy(backup, oldFile)
		closeErr := oldFile.Close()
		if copyErr != nil {
			_ = backup.Close()
			return StagedUpdateResult{}, fmt.Errorf("backup previous update target: %w", copyErr)
		}
		if closeErr != nil {
			_ = backup.Close()
			return StagedUpdateResult{}, fmt.Errorf("close previous update target: %w", closeErr)
		}
		if err := backup.Sync(); err != nil {
			_ = backup.Close()
			return StagedUpdateResult{}, fmt.Errorf("sync previous update backup: %w", err)
		}
		if err := backup.Close(); err != nil {
			return StagedUpdateResult{}, fmt.Errorf("close previous update backup: %w", err)
		}
	} else {
		if !errors.Is(statErr, os.ErrNotExist) {
			_ = backup.Close()
			return StagedUpdateResult{}, fmt.Errorf("stat previous update target: %w", statErr)
		}
		if err := backup.Close(); err != nil {
			return StagedUpdateResult{}, fmt.Errorf("close staged update backup: %w", err)
		}
		if err := os.Remove(backupPath); err != nil {
			return StagedUpdateResult{}, fmt.Errorf("prepare staged update backup: %w", err)
		}
		backupPath = ""
	}
	rollback := func(cause error) (StagedUpdateResult, error) {
		if backupPath != "" {
			if restoreErr := os.Rename(backupPath, target); restoreErr != nil {
				return StagedUpdateResult{SHA256: hex.EncodeToString(digest)}, fmt.Errorf("%v; restore previous update target: %w", cause, restoreErr)
			}
			backupPath = ""
		} else {
			_ = os.Remove(target)
		}
		return StagedUpdateResult{SHA256: hex.EncodeToString(digest), RolledBack: true}, cause
	}
	if err := os.Rename(stagedPath, target); err != nil {
		return StagedUpdateResult{}, fmt.Errorf("swap staged update into place: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return rollback(err)
	}
	if options.HealthCheck != nil {
		if err := options.HealthCheck(ctx, target); err != nil {
			return rollback(fmt.Errorf("staged update health check failed: %w", err))
		}
	}
	if err := ctx.Err(); err != nil {
		return rollback(err)
	}
	if backupPath != "" {
		if err := os.Remove(backupPath); err != nil {
			return StagedUpdateResult{SHA256: hex.EncodeToString(digest)}, fmt.Errorf("commit staged update but remove backup: %w", err)
		}
		backupPath = ""
	}
	return StagedUpdateResult{SHA256: hex.EncodeToString(digest), Committed: true}, nil
}

func equalUpdateDigest(a, b []byte) bool {
	if len(a) != len(b) {
		return false
	}
	var different byte
	for i := range a {
		different |= a[i] ^ b[i]
	}
	return different == 0
}

// StageSignedUpdate is a convenience wrapper around the explicitly staged
// update path. The accepted prompt is not proof that the candidate is the
// artifact advertised by the feed; callers must supply that signed artifact's
// expected SHA-256 in StagedUpdateOptions.
func (a *App) StageSignedUpdate(ctx context.Context, prompt UpdatePromptOptions, staged StagedUpdateOptions) (UpdatePromptResult, StagedUpdateResult, error) {
	result, err := a.OfferSignedUpdate(ctx, prompt)
	if err != nil || !result.Accepted {
		return result, StagedUpdateResult{}, err
	}
	applied, err := ApplyStagedUpdate(ctx, staged)
	return result, applied, err
}
