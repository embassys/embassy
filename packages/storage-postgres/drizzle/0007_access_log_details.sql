ALTER TABLE "access_log" ADD COLUMN "template" text;--> statement-breakpoint
ALTER TABLE "access_log" ADD COLUMN "bytes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "access_log" ADD COLUMN "latency_ms" integer;--> statement-breakpoint
ALTER TABLE "access_log" ADD COLUMN "trace_id" text;--> statement-breakpoint
CREATE INDEX "access_log_permission_at" ON "access_log" USING btree ("permission_id","at");