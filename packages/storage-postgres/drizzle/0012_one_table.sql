CREATE TABLE "template_executions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"permission_id" uuid,
	"owner_user_id" text NOT NULL,
	"requester_user_id" text NOT NULL,
	"reviewer_user_id" text NOT NULL,
	"client_id" text,
	"capability" text NOT NULL,
	"effect" text NOT NULL,
	"fingerprint" text,
	"idempotency_hash" text,
	"status" text NOT NULL,
	"code" text,
	"request_meta" jsonb,
	"result_ref" jsonb,
	"parent_id" uuid,
	"record_index" integer,
	"expires_at" timestamp with time zone NOT NULL,
	"dispatched_at" timestamp with time zone,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "template_executions_effect_valid" CHECK ("template_executions"."effect" in ('read', 'mutation')),
	CONSTRAINT "template_executions_status_valid" CHECK ("template_executions"."status" in ('pending_review', 'running', 'succeeded', 'rejected', 'expired', 'failed', 'unknown'))
);
--> statement-breakpoint
ALTER TABLE "template_executions" ADD CONSTRAINT "template_executions_permission_id_permissions_id_fk" FOREIGN KEY ("permission_id") REFERENCES "public"."permissions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "template_executions" ADD CONSTRAINT "template_executions_owner_user_id_user_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "template_executions" ADD CONSTRAINT "template_executions_requester_user_id_user_id_fk" FOREIGN KEY ("requester_user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "template_executions" ADD CONSTRAINT "template_executions_reviewer_user_id_user_id_fk" FOREIGN KEY ("reviewer_user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "template_executions" ADD CONSTRAINT "template_executions_parent_id_template_executions_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."template_executions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "template_executions_follow" ON "template_executions" USING btree ("permission_id","requester_user_id","client_id","capability","fingerprint","created_at");--> statement-breakpoint
CREATE INDEX "template_executions_permission_created" ON "template_executions" USING btree ("permission_id","created_at");--> statement-breakpoint
CREATE INDEX "template_executions_owner_status" ON "template_executions" USING btree ("owner_user_id","status");--> statement-breakpoint
CREATE INDEX "template_executions_reviewer_waiting" ON "template_executions" USING btree ("reviewer_user_id") WHERE status = 'pending_review';--> statement-breakpoint
CREATE INDEX "template_executions_expires" ON "template_executions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "template_executions_recent" ON "template_executions" USING btree ("requester_user_id","client_id","owner_user_id","capability","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "template_executions_opened" ON "template_executions" USING btree ("parent_id","record_index");--> statement-breakpoint
CREATE UNIQUE INDEX "template_executions_one_live" ON "template_executions" USING btree ("permission_id","idempotency_hash") WHERE effect = 'mutation' and status in ('pending_review', 'running', 'succeeded');
--> statement-breakpoint
-- Reads and writes move into the one table, keeping their IDs. A read the
-- holder decided before kept no time for it; its creation time stands in.
INSERT INTO "template_executions" ("id", "permission_id", "owner_user_id", "requester_user_id", "reviewer_user_id", "client_id", "capability", "effect", "fingerprint", "status", "request_meta", "result_ref", "parent_id", "record_index", "expires_at", "decided_at", "created_at")
SELECT "id", "permission_id", "owner_id", "holder_id",
	CASE WHEN "review" IS NULL THEN "owner_id" ELSE "holder_id" END,
	"client_id", "capability", 'read', "fingerprint",
	CASE "review" WHEN 'pending' THEN 'pending_review' WHEN 'rejected' THEN 'rejected' ELSE 'succeeded' END,
	CASE WHEN "kept" IS NULL THEN NULL ELSE jsonb_build_object('input', "kept" -> 'input') END,
	"kept" - 'input',
	"parent_id", "record_index", "expires_at",
	CASE WHEN "review" IN ('approved', 'rejected') THEN "created_at" END,
	"created_at"
FROM "executions" ORDER BY "parent_id" NULLS FIRST;--> statement-breakpoint
INSERT INTO "template_executions" ("id", "permission_id", "owner_user_id", "requester_user_id", "reviewer_user_id", "client_id", "capability", "effect", "idempotency_hash", "status", "code", "request_meta", "result_ref", "expires_at", "dispatched_at", "decided_at", "created_at")
SELECT "id", "permission_id", "owner_id", "holder_id",
	CASE WHEN "holder_check" THEN "holder_id" ELSE "owner_id" END,
	"requested_by", "capability", 'mutation', "key", "status", "error",
	nullif(jsonb_strip_nulls(jsonb_build_object('sealed', "sealed", 'then_owner', CASE WHEN "holder_check" THEN true END)), '{}'::jsonb),
	"receipt", "review_expires_at",
	CASE WHEN "status" IN ('running', 'succeeded', 'failed') THEN "decided_at" END,
	"decided_at", "created_at"
FROM "actions";--> statement-breakpoint
DROP TABLE "actions" CASCADE;--> statement-breakpoint
DROP TABLE "executions" CASCADE;