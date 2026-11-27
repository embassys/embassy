ALTER TABLE `access_log` ADD `template` text;--> statement-breakpoint
ALTER TABLE `access_log` ADD `bytes` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `access_log` ADD `latency_ms` integer;--> statement-breakpoint
ALTER TABLE `access_log` ADD `trace_id` text;--> statement-breakpoint
CREATE INDEX `access_log_permission_at` ON `access_log` (`permission_id`,`at`);