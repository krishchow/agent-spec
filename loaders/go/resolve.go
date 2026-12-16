package agentspec

import (
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"
)

// Env is everything resolution depends on. The loader never reads the process environment or the
// filesystem: the caller decides what to pass.
type Env struct {
	// Home is required and non-empty. It is used as given: pass an absolute path to get absolute
	// results; a symbolic value such as "~" is carried through unchanged.
	Home string
	// ProjectRoot is the project directory. Empty means no project: project-scope entries are omitted.
	ProjectRoot string
	// Vars holds the variables to honour (CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME, ...). A variable applies
	// only if it is present, non-empty and absolute (starts with "/"). nil honours none. To honour the
	// real environment, copy the names RelocatingVars reports out of it.
	Vars map[string]string
	// Platform is "darwin", "linux" or "win32", the names the spec's `os` lists use. See Platform.
	Platform string
	// Exists stands in for the filesystem. Without it a `when: "exists"` candidate is never chosen.
	Exists func(path string) bool
}

// Platform maps a Go GOOS name to the platform name the spec uses: "windows" is "win32"; every other
// name, including "darwin" and "linux", is returned unchanged. Pass runtime.GOOS.
func Platform(goos string) string {
	if goos == "windows" {
		return "win32"
	}
	return goos
}

// Filter narrows ResolvePaths. The zero value keeps every entry that is at least `observed` and not
// deprecated.
type Filter struct {
	// Scope, Kind, Class and Access each list the accepted values. nil accepts all; an empty non-nil
	// slice accepts none. Kind matches the entry's own kind, not the kinds of its sections.
	Scope  []string
	Kind   []string
	Class  []string
	Access []string
	// Installable, when set: true keeps entries that are install targets themselves or through a
	// section, false keeps the rest.
	Installable *bool
	// MinConfidence is "documented", "observed" or "unverified". Empty, or a value this loader does
	// not know, means "observed".
	MinConfidence string
	// IncludeDeprecated keeps deprecated entries, in file order.
	IncludeDeprecated bool
}

// EntryRef names one entry of one harness.
type EntryRef struct {
	Harness string `json:"harness"`
	ID      string `json:"id"`
}

// Section is one surface inside a config file.
type Section struct {
	Kind              string     `json:"kind"`
	KeyPath           []string   `json:"keyPath"`
	KeyPathAlternates [][]string `json:"keyPathAlternates,omitempty"`
	Install           string     `json:"install,omitempty"`
}

// KeyedBy says what one layout placeholder stands for and how its value is encoded.
type KeyedBy struct {
	Segment  string `json:"segment"`
	Identity string `json:"identity"`
	Encoding string `json:"encoding"`
}

