/** Types for the agent-spec data files and for the loader's results. */

export type Scope = "user" | "project" | "managed" | "project-local";
export type Kind =
  | "instruction"
  | "rule"
  | "skill"
  | "agent"
  | "command"
  | "output-style"
  | "hook"
  | "script"
  | "mcp"
  | "settings"
  | "policy"
  | "plugin"
  | "transcript"
  | "history"
  | "log"
  | "memory"
  | "state"
  | "credentials"
  | "cache";
export type Class = "authored" | "accumulated" | "config" | "cache" | "secret";
export type Access = "read" | "write" | "read-write" | "indirect";
export type Shape = "file" | "dir" | "items";
export type Format = "markdown" | "json" | "jsonc" | "jsonl" | "toml" | "yaml" | "sqlite" | "text" | "mixed";
export type Confidence = "documented" | "observed" | "unverified";
export type Install = "preferred" | "supported";
export type Platform = "darwin" | "linux" | "win32";

/** One candidate location. Exactly one of `base` or `env` is set. */
export interface Loc {
  base?: string;
  env?: string;
  path?: string;
  os?: Platform[];
  when?: "exists";
}

export interface Section {
  kind: Kind;
  keyPath: string[];
  keyPathAlternates?: string[][];
  install?: Install;
}

export interface KeyedBy {
  segment: string;
  identity: "cwd" | "git-root" | "session-id" | "name";
  encoding: string;
}

export type RecordSelect =
  | { line: number }
  | { firstLines: number }
  | { where: { pointer: string; equals: string } };

export type Locator =
  | { from: "path"; segment: string }
  | {
      from: "record";
      select: RecordSelect;
      pointer: string;
      accept?: "string" | "absolute-path";
      pick?: "first" | "latest";
    };

/** One YAML frontmatter field of a markdown entry: where it is and what it holds. */
export interface FrontmatterField {
  /** JSON Pointers into the parsed frontmatter, in the order to try. */
  at: string[];
  type: "string" | "timestamp";
  /** For `string`: the closed set of values the harness writes. */
  values?: string[];
}

/** The frontmatter of a markdown entry, keyed by the harness's own field names. */
export interface FrontmatterSpec {
  fields: Record<string, FrontmatterField>;
}

/** The table of a sqlite entry whose rows are the records, and the columns a reader needs. */
export interface DatabaseSpec {
  table: string;
  definitions?: Record<
    string,
    {
      type: "TEXT" | "INTEGER" | "REAL" | "BLOB" | "NUMERIC";
      nullable: boolean;
      primaryKey?: boolean;
      unit?: "unix-seconds" | "unix-milliseconds";
      description: string;
    }
  >;
  /** Left join to a SQLite entry in the same harness. */
  projectJoin?: {
    entry: string;
    localColumn: string;
    targetColumn: string;
    cwd: string;
    repoUrl?: string;
    rolloutPath?: string;
  };
  columns: {
    id: string;
    text: string[];
    project?: string;
    written?: string;
  };
}

export type SessionField = "sessionId" | "conversationId" | "cwd" | "repoUrl" | "model" | "provider";
export type SessionSpec = Partial<Record<SessionField, Locator[]>>;

/** A location owned by the harness. */
export interface PathEntry {
  id: string;
  kind: Kind;
  nativeName?: string;
  scope: Scope;
  class: Class;
  access: Access;
  at: Loc[];
  shape: Shape;
  layout?: string;
  bundle?: boolean;
  nested?: boolean;
  format: Format;
  sections?: Section[];
  install?: Install;
  keyedBy?: KeyedBy[];
  session?: SessionSpec;
  /** For `items`: the store's index file, in the layout grammar. Not an item, even where `layout` matches it. */
  index?: string;
  frontmatter?: FrontmatterSpec;
  database?: DatabaseSpec;
  /**
   * The file is not a credential store, but routinely carries tokens (MCP server `env` and `headers`,
   * settings `env` blocks). A consumer that copies it must redact first.
   */
  mayContainSecrets?: boolean;
  confidence: Confidence;
  deprecated?: boolean;
  sources?: string[];
  verified?: string;
  evidence?: string;
  note?: string;
}

