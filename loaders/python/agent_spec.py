"""agent-spec reference loader for Python.

One file, standard library only, runs on Python 3.9. It mirrors the TypeScript loader in
loaders/ts/src (snake_case names, plain dicts in and out) and must pass every case in
conformance/cases/*.json.

Resolution is pure. Nothing here reads the process environment, and the filesystem is touched only by
load_spec(), which reads the files it is pointed at. Everything a path depends on is passed in `env`:

    env = {
        "home": "/Users/me",            # required, non-empty; used as given
        "projectRoot": "/work/repo",    # optional; absent, None or "" means no project
        "vars": {"CLAUDE_CONFIG_DIR": "/alt"},   # the variables to honour; {} for none
        "platform": "darwin",           # "darwin", "linux" or "win32"
        "exists": os.path.exists,       # optional; without it `when: "exists"` is never chosen
    }

Paths use POSIX semantics on every platform. Windows candidates are filtered by `os` but never
resolved with Windows rules.
"""

import copy
import json
import os
import posixpath
import re

__all__ = [
    "SPEC_MAJOR",
    "AgentSpecError",
    "load_spec",
    "parse_spec",
    "resolve_cli_candidates",
    "resolve_root",
    "resolve_paths",
    "find_surface",
    "item_path",
    "encode",
    "relocating_vars",
    "unsupported_reason",
    "subset",
]

#: The only spec major this loader reads.
SPEC_MAJOR = 1

# Version given to a spec assembled from a harnesses/ directory. The source files carry no version;
# the generated bundle does.
_SOURCE_SPEC_VERSION = "%d.0.0-dev" % SPEC_MAJOR

# Closed sets of the v1 schema. An entry using a value outside them comes from a newer minor version
# of the spec and is skipped, never an error.
_KINDS = frozenset(
    [
        "instruction",
        "rule",
        "skill",
        "agent",
        "command",
        "output-style",
        "hook",
        "script",
        "mcp",
        "settings",
        "policy",
        "plugin",
        "transcript",
        "history",
        "log",
        "memory",
        "state",
        "credentials",
        "cache",
    ]
)
_SCOPES = frozenset(["user", "project", "managed", "project-local"])
_SHAPES = frozenset(["file", "dir", "items"])
_CLASSES = frozenset(["authored", "accumulated", "config", "cache", "secret"])
_XDG = {
    "xdg-config": ("XDG_CONFIG_HOME", ".config"),
    "xdg-data": ("XDG_DATA_HOME", ".local/share"),
    "xdg-state": ("XDG_STATE_HOME", ".local/state"),
    "xdg-cache": ("XDG_CACHE_HOME", ".cache"),
}
_CONFIDENCE_RANK = {"unverified": 0, "observed": 1, "documented": 2}
_INSTALL_RANK = {"preferred": 0, "supported": 1}
_PLACEHOLDER = re.compile(r"\{([^{}]*)\}")
_VERSION = re.compile(r"[0-9]+(\.|\Z)")
_ALNUM = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789")
_MISSING = object()


class AgentSpecError(ValueError):
    """Raised for a spec this loader cannot read and for calls that cannot be answered."""


# --------------------------------------------------------------------------------------------------
# Paths. These reproduce node:path/posix, which differs from posixpath in three ways that matter:
# join() never restarts at an absolute segment, a leading "//" collapses to "/", and a trailing
# slash survives join/normalize.
# --------------------------------------------------------------------------------------------------


def _node_normalize(path):
    if path == "":
        return "."
    normal = posixpath.normpath(path)
    if normal.startswith("//"):
        normal = "/" + normal.lstrip("/")
    if path.endswith("/") and not normal.endswith("/"):
        normal += "/"
    return normal


def _join(*parts):
    kept = [part for part in parts if part]
    if not kept:
        return "."
    return _node_normalize("/".join(kept))


def _dirname(path):
    if path == "":
        return "."
    stripped = path.rstrip("/")
    if stripped == "":
        return "/"
    index = stripped.rfind("/")
    if index == -1:
        return "."
    head = stripped[:index].rstrip("/")
    return head if head else "/"


def _normalize(path):
    """Normalize and drop any trailing slash. No symlink resolution."""
    normal = _node_normalize(path)
    if len(normal) > 1 and normal.endswith("/"):
        return normal[:-1]
    return normal


