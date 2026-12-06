CREATE VIRTUAL TABLE `message_search` USING fts5(`content`, content='messages', content_rowid='id', tokenize='unicode61');
--> statement-breakpoint
CREATE TRIGGER `messages_search_ai` AFTER INSERT ON `messages` BEGIN
  INSERT INTO `message_search`(`rowid`, `content`) VALUES (new.`id`, new.`content`);
END;
--> statement-breakpoint
CREATE TRIGGER `messages_search_ad` AFTER DELETE ON `messages` BEGIN
  INSERT INTO `message_search`(`message_search`, `rowid`, `content`) VALUES ('delete', old.`id`, old.`content`);
END;
--> statement-breakpoint
CREATE TRIGGER `messages_search_au` AFTER UPDATE OF `content` ON `messages` BEGIN
  INSERT INTO `message_search`(`message_search`, `rowid`, `content`) VALUES ('delete', old.`id`, old.`content`);
  INSERT INTO `message_search`(`rowid`, `content`) VALUES (new.`id`, new.`content`);
END;
--> statement-breakpoint
INSERT INTO `message_search`(`message_search`) VALUES ('rebuild');
