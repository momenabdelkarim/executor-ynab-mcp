CREATE TABLE write_receipts (
  id TEXT PRIMARY KEY NOT NULL,
  owner TEXT NOT NULL,
  receipt_key TEXT NOT NULL,
  budget_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  journal_id TEXT
);
