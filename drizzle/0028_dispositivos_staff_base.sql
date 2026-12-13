CREATE TABLE "convites_seguranca" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"finalidade" text NOT NULL,
	"segredo_hash" text NOT NULL,
	"expira_em" timestamp NOT NULL,
	"consumido_em" timestamp,
	"operador" text NOT NULL,
	"justificativa" text NOT NULL,
	"criado_em" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "convites_seguranca_segredo_hash_unique" UNIQUE("segredo_hash"),
	CONSTRAINT "chk_convites_seguranca_finalidade" CHECK ("convites_seguranca"."finalidade" IN ('ATIVACAO_TOTP', 'CADASTRO_NAVEGADOR'))
);
--> statement-breakpoint
CREATE TABLE "desafios_autenticacao" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"finalidade" text DEFAULT 'LOGIN_STAFF' NOT NULL,
	"user_id" text NOT NULL,
	"segredo_hash" text NOT NULL,
	"versao_seguranca" integer NOT NULL,
	"segredo_totp_pendente_cifrado" text,
	"convite_id" uuid,
	"tentativas" integer DEFAULT 0 NOT NULL,
	"expira_em" timestamp NOT NULL,
	"consumido_em" timestamp,
	"criado_em" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "desafios_autenticacao_segredo_hash_unique" UNIQUE("segredo_hash"),
	CONSTRAINT "chk_desafios_autenticacao_finalidade" CHECK ("desafios_autenticacao"."finalidade" IN ('LOGIN_STAFF')),
	CONSTRAINT "chk_desafios_autenticacao_tentativas" CHECK ("desafios_autenticacao"."tentativas" >= 0)
);
--> statement-breakpoint
CREATE TABLE "navegadores_autorizados" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"nome" text NOT NULL,
	"segredo_hash" text NOT NULL,
	"criado_via" text NOT NULL,
	"criado_em" timestamp DEFAULT now() NOT NULL,
	"ultimo_login_em" timestamp,
	"expira_em" timestamp,
	"revogado_em" timestamp,
	"revogado_por" text,
	"motivo_revogacao" text,
	CONSTRAINT "navegadores_autorizados_segredo_hash_unique" UNIQUE("segredo_hash"),
	CONSTRAINT "uq_navegadores_autorizados_id_user" UNIQUE("id","user_id"),
	CONSTRAINT "chk_navegadores_autorizados_criado_via" CHECK ("navegadores_autorizados"."criado_via" IN ('PRIMEIRO', 'APROVACAO', 'CONVITE'))
);
--> statement-breakpoint
CREATE TABLE "navegadores_primeiro_cadastro" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"navegador_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"criado_em" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "chk_navegadores_primeiro_cadastro_singleton" CHECK ("navegadores_primeiro_cadastro"."id")
);
--> statement-breakpoint
CREATE TABLE "solicitacoes_navegador" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"segredo_hash" text NOT NULL,
	"codigo_hash" text NOT NULL,
	"tentativas_codigo" integer DEFAULT 0 NOT NULL,
	"nome" text NOT NULL,
	"ip" text,
	"user_agent" text,
	"estado" text DEFAULT 'PENDENTE' NOT NULL,
	"aprovador_id" text,
	"via_aprovacao" text,
	"decidida_em" timestamp,
	"expira_em" timestamp NOT NULL,
	"consumida_em" timestamp,
	"navegador_id" uuid,
	"criada_em" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "solicitacoes_navegador_segredo_hash_unique" UNIQUE("segredo_hash"),
	CONSTRAINT "chk_solicitacoes_navegador_estado" CHECK ("solicitacoes_navegador"."estado" IN ('PENDENTE', 'APROVADA', 'RECUSADA', 'CONSUMIDA', 'CANCELADA')),
	CONSTRAINT "chk_solicitacoes_navegador_via" CHECK ("solicitacoes_navegador"."via_aprovacao" IS NULL OR "solicitacoes_navegador"."via_aprovacao" IN ('SESSAO', 'CONVITE')),
	CONSTRAINT "chk_solicitacoes_navegador_tentativas" CHECK ("solicitacoes_navegador"."tentativas_codigo" >= 0)
);
--> statement-breakpoint
CREATE TABLE "usuarios_seguranca" (
	"user_id" text PRIMARY KEY NOT NULL,
	"versao_seguranca" integer DEFAULT 1 NOT NULL,
	"totp_segredo_cifrado" text,
	"totp_ativado_em" timestamp,
	"totp_ultimo_contador" bigint
);
--> statement-breakpoint
ALTER TABLE "session" ALTER COLUMN "token" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "tipo" text DEFAULT 'LEGADA' NOT NULL;--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "token_hash" text;--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "navegador_id" uuid;--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "versao_seguranca" integer;--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "mfa_confirmado_em" timestamp;--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "sessao_origem_id" text;--> statement-breakpoint
ALTER TABLE "convites_seguranca" ADD CONSTRAINT "convites_seguranca_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desafios_autenticacao" ADD CONSTRAINT "desafios_autenticacao_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desafios_autenticacao" ADD CONSTRAINT "desafios_autenticacao_convite_id_convites_seguranca_id_fk" FOREIGN KEY ("convite_id") REFERENCES "public"."convites_seguranca"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "navegadores_autorizados" ADD CONSTRAINT "navegadores_autorizados_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "navegadores_autorizados" ADD CONSTRAINT "navegadores_autorizados_revogado_por_user_id_fk" FOREIGN KEY ("revogado_por") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "solicitacoes_navegador" ADD CONSTRAINT "solicitacoes_navegador_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "solicitacoes_navegador" ADD CONSTRAINT "solicitacoes_navegador_aprovador_id_user_id_fk" FOREIGN KEY ("aprovador_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "solicitacoes_navegador" ADD CONSTRAINT "fk_solicitacoes_navegador_navegador" FOREIGN KEY ("navegador_id") REFERENCES "public"."navegadores_autorizados"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usuarios_seguranca" ADD CONSTRAINT "usuarios_seguranca_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_convites_seguranca_user_finalidade" ON "convites_seguranca" USING btree ("user_id","finalidade");--> statement-breakpoint
CREATE INDEX "idx_desafios_autenticacao_user" ON "desafios_autenticacao" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_navegadores_autorizados_user" ON "navegadores_autorizados" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_solicitacoes_navegador_pendente_usuario" ON "solicitacoes_navegador" USING btree ("user_id") WHERE "solicitacoes_navegador"."estado" = 'PENDENTE';--> statement-breakpoint
CREATE INDEX "idx_solicitacoes_navegador_user" ON "solicitacoes_navegador" USING btree ("user_id");--> statement-breakpoint
-- A FK composta da origem exige este unique antes de ser criada.
ALTER TABLE "session" ADD CONSTRAINT "uq_session_id_user" UNIQUE("id","user_id");--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "fk_session_navegador_titular" FOREIGN KEY ("navegador_id","user_id") REFERENCES "public"."navegadores_autorizados"("id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "fk_session_origem_titular" FOREIGN KEY ("sessao_origem_id","user_id") REFERENCES "public"."session"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_session_user" ON "session" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_session_navegador" ON "session" USING btree ("navegador_id");--> statement-breakpoint
CREATE INDEX "idx_session_origem" ON "session" USING btree ("sessao_origem_id");--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_token_hash_unique" UNIQUE("token_hash");--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "chk_session_tipo" CHECK ("session"."tipo" IN ('LEGADA', 'WEB_STAFF', 'EXTENSAO'));--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "chk_session_token_ou_hash" CHECK ("session"."token" IS NOT NULL OR "session"."token_hash" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "chk_session_tipo_novo_exige_hash" CHECK ("session"."tipo" = 'LEGADA' OR ("session"."token_hash" IS NOT NULL AND "session"."versao_seguranca" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "chk_session_extensao_exige_origem" CHECK ("session"."tipo" <> 'EXTENSAO' OR ("session"."sessao_origem_id" IS NOT NULL AND "session"."navegador_id" IS NOT NULL));