CREATE TABLE `device_asks` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`capability` text NOT NULL,
	`question` text NOT NULL,
	`public_key` text NOT NULL,
	`answer` text,
	`holder_id` text NOT NULL,
	`client_id` text NOT NULL,
	`permission_id` text,
	`created_at` integer NOT NULL,
	`answered_at` integer,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`owner_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`connection_id`) REFERENCES `connections`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`holder_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`permission_id`) REFERENCES `permissions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `device_asks_device` ON `device_asks` (`owner_id`,`connection_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `device_asks_permission` ON `device_asks` (`permission_id`);--> statement-breakpoint
CREATE INDEX `device_asks_expires` ON `device_asks` (`expires_at`);