def _absolute(value):
    """An environment value is usable only if it is set, non-empty and absolute."""
    return isinstance(value, str) and value.startswith("/")


# --------------------------------------------------------------------------------------------------
# Loading
# --------------------------------------------------------------------------------------------------


def parse_spec(data):
    """Check that `data` is a spec this loader can read and return it.

    Only the version and the top-level shape are checked. Data is validated by the JSON Schema and
    the invariant linter at authoring time; unknown fields and enum values are tolerated at resolve
    time. The result is a shallow copy with `encodings` defaulted to {}.
    """
    if not isinstance(data, dict):
        raise AgentSpecError("agent-spec: a spec must be an object")
    version = data.get("specVersion")
    if not isinstance(version, str) or not _VERSION.match(version):
        raise AgentSpecError("agent-spec: a spec needs a specVersion string")
    major = int(re.match(r"[0-9]+", version).group(0))
    if major != SPEC_MAJOR:
        raise AgentSpecError(
            "agent-spec: specVersion %s is not supported (this loader reads %d.x)" % (version, SPEC_MAJOR)
        )
    harnesses = data.get("harnesses")
    if not isinstance(harnesses, dict):
        raise AgentSpecError("agent-spec: a spec needs a harnesses object")
    encodings = data.get("encodings", _MISSING)
    if encodings is _MISSING:
        encodings = {}
    elif not isinstance(encodings, dict):
        raise AgentSpecError("agent-spec: encodings must be an object")
    spec = dict(data)
    spec["specVersion"] = version
    spec["encodings"] = encodings
    spec["harnesses"] = harnesses
    return spec


def _read_json(path):
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


def load_spec(path):
    """Load a spec from a bundle file or from a harnesses/ directory.

    - A file is read as a bundle: {"specVersion", "encodings", "harnesses": {id: harness}}.
    - A directory is read as hand-edited sources: every *.json in it is one harness, keyed by its
      `id`. Optional sibling files `encodings.json` and `cli-search.json` supply the encodings
      and shared CLI search directories. The source files carry no version, so the result is stamped "1.0.0-dev".
    """
    path = os.fspath(path)
    if not os.path.isdir(path):
        return parse_spec(_read_json(path))
    harnesses = {}
    for name in sorted(os.listdir(path)):
        if not name.endswith(".json"):
            continue
        file_path = os.path.join(path, name)
        harness = _read_json(file_path)
        harness_id = harness.get("id") if isinstance(harness, dict) else None
        if not isinstance(harness_id, str):
            raise AgentSpecError("agent-spec: %s is not a harness file (no string id)" % file_path)
        if harness_id in harnesses:
            raise AgentSpecError('agent-spec: harness id "%s" appears twice in %s' % (harness_id, path))
        harnesses[harness_id] = harness
    if not harnesses:
        raise AgentSpecError("agent-spec: no harness files in %s" % path)
    encodings_path = os.path.join(os.path.dirname(os.path.abspath(path)), "encodings.json")
    encodings = _read_json(encodings_path) if os.path.isfile(encodings_path) else {}
    data = {"specVersion": _SOURCE_SPEC_VERSION, "encodings": encodings, "harnesses": harnesses}
    search = os.path.join(os.path.dirname(encodings_path), "cli-search.json")
    if os.path.isfile(search):
        data["cliSearchDirs"] = _read_json(search)
    return parse_spec(data)


# --------------------------------------------------------------------------------------------------
# Resolution
# --------------------------------------------------------------------------------------------------


def _known_base(base):
    if not isinstance(base, str):
        return False
    return base in ("home", "project", "system") or base in _XDG or base.startswith("root:")


def _well_formed(chain):
    if not isinstance(chain, list):
        return False
    for loc in chain:
        if not isinstance(loc, dict):
            return False
        if loc.get("env") is None and not _known_base(loc.get("base")):
            return False
    return True


def _harness_of(spec, harness_id):
    harnesses = spec.get("harnesses") or {}
    harness = harnesses.get(harness_id) if isinstance(harness_id, str) else None
    if not harness:
        raise AgentSpecError('agent-spec: unknown harness "%s"' % (harness_id,))
    return harness


