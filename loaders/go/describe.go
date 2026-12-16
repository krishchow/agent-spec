package agentspec

import (
	"encoding/json"
	"fmt"
)

// The descriptive fields of an entry. The loader passes them through untouched; these types are for
// the consumer that reads the files. Unknown JSON fields are ignored when decoding, so a spec from a
// newer minor version still decodes; read ResolvedPath.Definition for what is not typed here.

// FrontmatterField is one YAML frontmatter field of a markdown entry: where it is and what it holds.
type FrontmatterField struct {
	// At lists JSON Pointers into the parsed frontmatter, in the order to try.
	At []string `json:"at"`
	// Type is "string" or "timestamp".
	Type string `json:"type"`
	// Values is, for a "string" field, the closed set of values the harness writes. nil when open.
	Values []string `json:"values,omitempty"`
}

// FrontmatterSpec is the frontmatter of a markdown entry, keyed by the harness's own field names.
type FrontmatterSpec struct {
	Fields map[string]FrontmatterField `json:"fields"`
}

// DatabaseColumns names the columns of a memory table that a reader needs.
type DatabaseColumns struct {
	// ID is the primary key column.
	ID string `json:"id"`
	// Text lists the columns that hold the memory text.
	Text []string `json:"text"`
	// Project is the column that says which project a row belongs to. Empty: the table does not say.
	Project string `json:"project,omitempty"`
	// Written is the column that says when the row was last written. Empty: the table does not say.
	Written string `json:"written,omitempty"`
}

// ColumnDefinition describes a SQLite column and its meaning.
type ColumnDefinition struct {
	Type        string `json:"type"`
	Nullable    bool   `json:"nullable"`
	PrimaryKey  bool   `json:"primaryKey,omitempty"`
	Unit        string `json:"unit,omitempty"`
	Description string `json:"description"`
}

// ProjectJoin describes a left join to another SQLite entry in this harness.
type ProjectJoin struct {
	Entry        string `json:"entry"`
	LocalColumn  string `json:"localColumn"`
	TargetColumn string `json:"targetColumn"`
	Cwd          string `json:"cwd"`
	RepoURL      string `json:"repoUrl,omitempty"`
	RolloutPath  string `json:"rolloutPath,omitempty"`
}

// DatabaseSpec is the table of a sqlite entry whose rows are the records.
type DatabaseSpec struct {
	Definitions map[string]ColumnDefinition `json:"definitions,omitempty"`
	ProjectJoin *ProjectJoin                `json:"projectJoin,omitempty"`
	Table       string                      `json:"table"`
	Columns     DatabaseColumns             `json:"columns"`
}

// RecordSelect picks the record of a transcript that a Locator reads. Exactly one field is set.
type RecordSelect struct {
	// Line is a 1-based line number.
	Line *int `json:"line,omitempty"`
	// FirstLines scans that many leading lines.
	FirstLines *int `json:"firstLines,omitempty"`
	// Where picks the records whose value at Pointer equals Equals.
	Where *RecordWhere `json:"where,omitempty"`
}

// RecordWhere is the `where` form of a RecordSelect.
type RecordWhere struct {
	Pointer string `json:"pointer"`
	Equals  string `json:"equals"`
}

// Locator says where one identity field of a session is found: in a path segment (From "path", with
// Segment) or in a record of the file (From "record", with Select and Pointer).
type Locator struct {
	From    string        `json:"from"`
	Segment string        `json:"segment,omitempty"`
	Select  *RecordSelect `json:"select,omitempty"`
	Pointer string        `json:"pointer,omitempty"`
	// Accept is "string" or "absolute-path" when stated.
	Accept string `json:"accept,omitempty"`
	// Pick is "first" or "latest" when stated.
	Pick string `json:"pick,omitempty"`
}

// SessionSpec maps an identity field (sessionId, conversationId, cwd, repoUrl, model, provider) to
// the locators to try, in order.
type SessionSpec map[string][]Locator

// FrontmatterSpec decodes Frontmatter. nil, nil when the entry states none.
func (p ResolvedPath) FrontmatterSpec() (*FrontmatterSpec, error) {
	return describe[FrontmatterSpec](p, "frontmatter", p.Frontmatter)
}

// DatabaseSpec decodes Database. nil, nil when the entry states none.
func (p ResolvedPath) DatabaseSpec() (*DatabaseSpec, error) {
	return describe[DatabaseSpec](p, "database", p.Database)
}

// SessionSpec decodes Session. nil, nil when the entry states none.
func (p ResolvedPath) SessionSpec() (SessionSpec, error) {
	out, err := describe[SessionSpec](p, "session", p.Session)
	if out == nil {
		return nil, err
	}
	return *out, err
}

// HasIndex reports whether the entry names an index file: a file of an `items` store that is its
// index and not an item, even though the item glob matches it. Index holds it in the layout grammar,
// relative to Path.
func (p ResolvedPath) HasIndex() bool {
	return p.Index != ""
}

func describe[T any](p ResolvedPath, field string, data json.RawMessage) (*T, error) {
	if len(data) == 0 {
		return nil, nil
	}
	out := new(T)
	if err := json.Unmarshal(data, out); err != nil {
		return nil, fmt.Errorf("%w: %s of %s#%s: %v", ErrInvalidSpec, field, p.Harness, p.ID, err)
	}
	return out, nil
}
