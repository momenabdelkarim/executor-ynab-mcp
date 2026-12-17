CREATE TABLE write_previews (
  token_hash TEXT PRIMARY KEY NOT NULL,
  owner TEXT NOT NULL,
  tool TEXT NOT NULL,
  budget_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);