// ResolvedPath is one location of a harness, resolved in an Env. Its JSON form uses the TypeScript
// loader's field names. Enum-valued fields are strings: a value from a newer minor version of the
// spec is carried as it is written.
type ResolvedPath struct {
	Harness string `json:"harness"`
	ID      string `json:"id"`
	// Origin differs from Harness/ID for ref entries: it names the entry that owns the location.
	Origin     EntryRef `json:"origin"`
	Kind       string   `json:"kind"`
	NativeName string   `json:"nativeName,omitempty"`
	Scope      string   `json:"scope"`
	// Class is "secret" when the entry states a class this loader does not know.
	Class  string `json:"class"`
	Access string `json:"access"`
	Shape  string `json:"shape"`
	Format string `json:"format"`
	// Path is the chosen path. Absolute whenever Env.Home and Env.ProjectRoot are.
	Path string `json:"path"`
	// Candidates lists every candidate whose `os`, `env` and base resolve, in order, whether or not
	// its `when` holds.
	Candidates []string `json:"candidates"`
	Layout     string   `json:"layout,omitempty"`
	Bundle     bool     `json:"bundle,omitempty"`
	Nested     bool     `json:"nested,omitempty"`
	// Globs are derived from Path, Shape and Layout. The item glob of a store also matches its index
	// file; leaving the index out of a listing is the consumer's job.
	Globs    []string  `json:"globs"`
	Sections []Section `json:"sections"`
	// Install is "preferred" or "supported" on an install target, empty otherwise.
	Install string    `json:"install,omitempty"`
	KeyedBy []KeyedBy `json:"keyedBy"`
	// Session, Index, Frontmatter and Database are the entry's fields of those names (a ref's come from
	// its target), passed through and never interpreted here. The three JSON values are re-encoded:
	// equal to what the entry states, with sorted keys. Empty when the entry states none. SessionSpec,
	// FrontmatterSpec and DatabaseSpec decode them.
	Session     json.RawMessage `json:"session,omitempty"`
	Index       string          `json:"index,omitempty"`
	Frontmatter json.RawMessage `json:"frontmatter,omitempty"`
	Database    json.RawMessage `json:"database,omitempty"`
	// MayContainSecrets is true when the entry (or a ref's target) says the file can hold tokens.
	MayContainSecrets bool   `json:"mayContainSecrets,omitempty"`
	Confidence        string `json:"confidence"`
	Deprecated        bool   `json:"deprecated"`

	// Raw is the entry exactly as the spec document states it, byte for byte, for reading fields this
	// loader does not type. For a ref entry it is the ref itself ({"id", "ref", "access", ...}).
	Raw json.RawMessage `json:"-"`
	// Definition is the entry that describes the location: Raw for an ordinary entry, the target's
	// bytes for a ref. This is where `layout`, `session`, `index`, `frontmatter`, `database` and any
	// field from a newer spec version are found.
	Definition json.RawMessage `json:"-"`
}

// Closed sets of the v1 schema. An entry using a value outside them comes from a newer minor version
// of the spec and is skipped, never an error.
var (
	kinds = []string{
		"instruction", "rule", "skill", "agent", "command", "output-style", "hook", "script", "mcp",
		"settings", "policy", "plugin", "transcript", "history", "log", "memory", "state", "credentials",
		"cache",
	}
	scopes  = []string{"user", "project", "managed", "project-local"}
	shapes  = []string{"file", "dir", "items"}
	classes = []string{"authored", "accumulated", "config", "cache", "secret"}
	xdg     = map[string][2]string{
		"xdg-config": {"XDG_CONFIG_HOME", ".config"},
		"xdg-data":   {"XDG_DATA_HOME", ".local/share"},
		"xdg-state":  {"XDG_STATE_HOME", ".local/state"},
		"xdg-cache":  {"XDG_CACHE_HOME", ".cache"},
	}
	confidenceRank = map[string]int{"unverified": 0, "observed": 1, "documented": 2}
	installRank    = map[string]int{"preferred": 0, "supported": 1}
	placeholder    = regexp.MustCompile(`\{([^{}]*)\}`)
)

const (
	observedRank = 1
	// An install value this loader does not know (a newer minor version) sorts after the known ones.
	noInstallRank = 2
	rootPrefix    = "root:"
)

// truthy is the test the other two loaders apply to optional fields (`at`, `path`, `nested`,
// `bundle`): absent, null, false, 0, "" and empty containers do not count.
func truthy(value any) bool {
	switch typed := value.(type) {
	case nil:
		return false
	case bool:
		return typed
	case string:
		return typed != ""
	case json.Number:
		number, err := typed.Float64()
		return err != nil || number != 0
	case []any:
		return len(typed) > 0
	case object:
		return len(typed) > 0
	default:
		return true
	}
}

func knownBase(base any) bool {
	name, ok := base.(string)
	if !ok {
		return false
	}
	if name == "home" || name == "project" || name == "system" || strings.HasPrefix(name, rootPrefix) {
		return true
	}
	_, isXDG := xdg[name]
	return isXDG
}

func wellFormed(chain any) bool {
	list, ok := chain.([]any)
	if !ok {
		return false
	}
	for _, element := range list {
		loc, ok := element.(object)
		if !ok {
			return false
		}
		if loc["env"] == nil && !knownBase(loc["base"]) {
			return false
		}
	}
	return true
}

func rootChain(harness object, name, scope string) any {
	return asObject(asObject(harness["roots"])[name])[scope]
}

