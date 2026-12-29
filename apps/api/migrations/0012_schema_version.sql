-- The Worker records here which migration its runtime schema pass (src/lib/schema.ts) has reached, so
-- a new Worker instance checks one row instead of running every statement before its first answer.
CREATE TABLE IF NOT EXISTS schema_version (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER NOT NULL
);
