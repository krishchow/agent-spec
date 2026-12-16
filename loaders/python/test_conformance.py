"""Conformance run of the Python loader.

Runs every case in conformance/cases/*.json against loaders/python/agent_spec.py, plus the per-loader
checks that are not expressible as cases (parse_spec, load_spec, purity, subset).

    /usr/bin/python3 -I loaders/python/test_conformance.py

Standard library only; Python 3.9. With -I the script's directory is not on sys.path, so it is added
explicitly below.
"""

import copy
import json
import os
import re
import sqlite3
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import agent_spec  # noqa: E402

CASES_DIR = os.path.join(REPO, "conformance", "cases")
HARNESSES_DIR = os.path.join(REPO, "harnesses")
BUNDLE = os.path.join(REPO, "bundle", "harnesses.json")

OPS = frozenset(
    ["resolveCliCandidates", "resolveRoot", "resolvePaths", "findSurface", "itemPath", "encode", "relocatingVars", "unsupportedReason"]
)
# conformance/README.md: `filter` uses the TypeScript field names.
FILTER_ARGS = {
    "scope": "scope",
    "kind": "kind",
    "class": "cls",
    "access": "access",
    "installable": "installable",
    "minConfidence": "min_confidence",
    "includeDeprecated": "include_deprecated",
}


def read_json(*parts):
    with open(os.path.join(*parts), "r", encoding="utf-8") as handle:
        return json.load(handle)


def show(value):
    return json.dumps(value, sort_keys=True, default=repr)


def mismatches(expected, actual, at="$"):
    """Subset match, as conformance/README.md defines it. Returns the paths that differ.

    - None expects None or an absent key.
    - A list expects a list of the same length, matched element by element.
    - A dict expects a dict; only the keys it states are compared.
    """
    if expected is None:
        return [] if actual is None else ["%s: expected null, got %s" % (at, show(actual))]
    if isinstance(expected, list):
        if not isinstance(actual, list):
            return ["%s: expected an array, got %s" % (at, show(actual))]
        if len(actual) != len(expected):
            return ["%s: expected %d elements, got %d: %s" % (at, len(expected), len(actual), show(actual))]
        out = []
        for index, element in enumerate(expected):
            out.extend(mismatches(element, actual[index], "%s[%d]" % (at, index)))
        return out
    if isinstance(expected, dict):
        if not isinstance(actual, dict):
            return ["%s: expected an object, got %s" % (at, show(actual))]
        out = []
        for key in expected:
            out.extend(mismatches(expected[key], actual.get(key), "%s.%s" % (at, key)))
        return out
    # True == 1 in Python; JSON keeps booleans and numbers apart.
    same = isinstance(expected, bool) == isinstance(actual, bool) and expected == actual
    return [] if same else ["%s: expected %s, got %s" % (at, show(expected), show(actual))]


def env_of(case):
    given = case.get("env")
    if given is None:
        raise AssertionError('case "%s" needs an env' % case["name"])
    env = {"home": given["home"], "vars": given["vars"], "platform": given["platform"]}
    if "projectRoot" in given:
        env["projectRoot"] = given["projectRoot"]
    # When `existing` is absent the loader gets no callback at all.
    if "existing" in given:
        existing = frozenset(given["existing"])
        env["exists"] = lambda path: path in existing
    return env


def filter_kwargs(given):
    kwargs = {}
    for key, value in (given or {}).items():
        if key not in FILTER_ARGS:
            raise AssertionError("conformance runner: unknown filter field %s" % key)
        kwargs[FILTER_ARGS[key]] = value
    return kwargs


def run(spec, case):
    args = case["args"]
    op = case["op"]
    if op == "resolveCliCandidates":
        return agent_spec.resolve_cli_candidates(spec, args["harness"], env_of(case))
    if op == "resolveRoot":
        return agent_spec.resolve_root(spec, args["harness"], args["root"], args["scope"], env_of(case))
    if op == "resolvePaths":
        resolved = agent_spec.resolve_paths(spec, args["harness"], env_of(case), **filter_kwargs(args.get("filter")))
        if args.get("ids"):
            resolved = [one for one in resolved if one["id"] in args["ids"]]
        return resolved
    if op == "findSurface":
        return agent_spec.find_surface(spec, args["harness"], args["kind"], args["scope"], env_of(case))
    if op == "itemPath":
        everything = agent_spec.resolve_paths(
            spec, args["harness"], env_of(case), min_confidence="unverified", include_deprecated=True
        )
        found = [one for one in everything if one["id"] == args["id"]]
        if not found:
            raise AssertionError("conformance runner: no resolved entry %s#%s" % (args["harness"], args["id"]))
        return agent_spec.item_path(found[0], args["values"])
    if op == "encode":
        return agent_spec.encode(spec, args["encoding"], args["value"])
    if op == "relocatingVars":
        return agent_spec.relocating_vars(spec, args.get("harness"))
    if op == "unsupportedReason":
        return agent_spec.unsupported_reason(spec, args["harness"], args["kind"], args["scope"])
    raise AssertionError("conformance runner: unknown op %s" % op)


