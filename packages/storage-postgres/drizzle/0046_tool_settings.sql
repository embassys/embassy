CREATE TABLE "agent_tools" (
	"user_id" text NOT NULL,
	"client_id" text NOT NULL,
	"connection_id" uuid NOT NULL,
	"tool" text NOT NULL,
	"state" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_tools_user_id_client_id_connection_id_tool_pk" PRIMARY KEY("user_id","client_id","connection_id","tool")
);
--> statement-breakpoint
CREATE TABLE "tool_defaults" (
	"user_id" text NOT NULL,
	"connection_id" uuid NOT NULL,
	"tool" text NOT NULL,
	"state" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tool_defaults_user_id_connection_id_tool_pk" PRIMARY KEY("user_id","connection_id","tool")
);
--> statement-breakpoint
ALTER TABLE "agent_tools" ADD CONSTRAINT "agent_tools_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tools" ADD CONSTRAINT "agent_tools_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_defaults" ADD CONSTRAINT "tool_defaults_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_defaults" ADD CONSTRAINT "tool_defaults_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;