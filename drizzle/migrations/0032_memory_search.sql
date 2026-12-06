-- FTS5 index over stored memories (migration 0032), mirroring 0030's
-- `message_search`. `memories.id` is a TEXT primary key, so the index keys on
-- the table's implicit rowid; the triggers keep it in sync with every insert,
-- delete, and content update.
CREATE VIRTUAL TABLE memory_search USING fts5(content, content='memories', content_rowid='rowid', tokenize='unicode61');
--> statement-breakpoint
CREATE TRIGGER memories_search_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memory_search(rowid, content) VALUES (new.rowid, new.content);
END;
--> statement-breakpoint
CREATE TRIGGER memories_search_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memory_search(memory_search, rowid, content) VALUES ('delete', old.rowid, old.content);
END;
--> statement-breakpoint
CREATE TRIGGER memories_search_au AFTER UPDATE OF content ON memories BEGIN
  INSERT INTO memory_search(memory_search, rowid, content) VALUES ('delete', old.rowid, old.content);
  INSERT INTO memory_search(rowid, content) VALUES (new.rowid, new.content);
END;
--> statement-breakpoint
INSERT INTO memory_search(memory_search) VALUES ('rebuild');