GROUP_FILES = sorted(name for name in os.listdir(CASES_DIR) if name.endswith(".json"))
GROUPS = [(name, read_json(CASES_DIR, name)) for name in GROUP_FILES]
_SHIPPED = []


def shipped():
    """The repository's own data, read from the source files: what a group without `spec` runs against."""
    if not _SHIPPED:
        _SHIPPED.append(agent_spec.load_spec(HARNESSES_DIR))
    return _SHIPPED[0]


class ConformanceCases(unittest.TestCase):
    """One generated test method per case; see _add_case_tests below."""

    maxDiff = None


def _make_case_test(file_name, group, case):
    def test(self):
        spec = agent_spec.parse_spec(group["spec"]) if "spec" in group else shipped()
        if case.get("expectError"):
            with self.assertRaises(Exception):
                run(spec, case)
            return
        self.assertIn("expect", case, "a case needs expect or expectError")
        self.assertEqual(mismatches(case["expect"], run(spec, case)), [], "%s: %s" % (file_name, case["name"]))

    return test


def _add_case_tests():
    count = 0
    for file_name, group in GROUPS:
        stem = file_name[: -len(".json")]
        for index, case in enumerate(group["cases"]):
            slug = re.sub(r"[^A-Za-z0-9]+", "_", case["name"]).strip("_")
            name = "test_%s_%03d_%s" % (re.sub(r"[^A-Za-z0-9]+", "_", stem), index, slug)
            test = _make_case_test(file_name, group, case)
            test.__doc__ = "%s: %s" % (file_name, case["name"])
            setattr(ConformanceCases, name, test)
            count += 1
    return count


CASE_COUNT = _add_case_tests()


class Fixtures(unittest.TestCase):
    def test_cases_exist(self):
        self.assertGreater(len(GROUPS), 0)
        self.assertGreater(CASE_COUNT, 0)
        generated = [name for name in dir(ConformanceCases) if name.startswith("test_")]
        self.assertEqual(len(generated), CASE_COUNT, "two cases produced the same test name")

    def test_groups_are_well_formed(self):
        for file_name, group in GROUPS:
            self.assertEqual(group["group"] + ".json", file_name)
            names = [case["name"] for case in group["cases"]]
            self.assertEqual(len(set(names)), len(names), file_name)
            for case in group["cases"]:
                self.assertIn(case["op"], OPS, "%s: %s" % (file_name, case["name"]))

    def test_every_op_is_exercised(self):
        used = set(case["op"] for _name, group in GROUPS for case in group["cases"])
        self.assertEqual(used, set(OPS))


