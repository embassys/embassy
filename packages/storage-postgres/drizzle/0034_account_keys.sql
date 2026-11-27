CREATE TABLE "account_copies" (
	"connection_id" uuid NOT NULL,
	"agent_key_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"permission_id" uuid,
	"sealed" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_copies_connection_id_agent_key_id_scope_pk" PRIMARY KEY("connection_id","agent_key_id","scope")
);
--> statement-breakpoint
CREATE TABLE "account_keys" (
	"connection_id" uuid PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"sealed" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "root_keys" ADD COLUMN "lock_public_key" text;--> statement-breakpoint
ALTER TABLE "root_keys" ADD COLUMN "locked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "account_copies" ADD CONSTRAINT "account_copies_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_copies" ADD CONSTRAINT "account_copies_agent_key_id_agent_keys_id_fk" FOREIGN KEY ("agent_key_id") REFERENCES "public"."agent_keys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_copies" ADD CONSTRAINT "account_copies_permission_id_permissions_id_fk" FOREIGN KEY ("permission_id") REFERENCES "public"."permissions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_keys" ADD CONSTRAINT "account_keys_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_keys" ADD CONSTRAINT "account_keys_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_copies_agent" ON "account_copies" USING btree ("agent_key_id");--> statement-breakpoint
CREATE INDEX "account_keys_owner" ON "account_keys" USING btree ("owner_id");