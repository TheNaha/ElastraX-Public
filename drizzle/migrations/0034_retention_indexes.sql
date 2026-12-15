DROP INDEX `messages_chat_room_id_idx`;--> statement-breakpoint
CREATE INDEX `calendar_items_done_at_idx` ON `calendar_items` (`done_at`);--> statement-breakpoint
CREATE INDEX `memories_owner_created_idx` ON `memories` (`owner_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `token_usage_created_at_idx` ON `token_usage` (`created_at`);