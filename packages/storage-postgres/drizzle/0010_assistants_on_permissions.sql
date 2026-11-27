CREATE TABLE "permission_assistants" (
	"permission_id" uuid NOT NULL,
	"client_id" text NOT NULL,
	"state" text NOT NULL,
	"connection_ids" text[],
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "permission_assistants_permission_id_client_id_pk" PRIMARY KEY("permission_id","client_id")
);
--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "holder_check" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "executions" ADD COLUMN "review" text;--> statement-breakpoint
ALTER TABLE "permission_assistants" ADD CONSTRAINT "permission_assistants_permission_id_permissions_id_fk" FOREIGN KEY ("permission_id") REFERENCES "public"."permissions"("id") ON DELETE cascade ON UPDATE no action;