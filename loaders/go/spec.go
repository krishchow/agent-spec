// Package agentspec is the agent-spec reference loader for Go.
//
// It mirrors the TypeScript loader in loaders/ts/src and the Python loader in
// loaders/python/agent_spec.py, and must pass every case in conformance/cases/*.json. The semantics
// are written down in conformance/README.md.
//
//	Python / TypeScript            Go
//	parse_spec / parseSpec         Parse
//	resolve_cli_candidates / resolveCliCandidates (*Spec).ResolveCLICandidates
//	resolve_root / resolveRoot     (*Spec).ResolveRoot
//	resolve_paths / resolvePaths   (*Spec).ResolvePaths
//	find_surface / findSurface     (*Spec).FindSurface
//	item_path / itemPath           ResolvedPath.ItemPath
//	encode                         (*Spec).Encode
//	relocating_vars                (*Spec).RelocatingVars, (*Spec).AllRelocatingVars
//	unsupported_reason             (*Spec).UnsupportedReason
//	subset (Python only)           (*Spec).Subset
//
// The package is pure. It reads no file, no process environment and no working directory: Parse takes
// bytes, and everything a path depends on is passed in an Env. Paths use POSIX semantics on every
// host. Windows candidates are filtered by `os` but never resolved with Windows rules.
//
// Standard library only. A *Spec is immutable after Parse and safe for concurrent use; results share
// no memory with it.
package agentspec

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"sort"
	"strings"
)

// SpecMajor is the only spec major this loader reads.
const SpecMajor = 1

// Errors. Every error this package returns wraps exactly one of them, so callers test with errors.Is.
var (
	// ErrInvalidSpec: the document is not JSON or does not have the top-level shape of a spec.
	ErrInvalidSpec = errors.New("agent-spec: invalid spec")
	// ErrUnsupportedVersion: the specVersion major is not SpecMajor.
	ErrUnsupportedVersion = errors.New("agent-spec: unsupported specVersion")
	// ErrUnknownHarness: the spec has no harness with that id.
	ErrUnknownHarness = errors.New("agent-spec: unknown harness")
	// ErrInvalidEnv: Env.Home is empty.
	ErrInvalidEnv = errors.New("agent-spec: env.home must be a non-empty string")
	// ErrRootCycle: a root refers to itself through `root:` bases.
	ErrRootCycle = errors.New("agent-spec: root cycle")
	// ErrNotItems: ItemPath was asked about an entry that is not an `items` entry with a template layout.
	ErrNotItems = errors.New("agent-spec: not an items entry")
	// ErrInvalidValue: a layout placeholder has no value, or its value is not a single path segment.
	ErrInvalidValue = errors.New("agent-spec: invalid placeholder value")
	// ErrUnknownEncoding: the spec's `encodings` does not declare that name.
	ErrUnknownEncoding = errors.New("agent-spec: unknown encoding")
	// ErrEncodingNotImplemented: the spec declares the encoding but this loader cannot apply it.
	ErrEncodingNotImplemented = errors.New("agent-spec: encoding not implemented by this loader")
)

// object is a decoded JSON object. The spec is held as decoded JSON, not as typed structs, so that
// fields and enum values from a newer minor version survive and are skipped by exact membership tests
// exactly as the other two loaders skip them.
type object = map[string]any

// Spec is a parsed spec: the shape of bundle/harnesses.json.
type Spec struct {
	doc object
	// raw holds, per harness id, the original bytes of each element of its `paths`, index-aligned
	// with the decoded array. Absent for a harness whose bytes could not be split that way.
	raw map[string][]json.RawMessage
}

var versionPattern = regexp.MustCompile(`^[0-9]+(\.|\z)`)

// Parse checks that data is a spec this loader can read.
//
// Only the version and the top-level shape are checked: `specVersion` must be a string whose major is
// SpecMajor, `harnesses` must be an object, and `encodings` must be an object when present (it
// defaults to none). Data is validated by the JSON Schema and the invariant linter at authoring time;
// unknown fields and enum values are tolerated here and at resolve time. data is not retained.
func Parse(data []byte) (*Spec, error) {
	value, err := decode(data)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidSpec, err)
	}
	doc, ok := value.(object)
	if !ok {
		return nil, fmt.Errorf("%w: a spec must be an object", ErrInvalidSpec)
	}
	version, ok := doc["specVersion"].(string)
	if !ok || !versionPattern.MatchString(version) {
		return nil, fmt.Errorf("%w: a spec needs a specVersion string", ErrInvalidSpec)
	}
	digits := version
	if dot := strings.IndexByte(version, '.'); dot >= 0 {
		digits = version[:dot]
	}
	// Compared as text so that a major too large for an int is refused, not wrapped.
	if major := strings.TrimLeft(digits, "0"); major != fmt.Sprint(SpecMajor) {
		return nil, fmt.Errorf("%w: %s (this loader reads %d.x)", ErrUnsupportedVersion, version, SpecMajor)
	}
	if _, ok := doc["harnesses"].(object); !ok {
		return nil, fmt.Errorf("%w: a spec needs a harnesses object", ErrInvalidSpec)
	}
	if encodings, present := doc["encodings"]; !present {
		doc["encodings"] = object{}
	} else if _, ok := encodings.(object); !ok {
		return nil, fmt.Errorf("%w: encodings must be an object", ErrInvalidSpec)
	}
	return &Spec{doc: doc, raw: splitEntries(data)}, nil
}

