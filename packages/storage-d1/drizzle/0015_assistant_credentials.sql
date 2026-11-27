CREATE TABLE `assistant_credentials` (
	`user_id` text NOT NULL,
	`client_id` text NOT NULL,
	`revoked_at` integer,
	`authorized_after` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `client_id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
