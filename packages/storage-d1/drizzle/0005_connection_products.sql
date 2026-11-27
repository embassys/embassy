CREATE TABLE `connection_products` (
	`connection_id` text NOT NULL,
	`kind` text NOT NULL,
	`status` text DEFAULT 'connected' NOT NULL,
	`visible_on_profile` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`disconnected_at` integer,
	PRIMARY KEY(`connection_id`, `kind`),
	FOREIGN KEY (`connection_id`) REFERENCES `connections`(`id`) ON UPDATE no action ON DELETE cascade
);
