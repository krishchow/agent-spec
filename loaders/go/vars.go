package agentspec

import (
	"slices"
	"strings"
	"unicode/utf16"
)

func rootName(loc object) (string, bool) {
	base, ok := loc["base"].(string)
	if !ok || !strings.HasPrefix(base, rootPrefix) {
		return "", false
	}
	return base[len(rootPrefix):], true
}

func rootVars(harness object, name, scope string, out map[string]bool, seen []string) {
	if slices.Contains(seen, name) {
		return
	}
	for _, element := range asList(rootChain(harness, name, scope)) {
		loc := asObject(element)
		if variable, ok := loc["env"].(string); ok {
			out[variable] = true
		}
		if next, ok := rootName(loc); ok {
			rootVars(harness, next, scope, out, append(slices.Clone(seen), name))
		}
	}
}

// chainVars collects the variables of one chain. Roots are followed only where a scope is known (a
// ref target's chain); a harness's own roots are all collected directly.
func chainVars(harness object, locs any, scope any, out map[string]bool) {
	for _, element := range asList(locs) {
		loc := asObject(element)
		if variable, ok := loc["env"].(string); ok {
			out[variable] = true
		}
		if scope == nil {
			continue
		}
		if name, ok := rootName(loc); ok {
			rootVars(harness, name, asString(scope), out, nil)
		}
	}
}

// RelocatingVars lists every variable named by an `env` candidate that can move a harness's
// locations, sorted and unique.
//
// It covers the harness's roots, entries and `cli.installPaths`, and for a ref entry without its own
// `at`, the target's chain and the roots it goes through. The XDG_*_HOME variables behind the `xdg-*`
// bases are not included. An unknown harness id, the empty string included, is ErrUnknownHarness; the
// union over all harnesses is AllRelocatingVars. The result is never nil.
func (s *Spec) RelocatingVars(harness string) ([]string, error) {
	return s.relocatingVars([]string{harness})
}

// AllRelocatingVars is the union of RelocatingVars over every harness of the spec: what the other
// loaders return when no harness is passed. It fails only on a harness that is not a non-empty object.
func (s *Spec) AllRelocatingVars() ([]string, error) {
	return s.relocatingVars(s.HarnessIDs())
}

func (s *Spec) relocatingVars(ids []string) ([]string, error) {
	out := map[string]bool{}
	for _, id := range ids {
		owner, err := s.harness(id)
		if err != nil {
			return nil, err
		}
		for _, perScope := range asObject(owner["roots"]) {
			for _, locs := range asObject(perScope) {
				chainVars(owner, locs, nil, out)
			}
		}
		chainVars(owner, asObject(owner["cli"])["installPaths"], nil, out)
		for _, element := range asList(owner["paths"]) {
			entry := asObject(element)
			if truthy(entry["at"]) {
				chainVars(owner, entry["at"], nil, out)
				continue
			}
			if !isRef(entry) {
				continue
			}
			found := s.refTarget(entry)
			if found.owner != nil && found.entry != nil && !isRef(found.entry) {
				chainVars(found.owner, found.entry["at"], found.entry["scope"], out)
			}
		}
	}
	names := make([]string, 0, len(out))
	for name := range out {
		names = append(names, name)
	}
	// Same order as JavaScript's default sort: by UTF-16 code unit.
	slices.SortFunc(names, func(a, b string) int {
		return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b)))
	})
	return names, nil
}

// Unsupported is why a harness has no location for a kind at a scope.
type Unsupported struct {
	Reason string `json:"reason"`
	// Use names the kind to use instead, when the harness says so.
	Use string `json:"use,omitempty"`
}

// UnsupportedReason returns the first `unsupported` row of the harness with that kind whose scopes
// include scope, or nil when the harness does not say.
func (s *Spec) UnsupportedReason(harness, kind, scope string) (*Unsupported, error) {
	owner, err := s.harness(harness)
	if err != nil {
		return nil, err
	}
	for _, element := range asList(owner["unsupported"]) {
		row := asObject(element)
		if row["kind"] == any(kind) && slices.Contains(asList(row["scopes"]), any(scope)) {
			return &Unsupported{Reason: asString(row["reason"]), Use: asString(row["use"])}, nil
		}
	}
	return nil, nil
}
