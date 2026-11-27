CREATE TABLE `audit_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`occurred_at` integer NOT NULL,
	`actor_type` text NOT NULL,
	`actor_id` text,
	`action` text NOT NULL,
	`subject_type` text NOT NULL,
	`subject_id` text,
	`before` text,
	`after` text,
	`trace_id` text,
	`ip_hash` text,
	CONSTRAINT "audit_events_actor_type_valid" CHECK("audit_events"."actor_type" in ('user', 'system', 'admin'))
);
--> statement-breakpoint
CREATE INDEX `audit_events_subject` ON `audit_events` (`subject_type`,`subject_id`,`occurred_at`);--> statement-breakpoint
CREATE INDEX `audit_events_actor_id_occurred_at` ON `audit_events` (`actor_id`,`occurred_at`);--> statement-breakpoint
CREATE INDEX `audit_events_action_occurred_at` ON `audit_events` (`action`,`occurred_at`);--> statement-breakpoint
-- Append-only, as Envoy's: it revokes UPDATE and DELETE from every role;
-- SQLite has no roles, so triggers refuse both instead.
CREATE TRIGGER `audit_events_no_update` BEFORE UPDATE ON `audit_events`
BEGIN
	SELECT RAISE(ABORT, 'audit_events is append-only');
END;--> statement-breakpoint
CREATE TRIGGER `audit_events_no_delete` BEFORE DELETE ON `audit_events`
BEGIN
	SELECT RAISE(ABORT, 'audit_events is append-only');
END;
