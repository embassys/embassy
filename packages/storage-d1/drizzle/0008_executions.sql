CREATE TABLE `executions` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`holder_id` text NOT NULL,
	`client_id` text NOT NULL,
	`permission_id` text,
	`capability` text NOT NULL,
	`fingerprint` text NOT NULL,
	`parent_id` text,
	`record_index` integer,
	`kept` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`owner_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`holder_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`permission_id`) REFERENCES `permissions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`parent_id`) REFERENCES `executions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `executions_follow` ON `executions` (`permission_id`,`holder_id`,`client_id`,`capability`,`fingerprint`,`created_at`);--> statement-breakpoint
CREATE INDEX `executions_expires` ON `executions` (`expires_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `executions_opened` ON `executions` (`parent_id`,`record_index`);