CREATE TABLE "attachment_upload_chunks" (
	"upload_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"sealed" text NOT NULL,
	CONSTRAINT "attachment_upload_chunks_upload_id_seq_pk" PRIMARY KEY("upload_id","seq")
);
--> statement-breakpoint
CREATE TABLE "attachment_uploads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" text NOT NULL,
	"client_id" text NOT NULL,
	"filename" text NOT NULL,
	"media_type" text NOT NULL,
	"expected_bytes" integer NOT NULL,
	"size_bytes" integer,
	"sha256" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"action_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "attachment_uploads_status_valid" CHECK ("attachment_uploads"."status" in ('pending', 'ready', 'attached'))
);
--> statement-breakpoint
ALTER TABLE "attachment_upload_chunks" ADD CONSTRAINT "attachment_upload_chunks_upload_id_attachment_uploads_id_fk" FOREIGN KEY ("upload_id") REFERENCES "public"."attachment_uploads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attachment_uploads" ADD CONSTRAINT "attachment_uploads_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attachment_uploads" ADD CONSTRAINT "attachment_uploads_action_id_template_executions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."template_executions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attachment_uploads_owner" ON "attachment_uploads" USING btree ("owner_id","status","expires_at");--> statement-breakpoint
CREATE INDEX "attachment_uploads_action" ON "attachment_uploads" USING btree ("action_id");--> statement-breakpoint
CREATE INDEX "attachment_uploads_expires" ON "attachment_uploads" USING btree ("expires_at");