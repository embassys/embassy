CREATE TABLE `event_outbox` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`row` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`due_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT "event_outbox_kind_valid" CHECK("event_outbox"."kind" in ('access', 'audit'))
);
--> statement-breakpoint
CREATE INDEX `event_outbox_due` ON `event_outbox` (`due_at`);