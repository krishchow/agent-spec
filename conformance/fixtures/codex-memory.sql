-- Synthetic records only. The thread index contains just the columns used for attribution.
CREATE TABLE stage1_outputs (
    thread_id TEXT PRIMARY KEY,
    source_updated_at INTEGER NOT NULL,
    raw_memory TEXT NOT NULL,
    rollout_summary TEXT NOT NULL,
    rollout_slug TEXT,
    generated_at INTEGER NOT NULL,
    usage_count INTEGER,
    last_usage INTEGER,
    selected_for_phase2 INTEGER NOT NULL DEFAULT 0,
    selected_for_phase2_source_updated_at INTEGER
);
INSERT INTO stage1_outputs VALUES
    ('a', 1700000000, '', 'Summary only', 'first', 1700000030, NULL, NULL, 1, 1700000000),
    ('b', 1700000010, 'Local', 'No remote', NULL, 1700000040, 2, NULL, 0, NULL),
    ('c', 1700000020, 'Older', 'Missing thread', NULL, 1700000050, NULL, NULL, 0, NULL);

ATTACH DATABASE ':memory:' AS state;
CREATE TABLE state.threads (
    id TEXT PRIMARY KEY,
    cwd TEXT NOT NULL,
    git_origin_url TEXT,
    rollout_path TEXT NOT NULL
);
INSERT INTO state.threads VALUES
    ('b', '/work/local', NULL, '/runs/b.jsonl'),
    ('a', '/work/demo', 'https://example.org/demo.git', '/runs/a.jsonl');
