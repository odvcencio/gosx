package gltfedit

// StripEmbeddedImages walks the document's images array and clears BufferView
// on any embedded image where rewrite returns strip=true, setting img.URI and
// optional img.MimeType instead. Because WriteGLB garbage-collects unreachable
// buffer views, any binary payload no longer referenced by accessors or images
// is dropped automatically on encode.
func (d *Document) StripEmbeddedImages(rewrite func(index int, mimeType, name string) (uri, newMimeType string, strip bool)) (int, error) {
	if rewrite == nil {
		return 0, nil
	}
	var images []image
	ok, err := d.Section("images", &images)
	if err != nil || !ok || len(images) == 0 {
		return 0, err
	}
	stripped := 0
	for i := range images {
		if images[i].BufferView == nil {
			continue
		}
		uri, newMimeType, strip := rewrite(i, images[i].MimeType, images[i].Name)
		if !strip {
			continue
		}
		images[i].BufferView = nil
		images[i].URI = uri
		if newMimeType != "" {
			images[i].MimeType = newMimeType
		}
		stripped++
	}
	if stripped == 0 {
		return 0, nil
	}
	if err := setSection(d.root, "images", images); err != nil {
		return 0, err
	}
	return stripped, nil
}