def _root_chain(harness, name, scope):
    roots = harness.get("roots")
    if not isinstance(roots, dict):
        return None
    scopes = roots.get(name)
    if not isinstance(scopes, dict):
        return None
    return scopes.get(scope)


def _check_env(env):
    """`home` must be a non-empty string: every user-scope path is built on it.

    It is used as given. Pass an absolute path to get absolute results; a symbolic value such as "~"
    is carried through unchanged.
    """
    home = env.get("home") if isinstance(env, dict) else None
    if not isinstance(home, str) or home == "":
        raise AgentSpecError("agent-spec: env.home must be a non-empty string")


def _project_root_of(env):
    """A project root that is absent, None, empty or not a string means "no project"."""
    root = env.get("projectRoot")
    return root if isinstance(root, str) and root != "" else None


def _resolve_chain(harness, chain, scope, env, seen):
    """Return (chosen path or None, every candidate that resolves, in order)."""
    candidates = []
    chosen = None
    if not _well_formed(chain):
        return chosen, candidates
    variables = env.get("vars") or {}
    exists = env.get("exists")
    for loc in chain:
        platforms = loc.get("os")
        if platforms is not None and env.get("platform") not in platforms:
            continue
        base = None
        kind = loc.get("base")
        if loc.get("env") is not None:
            value = variables.get(loc["env"])
            if _absolute(value):
                base = value
        elif kind == "home":
            base = env.get("home")
        elif kind == "project":
            base = _project_root_of(env)
        elif kind == "system":
            base = "/"
        elif isinstance(kind, str) and kind in _XDG:
            variable, fallback = _XDG[kind]
            value = variables.get(variable)
            base = value if _absolute(value) else _join(env.get("home"), fallback)
        elif isinstance(kind, str) and kind.startswith("root:"):
            name = kind[len("root:") :]
            key = "%s@%s" % (name, scope)
            if key in seen:
                raise AgentSpecError('agent-spec: root cycle in "%s" at %s' % (harness.get("id"), key))
            base = _resolve_chain(harness, _root_chain(harness, name, scope), scope, env, seen + [key])[0]
        if base is None:
            continue
        path = loc.get("path")
        candidate = _normalize(_join(base, path) if path else base)
        if candidate not in candidates:
            candidates.append(candidate)
        if chosen is not None:
            continue
        # A condition this loader does not know (a newer minor version) is never taken as met: the
        # candidate stays listed, and the chain falls through to its unconditional last candidate.
        when = loc.get("when")
        if when is not None and not (when == "exists" and exists and exists(candidate)):
            continue
        chosen = candidate
    return chosen, candidates


def _is_ref(entry):
    return isinstance(entry.get("ref"), str)


def _ref_target(spec, entry):
    """(owner harness, target entry, target harness id, target entry id); owner/target may be None."""
    parts = entry["ref"].split("#")
    target_harness = parts[0]
    target_id = parts[1] if len(parts) > 1 else ""
    owner = (spec.get("harnesses") or {}).get(target_harness)
    target = None
    if owner:
        for candidate in owner.get("paths") or []:
            if candidate.get("id") == target_id:
                target = candidate
                break
    return owner, target, target_harness, target_id


def _globs_of(path, definition):
    shape = definition.get("shape")
    if shape == "file":
        return [path]
    if shape == "dir":
        return [_join(path, "**")]
    prefix = "**/" if definition.get("nested") else ""
    item = _PLACEHOLDER.sub("*", definition.get("layout") or "")
    globs = [_join(path, prefix + item)]
    if definition.get("bundle"):
        directory = _dirname(item)
        if directory != ".":
            globs.append(_join(path, prefix + directory, "**"))
    return globs