func checkEnv(env Env) error {
	if env.Home == "" {
		return ErrInvalidEnv
	}
	return nil
}

func platformListed(platforms any, platform string) bool {
	switch typed := platforms.(type) {
	case []any:
		return slices.Contains(typed, any(platform))
	case string:
		return strings.Contains(typed, platform)
	default:
		return false
	}
}

// chain is the outcome of one candidate chain: the chosen path, if any, and every candidate that
// resolves, in order.
type chain struct {
	path       string
	chosen     bool
	candidates []string
}

func resolveChain(harness object, locs any, scope string, env Env, seen []string) (chain, error) {
	out := chain{candidates: []string{}}
	if !wellFormed(locs) {
		return out, nil
	}
	for _, element := range asList(locs) {
		loc := asObject(element)
		if platforms := loc["os"]; platforms != nil && !platformListed(platforms, env.Platform) {
			continue
		}
		base, hasBase := "", false
		kind, _ := loc["base"].(string)
		if variable := loc["env"]; variable != nil {
			if name, ok := variable.(string); ok && absolute(env.Vars[name]) {
				base, hasBase = env.Vars[name], true
			}
		} else if kind == "home" {
			base, hasBase = env.Home, true
		} else if kind == "project" {
			base, hasBase = env.ProjectRoot, env.ProjectRoot != ""
		} else if kind == "system" {
			base, hasBase = "/", true
		} else if pair, ok := xdg[kind]; ok {
			if value := env.Vars[pair[0]]; absolute(value) {
				base, hasBase = value, true
			} else {
				base, hasBase = join(env.Home, pair[1]), true
			}
		} else if strings.HasPrefix(kind, rootPrefix) {
			name := kind[len(rootPrefix):]
			key := name + "@" + scope
			if slices.Contains(seen, key) {
				return out, fmt.Errorf("%w in %q at %s", ErrRootCycle, asString(harness["id"]), key)
			}
			root, err := resolveChain(harness, rootChain(harness, name, scope), scope, env, append(slices.Clone(seen), key))
			if err != nil {
				return out, err
			}
			base, hasBase = root.path, root.chosen
		}
		if !hasBase {
			continue
		}
		candidate := base
		if relative, ok := loc["path"].(string); ok && relative != "" {
			candidate = join(base, relative)
		}
		candidate = normalize(candidate)
		if !slices.Contains(out.candidates, candidate) {
			out.candidates = append(out.candidates, candidate)
		}
		if out.chosen {
			continue
		}
		// A condition this loader does not know (a newer minor version) is never taken as met: the
		// candidate stays listed, and the chain falls through to its unconditional last candidate.
		if when := loc["when"]; when != nil && !(when == "exists" && env.Exists != nil && env.Exists(candidate)) {
			continue
		}
		out.path, out.chosen = candidate, true
	}
	return out, nil
}

func isRef(entry object) bool {
	_, ok := entry["ref"].(string)
	return ok
}

// target is what a ref entry points at. owner and entry are nil when they do not exist.
type target struct {
	owner     object
	entry     object
	harnessID string
	id        string
	index     int
}

func (s *Spec) refTarget(entry object) target {
	parts := strings.Split(asString(entry["ref"]), "#")
	out := target{harnessID: parts[0], index: -1}
	if len(parts) > 1 {
		out.id = parts[1]
	}
	// As in the other loaders, an empty harness object counts as missing.
	if owner := asObject(s.harnesses()[out.harnessID]); len(owner) > 0 {
		out.owner = owner
		for index, element := range asList(owner["paths"]) {
			if candidate := asObject(element); candidate != nil && candidate["id"] == any(out.id) {
				out.entry, out.index = candidate, index
				break
			}
		}
	}
	return out
}

func globsOf(path string, definition object) []string {
	switch definition["shape"] {
	case "file":
		return []string{path}
	case "dir":
		return []string{join(path, "**")}
	}
	prefix := ""
	if truthy(definition["nested"]) {
		prefix = "**/"
	}
	item := placeholder.ReplaceAllLiteralString(asString(definition["layout"]), "*")
	globs := []string{join(path, prefix+item)}
	if truthy(definition["bundle"]) {
		if directory := dirname(item); directory != "." {
			globs = append(globs, join(path, prefix+directory, "**"))
		}
	}
	return globs
}

