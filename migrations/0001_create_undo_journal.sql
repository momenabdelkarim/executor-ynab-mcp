CREATE TABLE undo_journal (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  owner TEXT NOT NULL,
  budget_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  undoable INTEGER NOT NULL,
  undo_tool TEXT,
  undo_plan TEXT,
  before_state TEXT,
  after_state TEXT,
  note TEXT,
  undone_at INTEGER,
  undone_by TEXT
);
