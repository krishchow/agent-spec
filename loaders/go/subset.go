package agentspec

import (
	"encoding/json"
	"slices"
	"sort"
)

// SubsetOptions selects what Subset keeps.
type SubsetOptions struct {
	// Harnesses lists the ids to keep. nil keeps all. An unknown id is an error.
	Harnesses []string
	// Kinds lists the kinds to keep. nil keeps all.
	Kinds []string
}

// Subset returns a smaller, self-contained copy of the spec, for embedding.
//
// An entry is kept when its own kind is listed (for a ref, its target's kind) or when one of its
// sections has a listed kind, so ResolvePaths with that kind and FindSurface answer as they do on the
// full spec for every kept harness and listed kind. Kept entries are not trimmed.
//
// What else changes:
//   - An entry referenced by a kept ref is kept too. If its harness was not asked for, that harness
//     appears holding only such entries (and its roots), so refs keep resolving.
//   - `unsupported` rows are limited to Kinds.
//   - `encodings` is limited to the ones a kept entry's `keyedBy` names; Encode fails for the others.
//   - RelocatingVars of the result covers only what was kept.
//
// The receiver is not modified and the result shares nothing with it.
func (s *Spec) Subset(options SubsetOptions) (*Spec, error) {
	all := s.harnesses()
	wanted := options.Harnesses
	if wanted == nil {
		wanted = s.HarnessIDs()
	}
	for _, id := range slices.Sorted(slices.Values(wanted)) {
		if _, err := s.harness(id); err != nil {
			return nil, err
		}
	}
	listed := func(kind any) bool {
		name, ok := kind.(string)
		return ok && slices.Contains(options.Kinds, name)
	}
	keep := func(entry object) bool {
		if entry == nil {
			return false
		}
		if options.Kinds == nil {
			return true
		}
		definition := entry
		if isRef(entry) {
			found := s.refTarget(entry)
			if found.entry == nil || isRef(found.entry) {
				return false
			}
			definition = found.entry
		}
		if listed(definition["kind"]) {
			return true
		}
		for _, section := range asList(definition["sections"]) {
			if listed(asObject(section)["kind"]) {
				return true
			}
		}
		return false
	}

	kept := map[string]map[int]bool{} // harness id -> indexes into its paths
	for _, id := range wanted {
		indexes := map[int]bool{}
		for index, entry := range asList(asObject(all[id])["paths"]) {
			if keep(asObject(entry)) {
				indexes[index] = true
			}
		}
		kept[id] = indexes
	}
	// Pull in ref targets. Targets are never refs themselves (one hop), so one pass is enough.
	for _, id := range wanted {
		paths := asList(asObject(all[id])["paths"])
		indexes := make([]int, 0, len(kept[id]))
		for index := range kept[id] {
			indexes = append(indexes, index)
		}
		sort.Ints(indexes)
		for _, index := range indexes {
			entry := asObject(paths[index])
			if !isRef(entry) {
				continue
			}
			found := s.refTarget(entry)
			if found.owner == nil || found.entry == nil {
				continue
			}
			if kept[found.harnessID] == nil {
				kept[found.harnessID] = map[int]bool{}
			}
			kept[found.harnessID][found.index] = true
		}
	}

	harnesses := object{}
	raw := map[string][]json.RawMessage{}
	used := map[string]bool{}
	for id, indexes := range kept {
		harness := asObject(deepCopy(all[id]))
		sourcePaths := asList(harness["paths"])
		sourceRaw := s.raw[id]
		paths := []any{}
		var rawPaths []json.RawMessage
		for index, entry := range sourcePaths {
			if !indexes[index] {
				continue
			}
			paths = append(paths, entry)
			if len(sourceRaw) == len(sourcePaths) {
				rawPaths = append(rawPaths, slices.Clone(sourceRaw[index]))
			}
			for _, key := range asList(asObject(entry)["keyedBy"]) {
				if encoding, ok := asObject(key)["encoding"].(string); ok {
					used[encoding] = true
				}
			}
		}
		harness["paths"] = paths
		if rows, ok := harness["unsupported"].([]any); ok && options.Kinds != nil {
			limited := []any{}
			for _, row := range rows {
				if listed(asObject(row)["kind"]) {
					limited = append(limited, row)
				}
			}
			harness["unsupported"] = limited
		}
		harnesses[id] = harness
		if len(rawPaths) == len(paths) {
			raw[id] = rawPaths
		}
	}

	doc := object{}
	for key, value := range s.doc {
		if key != "harnesses" && key != "encodings" {
			doc[key] = deepCopy(value)
		}
	}
	encodings := object{}
	for name, definition := range s.encodings() {
		if used[name] {
			encodings[name] = deepCopy(definition)
		}
	}
	doc["encodings"] = encodings
	doc["harnesses"] = harnesses
	return &Spec{doc: doc, raw: raw}, nil
}
