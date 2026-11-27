CREATE TABLE `sign_in_asks` (
	`user_id` text PRIMARY KEY NOT NULL,
	`client_name` text NOT NULL,
	`public_key` text NOT NULL,
	`answer` text,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
