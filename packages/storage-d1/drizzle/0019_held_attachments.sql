DROP INDEX `template_executions_opened`;--> statement-breakpoint
CREATE UNIQUE INDEX `template_executions_attachment` ON `template_executions` (`idempotency_hash`) WHERE effect = 'read' and idempotency_hash is not null;--> statement-breakpoint
CREATE UNIQUE INDEX `template_executions_opened` ON `template_executions` (`parent_id`,`record_index`) WHERE idempotency_hash is null;