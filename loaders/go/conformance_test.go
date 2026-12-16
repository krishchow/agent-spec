package agentspec

// Conformance run of the Go loader: every case in conformance/cases/*.json, compared by the rules in
// conformance/README.md. Nothing is skipped. A group, case, argument, env or filter field this runner
// does not know fails the run, as does an unknown op, so a new kind of case cannot pass unnoticed.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

const repoRoot = "../.."

var conformanceOps = []string{
	"resolveCliCandidates", "resolveRoot", "resolvePaths", "findSurface", "itemPath", "encode", "relocatingVars", "unsupportedReason",
}

type conformanceGroup struct {
	Schema      string            `json:"$schema"`
	Group       string            `json:"group"`
	Description string            `json:"description"`
	Lenient     bool              `json:"lenient"`
	Spec        json.RawMessage   `json:"spec"`
	Cases       []json.RawMessage `json:"cases"`
}

type conformanceCase struct {
	Name        string          `json:"name"`
	Op          string          `json:"op"`
	Args        json.RawMessage `json:"args"`
	Env         *conformanceEnv `json:"env"`
	Expect      json.RawMessage `json:"expect"`
	ExpectError *bool           `json:"expectError"`
	Provisional bool            `json:"provisional"`
	Note        string          `json:"note"`
}

type conformanceEnv struct {
	Home        string             `json:"home"`
	ProjectRoot *string            `json:"projectRoot"`
	Platform    string             `json:"platform"`
	Vars        map[string]*string `json:"vars"`
	Existing    *[]string          `json:"existing"`
}

type conformanceFilter struct {
	Scope             json.RawMessage `json:"scope"`
	Kind              json.RawMessage `json:"kind"`
	Class             json.RawMessage `json:"class"`
	Access            json.RawMessage `json:"access"`
	Installable       *bool           `json:"installable"`
	MinConfidence     *string         `json:"minConfidence"`
	IncludeDeprecated *bool           `json:"includeDeprecated"`
}

// strict decodes JSON and refuses any field the target does not declare.
func strict(data []byte, into any) error {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	return decoder.Decode(into)
}

func readFile(t testing.TB, parts ...string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(append([]string{repoRoot}, parts...)...))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func jsonFiles(t testing.TB, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(repoRoot, dir))
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".json") {
			names = append(names, entry.Name())
		}
	}
	sort.Strings(names)
	return names
}

// sourceSpecJSON assembles a bundle-shaped document from harnesses/*.json, cli-search.json and encodings.json: the
// repository's own data, which a group without `spec` runs against. The files are spliced in as they
// are, so every entry keeps its source bytes.
func sourceSpecJSON(t testing.TB) []byte {
	t.Helper()
	var out bytes.Buffer
	fmt.Fprintf(&out, `{"specVersion":"%d.0.0-dev","encodings":`, SpecMajor)
	out.Write(readFile(t, "encodings.json"))
	out.WriteString(`,"cliSearchDirs":`)
	out.Write(readFile(t, "cli-search.json"))
	out.WriteString(`,"harnesses":{`)
	for index, name := range jsonFiles(t, "harnesses") {
		data := readFile(t, "harnesses", name)
		var harness struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(data, &harness); err != nil || harness.ID == "" {
			t.Fatalf("harnesses/%s is not a harness file (no string id): %v", name, err)
		}
		if index > 0 {
			out.WriteByte(',')
		}
		key, _ := json.Marshal(harness.ID)
		out.Write(key)
		out.WriteByte(':')
		out.Write(data)
	}
	out.WriteString("}}")
	return out.Bytes()
}

func shipped(t testing.TB) *Spec {
	t.Helper()
	spec, err := Parse(sourceSpecJSON(t))
	if err != nil {
		t.Fatal(err)
	}
	return spec
}