/** Another harness's location, read (or installed into) by this harness. */
export interface RefEntry {
  id: string;
  ref: string;
  access: Access;
  at?: Loc[];
  install?: Install;
  confidence: Confidence;
  deprecated?: boolean;
  sources?: string[];
  verified?: string;
  evidence?: string;
  note?: string;
}

export type Entry = PathEntry | RefEntry;

export interface Unsupported {
  kind: Kind;
  scopes: Scope[];
  reason: string;
  use?: Kind;
}

export interface Harness {
  $schema?: string;
  id: string;
  label: string;
  pseudo?: boolean;
  roots?: Record<string, Partial<Record<Scope, Loc[]>>>;
  paths: Entry[];
  unsupported?: Unsupported[];
  cli?: { names: string[]; installPaths?: Loc[] };
  sources?: string[];
}

export interface EncodingDef {
  rule: string;
  reversible: boolean;
  confidence: Confidence;
  verified?: string;
  evidence?: string;
  note?: string;
}

/** The whole spec: the shape of bundle/harnesses.json. */
export interface Spec {
  specVersion: string;
  encodings: Record<string, EncodingDef>;
  cliSearchDirs?: Partial<
    Record<Env["platform"], { base: "home" | "system"; path: string; versionBin?: string }[]>
  >;
  harnesses: Record<string, Harness>;
}

/** Everything resolution depends on. The loader never reads the process environment or the filesystem. */
export interface Env {
  /** Required, non-empty. Used as given: pass an absolute path to get absolute results. */
  home: string;
  /** Absent or empty means no project: project-scope entries are omitted. */
  projectRoot?: string;
  vars: Record<string, string | undefined>;
  platform: Platform;
  /** Without it, `when: "exists"` candidates are never chosen. */
  exists?: (abs: string) => boolean;
}

export interface Filter {
  scope?: Scope | Scope[];
  /** Matches the entry's own kind, not the kinds of its sections. */
  kind?: Kind | Kind[];
  class?: Class | Class[];
  access?: Access | Access[];
  /** true: the entry or one of its sections is an install target. false: neither is. */
  installable?: boolean;
  /** Default "observed". */
  minConfidence?: Confidence;
  /** Default false. */
  includeDeprecated?: boolean;
}

export interface EntryRef {
  harness: string;
  id: string;
}

export interface ResolvedPath {
  harness: string;
  id: string;
  /** Differs from `harness`/`id` for ref entries: the entry that owns the location. */
  origin: EntryRef;
  kind: Kind;
  nativeName?: string;
  scope: Scope;
  class: Class;
  access: Access;
  shape: Shape;
  format: Format;
  /** The chosen path. Absolute whenever `env.home` and `env.projectRoot` are. */
  path: string;
  /** Every candidate whose `os`, `env` and base resolve, in order, whether or not `when` holds. */
  candidates: string[];
  layout?: string;
  bundle?: boolean;
  nested?: boolean;
  /** Absolute globs derived from `path`, `shape` and `layout`. */
  globs: string[];
  sections: Section[];
  install?: Install;
  keyedBy: KeyedBy[];
  session?: SessionSpec;
  /**
   * The entry's `index`, `frontmatter` and `database`, passed through unchanged: the loader neither
   * reads them nor lets them change `globs`. The index file is matched by the item glob.
   */
  index?: string;
  frontmatter?: FrontmatterSpec;
  database?: DatabaseSpec;
  /** Present, and true, when the entry (or a ref's target) says the file can hold tokens. */
  mayContainSecrets?: true;
  confidence: Confidence;
  deprecated: boolean;
}

/** One place a kind lives: a whole entry, or one section of a config file. */
export interface Surface {
  harness: string;
  id: string;
  origin: EntryRef;
  shape: Shape;
  path: string;
  candidates: string[];
  format: Format;
  keyPath?: string[];
  keyPathAlternates?: string[][];
  layout?: string;
  bundle?: boolean;
  nested?: boolean;
  /** Absent when the surface is read by the harness but is not an install target. */
  install?: Install;
  confidence: Confidence;
  deprecated: boolean;
}