def _resolve_entry(spec, harness, entry, env):
    """Resolve one entry, or None when it does not apply in this environment or is not understood."""
    # Chains in the order they are tried, each with the harness whose roots it is evaluated in.
    chains = []
    if _is_ref(entry):
        owner, target, target_harness, target_id = _ref_target(spec, entry)
        # Ref chains are one hop: a ref whose target is missing or is itself a ref is skipped.
        if not owner or target is None or _is_ref(target):
            return None
        definition = target
        origin = {"harness": target_harness, "id": target_id}
        # The owner's install preference is not this harness's: a ref carries its own `install`.
        sections = []
        for section in target.get("sections") or []:
            inherited = copy.deepcopy(section)
            inherited.pop("install", None)
            sections.append(inherited)
        if entry.get("at"):
            chains.append((harness, entry["at"]))
        chains.append((owner, target.get("at")))
    else:
        definition = entry
        origin = {"harness": harness.get("id"), "id": entry.get("id")}
        sections = copy.deepcopy(entry.get("sections") or [])
        chains.append((harness, entry.get("at")))

    kind = definition.get("kind")
    scope = definition.get("scope")
    shape = definition.get("shape")
    if not isinstance(kind, str) or not isinstance(scope, str) or not isinstance(shape, str):
        return None
    if kind not in _KINDS or scope not in _SCOPES or shape not in _SHAPES:
        return None
    if shape == "items" and not definition.get("layout"):
        return None
    for _owner, chain in chains:
        if not _well_formed(chain):
            return None

    path = None
    candidates = []
    for owner, chain in chains:
        path, candidates = _resolve_chain(owner, chain, scope, env, [])
        if path is not None:
            break
    if path is None:
        return None

    cls = definition.get("class")
    resolved = {
        "harness": harness.get("id"),
        "id": entry.get("id"),
        "origin": origin,
        "kind": kind,
        "scope": scope,
        "class": cls if isinstance(cls, str) and cls in _CLASSES else "secret",
        "access": entry.get("access"),
        "shape": shape,
        "format": definition.get("format"),
        "path": path,
        "candidates": candidates,
        "globs": _globs_of(path, definition),
        "sections": sections,
        "keyedBy": copy.deepcopy(definition.get("keyedBy") or []),
        "confidence": entry.get("confidence"),
        "deprecated": entry.get("deprecated") is True,
    }
    for key in ("nativeName", "layout", "bundle", "nested"):
        if definition.get(key) is not None:
            resolved[key] = definition[key]
    if entry.get("install") is not None:
        resolved["install"] = entry["install"]
    # Descriptive fields for whoever reads the files: passed through, never interpreted here.
    for key in ("session", "index", "frontmatter", "database"):
        if definition.get(key) is not None:
            resolved[key] = copy.deepcopy(definition[key])
    if definition.get("mayContainSecrets") is True:
        resolved["mayContainSecrets"] = True
    return resolved


def _resolve_all(spec, harness_id, env):
    harness = _harness_of(spec, harness_id)
    _check_env(env)
    resolved = []
    for entry in harness.get("paths") or []:
        one = _resolve_entry(spec, harness, entry, env)
        if one is not None:
            resolved.append(one)
    return resolved


def _matches(wanted, actual):
    if wanted is None:
        return True
    if isinstance(wanted, (list, tuple, set, frozenset)):
        return actual in wanted
    return wanted == actual


def _rank(table, key, default):
    return table.get(key, default) if isinstance(key, str) else default


def resolve_root(spec, harness, root, scope, env):
    """The chosen path of a named root at a scope.

    None when the harness has no such root at that scope or no candidate applies (for example a
    project root without env["projectRoot"]). Raises AgentSpecError for an unknown harness.
    """
    owner = _harness_of(spec, harness)
    _check_env(env)
    return _resolve_chain(owner, _root_chain(owner, root, scope), scope, env, ["%s@%s" % (root, scope)])[0]


def resolve_paths(
    spec,
    harness,
    env,
    scope=None,
    kind=None,
    cls=None,
    access=None,
    installable=None,
    min_confidence="observed",
    include_deprecated=False,
):
    """Every location of a harness that applies in `env` and passes the filter, in file order.

    `scope`, `kind`, `cls` (the entry's class) and `access` each take one value or a list. `kind`
    matches the entry's own kind, not the kinds of its sections. `installable=True` keeps entries
    that are install targets themselves or through a section; False keeps the rest.

    Entries that cannot be resolved (a project entry without env["projectRoot"], an entry from a
    newer spec version) are omitted, never an error.
    """
    minimum = _rank(_CONFIDENCE_RANK, min_confidence, _CONFIDENCE_RANK["observed"])
    kept = []
    for resolved in _resolve_all(spec, harness, env):
        if not _matches(scope, resolved["scope"]):
            continue
        if not _matches(kind, resolved["kind"]):
            continue
        if not _matches(cls, resolved["class"]):
            continue
        if not _matches(access, resolved["access"]):
            continue
        if installable is not None:
            is_installable = "install" in resolved or any(
                section.get("install") is not None for section in resolved["sections"]
            )
            if is_installable != installable:
                continue
        if _rank(_CONFIDENCE_RANK, resolved["confidence"], 0) < minimum:
            continue
        if resolved["deprecated"] and include_deprecated is not True:
            continue
        kept.append(resolved)
    return kept


