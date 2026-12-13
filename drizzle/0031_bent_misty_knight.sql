CREATE TABLE "codigos_recuperacao" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"codigo_hash" text NOT NULL,
	"criado_em" timestamp DEFAULT now() NOT NULL,
	"usado_em" timestamp,
	CONSTRAINT "codigos_recuperacao_codigo_hash_unique" UNIQUE("codigo_hash")
);
--> statement-breakpoint
CREATE TABLE "reinicios_seguranca_cliente" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cliente_user_id" text,
	"admin_user_id" text,
	"justificativa" text NOT NULL,
	"criado_em" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tokens_nao_fui_eu" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"navegador_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"expira_em" timestamp NOT NULL,
	"usado_em" timestamp,
	"criado_em" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "tokens_nao_fui_eu_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "desafios_autenticacao" DROP CONSTRAINT "chk_desafios_autenticacao_finalidade";--> statement-breakpoint
ALTER TABLE "navegadores_autorizados" DROP CONSTRAINT "chk_navegadores_autorizados_criado_via";--> statement-breakpoint
ALTER TABLE "session" DROP CONSTRAINT "chk_session_tipo";--> statement-breakpoint
ALTER TABLE "clientes" ADD COLUMN "protecao_obrigatoria" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "clientes" ADD COLUMN "protecao_obrigatoria_em" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "desafios_autenticacao" ADD COLUMN "codigo_email_hash" text;--> statement-breakpoint
ALTER TABLE "desafios_autenticacao" ADD COLUMN "codigo_email_expira_em" timestamp;--> statement-breakpoint
ALTER TABLE "desafios_autenticacao" ADD COLUMN "codigo_email_tentativas" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "desafios_autenticacao" ADD COLUMN "codigo_email_enviado_em" timestamp;--> statement-breakpoint
ALTER TABLE "desafios_autenticacao" ADD COLUMN "codigo_email_validado_em" timestamp;--> statement-breakpoint
ALTER TABLE "desafios_autenticacao" ADD COLUMN "codigo_email_consumido_em" timestamp;--> statement-breakpoint
ALTER TABLE "usuarios_seguranca" ADD COLUMN "protecao_exigida_em" timestamp;--> statement-breakpoint
ALTER TABLE "codigos_recuperacao" ADD CONSTRAINT "codigos_recuperacao_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reinicios_seguranca_cliente" ADD CONSTRAINT "reinicios_seguranca_cliente_cliente_user_id_user_id_fk" FOREIGN KEY ("cliente_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reinicios_seguranca_cliente" ADD CONSTRAINT "reinicios_seguranca_cliente_admin_user_id_user_id_fk" FOREIGN KEY ("admin_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tokens_nao_fui_eu" ADD CONSTRAINT "tokens_nao_fui_eu_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tokens_nao_fui_eu" ADD CONSTRAINT "fk_tokens_nao_fui_eu_navegador_titular" FOREIGN KEY ("navegador_id","user_id") REFERENCES "public"."navegadores_autorizados"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_codigos_recuperacao_user" ON "codigos_recuperacao" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_reinicios_seguranca_cliente_user" ON "reinicios_seguranca_cliente" USING btree ("cliente_user_id");--> statement-breakpoint
CREATE INDEX "idx_tokens_nao_fui_eu_navegador" ON "tokens_nao_fui_eu" USING btree ("navegador_id");--> statement-breakpoint
ALTER TABLE "desafios_autenticacao" ADD CONSTRAINT "chk_desafios_autenticacao_finalidade" CHECK ("desafios_autenticacao"."finalidade" IN ('LOGIN_STAFF', 'ATIVACAO_CLIENTE'));--> statement-breakpoint
ALTER TABLE "navegadores_autorizados" ADD CONSTRAINT "chk_navegadores_autorizados_criado_via" CHECK ("navegadores_autorizados"."criado_via" IN ('PRIMEIRO', 'APROVACAO', 'CONVITE', 'ATIVACAO_CLIENTE', 'RECUPERACAO'));--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "chk_session_tipo" CHECK ("session"."tipo" IN ('LEGADA', 'WEB_STAFF', 'WEB_CLIENTE', 'EXTENSAO'));