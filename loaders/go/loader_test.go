package agentspec

// The per-loader checks that are not expressible as conformance cases: Parse, purity, the raw entry
// bytes, the typed descriptive fields, Subset, and the embedded bundle.

import (
	"bytes"
	"encoding/json"
	"errors"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/krishchow/agent-spec/bundle"
)

var everything = Filter{MinConfidence: "unverified", IncludeDeprecated: true}

func mustParse(t testing.TB, text string) *Spec {
	t.Helper()
	spec, err := Parse([]byte(text))
	if err != nil {
		t.Fatal(err)
	}
	return spec
}

func mustResolve(t testing.TB, spec *Spec, harness string, env Env, filter Filter) []ResolvedPath {
	t.Helper()
	resolved, err := spec.ResolvePaths(harness, env, filter)
	if err != nil {
		t.Fatal(err)
	}
	return resolved
}

func entryByID(t testing.TB, resolved []ResolvedPath, id string) ResolvedPath {
	t.Helper()
	for _, one := range resolved {
		if one.ID == id {
			return one
		}
	}
	t.Fatalf("no resolved entry %s", id)
	return ResolvedPath{}
}

func TestParseAcceptsAny1xVersionAndDefaultsEncodings(t *testing.T) {
	spec := mustParse(t, `{"specVersion": "1.42.0", "harnesses": {}}`)
	if spec.Version() != "1.42.0" || len(spec.HarnessIDs()) != 0 {
		t.Errorf("got version %q and harnesses %v", spec.Version(), spec.HarnessIDs())
	}
	if _, err := spec.Encode("identity", "x"); !errors.Is(err, ErrUnknownEncoding) {
		t.Errorf("encodings should default to none, got %v", err)
	}
	if got := mustParse(t, `{"specVersion": "1", "harnesses": {}}`).Version(); got != "1" {
		t.Errorf("got %q", got)
	}
}

func TestParseRefuses(t *testing.T) {
	refused := []struct {
		name, text string
		want       error
	}{
		{"another major", `{"specVersion": "2.0.0", "harnesses": {}}`, ErrUnsupportedVersion},
		{"major zero", `{"specVersion": "0.9.0", "harnesses": {}}`, ErrUnsupportedVersion},
		{"major ten", `{"specVersion": "10.0.0", "harnesses": {}}`, ErrUnsupportedVersion},
		{"a major beyond any integer", `{"specVersion": "100000000000000000000000000000001.0", "harnesses": {}}`, ErrUnsupportedVersion},
		{"no version", `{"harnesses": {}}`, ErrInvalidSpec},
		{"a non-numeric version", `{"specVersion": "one", "harnesses": {}}`, ErrInvalidSpec},
		{"a numeric version", `{"specVersion": 1, "harnesses": {}}`, ErrInvalidSpec},
		{"a version with a trailing newline", `{"specVersion": "1\n", "harnesses": {}}`, ErrInvalidSpec},
		{"no harnesses", `{"specVersion": "1.0.0"}`, ErrInvalidSpec},
		{"harnesses as an array", `{"specVersion": "1.0.0", "harnesses": []}`, ErrInvalidSpec},
		{"encodings as null", `{"specVersion": "1.0.0", "harnesses": {}, "encodings": null}`, ErrInvalidSpec},
		{"encodings as an array", `{"specVersion": "1.0.0", "harnesses": {}, "encodings": []}`, ErrInvalidSpec},
		{"encodings as a string", `{"specVersion": "1.0.0", "harnesses": {}, "encodings": "x"}`, ErrInvalidSpec},
		{"not an object", `"1.0.0"`, ErrInvalidSpec},
		{"null", `null`, ErrInvalidSpec},
		{"not JSON", `{`, ErrInvalidSpec},
		{"empty input", ``, ErrInvalidSpec},
		{"two documents", `{"specVersion": "1.0.0", "harnesses": {}} {}`, ErrInvalidSpec},
	}
	for _, c := range refused {
		_, err := Parse([]byte(c.text))
		if !errors.Is(err, c.want) {
			t.Errorf("%s: got %v, want %v", c.name, err, c.want)
		}
		if err != nil && !strings.HasPrefix(err.Error(), "agent-spec: ") {
			t.Errorf("%s: the message %q does not name agent-spec", c.name, err)
		}
	}
}

func TestUnknownHarnessIsAnError(t *testing.T) {
	spec := shipped(t)
	env := Env{Home: "/h/u", Platform: "darwin"}
	if _, err := spec.ResolvePaths("no-such-harness", env, Filter{}); !errors.Is(err, ErrUnknownHarness) {
		t.Errorf("ResolvePaths: %v", err)
	}
	if _, err := spec.FindSurface("no-such-harness", "skill", "user", env); !errors.Is(err, ErrUnknownHarness) {
		t.Errorf("FindSurface: %v", err)
	}
	if _, _, err := spec.ResolveRoot("no-such-harness", "config", "user", env); !errors.Is(err, ErrUnknownHarness) {
		t.Errorf("ResolveRoot: %v", err)
	}
	if _, err := spec.RelocatingVars("no-such-harness"); !errors.Is(err, ErrUnknownHarness) {
		t.Errorf("RelocatingVars: %v", err)
	}
	// The empty id is an unknown harness like any other, not a way to ask for every harness.
	if vars, err := spec.RelocatingVars(""); !errors.Is(err, ErrUnknownHarness) || vars != nil {
		t.Errorf(`RelocatingVars(""): %v, %v`, vars, err)
	}
	if _, err := spec.UnsupportedReason("no-such-harness", "skill", "user"); !errors.Is(err, ErrUnknownHarness) {
		t.Errorf("UnsupportedReason: %v", err)
	}
	if _, err := spec.Subset(SubsetOptions{Harnesses: []string{"no-such-harness"}}); !errors.Is(err, ErrUnknownHarness) {
		t.Errorf("Subset: %v", err)
	}
}

// --------------------------------------------------------------------------------------------------
// Purity
// --------------------------------------------------------------------------------------------------

