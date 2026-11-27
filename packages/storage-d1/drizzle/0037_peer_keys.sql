CREATE TABLE `peer_keys` (
	`server` text NOT NULL,
	`kid` text NOT NULL,
	`public_key` text NOT NULL,
	`status` text NOT NULL,
	`signs` integer DEFAULT false NOT NULL,
	`seen_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`server`, `kid`)
);
