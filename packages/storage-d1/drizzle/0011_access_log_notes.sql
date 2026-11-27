ALTER TABLE `access_log` ADD `action` text;--> statement-breakpoint
ALTER TABLE `access_log` ADD `fields` text;--> statement-breakpoint
ALTER TABLE `permissions` ADD `decision_note` text;--> statement-breakpoint
ALTER TABLE `permissions` ADD `revoke_reason` text;