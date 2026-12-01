// Package bundle embeds the agent-spec data: every harness and the named encodings, in one JSON
// document.
//
// JSON is the committed file bundle/harnesses.json itself, not a copy of it. go:embed reads that file
// at compile time, so the embedded bytes cannot drift from the file a build was made from. The file
// in turn is generated from harnesses/*.json and encodings.json by scripts/build-bundle.mjs, and
// `pnpm run bundle:check` fails when it is stale, when this file stops embedding it, or when a second
// JSON file appears beside it. The Go tests in loaders/go compare the embedded document with the
// sources once more, so `go test ./...` alone also catches a stale bundle.
//
// Parse it with the loader:
//
//	spec, err := agentspec.Parse(bundle.JSON)
package bundle

import _ "embed"

// JSON holds the bytes of bundle/harnesses.json: {"specVersion", "encodings", "harnesses"}. Treat it
// as read-only.
//
//go:embed harnesses.json
var JSON []byte
