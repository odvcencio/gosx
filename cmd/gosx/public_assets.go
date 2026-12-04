package main

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// Hash the staged stylesheets, after bundle policy has filtered public files.
// Keep each copy in the source directory to preserve relative url() imports,
// with .br and .gz copies the public file server sends without compressing
// per request.
func stagePublicStylesheets(publicDir string) (map[string]HashedAsset, error) {
	assets := make(map[string]HashedAsset)
	err := filepath.WalkDir(publicDir, func(file string, entry fs.DirEntry, err error) error {
		if os.IsNotExist(err) && file == publicDir {
			return nil
		}
		if err != nil {
			return err
		}
		if !entry.Type().IsRegular() || !strings.EqualFold(filepath.Ext(file), ".css") {
			return nil
		}
		data, err := os.ReadFile(file)
		if err != nil {
			return err
		}
		ext := filepath.Ext(file)
		asset, err := writeHashed(filepath.Dir(file), strings.TrimSuffix(entry.Name(), ext), ext, data)
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(publicDir, file)
		if err != nil {
			return err
		}
		asset.File = filepath.ToSlash(filepath.Join(filepath.Dir(rel), asset.File))
		assets["/"+filepath.ToSlash(rel)] = asset
		return nil
	})
	return assets, err
}
