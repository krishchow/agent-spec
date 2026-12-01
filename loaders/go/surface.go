package agentspec

import "sort"

// Surface is one place a kind lives: a whole entry, or one section of a config file.
type Surface struct {
	Harness    string   `json:"harness"`
	ID         string   `json:"id"`
	Origin     EntryRef `json:"origin"`
	Shape      string   `json:"shape"`
	Path       string   `json:"path"`
	Candidates []string `json:"candidates"`
	Format     string   `json:"format"`
	// KeyPath is the section's literal key path. nil when the surface is a whole entry.
	KeyPath           []string   `json:"keyPath"`
	KeyPathAlternates [][]string `json:"keyPathAlternates,omitempty"`
	Layout            string     `json:"layout,omitempty"`
	Bundle            bool       `json:"bundle,omitempty"`
	Nested            bool       `json:"nested,omitempty"`
	// Install is empty when the surface is read by the harness but is not an install target.
	Install    string `json:"install,omitempty"`
	Confidence string `json:"confidence"`
	Deprecated bool   `json:"deprecated"`
}

// FindSurface says where one kind lives at one scope.
//
// It returns every section of that kind, plus every entry of that kind that has no section of that
// kind (a `settings` file whose sections are `mcp` and `hook` is still the settings surface; a `hook`
// file with a `hook` section is listed once, through the section). No confidence or deprecation
// filter is applied; each surface carries both. Install targets come first ("preferred", then
// "supported", then everything else), otherwise file order. The result is never nil.
func (s *Spec) FindSurface(harness, kind, scope string, env Env) ([]Surface, error) {
	all, err := s.resolveAll(harness, env)
	if err != nil {
		return nil, err
	}
	type ranked struct {
		surface Surface
		rank    int
	}
	found := []ranked{}
	for _, one := range all {
		if one.Scope != scope {
			continue
		}
		// Every surface gets its own slices: a caller may extend KeyPath or Candidates in place.
		base := func() Surface {
			return Surface{
				Harness:    one.Harness,
				ID:         one.ID,
				Origin:     one.Origin,
				Shape:      one.Shape,
				Path:       one.Path,
				Candidates: append([]string{}, one.Candidates...),
				Format:     one.Format,
				Confidence: one.Confidence,
				Deprecated: one.Deprecated,
			}
		}
		inSection := false
		for _, element := range one.sections {
			section := asObject(element)
			if section == nil || section["kind"] != any(kind) {
				continue
			}
			inSection = true
			surface := base()
			surface.KeyPath = stringsOf(section["keyPath"])
			surface.KeyPathAlternates = alternatesOf(section["keyPathAlternates"])
			surface.Install = asString(section["install"])
			found = append(found, ranked{surface, rankOf(installRank, section["install"], noInstallRank)})
		}
		if !inSection && one.Kind == kind {
			surface := base()
			surface.Layout, surface.Bundle, surface.Nested = one.Layout, one.Bundle, one.Nested
			surface.Install = one.Install
			found = append(found, ranked{surface, rankOf(installRank, one.Install, noInstallRank)})
		}
	}
	// Stable, so file order is kept within each rank.
	sort.SliceStable(found, func(a, b int) bool { return found[a].rank < found[b].rank })
	surfaces := make([]Surface, len(found))
	for index, one := range found {
		surfaces[index] = one.surface
	}
	return surfaces, nil
}