// resolved is a ResolvedPath together with what the typed struct cannot say: the sections as the spec
// states them, and whether an `install` is present at all (an install value of a newer version, or of
// the wrong type, still makes an entry installable).
type resolved struct {
	ResolvedPath
	sections    []any
	hasInstall  bool
	installable bool
	confidence  any
}

// resolveEntry resolves one entry. ok is false when it does not apply in this environment or is not
// understood.
func (s *Spec) resolveEntry(harness object, index int, entry object, env Env) (out resolved, ok bool, err error) {
	harnessID := asString(harness["id"])
	type attempt struct {
		owner object
		locs  any
	}
	// Chains in the order they are tried, each with the harness whose roots it is evaluated in.
	var attempts []attempt
	var definition object
	var origin EntryRef
	var sections []any
	var definitionRaw func() json.RawMessage
	if isRef(entry) {
		found := s.refTarget(entry)
		// Ref chains are one hop: a ref whose target is missing or is itself a ref is skipped.
		if found.owner == nil || found.entry == nil || isRef(found.entry) {
			return out, false, nil
		}
		definition = found.entry
		origin = EntryRef{Harness: found.harnessID, ID: found.id}
		definitionRaw = func() json.RawMessage { return s.rawEntry(found.harnessID, found.index, found.entry) }
		// The owner's install preference is not this harness's: a ref carries its own `install`.
		for _, element := range asList(found.entry["sections"]) {
			inherited := deepCopy(element)
			if section, ok := inherited.(object); ok {
				delete(section, "install")
			}
			sections = append(sections, inherited)
		}
		if truthy(entry["at"]) {
			attempts = append(attempts, attempt{harness, entry["at"]})
		}
		attempts = append(attempts, attempt{found.owner, found.entry["at"]})
	} else {
		definition = entry
		origin = EntryRef{Harness: harnessID, ID: asString(entry["id"])}
		sections = asList(deepCopy(entry["sections"]))
		attempts = append(attempts, attempt{harness, entry["at"]})
	}

	kind, isKind := definition["kind"].(string)
	scope, isScope := definition["scope"].(string)
	shape, isShape := definition["shape"].(string)
	if !isKind || !isScope || !isShape {
		return out, false, nil
	}
	if !slices.Contains(kinds, kind) || !slices.Contains(scopes, scope) || !slices.Contains(shapes, shape) {
		return out, false, nil
	}
	if shape == "items" && asString(definition["layout"]) == "" {
		return out, false, nil
	}
	for _, one := range attempts {
		if !wellFormed(one.locs) {
			return out, false, nil
		}
	}

	var location chain
	for _, one := range attempts {
		location, err = resolveChain(one.owner, one.locs, scope, env, nil)
		if err != nil {
			return out, false, err
		}
		if location.chosen {
			break
		}
	}
	if !location.chosen {
		return out, false, nil
	}

	class := asString(definition["class"])
	if !slices.Contains(classes, class) {
		class = "secret"
	}
	out = resolved{
		ResolvedPath: ResolvedPath{
			Harness:           harnessID,
			ID:                asString(entry["id"]),
			Origin:            origin,
			Kind:              kind,
			NativeName:        asString(definition["nativeName"]),
			Scope:             scope,
			Class:             class,
			Access:            asString(entry["access"]),
			Shape:             shape,
			Format:            asString(definition["format"]),
			Path:              location.path,
			Candidates:        location.candidates,
			Layout:            asString(definition["layout"]),
			Bundle:            definition["bundle"] == true,
			Nested:            definition["nested"] == true,
			Globs:             globsOf(location.path, definition),
			Sections:          sectionsOf(sections),
			Install:           asString(entry["install"]),
			KeyedBy:           keyedByOf(definition["keyedBy"]),
			Index:             asString(definition["index"]),
			MayContainSecrets: definition["mayContainSecrets"] == true,
			Confidence:        asString(entry["confidence"]),
			Deprecated:        entry["deprecated"] == true,
			Raw:               s.rawEntry(harnessID, index, entry),
		},
		sections:   sections,
		hasInstall: entry["install"] != nil,
		confidence: entry["confidence"],
	}
	if definitionRaw != nil {
		out.Definition = definitionRaw()
	} else {
		out.Definition = slices.Clone(out.Raw)
	}
	// Descriptive fields for whoever reads the files: passed through, never interpreted here.
	if value := definition["session"]; value != nil {
		out.Session = marshal(value)
	}
	if value := definition["frontmatter"]; value != nil {
		out.Frontmatter = marshal(value)
	}
	if value := definition["database"]; value != nil {
		out.Database = marshal(value)
	}
	out.installable = out.hasInstall
	for _, element := range sections {
		if asObject(element)["install"] != nil {
			out.installable = true
		}
	}
	return out, true, nil
}

