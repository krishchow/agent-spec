package agentspec

import (
	"fmt"
	"strings"
)

var implementations = map[string]func(string) string{
	"identity":       func(value string) string { return value },
	"claude-path-v1": claudePathV1,
}

// claudePathV1 replaces every UTF-16 code unit outside [A-Za-z0-9] with "-".
//
// A Go string is UTF-8, so the code units are counted per code point: one for a code point in the
// Basic Multilingual Plane, two (a surrogate pair, hence two dashes) for one above U+FFFF. A byte
// that is not valid UTF-8 decodes as U+FFFD and yields one dash, which is also what a lone surrogate
// yields in the other loaders.
func claudePathV1(value string) string {
	var out strings.Builder
	out.Grow(len(value))
	for _, char := range value {
		switch {
		case char >= 'A' && char <= 'Z', char >= 'a' && char <= 'z', char >= '0' && char <= '9':
			out.WriteRune(char)
		case char > 0xFFFF:
			out.WriteString("--")
		default:
			out.WriteByte('-')
		}
	}
	return out.String()
}

// Encode applies a named encoding.
//
// It fails with ErrUnknownEncoding when the name is not declared in the spec's `encodings`, and with
// ErrEncodingNotImplemented when it is declared but this loader has no implementation for it.
func (s *Spec) Encode(encoding, value string) (string, error) {
	if _, declared := s.encodings()[encoding]; !declared {
		return "", fmt.Errorf("%w %q", ErrUnknownEncoding, encoding)
	}
	implementation, ok := implementations[encoding]
	if !ok {
		return "", fmt.Errorf("%w: %q", ErrEncodingNotImplemented, encoding)
	}
	return implementation(value), nil
}