def find_surface(spec, harness, kind, scope, env):
    """Where one kind lives at one scope.

    Every section of that kind, plus every entry of that kind that has no section of that kind (a
    `settings` file whose sections are `mcp` and `hook` is still the settings surface; a `hook` file
    with a `hook` section is listed once, through the section). No confidence or deprecation filter
    is applied; each surface carries both. Install targets come first ("preferred", then
    "supported", then everything else), otherwise file order.
    """
    surfaces = []
    for resolved in _resolve_all(spec, harness, env):
        if resolved["scope"] != scope:
            continue

        def base(resolved=resolved):
            # Every surface gets its own lists: a caller may extend keyPath or candidates in place.
            return {
                "harness": resolved["harness"],
                "id": resolved["id"],
                "origin": dict(resolved["origin"]),
                "shape": resolved["shape"],
                "path": resolved["path"],
                "candidates": list(resolved["candidates"]),
                "format": resolved["format"],
                "confidence": resolved["confidence"],
                "deprecated": resolved["deprecated"],
            }

        in_section = False
        for section in resolved["sections"]:
            if section.get("kind") != kind:
                continue
            in_section = True
            surface = base()
            surface["keyPath"] = copy.deepcopy(section.get("keyPath"))
            if section.get("keyPathAlternates") is not None:
                surface["keyPathAlternates"] = copy.deepcopy(section["keyPathAlternates"])
            if section.get("install") is not None:
                surface["install"] = section["install"]
            surfaces.append(surface)
        if not in_section and resolved["kind"] == kind:
            surface = base()
            for key in ("layout", "bundle", "nested", "install"):
                if key in resolved:
                    surface[key] = resolved[key]
            surfaces.append(surface)
    # sorted() is stable, so file order is kept within each rank. An install value this loader does
    # not know (a newer minor version) sorts after the known ones.
    return sorted(surfaces, key=lambda surface: _rank(_INSTALL_RANK, surface.get("install"), 2))


def item_path(resolved, values):
    """The path of one item of an `items` entry: path/layout with every {placeholder} substituted.

    For a bundle this is the marker file; the item is its directory. Values are used as given (apply
    encode() first where `keyedBy` names an encoding). Raises AgentSpecError when the entry is not
    `items`, the layout has a `*` wildcard, a placeholder has no value, or a value is not a single
    path segment.
    """
    layout = resolved.get("layout")
    label = "%s#%s" % (resolved.get("harness"), resolved.get("id"))
    if resolved.get("shape") != "items" or not layout:
        raise AgentSpecError("agent-spec: %s is not an items entry" % label)
    if "*" in layout:
        raise AgentSpecError('agent-spec: layout "%s" of %s has a wildcard' % (layout, label))

    def substitute(match):
        name = match.group(1)
        value = values.get(name)
        if not isinstance(value, str):
            raise AgentSpecError('agent-spec: no value for {%s} in layout "%s"' % (name, layout))
        if value in ("", ".", "..") or "/" in value or "\0" in value:
            raise AgentSpecError("agent-spec: value for {%s} must be a single path segment" % name)
        return value

    return _join(resolved["path"], _PLACEHOLDER.sub(substitute, layout))


# --------------------------------------------------------------------------------------------------
# Encodings
# --------------------------------------------------------------------------------------------------


def _claude_path_v1(value):
    # Every UTF-16 code unit outside [A-Za-z0-9] becomes "-". A Python str is a sequence of code
    # points, so a character outside the BMP is one element here but two UTF-16 code units, and must
    # yield two dashes. A lone surrogate is one code unit, like any other BMP code point.
    out = []
    for char in value:
        if char in _ALNUM:
            out.append(char)
        elif ord(char) > 0xFFFF:
            out.append("--")
        else:
            out.append("-")
    return "".join(out)


