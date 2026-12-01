package bundle

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"
)

// The embedded bytes are the committed file, whole. That the file is fresh against harnesses/*.json
// and encodings.json is checked by `pnpm run bundle:check` (bytes) and by loaders/go (meaning).
func TestJSONIsTheCommittedBundle(t *testing.T) {
	onDisk, err := os.ReadFile("harnesses.json")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(JSON, onDisk) {
		t.Fatal("JSON differs from bundle/harnesses.json")
	}
	var document struct {
		SpecVersion string                     `json:"specVersion"`
		Encodings   map[string]json.RawMessage `json:"encodings"`
		Harnesses   map[string]json.RawMessage `json:"harnesses"`
	}
	if err := json.Unmarshal(JSON, &document); err != nil {
		t.Fatal(err)
	}
	if document.SpecVersion == "" || len(document.Harnesses) == 0 || len(document.Encodings) == 0 {
		t.Errorf("specVersion %q, %d harnesses, %d encodings", document.SpecVersion, len(document.Harnesses), len(document.Encodings))
	}
	for _, id := range []string{"claude", "codex"} {
		if _, ok := document.Harnesses[id]; !ok {
			t.Errorf("the bundle has no harness %q", id)
		}
	}
}
