CREATE TABLE `account_copies` (
	`connection_id` text NOT NULL,
	`agent_key_id` text NOT NULL,
	`scope` text NOT NULL,
	`permission_id` text,
	`sealed` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`connection_id`, `agent_key_id`, `scope`),
	FOREIGN KEY (`connection_id`) REFERENCES `connections`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`agent_key_id`) REFERENCES `agent_keys`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`permission_id`) REFERENCES `permissions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `account_copies_agent` ON `account_copies` (`agent_key_id`);--> statement-breakpoint
CREATE TABLE `account_keys` (
	`connection_id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`sealed` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`connection_id`) REFERENCES `connections`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`owner_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `account_keys_owner` ON `account_keys` (`owner_id`);--> statement-breakpoint
ALTER TABLE `root_keys` ADD `lock_public_key` text;--> statement-breakpoint
ALTER TABLE `root_keys` ADD `locked_at` integer;