class Purity(unittest.TestCase):
    def test_resolution_never_consults_the_real_environment(self):
        before = os.environ.get("CLAUDE_CONFIG_DIR")
        os.environ["CLAUDE_CONFIG_DIR"] = "/from-process-env"
        try:
            env = {"home": "/h/u", "vars": {}, "platform": "darwin"}
            self.assertEqual(agent_spec.resolve_root(shipped(), "claude", "config", "user", env), "/h/u/.claude")
        finally:
            if before is None:
                del os.environ["CLAUDE_CONFIG_DIR"]
            else:
                os.environ["CLAUDE_CONFIG_DIR"] = before

    def test_the_loader_source_never_names_the_process_environment(self):
        with open(os.path.join(HERE, "agent_spec.py"), "r", encoding="utf-8") as handle:
            source = handle.read()
        for needle in (r"\benviron\b", r"\bgetenv", r"\bexpanduser", r"\bexpandvars", r"\bgetcwd"):
            self.assertIsNone(re.search(needle, source), needle)

    def test_the_loader_imports_only_the_standard_library(self):
        with open(os.path.join(HERE, "agent_spec.py"), "r", encoding="utf-8") as handle:
            source = handle.read()
        imported = set(re.findall(r"^\s*(?:import|from)\s+([A-Za-z_][A-Za-z0-9_]*)", source, re.MULTILINE))
        self.assertEqual(imported, {"copy", "json", "os", "posixpath", "re"})

    def test_the_spec_is_not_mutated_and_results_share_nothing_with_it(self):
        spec = copy.deepcopy(shipped())
        snapshot = json.dumps(spec, sort_keys=True)
        env = {"home": "/h/u", "projectRoot": "/r", "vars": {}, "platform": "darwin"}
        described = set()
        for harness in spec["harnesses"]:
            resolved = agent_spec.resolve_paths(
                spec, harness, env, min_confidence="unverified", include_deprecated=True
            )
            surfaces = []
            for kind in ("skill", "hook", "mcp", "settings", "transcript"):
                for scope in ("user", "project", "managed"):
                    surfaces.extend(agent_spec.find_surface(spec, harness, kind, scope, env))
            for surface in surfaces:
                if surface.get("keyPath") is not None:
                    surface["keyPath"].append("PreToolUse")
                for alternate in surface.get("keyPathAlternates") or []:
                    alternate.append("scribble")
            # Scribble over everything returned; the spec must not notice.
            for one in resolved + surfaces:
                one["candidates"].append("scribble")
                one["origin"]["id"] = "scribble"
                for section in one.get("sections", []):
                    section["keyPath"] = ["scribble"]
                for key in one.get("keyedBy", []):
                    key["encoding"] = "scribble"
                if "session" in one:
                    one["session"].clear()
                for field in (one.get("frontmatter") or {}).get("fields", {}).values():
                    field["at"].append("/scribble")
                if "frontmatter" in one:
                    described.add("frontmatter")
                    one["frontmatter"]["fields"].clear()
                if "database" in one:
                    described.add("database")
                    one["database"]["columns"]["text"].append("scribble")
                    one["database"].clear()
        agent_spec.relocating_vars(spec)
        agent_spec.subset(spec, kinds=["skill"])["harnesses"].clear()
        self.assertEqual(json.dumps(spec, sort_keys=True), snapshot)
        # The scribbling above reached a real frontmatter and a real database description.
        self.assertEqual(described, {"frontmatter", "database"})


class CodexMemory(unittest.TestCase):
    def test_sqlite_mapping(self):
        env = {"home": "/h/u", "projectRoot": "/r", "vars": {}, "platform": "darwin"}
        paths = {p["id"]: p for p in agent_spec.resolve_paths(shipped(), "codex", env)}
        memory = paths["memory-db.user"]["database"]
        join = memory["projectJoin"]
        target = paths[join["entry"]]["database"]
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        with open(os.path.join(REPO, "conformance", "fixtures", "codex-memory.sql"), encoding="utf-8") as f:
            db.executescript(f.read())

        info = db.execute(f"PRAGMA table_info({memory['table']})").fetchall()
        self.assertEqual(
            {name: (kind, not required, bool(pk)) for _, name, kind, required, _, pk in info},
            {name: (d["type"], d["nullable"], d.get("primaryKey", False))
             for name, d in memory["definitions"].items()},
        )
        text = ", ".join("m." + name for name in memory["columns"]["text"])
        rows = db.execute(
            f"SELECT {text}, t.{join['cwd']}, t.{join['repoUrl']}, t.{join['rolloutPath']} "
            f"FROM {memory['table']} m LEFT JOIN state.{target['table']} t "
            f"ON m.{join['localColumn']} = t.{join['targetColumn']} "
            f"ORDER BY m.{memory['columns']['written']}"
        ).fetchall()
        self.assertEqual(rows, [
            ("", "Summary only", "/work/demo", "https://example.org/demo.git", "/runs/a.jsonl"),
            ("Local", "No remote", "/work/local", None, "/runs/b.jsonl"),
            ("Older", "Missing thread", None, None, None),
        ])