_IMPLEMENTATIONS = {
    "identity": lambda value: value,
    "claude-path-v1": _claude_path_v1,
}


def encode(spec, encoding, value):
    """Apply a named encoding.

    Raises AgentSpecError when the name is not declared in the spec's `encodings`, or is declared
    but this loader has no implementation for it.
    """
    declared = spec.get("encodings") or {}
    if not isinstance(encoding, str) or encoding not in declared:
        raise AgentSpecError('agent-spec: unknown encoding "%s"' % (encoding,))
    implementation = _IMPLEMENTATIONS.get(encoding)
    if implementation is None:
        raise AgentSpecError('agent-spec: encoding "%s" is not implemented by this loader' % encoding)
    if not isinstance(value, str):
        raise AgentSpecError("agent-spec: encode needs a string value")
    return implementation(value)


# --------------------------------------------------------------------------------------------------
# Queries that need no environment
# --------------------------------------------------------------------------------------------------


def _is_root_base(loc):
    base = loc.get("base")
    return isinstance(base, str) and base.startswith("root:")


def _root_vars(harness, name, scope, out, seen):
    if name in seen:
        return
    for loc in _root_chain(harness, name, scope) or []:
        if loc.get("env") is not None:
            out.add(loc["env"])
        if _is_root_base(loc):
            _root_vars(harness, loc["base"][len("root:") :], scope, out, seen + [name])


def _chain_vars(harness, chain, scope, out):
    for loc in chain or []:
        if loc.get("env") is not None:
            out.add(loc["env"])
        # Follow roots only where a scope is known (a ref target's chain); a harness's own roots are
        # all collected directly.
        if scope is not None and _is_root_base(loc):
            _root_vars(harness, loc["base"][len("root:") :], scope, out, [])


def relocating_vars(spec, harness=None):
    """Every variable named by an `env` candidate that can move a harness's locations, sorted.

    Covers the harness's roots, entries and `cli.installPaths`, and for a ref entry without its own
    `at`, the target's chain and the roots it goes through. The XDG_*_HOME variables behind the
    `xdg-*` bases are not included. Without `harness`, the union over all harnesses.
    """
    out = set()
    ids = list((spec.get("harnesses") or {}).keys()) if harness is None else [harness]
    for harness_id in ids:
        owner = _harness_of(spec, harness_id)
        for scopes in (owner.get("roots") or {}).values():
            for chain in (scopes or {}).values():
                _chain_vars(owner, chain, None, out)
        _chain_vars(owner, (owner.get("cli") or {}).get("installPaths"), None, out)
        for entry in owner.get("paths") or []:
            if entry.get("at"):
                _chain_vars(owner, entry["at"], None, out)
                continue
            if not _is_ref(entry):
                continue
            target_owner, target, _harness, _id = _ref_target(spec, entry)
            if target_owner and target is not None and not _is_ref(target):
                _chain_vars(target_owner, target.get("at"), target.get("scope"), out)
    # Same order as JavaScript's default sort: by UTF-16 code unit.
    return sorted(out, key=lambda name: name.encode("utf-16-be", "surrogatepass"))


def unsupported_reason(spec, harness, kind, scope):
    """Why a harness has no location for a kind at a scope: {"reason", "use"?}, or None."""
    for row in _harness_of(spec, harness).get("unsupported") or []:
        if row.get("kind") == kind and scope in (row.get("scopes") or []):
            result = {"reason": row.get("reason")}
            if row.get("use") is not None:
                result["use"] = row["use"]
            return result
    return None


def _as_set(wanted):
    if wanted is None:
        return None
    if isinstance(wanted, str):
        return {wanted}
    return set(wanted)


