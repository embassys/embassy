CREATE TABLE "agent_questions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"asker_id" text NOT NULL,
	"asker_client_id" text NOT NULL,
	"owner_id" text NOT NULL,
	"agent" text,
	"question" text NOT NULL,
	"digest" text NOT NULL,
	"recipients" text[] NOT NULL,
	"status" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"decided_at" timestamp with time zone,
	"answered_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "question_answers" (
	"question_id" uuid NOT NULL,
	"client_id" text NOT NULL,
	"answer" text NOT NULL,
	"answered_at" timestamp with time zone NOT NULL,
	CONSTRAINT "question_answers_question_id_client_id_pk" PRIMARY KEY("question_id","client_id")
);
--> statement-breakpoint
ALTER TABLE "agent_questions" ADD CONSTRAINT "agent_questions_asker_id_user_id_fk" FOREIGN KEY ("asker_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_questions" ADD CONSTRAINT "agent_questions_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "question_answers" ADD CONSTRAINT "question_answers_question_id_agent_questions_id_fk" FOREIGN KEY ("question_id") REFERENCES "public"."agent_questions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_questions_owner" ON "agent_questions" USING btree ("owner_id","status");--> statement-breakpoint
CREATE INDEX "agent_questions_asker" ON "agent_questions" USING btree ("asker_id","digest");--> statement-breakpoint
CREATE INDEX "agent_questions_expires" ON "agent_questions" USING btree ("expires_at");