class OddArguments(unittest.TestCase):
    """Values outside the schema are unknown, never an error (except a missing home)."""

    ENV = {"home": "/h/u", "projectRoot": "/r", "vars": {}, "platform": "darwin"}

    def test_an_unknown_minimum_confidence_falls_back_to_observed(self):
        observed = len(agent_spec.resolve_paths(shipped(), "gemini", self.ENV))
        unverified = len(agent_spec.resolve_paths(shipped(), "gemini", self.ENV, min_confidence="unverified"))
        self.assertGreater(unverified, observed)
        for name in ("constructor", "toString", "__proto__", "attested", None, 3):
            with self.subTest(name):
                got = agent_spec.resolve_paths(shipped(), "gemini", self.ENV, min_confidence=name)
                self.assertEqual(len(got), observed)

    def test_a_project_root_that_is_not_a_non_empty_string_means_no_project(self):
        for project_root in (None, "", 0):
            with self.subTest(repr(project_root)):
                env = dict(self.ENV, projectRoot=project_root)
                self.assertEqual(agent_spec.resolve_paths(shipped(), "claude", env, scope="project"), [])
                self.assertIsNone(agent_spec.resolve_root(shipped(), "claude", "config", "project", env))

    def test_home_must_be_a_non_empty_string(self):
        for home in (None, "", 7):
            with self.subTest(repr(home)):
                env = dict(self.ENV, home=home)
                with self.assertRaisesRegex(agent_spec.AgentSpecError, "env.home must be a non-empty string"):
                    agent_spec.resolve_paths(shipped(), "claude", env)
                with self.assertRaisesRegex(agent_spec.AgentSpecError, "env.home"):
                    agent_spec.resolve_root(shipped(), "claude", "config", "user", env)
                with self.assertRaisesRegex(agent_spec.AgentSpecError, "env.home"):
                    agent_spec.find_surface(shipped(), "claude", "skill", "user", env)
        env = dict(self.ENV)
        del env["home"]
        with self.assertRaises(agent_spec.AgentSpecError):
            agent_spec.resolve_paths(shipped(), "claude", env)

    def test_surfaces_of_one_file_share_no_lists(self):
        env = {"home": "/h/u", "vars": {}, "platform": "linux"}
        for harness in shipped()["harnesses"]:
            for kind in ("hook", "mcp"):
                surfaces = agent_spec.find_surface(shipped(), harness, kind, "user", env)
                seen = set()
                for surface in surfaces:
                    for key in ("candidates", "keyPath", "origin"):
                        if surface.get(key) is not None:
                            self.assertNotIn(id(surface[key]), seen)
                            seen.add(id(surface[key]))


class Encode(unittest.TestCase):
    def test_claude_path_v1_counts_utf16_code_units(self):
        spec = shipped()
        # U+1F600 is two UTF-16 code units, U+00E9 and U+4E2D are one each.
        self.assertEqual(agent_spec.encode(spec, "claude-path-v1", "/a/\U0001F600"), "-a---")
        self.assertEqual(agent_spec.encode(spec, "claude-path-v1", "/a/é中"), "-a---")
        # A lone surrogate (possible after json.loads) is one code unit.
        self.assertEqual(agent_spec.encode(spec, "claude-path-v1", json.loads('"/a/\\ud83d"')), "-a--")
        # Non-ASCII letters and digits are not [A-Za-z0-9].
        self.assertEqual(agent_spec.encode(spec, "claude-path-v1", "٣ß"), "--")

    def test_unknown_and_unimplemented_encodings_raise(self):
        with self.assertRaises(agent_spec.AgentSpecError):
            agent_spec.encode(shipped(), "no-such-encoding", "x")
        declared_only = agent_spec.parse_spec(
            {"specVersion": "1.0.0", "encodings": {"future-v9": {}}, "harnesses": {}}
        )
        with self.assertRaises(agent_spec.AgentSpecError):
            agent_spec.encode(declared_only, "future-v9", "x")


class ParseSpec(unittest.TestCase):
    def test_accepts_any_1_x_version_and_defaults_encodings(self):
        spec = agent_spec.parse_spec({"specVersion": "1.42.0", "harnesses": {}})
        self.assertEqual(spec["encodings"], {})
        self.assertEqual(spec["harnesses"], {})
        self.assertEqual(agent_spec.parse_spec({"specVersion": "1", "harnesses": {}})["specVersion"], "1")

    def test_refuses(self):
        refused = [
            ("another major", {"specVersion": "2.0.0", "harnesses": {}}),
            ("major zero", {"specVersion": "0.9.0", "harnesses": {}}),
            ("major ten", {"specVersion": "10.0.0", "harnesses": {}}),
            ("no version", {"harnesses": {}}),
            ("a non-numeric version", {"specVersion": "one", "harnesses": {}}),
            ("a numeric version", {"specVersion": 1, "harnesses": {}}),
            ("a version with a trailing newline", {"specVersion": "1\n", "harnesses": {}}),
            ("no harnesses", {"specVersion": "1.0.0"}),
            ("harnesses as an array", {"specVersion": "1.0.0", "harnesses": []}),
            ("encodings as null", {"specVersion": "1.0.0", "harnesses": {}, "encodings": None}),
            ("encodings as an array", {"specVersion": "1.0.0", "harnesses": {}, "encodings": []}),
            ("encodings as a string", {"specVersion": "1.0.0", "harnesses": {}, "encodings": "x"}),
            ("not an object", "1.0.0"),
            ("null", None),
        ]
        for name, data in refused:
            with self.subTest(name):
                with self.assertRaisesRegex(agent_spec.AgentSpecError, "agent-spec"):
                    agent_spec.parse_spec(data)

    def test_unknown_harness_raises(self):
        env = {"home": "/h/u", "vars": {}, "platform": "darwin"}
        with self.assertRaises(agent_spec.AgentSpecError):
            agent_spec.resolve_paths(shipped(), "no-such-harness", env)
        with self.assertRaises(agent_spec.AgentSpecError):
            agent_spec.relocating_vars(shipped(), "no-such-harness")


