package main

import (
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"m31labs.dev/gosx/internal/bundlepolicy"
	"m31labs.dev/gosx/internal/httpcompress"
	"m31labs.dev/gosx/internal/mediatype"
)

// writeTextSidecars uses the same Brotli 11 and gzip 9 writers as runtime
// assets. Only useful variants are retained; originals remain deployable.
func writeTextSidecars(root string, policy bundlepolicy.Config) error {
	if _, err := os.Stat(root); os.IsNotExist(err) {
		return nil
	}
	var tasks []func() error
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if !entry.Type().IsRegular() {
			return nil
		}
		ext := strings.ToLower(filepath.Ext(path))
		if ext == ".br" || ext == ".gz" {
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		policyPath := "public/" + filepath.ToSlash(rel)
		if bundlepolicy.IsExcluded(policyPath, policy.Exclude) {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if info.Size() < httpcompress.MinimumSize {
			return nil
		}
		contentType := mediatype.ForServing(ext)
		if contentType == "" {
			file, err := os.Open(path)
			if err != nil {
				return err
			}
			var prefix [512]byte
			n, readErr := file.Read(prefix[:])
			closeErr := file.Close()
			if readErr != nil {
				return readErr
			}
			if closeErr != nil {
				return closeErr
			}
			contentType = http.DetectContentType(prefix[:n])
		}
		if !httpcompress.Compressible(contentType) {
			return nil
		}
		tasks = append(tasks, func() error {
			data, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			if err := writeAllowedSidecars(path, policyPath, data, policy); err != nil {
				return fmt.Errorf("compress %s: %w", path, err)
			}
			return nil
		})
		return nil
	})
	if err != nil {
		return err
	}
	for _, err := range runRuntimeBuildTasks(tasks) {
		if err != nil {
			return err
		}
	}
	return nil
}

// writeAllowedSidecars writes the sidecars of one file and removes those that
// the policy excludes.
func writeAllowedSidecars(path, policyPath string, data []byte, policy bundlepolicy.Config) error {
	noBrotli := bundlepolicy.IsExcluded(policyPath+".br", policy.Exclude)
	noGzip := bundlepolicy.IsExcluded(policyPath+".gz", policy.Exclude)
	if !noBrotli && !noGzip {
		return writeSidecarsIfSmaller(path, data)
	}
	for _, variant := range []struct {
		ext      string
		excluded bool
		write    func(string, []byte) error
	}{{".br", noBrotli, writeBrotliSidecarIfSmaller}, {".gz", noGzip, writeGzipSidecarIfSmaller}} {
		write := variant.write
		if variant.excluded {
			write = func(path string, _ []byte) error { return removeFileIfExists(path + variant.ext) }
		}
		if err := write(path, data); err != nil {
			return err
		}
	}
	return nil
}