def subset(spec, harnesses=None, kinds=None):
    """A smaller, self-contained copy of the spec, for embedding.

    - `harnesses`: ids to keep (one id or a list). None keeps all. An unknown id raises.
    - `kinds`: kinds to keep (one kind or a list). None keeps all. An entry is kept when its own
      kind is listed (for a ref, its target's kind) or when one of its sections has a listed kind,
      so both resolve_paths(kind=k) and find_surface(k) answer as they do on the full spec for every
      kept harness and listed kind. Kept entries are not trimmed.

    What else changes:
    - An entry referenced by a kept ref is kept too. If its harness was not asked for, that harness
      appears holding only such entries (and its roots), so refs keep resolving.
    - `unsupported` rows are limited to `kinds`.
    - `encodings` is limited to the ones a kept entry's `keyedBy` names; encode() raises for the
      others.
    - relocating_vars() of the result covers only what was kept.

    The input is not modified and the result shares nothing with it.
    """
    all_harnesses = spec.get("harnesses") or {}
    wanted_ids = _as_set(harnesses)
    wanted_kinds = _as_set(kinds)
    if wanted_ids is None:
        wanted_ids = set(all_harnesses.keys())
    for harness_id in sorted(wanted_ids):
        _harness_of(spec, harness_id)

    def keep(entry):
        if wanted_kinds is None:
            return True
        definition = entry
        if _is_ref(entry):
            _owner, target, _harness, _id = _ref_target(spec, entry)
            if target is None or _is_ref(target):
                return False
            definition = target
        if definition.get("kind") in wanted_kinds:
            return True
        return any(section.get("kind") in wanted_kinds for section in definition.get("sections") or [])

    kept = {}  # harness id -> set of indexes into its paths
    for harness_id in all_harnesses:
        if harness_id not in wanted_ids:
            continue
        paths = all_harnesses[harness_id].get("paths") or []
        kept[harness_id] = set(index for index, entry in enumerate(paths) if keep(entry))
    # Pull in ref targets. Targets are never refs themselves (one hop), so one pass is enough.
    for harness_id in list(kept.keys()):
        paths = all_harnesses[harness_id].get("paths") or []
        for index in sorted(kept[harness_id]):
            entry = paths[index]
            if not _is_ref(entry):
                continue
            owner, target, target_harness, _id = _ref_target(spec, entry)
            if not owner or target is None:
                continue
            owner_paths = owner.get("paths") or []
            for target_index, candidate in enumerate(owner_paths):
                if candidate is target:
                    kept.setdefault(target_harness, set()).add(target_index)
                    break

    out_harnesses = {}
    used_encodings = set()
    for harness_id in all_harnesses:
        if harness_id not in kept:
            continue
        source = all_harnesses[harness_id]
        harness = copy.deepcopy(source)
        harness["paths"] = [
            entry for index, entry in enumerate(harness.get("paths") or []) if index in kept[harness_id]
        ]
        if wanted_kinds is not None and isinstance(harness.get("unsupported"), list):
            harness["unsupported"] = [row for row in harness["unsupported"] if row.get("kind") in wanted_kinds]
        for entry in harness["paths"]:
            for key in entry.get("keyedBy") or []:
                if isinstance(key.get("encoding"), str):
                    used_encodings.add(key["encoding"])
        out_harnesses[harness_id] = harness

    result = {key: copy.deepcopy(value) for key, value in spec.items() if key not in ("harnesses", "encodings")}
    result["encodings"] = {
        name: copy.deepcopy(definition)
        for name, definition in (spec.get("encodings") or {}).items()
        if name in used_encodings
    }
    result["harnesses"] = out_harnesses
    return result


def resolve_cli_candidates(spec, harness, env):
    """Return every executable candidate, without probing or selecting one.

    With versionSuffix, append it under each immediate child directory of path.
    """
    owner = _harness_of(spec, harness)
    _check_env(env)
    cli = owner.get("cli") or {}
    candidates = _resolve_chain(owner, cli.get("installPaths"), "user", dict(env, exists=None), [])[1]
    out = [{"path": path} for path in candidates]
    for directory in spec.get("cliSearchDirs", {}).get(env.get("platform"), []):
        base = directory["path"]
        if directory.get("base") == "home":
            base = _join(env["home"], base)
        elif directory.get("base") != "system":
            continue
        for name in cli.get("names", []):
            if directory.get("versionBin"):
                candidate = {"path": base, "versionSuffix": _join(directory["versionBin"], name)}
            else:
                candidate = {"path": _join(base, name)}
            if candidate not in out:
                out.append(candidate)
    return out