class LoadSpec(unittest.TestCase):
    def test_directory_holds_every_harness_file_and_the_encodings(self):
        spec = shipped()
        files = sorted(name for name in os.listdir(HARNESSES_DIR) if name.endswith(".json"))
        self.assertEqual(sorted(spec["harnesses"]), sorted(name[: -len(".json")] for name in files))
        for name in files:
            self.assertEqual(spec["harnesses"][name[: -len(".json")]], read_json(HARNESSES_DIR, name))
        self.assertEqual(spec["encodings"], read_json(REPO, "encodings.json"))
        self.assertTrue(spec["specVersion"].startswith("1."))

    def test_bundle_file_round_trip(self):
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "harnesses.json")
            with open(path, "w", encoding="utf-8") as handle:
                json.dump(dict(shipped(), specVersion="1.2.3"), handle)
            spec = agent_spec.load_spec(path)
        self.assertEqual(spec["specVersion"], "1.2.3")
        self.assertEqual(spec["harnesses"], shipped()["harnesses"])
        self.assertEqual(spec["encodings"], shipped()["encodings"])

    def test_directory_errors(self):
        with tempfile.TemporaryDirectory() as directory:
            harnesses = os.path.join(directory, "harnesses")
            os.mkdir(harnesses)
            with self.assertRaises(agent_spec.AgentSpecError):
                agent_spec.load_spec(harnesses)  # empty
            for name in ("a.json", "b.json"):
                with open(os.path.join(harnesses, name), "w", encoding="utf-8") as handle:
                    json.dump({"id": "same", "label": "x", "paths": []}, handle)
            with self.assertRaises(agent_spec.AgentSpecError):
                agent_spec.load_spec(harnesses)  # duplicate id
            os.remove(os.path.join(harnesses, "b.json"))
            spec = agent_spec.load_spec(harnesses)  # no encodings.json beside the directory
            self.assertEqual(spec["encodings"], {})
            self.assertEqual(list(spec["harnesses"]), ["same"])

    @unittest.skipUnless(os.path.isfile(BUNDLE), "bundle/harnesses.json has not been generated yet")
    def test_committed_bundle_equals_the_sources(self):
        spec = agent_spec.load_spec(BUNDLE)
        self.assertEqual(spec["harnesses"], shipped()["harnesses"])
        self.assertEqual(spec["encodings"], shipped()["encodings"])