// plain turns a result into decoded JSON, the form the comparison rules are written for.
func plain(t testing.TB, value any) any {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	out, err := decode(data)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func show(value any) string {
	data, _ := json.Marshal(value)
	return string(data)
}

// mismatches is the subset match of conformance/README.md. It returns the paths that differ.
//   - null expects null or an absent key.
//   - An array expects an array of the same length, matched element by element.
//   - An object expects an object; only the keys it states are compared.
//   - Anything else must be equal.
func mismatches(expected, actual any, at string) []string {
	switch want := expected.(type) {
	case nil:
		if actual != nil {
			return []string{fmt.Sprintf("%s: expected null, got %s", at, show(actual))}
		}
		return nil
	case []any:
		got, ok := actual.([]any)
		if !ok {
			return []string{fmt.Sprintf("%s: expected an array, got %s", at, show(actual))}
		}
		if len(got) != len(want) {
			return []string{fmt.Sprintf("%s: expected %d elements, got %d: %s", at, len(want), len(got), show(actual))}
		}
		var out []string
		for index, element := range want {
			out = append(out, mismatches(element, got[index], fmt.Sprintf("%s[%d]", at, index))...)
		}
		return out
	case map[string]any:
		got, ok := actual.(map[string]any)
		if !ok {
			return []string{fmt.Sprintf("%s: expected an object, got %s", at, show(actual))}
		}
		keys := make([]string, 0, len(want))
		for key := range want {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		var out []string
		for _, key := range keys {
			out = append(out, mismatches(want[key], got[key], at+"."+key)...)
		}
		return out
	case json.Number:
		got, ok := actual.(json.Number)
		if ok {
			a, errA := want.Float64()
			b, errB := got.Float64()
			if errA == nil && errB == nil && a == b {
				return nil
			}
		}
	default: // string or bool
		if expected == actual {
			return nil
		}
	}
	return []string{fmt.Sprintf("%s: expected %s, got %s", at, show(expected), show(actual))}
}

func envOf(c conformanceCase) (Env, error) {
	if c.Env == nil {
		return Env{}, fmt.Errorf("case %q needs an env", c.Name)
	}
	env := Env{Home: c.Env.Home, Platform: c.Env.Platform, Vars: map[string]string{}}
	// Absent and null both mean "no project"; so does the empty string, which the loader decides.
	if c.Env.ProjectRoot != nil {
		env.ProjectRoot = *c.Env.ProjectRoot
	}
	for name, value := range c.Env.Vars {
		if value != nil {
			env.Vars[name] = *value
		}
	}
	// When `existing` is absent the loader gets no callback at all.
	if c.Env.Existing != nil {
		existing := map[string]bool{}
		for _, path := range *c.Env.Existing {
			existing[path] = true
		}
		env.Exists = func(path string) bool { return existing[path] }
	}
	return env, nil
}

// oneOrMany reads a filter field that is one value or a list.
func oneOrMany(data json.RawMessage) ([]string, error) {
	if data == nil {
		return nil, nil
	}
	var one string
	if json.Unmarshal(data, &one) == nil {
		return []string{one}, nil
	}
	many := []string{}
	if err := json.Unmarshal(data, &many); err != nil {
		return nil, fmt.Errorf("conformance runner: a filter value must be a string or a list of strings: %s", data)
	}
	return many, nil
}

func filterOf(data json.RawMessage) (Filter, error) {
	var filter Filter
	if data == nil {
		return filter, nil
	}
	var given conformanceFilter
	if err := strict(data, &given); err != nil {
		return filter, fmt.Errorf("conformance runner: filter: %w", err)
	}
	var err error
	for _, field := range []struct {
		from json.RawMessage
		into *[]string
	}{{given.Scope, &filter.Scope}, {given.Kind, &filter.Kind}, {given.Class, &filter.Class}, {given.Access, &filter.Access}} {
		if *field.into, err = oneOrMany(field.from); err != nil {
			return filter, err
		}
	}
	filter.Installable = given.Installable
	if given.MinConfidence != nil {
		filter.MinConfidence = *given.MinConfidence
	}
	if given.IncludeDeprecated != nil {
		filter.IncludeDeprecated = *given.IncludeDeprecated
	}
	return filter, nil
}

// errRunner marks a failure of the runner itself (a malformed case), which must never be taken for
// the error an `expectError` case asks for.
type errRunner struct{ error }

func runnerError(format string, args ...any) error {
	return errRunner{fmt.Errorf("conformance runner: "+format, args...)}
}

// run maps a case to a loader call, as the table in conformance/README.md says.
func run(spec *Spec, c conformanceCase) (any, error) {
	args := func(into any) error {
		if err := strict(c.Args, into); err != nil {
			return runnerError("args of %q: %v", c.Name, err)
		}
		return nil
	}
	env := func() (Env, error) {
		env, err := envOf(c)
		if err != nil {
			return env, errRunner{err}
		}
		return env, nil
	}
	switch c.Op {
	case "resolveCliCandidates":
		var a struct{ Harness string }
		if err := args(&a); err != nil {
			return nil, err
		}
		e, err := env()
		if err != nil {
			return nil, err
		}
		return spec.ResolveCLICandidates(a.Harness, e)
	case "resolveRoot":
		var a struct{ Harness, Root, Scope string }
		if err := args(&a); err != nil {
			return nil, err
		}
		e, err := env()
		if err != nil {
			return nil, err
		}
		path, ok, err := spec.ResolveRoot(a.Harness, a.Root, a.Scope, e)
		if err != nil || !ok {
			return nil, err
		}
		return path, nil
	case "resolvePaths":
		var a struct {
			Harness string
			Filter  json.RawMessage
			IDs     []string `json:"ids"`
		}
		if err := args(&a); err != nil {
			return nil, err
		}
		e, err := env()
		if err != nil {
			return nil, err
		}
		filter, err := filterOf(a.Filter)
		if err != nil {
			return nil, errRunner{err}
		}
		resolved, err := spec.ResolvePaths(a.Harness, e, filter)
		if err != nil || len(a.IDs) == 0 {
			return resolved, err
		}
		kept := []ResolvedPath{}
		for _, one := range resolved {
			for _, id := range a.IDs {
				if one.ID == id {
					kept = append(kept, one)
					break
				}
			}
		}
		return kept, nil
	case "findSurface":
		var a struct{ Harness, Kind, Scope string }
		if err := args(&a); err != nil {
			return nil, err
		}
		e, err := env()
		if err != nil {
			return nil, err
		}
		return spec.FindSurface(a.Harness, a.Kind, a.Scope, e)
	case "itemPath":
		var a struct {
			Harness string
			ID      string `json:"id"`
			Values  map[string]string
		}
		if err := args(&a); err != nil {
			return nil, err
		}
		e, err := env()
		if err != nil {
			return nil, err
		}
		everything, err := spec.ResolvePaths(a.Harness, e, Filter{MinConfidence: "unverified", IncludeDeprecated: true})
		if err != nil {
			return nil, err
		}
		for _, one := range everything {
			if one.ID == a.ID {
				return one.ItemPath(a.Values)
			}
		}
		return nil, runnerError("no resolved entry %s#%s", a.Harness, a.ID)
	case "encode":
		var a struct{ Encoding, Value string }
		if err := args(&a); err != nil {
			return nil, err
		}
		return spec.Encode(a.Encoding, a.Value)
	case "relocatingVars":
		// A pointer keeps "no harness" (the union) apart from the empty id (an unknown harness).
		var a struct{ Harness *string }
		if err := args(&a); err != nil {
			return nil, err
		}
		if a.Harness == nil {
			return spec.AllRelocatingVars()
		}
		return spec.RelocatingVars(*a.Harness)
	case "unsupportedReason":
		var a struct{ Harness, Kind, Scope string }
		if err := args(&a); err != nil {
			return nil, err
		}
		return spec.UnsupportedReason(a.Harness, a.Kind, a.Scope)
	default:
		return nil, runnerError("unknown op %q", c.Op)
	}
}

func TestConformance(t *testing.T) {
	files := jsonFiles(t, "conformance/cases")
	if len(files) == 0 {
		t.Fatal("no conformance groups found")
	}
	source := shipped(t)
	total, ran, passed := 0, 0, 0
	used := map[string]bool{}
	for _, file := range files {
		var group conformanceGroup
		if err := strict(readFile(t, "conformance", "cases", file), &group); err != nil {
			t.Fatalf("%s: %v", file, err)
		}
		if group.Group+".json" != file {
			t.Errorf("%s: group is %q, which is not the filename stem", file, group.Group)
		}
		if len(group.Cases) == 0 {
			t.Errorf("%s: no cases", file)
		}
		spec := source
		if group.Spec != nil {
			var err error
			if spec, err = Parse(group.Spec); err != nil {
				t.Fatalf("%s: the inline spec does not parse: %v", file, err)
			}
		}
		names := map[string]bool{}
		for index, data := range group.Cases {
			total++
			var c conformanceCase
			if err := strict(data, &c); err != nil {
				t.Errorf("%s: case %d: %v", file, index, err)
				continue
			}
			if c.Name == "" || names[c.Name] {
				t.Errorf("%s: case %d: the name %q is empty or used twice", file, index, c.Name)
				continue
			}
			names[c.Name] = true
			used[c.Op] = true
			ok := t.Run(strings.TrimSuffix(file, ".json")+"/"+c.Name, func(t *testing.T) {
				ran++
				wantError := c.ExpectError != nil && *c.ExpectError
				if (c.Expect != nil) == (c.ExpectError != nil) || (c.ExpectError != nil && !wantError) {
					t.Fatal("a case needs exactly one of expect and expectError: true")
				}
				result, err := run(spec, c)
				if runner, isRunner := err.(errRunner); isRunner {
					t.Fatal(runner)
				}
				if wantError {
					if err == nil {
						t.Fatalf("expected an error, got %s", show(result))
					}
					return
				}
				if err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
				expected, err := decode(c.Expect)
				if err != nil {
					t.Fatalf("expect is not JSON: %v", err)
				}
				for _, difference := range mismatches(expected, plain(t, result), "$") {
					t.Error(difference)
				}
			})
			if ok {
				passed++
			}
		}
	}
	for _, op := range conformanceOps {
		if !used[op] {
			t.Errorf("no case exercises %s", op)
		}
	}
	if ran != total {
		t.Errorf("%d of %d cases ran: every case must run", ran, total)
	}
	t.Logf("conformance: %d groups, %d cases, %d ran, %d passed", len(files), total, ran, passed)
}

// The comparison itself, checked against the rules it implements.
func TestMismatches(t *testing.T) {
	value := func(text string) any {
		out, err := decode([]byte(text))
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	same := [][2]string{
		{`null`, `null`},
		{`{"install": null}`, `{}`},
		{`{"a": 1}`, `{"a": 1, "b": 2}`},
		{`[{"a": 1}]`, `[{"a": 1, "b": 2}]`},
		{`{"n": 25}`, `{"n": 25.0}`},
		{`[]`, `[]`},
		{`"x"`, `"x"`},
		{`false`, `false`},
	}
	for _, pair := range same {
		if got := mismatches(value(pair[0]), value(pair[1]), "$"); len(got) != 0 {
			t.Errorf("%s should match %s: %v", pair[0], pair[1], got)
		}
	}
	different := [][2]string{
		{`null`, `""`},
		{`{"a": null}`, `{"a": false}`},
		{`[]`, `null`},
		{`[1]`, `[1, 2]`},
		{`[1, 2]`, `[1]`},
		{`{"a": 1}`, `{}`},
		{`{"a": 1}`, `[]`},
		{`{}`, `null`},
		{`false`, `null`},
		{`false`, `0`},
		{`1`, `true`},
		{`"1"`, `1`},
		{`"x"`, `"y"`},
	}
	for _, pair := range different {
		if got := mismatches(value(pair[0]), value(pair[1]), "$"); len(got) == 0 {
			t.Errorf("%s should not match %s", pair[0], pair[1])
		}
	}
}
