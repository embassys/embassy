CREATE TABLE "own_access" (
	"user_id" text NOT NULL,
	"client_id" text NOT NULL,
	"connection_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"state" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "own_access_user_id_client_id_connection_id_kind_pk" PRIMARY KEY("user_id","client_id","connection_id","kind")
);
--> statement-breakpoint
CREATE TABLE "shared_access" (
	"user_id" text NOT NULL,
	"client_id" text NOT NULL,
	"owner_id" text NOT NULL,
	"kind" text NOT NULL,
	"state" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shared_access_user_id_client_id_owner_id_kind_pk" PRIMARY KEY("user_id","client_id","owner_id","kind")
);
--> statement-breakpoint
ALTER TABLE "permission_assistants" ADD COLUMN "carried_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "own_access" ADD CONSTRAINT "own_access_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "own_access" ADD CONSTRAINT "own_access_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shared_access" ADD CONSTRAINT "shared_access_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shared_access" ADD CONSTRAINT "shared_access_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;