func decode(data []byte) (any, error) {
	decoder := json.NewDecoder(bytes.NewReader(data))
	// Numbers keep their text, so Subset and the pass-through fields write them back unchanged.
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return nil, err
	}
	if _, err := decoder.Token(); err != io.EOF {
		return nil, errors.New("more than one JSON value")
	}
	return value, nil
}

// splitEntries cuts the original bytes of every harness's `paths` elements out of a spec document.
// It never fails: whatever does not have the expected shape is left out.
//
// Every level is cut through a map, never a struct: encoding/json matches struct fields without
// regard to case, so a struct tagged `paths` would also take a key spelled `Paths` and hand back the
// bytes of a different array than the one the decoded document holds. Map keys are exact, and a
// repeated key keeps its last value in both decodes.
func splitEntries(data []byte) map[string][]json.RawMessage {
	out := map[string][]json.RawMessage{}
	var top map[string]json.RawMessage
	if json.Unmarshal(data, &top) != nil {
		return out
	}
	var harnesses map[string]json.RawMessage
	if json.Unmarshal(top["harnesses"], &harnesses) != nil {
		return out
	}
	for id, harnessBytes := range harnesses {
		var harness map[string]json.RawMessage
		if json.Unmarshal(harnessBytes, &harness) != nil {
			continue
		}
		var paths []json.RawMessage
		if json.Unmarshal(harness["paths"], &paths) == nil && paths != nil {
			out[id] = paths
		}
	}
	return out
}

// Version is the spec's `specVersion`.
func (s *Spec) Version() string {
	version, _ := s.doc["specVersion"].(string)
	return version
}

// HarnessIDs lists the ids of the spec's harnesses, sorted.
func (s *Spec) HarnessIDs() []string {
	ids := make([]string, 0, len(s.harnesses()))
	for id := range s.harnesses() {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

// HarnessJSON is one harness as JSON, for reading what the loader has no operation for (`label`,
// `cli.names`, `sources`). ok is false for an unknown id. Object keys are sorted; the content equals
// the source file.
func (s *Spec) HarnessJSON(id string) (data json.RawMessage, ok bool) {
	harness, ok := s.harnesses()[id]
	if !ok {
		return nil, false
	}
	return marshal(harness), true
}

// MarshalJSON writes the spec in bundle shape. Parse reads it back. Object keys are sorted.
func (s *Spec) MarshalJSON() ([]byte, error) {
	return marshal(s.doc), nil
}

func (s *Spec) harnesses() object {
	return asObject(s.doc["harnesses"])
}

func (s *Spec) encodings() object {
	return asObject(s.doc["encodings"])
}

// harness returns a harness by id. As in the other loaders, an empty harness object counts as missing.
func (s *Spec) harness(id string) (object, error) {
	harness := asObject(s.harnesses()[id])
	if len(harness) == 0 {
		return nil, fmt.Errorf("%w %q", ErrUnknownHarness, id)
	}
	return harness, nil
}

// rawEntry is the original bytes of entry `index` of a harness, or a re-encoding of the decoded entry
// when the original bytes are not available. The result is a fresh copy.
func (s *Spec) rawEntry(harnessID string, index int, entry object) json.RawMessage {
	if raws := s.raw[harnessID]; index < len(raws) && len(raws) == len(asList(asObject(s.harnesses()[harnessID])["paths"])) {
		return bytes.Clone(raws[index])
	}
	return marshal(entry)
}

// --------------------------------------------------------------------------------------------------
// Decoded JSON helpers
// --------------------------------------------------------------------------------------------------

func asObject(value any) object {
	out, _ := value.(object)
	return out
}

func asList(value any) []any {
	out, _ := value.([]any)
	return out
}

func asString(value any) string {
	out, _ := value.(string)
	return out
}

// stringsOf converts a JSON array to its string elements. nil for anything that is not an array, and
// an empty non-nil slice for an empty array, so the two stay apart when written as JSON.
func stringsOf(value any) []string {
	list, ok := value.([]any)
	if !ok {
		return nil
	}
	out := make([]string, 0, len(list))
	for _, element := range list {
		if text, ok := element.(string); ok {
			out = append(out, text)
		}
	}
	return out
}

func deepCopy(value any) any {
	switch typed := value.(type) {
	case object:
		out := make(object, len(typed))
		for key, element := range typed {
			out[key] = deepCopy(element)
		}
		return out
	case []any:
		out := make([]any, len(typed))
		for index, element := range typed {
			out[index] = deepCopy(element)
		}
		return out
	default:
		return value
	}
}

// marshal encodes decoded JSON. It cannot fail for values that came out of decode.
func marshal(value any) json.RawMessage {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return json.RawMessage("null")
	}
	return bytes.TrimRight(buffer.Bytes(), "\n")
}
