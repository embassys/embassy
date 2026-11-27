CREATE TABLE `permission_assistants` (
	`permission_id` text NOT NULL,
	`client_id` text NOT NULL,
	`state` text NOT NULL,
	`connection_ids` text,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`permission_id`, `client_id`),
	FOREIGN KEY (`permission_id`) REFERENCES `permissions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `actions` ADD `holder_check` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `executions` ADD `review` text;