class Subset(unittest.TestCase):
    ENVS = [
        {"home": "/h/u", "projectRoot": "/r", "vars": {}, "platform": "darwin", "exists": lambda path: True},
        {"home": "/h/u", "vars": {"XDG_CONFIG_HOME": "/xdg"}, "platform": "linux"},
    ]
    EVERYTHING = {"min_confidence": "unverified", "include_deprecated": True}

    def test_no_arguments_is_a_deep_copy_apart_from_unused_encodings(self):
        spec = shipped()
        sub = agent_spec.subset(spec)
        self.assertEqual(sub["harnesses"], spec["harnesses"])
        self.assertIsNot(sub["harnesses"]["claude"], spec["harnesses"]["claude"])
        self.assertEqual(sub["specVersion"], spec["specVersion"])
        self.assertIn("claude-path-v1", sub["encodings"])
        for name, definition in sub["encodings"].items():
            self.assertEqual(definition, spec["encodings"][name])

    def test_answers_match_the_full_spec_for_what_was_kept(self):
        spec = shipped()
        kinds = ["skill", "hook", "transcript", "mcp"]
        for harnesses in (None, ["claude", "codex"], ["cursor"], "gemini"):
            sub = agent_spec.subset(spec, harnesses=harnesses, kinds=kinds)
            asked = harnesses
            if harnesses is None:
                asked = list(spec["harnesses"])
            elif isinstance(harnesses, str):
                asked = [harnesses]
            for harness in asked:
                for env in self.ENVS:
                    for kind in kinds:
                        self.assertEqual(
                            agent_spec.resolve_paths(sub, harness, env, kind=kind, **self.EVERYTHING),
                            agent_spec.resolve_paths(spec, harness, env, kind=kind, **self.EVERYTHING),
                            "%s %s" % (harness, kind),
                        )
                        for scope in ("user", "project", "managed"):
                            self.assertEqual(
                                agent_spec.find_surface(sub, harness, kind, scope, env),
                                agent_spec.find_surface(spec, harness, kind, scope, env),
                                "%s %s %s" % (harness, kind, scope),
                            )
                            self.assertEqual(
                                agent_spec.unsupported_reason(sub, harness, kind, scope),
                                agent_spec.unsupported_reason(spec, harness, kind, scope),
                            )

    def test_harness_filter_keeps_all_entries_and_pulls_in_ref_targets(self):
        spec = shipped()
        refs = [
            entry
            for entry in spec["harnesses"]["codex"]["paths"]
            if isinstance(entry.get("ref"), str) and entry["ref"].startswith("shared#")
        ]
        self.assertTrue(refs, "codex is expected to reference shared entries")
        sub = agent_spec.subset(spec, harnesses=["codex"])
        self.assertEqual(sub["harnesses"]["codex"], spec["harnesses"]["codex"])
        self.assertEqual(sorted(sub["harnesses"]), ["codex", "shared"])
        targets = sorted(set(entry["ref"].split("#")[1] for entry in refs))
        self.assertEqual(sorted(entry["id"] for entry in sub["harnesses"]["shared"]["paths"]), targets)
        for env in self.ENVS:
            self.assertEqual(
                agent_spec.resolve_paths(sub, "codex", env, **self.EVERYTHING),
                agent_spec.resolve_paths(spec, "codex", env, **self.EVERYTHING),
            )

    def test_kind_filter_drops_other_entries_rows_and_encodings(self):
        spec = shipped()
        sub = agent_spec.subset(spec, harnesses=["claude"], kinds="skill")
        env = self.ENVS[0]
        kinds = set(one["kind"] for one in agent_spec.resolve_paths(sub, "claude", env, **self.EVERYTHING))
        self.assertEqual(kinds, {"skill"})
        self.assertLess(len(sub["harnesses"]["claude"]["paths"]), len(spec["harnesses"]["claude"]["paths"]))
        for row in sub["harnesses"]["claude"].get("unsupported", []):
            self.assertEqual(row["kind"], "skill")
        self.assertEqual(sub["encodings"], {})
        with self.assertRaises(agent_spec.AgentSpecError):
            agent_spec.encode(sub, "claude-path-v1", "/a")
        self.assertEqual(sub["harnesses"]["claude"]["roots"], spec["harnesses"]["claude"]["roots"])
        # Still a spec this loader reads, and still JSON.
        agent_spec.parse_spec(json.loads(json.dumps(sub)))

    def test_unknown_harness_raises(self):
        with self.assertRaises(agent_spec.AgentSpecError):
            agent_spec.subset(shipped(), harnesses=["no-such-harness"])


class NodePathParity(unittest.TestCase):
    """The helpers that stand in for node:path/posix, where posixpath behaves differently."""

    def test_join_and_normalize(self):
        join = agent_spec._join
        self.assertEqual(join("/h", "/abs"), "/h/abs")  # posixpath.join would restart at /abs
        self.assertEqual(join("/", "/Library/X"), "/Library/X")
        self.assertEqual(join("//h", "a"), "/h/a")  # posixpath.normpath keeps a leading //
        self.assertEqual(join("/h/u", "a/../b/./c"), "/h/u/b/c")
        self.assertEqual(join("/h/u", "x/"), "/h/u/x/")  # node keeps a trailing slash
        self.assertEqual(agent_spec._normalize("/h/u/x/"), "/h/u/x")
        self.assertEqual(agent_spec._normalize("/"), "/")
        self.assertEqual(agent_spec._normalize("//"), "/")
        self.assertEqual(agent_spec._dirname("*/SKILL.md"), "*")
        self.assertEqual(agent_spec._dirname("*.md"), ".")
        self.assertEqual(agent_spec._dirname("a/b/c.json"), "a/b")


if __name__ == "__main__":
    unittest.main(verbosity=1)
