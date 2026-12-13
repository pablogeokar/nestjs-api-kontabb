CREATE TABLE "pareamentos_extensao" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"sessao_origem_id" text NOT NULL,
	"navegador_id" uuid NOT NULL,
	"extensao_id" text NOT NULL,
	"desafio" text NOT NULL,
	"codigo_hash" text NOT NULL,
	"versao_seguranca" integer NOT NULL,
	"expira_em" timestamp NOT NULL,
	"consumido_em" timestamp,
	"criado_em" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "pareamentos_extensao_codigo_hash_unique" UNIQUE("codigo_hash"),
	CONSTRAINT "chk_pareamentos_extensao_extensao_id" CHECK ("pareamentos_extensao"."extensao_id" ~ '^[a-p]{32}$'),
	CONSTRAINT "chk_pareamentos_extensao_desafio" CHECK ("pareamentos_extensao"."desafio" ~ '^[A-Za-z0-9_-]{43}$')
);
--> statement-breakpoint
ALTER TABLE "pareamentos_extensao" ADD CONSTRAINT "pareamentos_extensao_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pareamentos_extensao" ADD CONSTRAINT "fk_pareamentos_extensao_sessao_titular" FOREIGN KEY ("sessao_origem_id","user_id") REFERENCES "public"."session"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pareamentos_extensao" ADD CONSTRAINT "fk_pareamentos_extensao_navegador_titular" FOREIGN KEY ("navegador_id","user_id") REFERENCES "public"."navegadores_autorizados"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_pareamentos_extensao_sessao" ON "pareamentos_extensao" USING btree ("sessao_origem_id");--> statement-breakpoint
CREATE INDEX "idx_pareamentos_extensao_navegador" ON "pareamentos_extensao" USING btree ("navegador_id");