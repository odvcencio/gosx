package scenechunks

import "strings"

// FilesAttr lists the chunks a page uses in one attribute of the scene script:
// the start their addresses share, then each file, separated by commas. It ends
// in -url, so whatever rewrites the start of a page address rewrites it too.
const FilesAttr = "data-gosx-scene3d-files-url"

const filesStem = "bootstrap-feature-scene3d-"

// FileList builds the value of FilesAttr.
type FileList struct {
	start string
	files []string
}

// FilesBeside returns a list of the chunks that sit beside the scene script.
// With no script address the first chunk added sets the start.
func FilesBeside(script string) FileList {
	at := strings.LastIndexByte(script, '/') + 1
	if at == 0 {
		return FileList{}
	}
	return FileList{start: script[:at] + filesStem}
}

// Add lists the address of a chunk and reports whether it could. An address
// with another directory or file name needs an attribute of its own.
func (l *FileList) Add(key, url string) bool {
	at := strings.LastIndex(url, "/"+filesStem) + 1
	if at == 0 && !strings.HasPrefix(url, filesStem) || strings.ContainsAny(url, ",?#% \t\r\n") {
		return false
	}
	start, file := url[:at+len(filesStem)], url[at+len(filesStem):]
	if !strings.HasPrefix(file, key+".") || !strings.HasSuffix(file, ".js") || l.start != "" && start != l.start {
		return false
	}
	l.start, l.files = start, append(l.files, file)
	return true
}

// Value returns the attribute value, or "" when nothing is listed.
func (l *FileList) Value() string {
	if len(l.files) == 0 {
		return ""
	}
	return l.start + "," + strings.Join(l.files, ",")
}

// SplitFiles returns the addresses a FilesAttr value lists. Any other value is
// one address and returns as it is.
func SplitFiles(value string) []string {
	start, files, ok := strings.Cut(value, ",")
	if !ok || !strings.HasSuffix(start, filesStem) {
		return []string{value}
	}
	addresses := strings.Split(files, ",")
	for i := range addresses {
		addresses[i] = start + addresses[i]
	}
	return addresses
}
