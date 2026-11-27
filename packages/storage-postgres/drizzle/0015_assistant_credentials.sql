CREATE TABLE "assistant_credentials" (
	"user_id" text NOT NULL,
	"client_id" text NOT NULL,
	"revoked_at" timestamp with time zone,
	"authorized_after" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assistant_credentials_user_id_client_id_pk" PRIMARY KEY("user_id","client_id")
);
--> statement-breakpoint
ALTER TABLE "assistant_credentials" ADD CONSTRAINT "assistant_credentials_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;