// The Go side of agent-spec: package bundle (the embedded spec data) and package agentspec in
// loaders/go (the loader). Standard library only: this file must never gain a require block, and
// there is no go.sum, so `go build`, `go vet` and `go test` need no network.
module github.com/krishchow/agent-spec

go 1.27

// Keep ./... out of the Node side of the repository.
ignore (
	./coverage
	./dist
	./node_modules
)
