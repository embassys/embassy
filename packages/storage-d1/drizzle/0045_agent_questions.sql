CREATE TABLE `agent_questions` (
	`id` text PRIMARY KEY NOT NULL,
	`asker_id` text NOT NULL,
	`asker_client_id` text NOT NULL,
	`owner_id` text NOT NULL,
	`agent` text,
	`question` text NOT NULL,
	`digest` text NOT NULL,
	`recipients` text NOT NULL,
	`status` text NOT NULL,
	`expires_at` integer NOT NULL,
	`decided_at` integer,
	`answered_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`asker_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`owner_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `agent_questions_owner` ON `agent_questions` (`owner_id`,`status`);--> statement-breakpoint
CREATE INDEX `agent_questions_asker` ON `agent_questions` (`asker_id`,`digest`);--> statement-breakpoint
CREATE INDEX `agent_questions_expires` ON `agent_questions` (`expires_at`);--> statement-breakpoint
CREATE TABLE `question_answers` (
	`question_id` text NOT NULL,
	`client_id` text NOT NULL,
	`answer` text NOT NULL,
	`answered_at` integer NOT NULL,
	PRIMARY KEY(`question_id`, `client_id`),
	FOREIGN KEY (`question_id`) REFERENCES `agent_questions`(`id`) ON UPDATE no action ON DELETE cascade
);