func sectionsOf(sections []any) []Section {
	out := make([]Section, 0, len(sections))
	for _, element := range sections {
		section, ok := element.(object)
		if !ok {
			continue
		}
		out = append(out, Section{
			Kind:              asString(section["kind"]),
			KeyPath:           stringsOf(section["keyPath"]),
			KeyPathAlternates: alternatesOf(section["keyPathAlternates"]),
			Install:           asString(section["install"]),
		})
	}
	return out
}

func alternatesOf(value any) [][]string {
	list, ok := value.([]any)
	if !ok {
		return nil
	}
	out := make([][]string, 0, len(list))
	for _, element := range list {
		if alternate := stringsOf(element); alternate != nil {
			out = append(out, alternate)
		}
	}
	return out
}

func keyedByOf(value any) []KeyedBy {
	list := asList(value)
	out := make([]KeyedBy, 0, len(list))
	for _, element := range list {
		key, ok := element.(object)
		if !ok {
			continue
		}
		out = append(out, KeyedBy{
			Segment:  asString(key["segment"]),
			Identity: asString(key["identity"]),
			Encoding: asString(key["encoding"]),
		})
	}
	return out
}

func (s *Spec) resolveAll(harnessID string, env Env) ([]resolved, error) {
	harness, err := s.harness(harnessID)
	if err != nil {
		return nil, err
	}
	if err := checkEnv(env); err != nil {
		return nil, err
	}
	var out []resolved
	for index, element := range asList(harness["paths"]) {
		entry, ok := element.(object)
		if !ok {
			continue
		}
		one, ok, err := s.resolveEntry(harness, index, entry, env)
		if err != nil {
			return nil, err
		}
		if ok {
			out = append(out, one)
		}
	}
	return out, nil
}

func matches(wanted []string, actual string) bool {
	return wanted == nil || slices.Contains(wanted, actual)
}

func rankOf(table map[string]int, key any, fallback int) int {
	if name, ok := key.(string); ok {
		if rank, ok := table[name]; ok {
			return rank
		}
	}
	return fallback
}

// ResolveRoot is the chosen path of a named root at a scope.
//
// ok is false when the harness has no such root at that scope or no candidate applies (for example a
// project root without Env.ProjectRoot). An unknown harness and an empty Env.Home are errors.
func (s *Spec) ResolveRoot(harness, root, scope string, env Env) (path string, ok bool, err error) {
	owner, err := s.harness(harness)
	if err != nil {
		return "", false, err
	}
	if err := checkEnv(env); err != nil {
		return "", false, err
	}
	location, err := resolveChain(owner, rootChain(owner, root, scope), scope, env, []string{root + "@" + scope})
	if err != nil {
		return "", false, err
	}
	return location.path, location.chosen, nil
}