func TestResolutionNeverConsultsTheRealEnvironment(t *testing.T) {
	t.Setenv("CLAUDE_CONFIG_DIR", "/from-process-env")
	t.Setenv("XDG_CONFIG_HOME", "/from-process-env")
	t.Setenv("HOME", "/from-process-env")
	spec := shipped(t)
	got, ok, err := spec.ResolveRoot("claude", "config", "user", Env{Home: "/h/u", Platform: "darwin"})
	if err != nil || !ok || got != "/h/u/.claude" {
		t.Errorf("got %q %v %v", got, ok, err)
	}
	for _, id := range spec.HarnessIDs() {
		for _, one := range mustResolve(t, spec, id, Env{Home: "/h/u", ProjectRoot: "/r", Platform: "linux"}, everything) {
			for _, candidate := range append([]string{one.Path}, one.Candidates...) {
				if strings.Contains(candidate, "from-process-env") {
					t.Errorf("%s#%s resolved %q from the process environment", id, one.ID, candidate)
				}
			}
		}
	}
}

// importsOf lists the imports of the non-test Go files of a package directory.
func importsOf(t *testing.T, dir string) []string {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(dir, "*.go"))
	if err != nil || len(files) == 0 {
		t.Fatalf("no Go files in %s: %v", dir, err)
	}
	seen := map[string]bool{}
	for _, file := range files {
		if strings.HasSuffix(file, "_test.go") {
			continue
		}
		parsed, err := parser.ParseFile(token.NewFileSet(), file, nil, parser.ImportsOnly)
		if err != nil {
			t.Fatal(err)
		}
		for _, spec := range parsed.Imports {
			name, _ := strconv.Unquote(spec.Path.Value)
			seen[name] = true
		}
	}
	names := make([]string, 0, len(seen))
	for name := range seen {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// The loader has no way to reach the process environment, the filesystem or the network: it imports
// none of os, path/filepath, io/fs, runtime, syscall or net, and nothing outside the standard
// library. A new import must be added here on purpose.
func TestTheLoaderImportsOnlyPureStandardLibraryPackages(t *testing.T) {
	want := []string{
		"bytes", "encoding/json", "errors", "fmt", "io", "path", "regexp", "slices", "sort", "strings",
		"unicode/utf16",
	}
	if got := importsOf(t, "."); !reflect.DeepEqual(got, want) {
		t.Errorf("loaders/go imports %v, want %v", got, want)
	}
	if got := importsOf(t, filepath.Join(repoRoot, "bundle")); !reflect.DeepEqual(got, []string{"embed"}) {
		t.Errorf("bundle imports %v, want only embed", got)
	}
}

func TestTheModuleHasNoDependencies(t *testing.T) {
	mod := string(readFile(t, "go.mod"))
	for _, line := range strings.Split(mod, "\n") {
		if text := strings.TrimSpace(line); strings.HasPrefix(text, "require") || strings.HasPrefix(text, "replace") {
			t.Errorf("go.mod must stay free of dependencies, found: %s", text)
		}
	}
	for _, ignored := range []string{"./node_modules", "./dist"} {
		if !strings.Contains(mod, ignored) {
			t.Errorf("go.mod must ignore %s so that ./... does not walk it", ignored)
		}
	}
	if _, err := os.Stat(filepath.Join(repoRoot, "go.sum")); err == nil {
		t.Error("go.sum exists: the module must have no third-party dependencies")
	}
}

func TestTheSpecIsNotMutatedAndResultsShareNothingWithIt(t *testing.T) {
	spec := shipped(t)
	snapshot, _ := json.Marshal(spec)
	env := Env{Home: "/h/u", ProjectRoot: "/r", Platform: "darwin"}
	// Resolve twice. Scribble over everything the first call returned; the second call and the spec
	// must not notice.
	first := map[string][]ResolvedPath{}
	want := map[string][]byte{}
	described := map[string]bool{}
	for _, harness := range spec.HarnessIDs() {
		first[harness] = mustResolve(t, spec, harness, env, everything)
		want[harness], _ = json.Marshal(first[harness])
		surfaces, err := spec.FindSurface(harness, "mcp", "user", env)
		if err != nil {
			t.Fatal(err)
		}
		for index := range surfaces {
			surfaces[index].Candidates = append(surfaces[index].Candidates[:0], "scribble")
			for key := range surfaces[index].KeyPath {
				surfaces[index].KeyPath[key] = "scribble"
			}
		}
	}
	fill := func(data []byte) {
		for index := range data {
			data[index] = 'x'
		}
	}
	rawBefore := map[string][]byte{}
	for harness, paths := range first {
		for index := range paths {
			one := &paths[index]
			rawBefore[harness+"#"+one.ID] = bytes.Clone(one.Raw)
			for key := range one.Candidates {
				one.Candidates[key] = "scribble"
			}
			for key := range one.Globs {
				one.Globs[key] = "scribble"
			}
			for key := range one.Sections {
				one.Sections[key].KeyPath = append(one.Sections[key].KeyPath[:0], "scribble")
			}
			for key := range one.KeyedBy {
				one.KeyedBy[key].Encoding = "scribble"
			}
			if len(one.Frontmatter) > 0 {
				described["frontmatter"] = true
			}
			if len(one.Database) > 0 {
				described["database"] = true
			}
			fill(one.Raw)
			fill(one.Definition)
			fill(one.Session)
			fill(one.Frontmatter)
			fill(one.Database)
		}
	}
	if _, err := spec.AllRelocatingVars(); err != nil {
		t.Fatal(err)
	}
	sub, err := spec.Subset(SubsetOptions{Kinds: []string{"skill"}})
	if err != nil {
		t.Fatal(err)
	}
	for id := range sub.harnesses() {
		delete(asObject(sub.harnesses()[id]), "paths")
	}
	if after, _ := json.Marshal(spec); !bytes.Equal(after, snapshot) {
		t.Error("the spec changed")
	}
	for _, harness := range spec.HarnessIDs() {
		again := mustResolve(t, spec, harness, env, everything)
		if got, _ := json.Marshal(again); !bytes.Equal(got, want[harness]) {
			t.Errorf("%s: a second resolve saw the scribbling", harness)
		}
		for _, one := range again {
			if !bytes.Equal(one.Raw, rawBefore[harness+"#"+one.ID]) {
				t.Errorf("%s#%s: Raw saw the scribbling", harness, one.ID)
			}
		}
	}
	// The scribbling above reached a real frontmatter and a real database description.
	if !described["frontmatter"] || !described["database"] {
		t.Errorf("expected a shipped entry with frontmatter and one with database, saw %v", described)
	}
}

func TestSurfacesOfOneFileShareNoSlices(t *testing.T) {
	spec := shipped(t)
	env := Env{Home: "/h/u", Platform: "linux"}
	sections := 0
	for _, harness := range spec.HarnessIDs() {
		for _, kind := range []string{"hook", "mcp"} {
			surfaces := mustSurfaces(t, spec, harness, kind, env)
			want := make([][]byte, len(surfaces))
			for index := range surfaces {
				want[index], _ = json.Marshal(surfaces[index])
			}
			// Scribble over one surface at a time; the ones after it must not change.
			for index := range surfaces {
				one := &surfaces[index]
				for _, list := range [][]string{one.Candidates[:cap(one.Candidates)], one.KeyPath[:cap(one.KeyPath)]} {
					for key := range list {
						list[key] = "scribble"
					}
				}
				if one.KeyPath != nil {
					sections++
				}
				for later := index + 1; later < len(surfaces); later++ {
					if got, _ := json.Marshal(surfaces[later]); !bytes.Equal(got, want[later]) {
						t.Errorf("%s %s: surface %d shares a slice with surface %d", harness, kind, later, index)
					}
				}
			}
		}
	}
	if sections < 2 {
		t.Errorf("expected section surfaces to compare, saw %d", sections)
	}
}

func mustSurfaces(t testing.TB, spec *Spec, harness, kind string, env Env) []Surface {
	t.Helper()
	surfaces, err := spec.FindSurface(harness, kind, "user", env)
	if err != nil {
		t.Fatal(err)
	}
	return surfaces
}

// --------------------------------------------------------------------------------------------------
// Odd arguments
// --------------------------------------------------------------------------------------------------

func TestAnUnknownMinimumConfidenceFallsBackToObserved(t *testing.T) {
	spec := shipped(t)
	env := Env{Home: "/h/u", ProjectRoot: "/r", Platform: "darwin"}
	observed := len(mustResolve(t, spec, "gemini", env, Filter{}))
	unverified := len(mustResolve(t, spec, "gemini", env, Filter{MinConfidence: "unverified"}))
	if unverified <= observed {
		t.Fatalf("gemini is expected to have unverified entries (%d observed, %d in all)", observed, unverified)
	}
	for _, name := range []string{"", "observed", "constructor", "toString", "__proto__", "attested"} {
		if got := len(mustResolve(t, spec, "gemini", env, Filter{MinConfidence: name})); got != observed {
			t.Errorf("minConfidence %q: %d entries, want %d", name, got, observed)
		}
	}
}

func TestFilterListsNilAcceptsAllEmptyAcceptsNone(t *testing.T) {
	spec := shipped(t)
	env := Env{Home: "/h/u", ProjectRoot: "/r", Platform: "darwin"}
	if got := mustResolve(t, spec, "claude", env, Filter{Scope: []string{}}); len(got) != 0 {
		t.Errorf("an empty scope list kept %d entries", len(got))
	}
	both := mustResolve(t, spec, "claude", env, Filter{Scope: []string{"user", "project"}})
	user := mustResolve(t, spec, "claude", env, Filter{Scope: []string{"user"}})
	if len(user) == 0 || len(both) <= len(user) {
		t.Errorf("%d user entries, %d user and project entries", len(user), len(both))
	}
	yes, no := true, false
	installable := mustResolve(t, spec, "claude", env, Filter{Installable: &yes})
	rest := mustResolve(t, spec, "claude", env, Filter{Installable: &no})
	if all := mustResolve(t, spec, "claude", env, Filter{}); len(installable) == 0 || len(installable)+len(rest) != len(all) {
		t.Errorf("%d installable + %d not != %d", len(installable), len(rest), len(all))
	}
}

func TestAnEmptyProjectRootMeansNoProject(t *testing.T) {
	spec := shipped(t)
	env := Env{Home: "/h/u", Platform: "darwin"}
	if got := mustResolve(t, spec, "claude", env, Filter{Scope: []string{"project"}}); len(got) != 0 {
		t.Errorf("got %d project entries without a project", len(got))
	}
	if _, ok, err := spec.ResolveRoot("claude", "config", "project", env); ok || err != nil {
		t.Errorf("the project root resolved without a project: %v %v", ok, err)
	}
}

func TestHomeMustBeNonEmpty(t *testing.T) {
	spec := shipped(t)
	env := Env{ProjectRoot: "/r", Platform: "darwin"}
	if _, err := spec.ResolvePaths("claude", env, Filter{}); !errors.Is(err, ErrInvalidEnv) {
		t.Errorf("ResolvePaths: %v", err)
	}
	if _, _, err := spec.ResolveRoot("claude", "config", "user", env); !errors.Is(err, ErrInvalidEnv) {
		t.Errorf("ResolveRoot: %v", err)
	}
	if _, err := spec.FindSurface("claude", "skill", "user", env); !errors.Is(err, ErrInvalidEnv) {
		t.Errorf("FindSurface: %v", err)
	}
}

// The env rule: a relocation variable applies only if it is set, non-empty and absolute.
func TestARelocationVariableAppliesOnlyIfSetNonEmptyAndAbsolute(t *testing.T) {
	spec := shipped(t)
	cases := []struct {
		vars map[string]string
		want string
	}{
		{nil, "/h/u/.claude"},
		{map[string]string{}, "/h/u/.claude"},
		{map[string]string{"CLAUDE_CONFIG_DIR": ""}, "/h/u/.claude"},
		{map[string]string{"CLAUDE_CONFIG_DIR": "relative/dir"}, "/h/u/.claude"},
		{map[string]string{"CLAUDE_CONFIG_DIR": "~/alt"}, "/h/u/.claude"},
		{map[string]string{"CLAUDE_CONFIG_DIR": "/alt"}, "/alt"},
		{map[string]string{"CLAUDE_CONFIG_DIR": "/alt//x/../y/"}, "/alt/y"},
	}
	for _, c := range cases {
		got, ok, err := spec.ResolveRoot("claude", "config", "user", Env{Home: "/h/u", Vars: c.vars, Platform: "darwin"})
		if err != nil || !ok || got != c.want {
			t.Errorf("vars %v: got %q %v %v, want %q", c.vars, got, ok, err, c.want)
		}
	}
}

func TestARootCycleIsAnError(t *testing.T) {
	spec := mustParse(t, `{"specVersion": "1.0.0", "harnesses": {"fx-loop": {"id": "fx-loop", "label": "x",
		"roots": {"a": {"user": [{"base": "root:b"}]}, "b": {"user": [{"base": "root:a"}]}},
		"paths": [{"id": "x.user", "kind": "state", "scope": "user", "class": "cache", "access": "read",
			"at": [{"base": "root:a", "path": "x"}], "shape": "file", "format": "json", "confidence": "observed"}]}}}`)
	env := Env{Home: "/h/u", Platform: "darwin"}
	if _, _, err := spec.ResolveRoot("fx-loop", "a", "user", env); !errors.Is(err, ErrRootCycle) {
		t.Errorf("ResolveRoot: %v", err)
	}
	if _, err := spec.ResolvePaths("fx-loop", env, Filter{}); !errors.Is(err, ErrRootCycle) {
		t.Errorf("ResolvePaths: %v", err)
	}
}

func TestPlatform(t *testing.T) {
	for goos, want := range map[string]string{"windows": "win32", "darwin": "darwin", "linux": "linux", "freebsd": "freebsd"} {
		if got := Platform(goos); got != want {
			t.Errorf("Platform(%q) = %q, want %q", goos, got, want)
		}
	}
}

// --------------------------------------------------------------------------------------------------
// Encode
// --------------------------------------------------------------------------------------------------

func TestClaudePathV1CountsUTF16CodeUnits(t *testing.T) {
	spec := shipped(t)
	var loneSurrogate string
	if err := json.Unmarshal([]byte(`"/a/\ud83d"`), &loneSurrogate); err != nil {
		t.Fatal(err)
	}
	cases := []struct{ name, value, want string }{
		// U+1F600 is one code point and two UTF-16 code units (a surrogate pair): two dashes.
		{"one non-BMP character", "/a/\U0001F600", "-a---"},
		{"non-BMP characters between ASCII", "/w/x\U0001F600y\U00010000z", "-w-x--y--z"},
		{"the last BMP code point is one unit, the first beyond it two", "\uFFFF\U00010000", "---"},
		{"the highest code point", "\U0010FFFF", "--"},
		// U+00E9 and U+4E2D are one code unit each, whatever their UTF-8 length.
		{"BMP characters outside ASCII", "/a/\u00e9\u4e2d", "-a---"},
		// e + U+0301 (combining acute) is two code points and two code units.
		{"a combining sequence", "e\u0301", "e-"},
		// A lone surrogate cannot exist in a Go string: encoding/json decodes it as U+FFFD, which is
		// one code unit, the same count the other loaders give the surrogate itself.
		{"a lone surrogate from JSON", loneSurrogate, "-a--"},
		{"non-ASCII letters and digits are not [A-Za-z0-9]", "\u0663\u00df", "--"},
		{"bytes that are not UTF-8 yield one dash each", "a\xff\xfeb", "a--b"},
		{"ASCII is kept or dashed one for one", "/Users/me/my repo/.tools/a_b", "-Users-me-my-repo--tools-a-b"},
		{"empty", "", ""},
	}
	for _, c := range cases {
		got, err := spec.Encode("claude-path-v1", c.value)
		if err != nil || got != c.want {
			t.Errorf("%s: got %q %v, want %q", c.name, got, err, c.want)
		}
	}
	// The encoded name is what the {project} placeholder of Claude's stores takes.
	env := Env{Home: "/h/u", Platform: "darwin"}
	memory := entryByID(t, mustResolve(t, spec, "claude", env, everything), "memory.user")
	project, _ := spec.Encode("claude-path-v1", "/work/\U0001F600")
	got, err := memory.ItemPath(map[string]string{"project": project, "name": "note"})
	if want := "/h/u/.claude/projects/-work---/memory/note.md"; err != nil || got != want {
		t.Errorf("got %q %v, want %q", got, err, want)
	}
}

func TestUnknownAndUnimplementedEncodingsAreErrors(t *testing.T) {
	if _, err := shipped(t).Encode("no-such-encoding", "x"); !errors.Is(err, ErrUnknownEncoding) {
		t.Errorf("got %v", err)
	}
	declaredOnly := mustParse(t, `{"specVersion": "1.0.0", "encodings": {"future-v9": {}}, "harnesses": {}}`)
	if _, err := declaredOnly.Encode("future-v9", "x"); !errors.Is(err, ErrEncodingNotImplemented) {
		t.Errorf("got %v", err)
	}
	if got, err := shipped(t).Encode("identity", "/a b/\U0001F600"); err != nil || got != "/a b/\U0001F600" {
		t.Errorf("identity: got %q %v", got, err)
	}
}

func TestItemPathErrors(t *testing.T) {
	spec := shipped(t)
	resolved := mustResolve(t, spec, "claude", Env{Home: "/h/u", Platform: "darwin"}, everything)
	memory := entryByID(t, resolved, "memory.user")
	for _, values := range []map[string]string{
		nil,
		{"project": "p"},
		{"project": "p", "name": ""},
		{"project": "p", "name": "."},
		{"project": "p", "name": ".."},
		{"project": "a/b", "name": "n"},
		{"project": "p", "name": "n\x00"},
	} {
		if _, err := memory.ItemPath(values); !errors.Is(err, ErrInvalidValue) {
			t.Errorf("values %q: got %v", values, err)
		}
	}
	for _, one := range resolved {
		if one.Shape != "items" {
			if _, err := one.ItemPath(map[string]string{"name": "n"}); !errors.Is(err, ErrNotItems) {
				t.Errorf("%s (%s): got %v", one.ID, one.Shape, err)
			}
		}
	}
}

// --------------------------------------------------------------------------------------------------
// Raw entries and the typed descriptive fields
// --------------------------------------------------------------------------------------------------

func TestRawIsTheEntryByteForByte(t *testing.T) {
	spec := mustParse(t, string(bundle.JSON))
	env := Env{Home: "/h/u", ProjectRoot: "/r", Platform: "darwin", Exists: func(string) bool { return true }}
	refs, count := 0, 0
	for _, harness := range spec.HarnessIDs() {
		for _, one := range mustResolve(t, spec, harness, env, everything) {
			count++
			if !bytes.Contains(bundle.JSON, one.Raw) || !bytes.Contains(bundle.JSON, one.Definition) {
				t.Errorf("%s#%s: Raw or Definition is not a slice of the document", harness, one.ID)
			}
			var raw, definition struct {
				ID  string `json:"id"`
				Ref string `json:"ref"`
			}
			if err := json.Unmarshal(one.Raw, &raw); err != nil || raw.ID != one.ID {
				t.Errorf("%s#%s: Raw has id %q (%v)", harness, one.ID, raw.ID, err)
			}
			if err := json.Unmarshal(one.Definition, &definition); err != nil || definition.ID != one.Origin.ID || definition.Ref != "" {
				t.Errorf("%s#%s: Definition has id %q, want the origin %q (%v)", harness, one.ID, definition.ID, one.Origin.ID, err)
			}
			if raw.Ref == "" {
				if !bytes.Equal(one.Raw, one.Definition) {
					t.Errorf("%s#%s: Definition differs from Raw on an ordinary entry", harness, one.ID)
				}
				continue
			}
			refs++
			if raw.Ref != one.Origin.Harness+"#"+one.Origin.ID || bytes.Equal(one.Raw, one.Definition) {
				t.Errorf("%s#%s: Raw says ref %q, origin is %v", harness, one.ID, raw.Ref, one.Origin)
			}
		}
	}
	if count == 0 || refs == 0 {
		t.Errorf("expected entries and refs, saw %d and %d", count, refs)
	}
}

// Raw and Definition are the bytes of the entry the typed fields came from, also when the document
// holds a key that differs from `harnesses` or `paths` only in case. encoding/json would match such a
// key to a struct field; the decoded document, like the other loaders, takes exact keys only.
func TestRawIgnoresKeysThatDifferOnlyInCase(t *testing.T) {
	entry := func(id, path string) string {
		return `{"id": "` + id + `", "kind": "memory", "scope": "user", "class": "accumulated", "access": "read",
			"at": [{"base": "home", "path": "` + path + `"}], "shape": "dir", "format": "mixed", "confidence": "observed"}`
	}
	documents := map[string]string{
		"Harnesses beside harnesses": `{"specVersion": "1.0",
			"harnesses": {"fx-a": {"id": "fx-a", "paths": [` + entry("right.user", "right") + `]}},
			"Harnesses": {"fx-a": {"id": "fx-a", "paths": [` + entry("wrong.user", "wrong") + `]}}}`,
		"harnesses after HARNESSES": `{"specVersion": "1.0",
			"HARNESSES": {"fx-a": {"id": "fx-a", "paths": [` + entry("wrong.user", "wrong") + `]}},
			"harnesses": {"fx-a": {"id": "fx-a", "paths": [` + entry("right.user", "right") + `]}}}`,
		"Paths after paths": `{"specVersion": "1.0", "harnesses": {"fx-a": {"id": "fx-a",
			"paths": [` + entry("right.user", "right") + `],
			"Paths": [` + entry("wrong.user", "wrong") + `]}}}`,
		"PATHS before paths": `{"specVersion": "1.0", "harnesses": {"fx-a": {"id": "fx-a",
			"PATHS": [{"id": "wrong.user", "note": "not the entry"}],
			"paths": [` + entry("right.user", "right") + `]}}}`,
		"a repeated paths key keeps the last": `{"specVersion": "1.0", "harnesses": {"fx-a": {"id": "fx-a",
			"paths": [` + entry("wrong.user", "wrong") + `],
			"paths": [` + entry("right.user", "right") + `]}}}`,
		"a repeated harness key keeps the last": `{"specVersion": "1.0", "harnesses": {
			"fx-a": {"id": "fx-a", "paths": [` + entry("wrong.user", "wrong") + `]},
			"fx-a": {"id": "fx-a", "paths": [` + entry("right.user", "right") + `]}}}`,
	}
	for name, document := range documents {
		t.Run(name, func(t *testing.T) {
			spec := mustParse(t, document)
			resolved := mustResolve(t, spec, "fx-a", Env{Home: "/h", Platform: "darwin"}, Filter{})
			if len(resolved) != 1 || resolved[0].ID != "right.user" || resolved[0].Path != "/h/right" {
				t.Fatalf("resolved %+v", resolved)
			}
			want := entry("right.user", "right")
			if string(resolved[0].Raw) != want {
				t.Errorf("Raw is not the resolved entry's bytes: %s", resolved[0].Raw)
			}
			if string(resolved[0].Definition) != want {
				t.Errorf("Definition is not the resolved entry's bytes: %s", resolved[0].Definition)
			}
		})
	}
}

// A field the loader does not type, and one from a newer spec version, are read out of Definition.
func TestUntypedFieldsAreReadFromTheRawEntry(t *testing.T) {
	spec := mustParse(t, `{"specVersion": "1.9.0", "harnesses": {
		"fx-a": {"id": "fx-a", "label": "x", "paths": [
			{"id": "notes.user", "kind": "memory", "scope": "user", "class": "accumulated", "access": "read",
			 "at": [{"base": "home", "path": ".fx/notes"}], "shape": "items", "layout": "{name}.md",
			 "format": "markdown", "confidence": "observed", "evidence": "seen", "futureField": {"n": 1.50}}]},
		"fx-b": {"id": "fx-b", "label": "x", "paths": [
			{"id": "notes.user", "ref": "fx-a#notes.user", "access": "read", "confidence": "observed", "note": "mine"}]}}}`)
	env := Env{Home: "/h/u", Platform: "linux"}
	type fields struct {
		Evidence    string `json:"evidence"`
		Note        string `json:"note"`
		FutureField *struct {
			N json.Number `json:"n"`
		} `json:"futureField"`
	}
	read := func(data json.RawMessage) (out fields) {
		t.Helper()
		if err := json.Unmarshal(data, &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	own := entryByID(t, mustResolve(t, spec, "fx-a", env, Filter{}), "notes.user")
	if got := read(own.Raw); got.Evidence != "seen" || got.FutureField == nil || got.FutureField.N != "1.50" {
		t.Errorf("own entry: %+v", got)
	}
	ref := entryByID(t, mustResolve(t, spec, "fx-b", env, Filter{}), "notes.user")
	if got := read(ref.Raw); got.Note != "mine" || got.FutureField != nil {
		t.Errorf("the ref's Raw: %+v", got)
	}
	if got := read(ref.Definition); got.Evidence != "seen" || got.FutureField == nil || got.FutureField.N != "1.50" {
		t.Errorf("the ref's Definition: %+v", got)
	}
	if ref.Path != "/h/u/.fx/notes" || ref.Kind != "memory" || ref.Layout != "{name}.md" {
		t.Errorf("the ref resolved to %+v", ref)
	}
}

func TestMemoryFieldsOfTheShippedHarnesses(t *testing.T) {
	spec := shipped(t)
	env := Env{Home: "/h/u", ProjectRoot: "/r", Platform: "darwin"}
	claude := mustResolve(t, spec, "claude", env, Filter{Kind: []string{"memory"}, MinConfidence: "unverified"})
	codex := mustResolve(t, spec, "codex", env, Filter{Kind: []string{"memory"}, MinConfidence: "unverified"})

	memory := entryByID(t, claude, "memory.user")
	if !memory.HasIndex() || memory.Index != "{project}/memory/MEMORY.md" {
		t.Errorf("claude#memory.user index: %q", memory.Index)
	}
	frontmatter, err := memory.FrontmatterSpec()
	if err != nil || frontmatter == nil {
		t.Fatalf("claude#memory.user frontmatter: %v %v", frontmatter, err)
	}
	kind, ok := frontmatter.Fields["type"]
	if !ok || kind.Type != "string" || !reflect.DeepEqual(kind.At, []string{"/metadata/type", "/type"}) {
		t.Errorf("claude#memory.user frontmatter type: %+v", kind)
	}
	if got := append([]string{}, kind.Values...); !reflect.DeepEqual(sorted(got), []string{"feedback", "project", "reference", "user"}) {
		t.Errorf("claude#memory.user type values: %v", kind.Values)
	}
	if modified := frontmatter.Fields["modified"]; modified.Type != "timestamp" || len(modified.At) == 0 {
		t.Errorf("claude#memory.user frontmatter modified: %+v", modified)
	}
	for name, field := range frontmatter.Fields {
		if len(field.At) == 0 || field.Type == "" {
			t.Errorf("claude#memory.user frontmatter %s is incomplete: %+v", name, field)
		}
	}
	if database, err := memory.DatabaseSpec(); database != nil || err != nil {
		t.Errorf("claude#memory.user has no database, got %v %v", database, err)
	}
	if len(memory.KeyedBy) == 0 || memory.KeyedBy[0].Segment != "project" || memory.KeyedBy[0].Encoding != "claude-path-v1" {
		t.Errorf("claude#memory.user keyedBy: %+v", memory.KeyedBy)
	}

	agent := entryByID(t, claude, "agent-memory.user")
	if agent.Index != "{agent}/MEMORY.md" {
		t.Errorf("claude#agent-memory.user index: %q", agent.Index)
	}
	if frontmatter, err := agent.FrontmatterSpec(); frontmatter != nil || err != nil {
		t.Errorf("claude#agent-memory.user declares no frontmatter, got %v %v", frontmatter, err)
	}

	db := entryByID(t, codex, "memory-db.user")
	database, err := db.DatabaseSpec()
	if err != nil || database == nil {
		t.Fatalf("codex#memory-db.user database: %v %v", database, err)
	}
	wantColumns := DatabaseColumns{
		ID: "thread_id", Text: []string{"raw_memory", "rollout_summary"}, Written: "generated_at",
	}
	if len(database.Definitions) != 10 || !database.Definitions["thread_id"].PrimaryKey ||
		database.Definitions["generated_at"].Unit != "unix-seconds" || !database.Definitions["last_usage"].Nullable {
		t.Errorf("unexpected memory columns: %+v", database.Definitions)
	}
	wantJoin := &ProjectJoin{
		Entry: "state-db.user", LocalColumn: "thread_id", TargetColumn: "id",
		Cwd: "cwd", RepoURL: "git_origin_url", RolloutPath: "rollout_path",
	}
	if database.Table != "stage1_outputs" || !reflect.DeepEqual(database.Columns, wantColumns) ||
		!reflect.DeepEqual(database.ProjectJoin, wantJoin) {
		t.Errorf("unexpected memory database mapping: %+v, join: %+v", database, database.ProjectJoin)
	}
	if db.HasIndex() || db.Format != "sqlite" {
		t.Errorf("codex#memory-db.user: index %q, format %q", db.Index, db.Format)
	}
	store := entryByID(t, codex, "memories.user")
	if store.Shape != "dir" || store.HasIndex() || len(store.Frontmatter) != 0 || len(store.Database) != 0 {
		t.Errorf("codex#memories.user: %+v", store)
	}
}

func sorted(values []string) []string {
	sort.Strings(values)
	return values
}

func TestSessionSpecDecodesEveryShippedTranscript(t *testing.T) {
	spec := shipped(t)
	env := Env{Home: "/h/u", ProjectRoot: "/r", Platform: "darwin"}
	seen := 0
	for _, harness := range spec.HarnessIDs() {
		for _, one := range mustResolve(t, spec, harness, env, everything) {
			session, err := one.SessionSpec()
			if err != nil {
				t.Errorf("%s#%s: %v", harness, one.ID, err)
			}
			if (session == nil) != (len(one.Session) == 0) {
				t.Errorf("%s#%s: SessionSpec is %v for %s", harness, one.ID, session, one.Session)
			}
			for field, locators := range session {
				seen++
				for _, locator := range locators {
					switch locator.From {
					case "path":
						if locator.Segment == "" {
							t.Errorf("%s#%s %s: a path locator without a segment", harness, one.ID, field)
						}
					case "record":
						if locator.Select == nil || locator.Pointer == "" {
							t.Errorf("%s#%s %s: a record locator without select or pointer", harness, one.ID, field)
						}
					default:
						t.Errorf("%s#%s %s: locator from %q", harness, one.ID, field, locator.From)
					}
				}
			}
			// What the typed form says equals what the entry says.
			if session != nil {
				typed, _ := json.Marshal(session)
				if difference := mismatches(plain(t, json.RawMessage(typed)), plain(t, one.Session), "$"); len(difference) != 0 {
					t.Errorf("%s#%s: SessionSpec drops or changes fields: %v", harness, one.ID, difference)
				}
			}
		}
	}
	if seen == 0 {
		t.Error("no shipped entry has a session block")
	}
}

func TestDescribeReportsAMalformedField(t *testing.T) {
	one := ResolvedPath{Harness: "fx", ID: "x", Frontmatter: json.RawMessage(`{"fields": []}`), Database: json.RawMessage(`[]`)}
	if _, err := one.FrontmatterSpec(); !errors.Is(err, ErrInvalidSpec) {
		t.Errorf("frontmatter: %v", err)
	}
	if _, err := one.DatabaseSpec(); !errors.Is(err, ErrInvalidSpec) {
		t.Errorf("database: %v", err)
	}
}

// --------------------------------------------------------------------------------------------------
// The embedded bundle
// --------------------------------------------------------------------------------------------------

// bundle.JSON is bundle/harnesses.json, embedded at compile time. `pnpm run bundle:check` compares
// that file with a rebuild of the sources byte for byte; this compares meaning, so that `go test`
// alone also fails on a bundle that is stale against harnesses/*.json or encodings.json.
func TestTheEmbeddedBundleEqualsTheSources(t *testing.T) {
	if !bytes.Equal(bundle.JSON, readFile(t, "bundle", "harnesses.json")) {
		t.Fatal("bundle.JSON is not bundle/harnesses.json")
	}
	embedded, err := Parse(bundle.JSON)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(embedded.Version(), "1.") {
		t.Errorf("specVersion %q", embedded.Version())
	}
	source := shipped(t)
	files := jsonFiles(t, "harnesses")
	if got := embedded.HarnessIDs(); len(got) != len(files) || !reflect.DeepEqual(got, source.HarnessIDs()) {
		t.Fatalf("the bundle holds %v, the sources %v: run pnpm run bundle", got, source.HarnessIDs())
	}
	for _, name := range files {
		id := strings.TrimSuffix(name, ".json")
		got, ok := embedded.HarnessJSON(id)
		if !ok {
			t.Errorf("the bundle has no harness %s", id)
			continue
		}
		if !reflect.DeepEqual(plain(t, got), plain(t, json.RawMessage(readFile(t, "harnesses", name)))) {
			t.Errorf("harness %s in the bundle differs from harnesses/%s: run pnpm run bundle", id, name)
		}
	}
	if !reflect.DeepEqual(plain(t, marshal(embedded.encodings())), plain(t, json.RawMessage(readFile(t, "encodings.json")))) {
		t.Error("the bundle's encodings differ from encodings.json: run pnpm run bundle")
	}
	env := Env{Home: "/h/u", ProjectRoot: "/r", Platform: "darwin"}
	for _, id := range source.HarnessIDs() {
		a, _ := json.Marshal(mustResolve(t, embedded, id, env, everything))
		b, _ := json.Marshal(mustResolve(t, source, id, env, everything))
		if !bytes.Equal(a, b) {
			t.Errorf("%s resolves differently from the bundle and from the sources", id)
		}
	}
}

func TestMarshalRoundTrip(t *testing.T) {
	spec := shipped(t)
	data, err := json.Marshal(spec)
	if err != nil {
		t.Fatal(err)
	}
	again, err := Parse(data)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(again.doc, spec.doc) {
		t.Error("a spec does not survive MarshalJSON and Parse")
	}
	if _, ok := spec.HarnessJSON("no-such-harness"); ok {
		t.Error("HarnessJSON answered for an unknown harness")
	}
}

// --------------------------------------------------------------------------------------------------
// Subset
// --------------------------------------------------------------------------------------------------

var subsetEnvs = []Env{
	{Home: "/h/u", ProjectRoot: "/r", Platform: "darwin", Exists: func(string) bool { return true }},
	{Home: "/h/u", Vars: map[string]string{"XDG_CONFIG_HOME": "/xdg"}, Platform: "linux"},
}

func mustSubset(t testing.TB, spec *Spec, options SubsetOptions) *Spec {
	t.Helper()
	sub, err := spec.Subset(options)
	if err != nil {
		t.Fatal(err)
	}
	return sub
}

func TestSubsetWithNoOptionsIsADeepCopyApartFromUnusedEncodings(t *testing.T) {
	spec := shipped(t)
	sub := mustSubset(t, spec, SubsetOptions{})
	if !reflect.DeepEqual(sub.harnesses(), spec.harnesses()) || sub.Version() != spec.Version() {
		t.Error("the copy differs")
	}
	if _, err := sub.Encode("claude-path-v1", "/a"); err != nil {
		t.Errorf("claude-path-v1 is used by a kept entry: %v", err)
	}
	for name, definition := range sub.encodings() {
		if !reflect.DeepEqual(definition, spec.encodings()[name]) {
			t.Errorf("encoding %s changed", name)
		}
	}
	// Shares nothing: emptying the copy leaves the original whole.
	before, _ := json.Marshal(spec)
	for _, harness := range sub.harnesses() {
		for key := range asObject(harness) {
			delete(asObject(harness), key)
		}
	}
	if after, _ := json.Marshal(spec); !bytes.Equal(before, after) {
		t.Error("the copy shares memory with the original")
	}
}

func TestSubsetAnswersMatchTheFullSpecForWhatWasKept(t *testing.T) {
	spec := shipped(t)
	kinds := []string{"skill", "hook", "transcript", "mcp", "memory"}
	for _, harnesses := range [][]string{nil, {"claude", "codex"}, {"cursor"}, {"gemini"}} {
		sub := mustSubset(t, spec, SubsetOptions{Harnesses: harnesses, Kinds: kinds})
		asked := harnesses
		if asked == nil {
			asked = spec.HarnessIDs()
		}
		for _, harness := range asked {
			for _, env := range subsetEnvs {
				for _, kind := range kinds {
					filter := Filter{Kind: []string{kind}, MinConfidence: "unverified", IncludeDeprecated: true}
					got, _ := json.Marshal(mustResolve(t, sub, harness, env, filter))
					want, _ := json.Marshal(mustResolve(t, spec, harness, env, filter))
					if !bytes.Equal(got, want) {
						t.Errorf("%s %s: ResolvePaths differs", harness, kind)
					}
					for index, one := range mustResolve(t, sub, harness, env, filter) {
						full := mustResolve(t, spec, harness, env, filter)[index]
						if !bytes.Equal(one.Raw, full.Raw) || !bytes.Equal(one.Definition, full.Definition) {
							t.Errorf("%s#%s: the raw entry differs in the subset", harness, one.ID)
						}
					}
					for _, scope := range []string{"user", "project", "managed"} {
						a, errA := sub.FindSurface(harness, kind, scope, env)
						b, errB := spec.FindSurface(harness, kind, scope, env)
						if errA != nil || errB != nil || !reflect.DeepEqual(a, b) {
							t.Errorf("%s %s %s: FindSurface differs", harness, kind, scope)
						}
						c, errC := sub.UnsupportedReason(harness, kind, scope)
						d, errD := spec.UnsupportedReason(harness, kind, scope)
						if errC != nil || errD != nil || !reflect.DeepEqual(c, d) {
							t.Errorf("%s %s %s: UnsupportedReason differs", harness, kind, scope)
						}
					}
				}
			}
		}
	}
}

func TestSubsetHarnessFilterKeepsAllEntriesAndPullsInRefTargets(t *testing.T) {
	spec := shipped(t)
	targets := map[string]bool{}
	for _, element := range asList(asObject(spec.harnesses()["codex"])["paths"]) {
		if ref := asString(asObject(element)["ref"]); strings.HasPrefix(ref, "shared#") {
			targets[strings.SplitN(ref, "#", 2)[1]] = true
		}
	}
	if len(targets) == 0 {
		t.Fatal("codex is expected to reference shared entries")
	}
	sub := mustSubset(t, spec, SubsetOptions{Harnesses: []string{"codex"}})
	if !reflect.DeepEqual(sub.harnesses()["codex"], spec.harnesses()["codex"]) {
		t.Error("codex changed")
	}
	if got := sub.HarnessIDs(); !reflect.DeepEqual(got, []string{"codex", "shared"}) {
		t.Errorf("harnesses: %v", got)
	}
	kept := map[string]bool{}
	for _, element := range asList(asObject(sub.harnesses()["shared"])["paths"]) {
		kept[asString(asObject(element)["id"])] = true
	}
	if !reflect.DeepEqual(kept, targets) {
		t.Errorf("shared holds %v, want %v", kept, targets)
	}
	for _, env := range subsetEnvs {
		got, _ := json.Marshal(mustResolve(t, sub, "codex", env, everything))
		want, _ := json.Marshal(mustResolve(t, spec, "codex", env, everything))
		if !bytes.Equal(got, want) {
			t.Error("codex resolves differently in the subset")
		}
	}
}

func TestSubsetKindFilterDropsOtherEntriesRowsAndEncodings(t *testing.T) {
	spec := shipped(t)
	sub := mustSubset(t, spec, SubsetOptions{Harnesses: []string{"claude"}, Kinds: []string{"skill"}})
	resolved := mustResolve(t, sub, "claude", subsetEnvs[0], everything)
	if len(resolved) == 0 {
		t.Fatal("no skill entries kept")
	}
	for _, one := range resolved {
		if one.Kind != "skill" {
			t.Errorf("kept %s of kind %s", one.ID, one.Kind)
		}
	}
	full, kept := asObject(spec.harnesses()["claude"]), asObject(sub.harnesses()["claude"])
	if len(asList(kept["paths"])) >= len(asList(full["paths"])) {
		t.Error("nothing was dropped")
	}
	for _, row := range asList(kept["unsupported"]) {
		if asObject(row)["kind"] != "skill" {
			t.Errorf("kept an unsupported row for %v", asObject(row)["kind"])
		}
	}
	if len(sub.encodings()) != 0 {
		t.Errorf("kept encodings %v", sub.encodings())
	}
	if _, err := sub.Encode("claude-path-v1", "/a"); !errors.Is(err, ErrUnknownEncoding) {
		t.Errorf("got %v", err)
	}
	if !reflect.DeepEqual(kept["roots"], full["roots"]) {
		t.Error("roots changed")
	}
	// Still a spec this loader reads, and still JSON.
	data, _ := json.Marshal(sub)
	if _, err := Parse(data); err != nil {
		t.Error(err)
	}
	// A memory subset keeps the encoding its entries are keyed by.
	memory := mustSubset(t, spec, SubsetOptions{Harnesses: []string{"claude", "codex"}, Kinds: []string{"memory"}})
	if _, err := memory.Encode("claude-path-v1", "/a"); err != nil {
		t.Errorf("a memory subset lost claude-path-v1: %v", err)
	}
}

// --------------------------------------------------------------------------------------------------
// Paths
// --------------------------------------------------------------------------------------------------

// The helpers that stand in for node:path/posix. They never consult the host OS.
func TestNodePathParity(t *testing.T) {
	joins := []struct {
		parts []string
		want  string
	}{
		{[]string{"/h", "/abs"}, "/h/abs"},
		{[]string{"/", "/Library/X"}, "/Library/X"},
		{[]string{"//h", "a"}, "/h/a"},
		{[]string{"/h/u", "a/../b/./c"}, "/h/u/b/c"},
		{[]string{"/h/u", "x/"}, "/h/u/x/"},
		{[]string{"/h/u", ""}, "/h/u"},
		{[]string{"", ""}, "."},
		{[]string{"~", ".claude"}, "~/.claude"},
		{[]string{"/h/u", "../../../x"}, "/x"},
		{[]string{`C:\Users\me`, ".claude"}, `C:\Users\me/.claude`},
	}
	for _, c := range joins {
		if got := join(c.parts...); got != c.want {
			t.Errorf("join(%q) = %q, want %q", c.parts, got, c.want)
		}
	}
	normals := [][2]string{{"/h/u/x/", "/h/u/x"}, {"/", "/"}, {"//", "/"}, {"", "."}, {"./", "."}, {"a//b/", "a/b"}}
	for _, c := range normals {
		if got := normalize(c[0]); got != c[1] {
			t.Errorf("normalize(%q) = %q, want %q", c[0], got, c[1])
		}
	}
	dirs := [][2]string{{"*/SKILL.md", "*"}, {"*.md", "."}, {"a/b/c.json", "a/b"}, {"a/b/", "a"}, {"/a", "/"}, {"/", "/"}, {"", "."}}
	for _, c := range dirs {
		if got := dirname(c[0]); got != c[1] {
			t.Errorf("dirname(%q) = %q, want %q", c[0], got, c[1])
		}
	}
}
