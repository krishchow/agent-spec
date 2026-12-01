package agentspec

import (
	"path"
	"strings"
)

// Paths. These reproduce node:path/posix, which the conformance cases pin. Package path (never
// path/filepath) is used, so the host OS has no say. path.Clean differs from Node's normalize in one
// way that matters here: Node keeps a trailing slash.

func nodeNormalize(value string) string {
	if value == "" {
		return "."
	}
	normal := path.Clean(value)
	if strings.HasSuffix(value, "/") && !strings.HasSuffix(normal, "/") {
		normal += "/"
	}
	return normal
}

// join joins the non-empty parts with "/" and normalizes. Unlike path.Join in other languages it
// never restarts at an absolute part: join("/h", "/abs") is "/h/abs".
func join(parts ...string) string {
	kept := make([]string, 0, len(parts))
	for _, part := range parts {
		if part != "" {
			kept = append(kept, part)
		}
	}
	if len(kept) == 0 {
		return "."
	}
	return nodeNormalize(strings.Join(kept, "/"))
}

func dirname(value string) string {
	if value == "" {
		return "."
	}
	stripped := strings.TrimRight(value, "/")
	if stripped == "" {
		return "/"
	}
	index := strings.LastIndexByte(stripped, '/')
	if index == -1 {
		return "."
	}
	head := strings.TrimRight(stripped[:index], "/")
	if head == "" {
		return "/"
	}
	return head
}

// normalize normalizes and drops any trailing slash. No symlink is resolved.
func normalize(value string) string {
	normal := nodeNormalize(value)
	if len(normal) > 1 && strings.HasSuffix(normal, "/") {
		return normal[:len(normal)-1]
	}
	return normal
}

// absolute: an environment value is usable only if it is set, non-empty and absolute.
func absolute(value string) bool {
	return strings.HasPrefix(value, "/")
}