// ResolvePaths lists every location of a harness that applies in env and passes filter, in file
// order.
//
// Entries that cannot be resolved (a project entry without Env.ProjectRoot, an entry from a newer
// spec version) are omitted, never an error. An unknown harness and an empty Env.Home are errors. The
// result is never nil.
func (s *Spec) ResolvePaths(harness string, env Env, filter Filter) ([]ResolvedPath, error) {
	all, err := s.resolveAll(harness, env)
	if err != nil {
		return nil, err
	}
	minimum := rankOf(confidenceRank, filter.MinConfidence, observedRank)
	kept := []ResolvedPath{}
	for _, one := range all {
		if !matches(filter.Scope, one.Scope) || !matches(filter.Kind, one.Kind) {
			continue
		}
		if !matches(filter.Class, one.Class) || !matches(filter.Access, one.Access) {
			continue
		}
		if filter.Installable != nil && one.installable != *filter.Installable {
			continue
		}
		if rankOf(confidenceRank, one.confidence, 0) < minimum {
			continue
		}
		if one.Deprecated && !filter.IncludeDeprecated {
			continue
		}
		kept = append(kept, one.ResolvedPath)
	}
	return kept, nil
}

// ItemPath is the path of one item of an `items` entry: Path/Layout with every {placeholder}
// substituted.
//
// For a bundle this is the marker file; the item is its directory. Values are used as given (apply
// Encode first where KeyedBy names an encoding). It fails with ErrNotItems when the entry is not
// `items` or its layout has a `*` wildcard, and with ErrInvalidValue when a placeholder has no value
// or a value is empty, ".", "..", or contains "/" or a NUL.
func (p ResolvedPath) ItemPath(values map[string]string) (string, error) {
	label := p.Harness + "#" + p.ID
	if p.Shape != "items" || p.Layout == "" {
		return "", fmt.Errorf("%w: %s", ErrNotItems, label)
	}
	if strings.Contains(p.Layout, "*") {
		return "", fmt.Errorf("%w: layout %q of %s has a wildcard", ErrNotItems, p.Layout, label)
	}
	var failure error
	relative := placeholder.ReplaceAllStringFunc(p.Layout, func(match string) string {
		name := match[1 : len(match)-1]
		value, ok := values[name]
		switch {
		case failure != nil:
		case !ok:
			failure = fmt.Errorf("%w: no value for {%s} in layout %q", ErrInvalidValue, name, p.Layout)
		case value == "" || value == "." || value == ".." || strings.ContainsAny(value, "/\x00"):
			failure = fmt.Errorf("%w: value for {%s} must be a single path segment", ErrInvalidValue, name)
		}
		return value
	})
	if failure != nil {
		return "", failure
	}
	return join(p.Path, relative), nil
}

// CLICandidate names a possible executable. With VersionSuffix, enumerate
// immediate child directories of Path and append VersionSuffix to each.
type CLICandidate struct {
	Path          string `json:"path"`
	VersionSuffix string `json:"versionSuffix,omitempty"`
}

// ResolveCLICandidates returns every distinct location to check in declaration
// order. It neither probes the filesystem nor chooses a preferred executable.
func (s *Spec) ResolveCLICandidates(harness string, env Env) ([]CLICandidate, error) {
	owner, err := s.harness(harness)
	if err != nil {
		return nil, err
	}
	if err := checkEnv(env); err != nil {
		return nil, err
	}
	cli := asObject(owner["cli"])
	env.Exists = nil
	direct, err := resolveChain(owner, cli["installPaths"], "user", env, nil)
	if err != nil {
		return nil, err
	}
	out := []CLICandidate{}
	for _, path := range direct.candidates {
		out = append(out, CLICandidate{Path: path})
	}
	for _, entry := range asList(asObject(s.doc["cliSearchDirs"])[env.Platform]) {
		dir := asObject(entry)
		base := asString(dir["path"])
		switch dir["base"] {
		case "home":
			base = join(env.Home, base)
		case "system":
		default:
			continue
		}
		for _, raw := range asList(cli["names"]) {
			name := asString(raw)
			candidate := CLICandidate{Path: join(base, name)}
			if bin := asString(dir["versionBin"]); bin != "" {
				candidate = CLICandidate{Path: base, VersionSuffix: join(bin, name)}
			}
			if !slices.Contains(out, candidate) {
				out = append(out, candidate)
			}
		}
	}
	return out, nil
}
