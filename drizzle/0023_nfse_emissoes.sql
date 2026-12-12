CREATE TABLE "nfse_comando_tentativas" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"comando_id" uuid NOT NULL,
	"numero" integer NOT NULL,
	"resultado" varchar(20) NOT NULL,
	"http_status" integer,
	"codigo_oficial" text,
	"detalhe" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"iniciado_em" timestamp with time zone DEFAULT now() NOT NULL,
	"concluido_em" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "nfse_comandos" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"emissao_id" uuid NOT NULL,
	"cliente_id" uuid NOT NULL,
	"ambiente" varchar(12) NOT NULL,
	"tipo" varchar(20) NOT NULL,
	"chave_idempotencia" varchar(100) NOT NULL,
	"hash_conteudo" varchar(64) NOT NULL,
	"estado" varchar(20) DEFAULT 'PENDENTE' NOT NULL,
	"versao_leiaute" varchar(10) NOT NULL,
	"tentativas" integer DEFAULT 0 NOT NULL,
	"limite_em" timestamp with time zone,
	"proxima_tentativa_em" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_id" uuid,
	"lease_ate" timestamp with time zone,
	"resposta" jsonb,
	"criado_por" text,
	"criado_em" timestamp with time zone DEFAULT now() NOT NULL,
	"atualizado_em" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_nfse_comandos_ambiente" CHECK ("nfse_comandos"."ambiente" IN ('SIMULACAO', 'HOMOLOGACAO', 'PRODUCAO')),
	CONSTRAINT "chk_nfse_comandos_tipo" CHECK ("nfse_comandos"."tipo" IN ('EMISSAO', 'CANCELAMENTO')),
	CONSTRAINT "chk_nfse_comandos_estado" CHECK ("nfse_comandos"."estado" IN ('PENDENTE', 'EM_EXECUCAO', 'INCERTO', 'CONCLUIDO', 'FALHOU', 'SUSPENSO')),
	CONSTRAINT "chk_nfse_comandos_tentativas" CHECK ("nfse_comandos"."tentativas" >= 0)
);
--> statement-breakpoint
CREATE TABLE "nfse_dps_contadores" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cliente_id" uuid NOT NULL,
	"ambiente" varchar(12) NOT NULL,
	"serie" varchar(5) NOT NULL,
	"ultimo_numero" bigint NOT NULL,
	"atualizado_em" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_nfse_dps_contadores_ambiente" CHECK ("nfse_dps_contadores"."ambiente" IN ('SIMULACAO', 'HOMOLOGACAO', 'PRODUCAO')),
	CONSTRAINT "chk_nfse_dps_contadores_numero" CHECK ("nfse_dps_contadores"."ultimo_numero" >= 1 AND "nfse_dps_contadores"."ultimo_numero" <= 999999999999999)
);
--> statement-breakpoint
CREATE TABLE "nfse_emissao_historico" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"emissao_id" uuid NOT NULL,
	"estado_anterior" varchar(30),
	"estado_novo" varchar(30) NOT NULL,
	"ator_user_id" text,
	"dados" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"criado_em" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nfse_emissoes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cliente_id" uuid NOT NULL,
	"ambiente" varchar(12) NOT NULL,
	"estado" varchar(30) DEFAULT 'RASCUNHO' NOT NULL,
	"revisao" integer DEFAULT 1 NOT NULL,
	"competencia" date,
	"valor_servico" numeric(15, 2),
	"tomador_nome" text,
	"dados" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"snapshot" jsonb,
	"configuracao_id" uuid,
	"versao_leiaute" varchar(10),
	"serie" varchar(5),
	"numero_dps" bigint,
	"dps_id" varchar(45),
	"chave_acesso" varchar(60),
	"numero_nfse" varchar(20),
	"status_oficial" text,
	"dps_xml_key" text,
	"dps_xml_hash" varchar(64),
	"nfse_xml_key" text,
	"nfse_xml_hash" varchar(64),
	"derivado_de_id" uuid,
	"criado_por" text,
	"criado_em" timestamp with time zone DEFAULT now() NOT NULL,
	"atualizado_em" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_nfse_emissoes_ambiente" CHECK ("nfse_emissoes"."ambiente" IN ('SIMULACAO', 'HOMOLOGACAO', 'PRODUCAO')),
	CONSTRAINT "chk_nfse_emissoes_estado" CHECK ("nfse_emissoes"."estado" IN ('RASCUNHO', 'EM_PROCESSAMENTO', 'EM_CONSULTA', 'AUTORIZADA', 'REJEITADA', 'CANCELAMENTO_EM_ANDAMENTO', 'CANCELADA')),
	CONSTRAINT "chk_nfse_emissoes_revisao" CHECK ("nfse_emissoes"."revisao" >= 1),
	CONSTRAINT "chk_nfse_emissoes_valor" CHECK ("nfse_emissoes"."valor_servico" IS NULL OR "nfse_emissoes"."valor_servico" >= 0),
	CONSTRAINT "chk_nfse_emissoes_reserva" CHECK ("nfse_emissoes"."estado" = 'RASCUNHO' OR ("nfse_emissoes"."snapshot" IS NOT NULL AND "nfse_emissoes"."numero_dps" IS NOT NULL AND "nfse_emissoes"."dps_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "nfse_eventos" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"emissao_id" uuid NOT NULL,
	"ambiente" varchar(12) NOT NULL,
	"chave_acesso" varchar(60) NOT NULL,
	"tipo" varchar(30) NOT NULL,
	"sequencia" integer DEFAULT 1 NOT NULL,
	"estado" varchar(20) DEFAULT 'SOLICITADO' NOT NULL,
	"motivo_codigo" varchar(5),
	"motivo" text,
	"codigo_oficial" text,
	"xml_key" text,
	"xml_hash" varchar(64),
	"criado_por" text,
	"criado_em" timestamp with time zone DEFAULT now() NOT NULL,
	"atualizado_em" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_nfse_eventos_ambiente" CHECK ("nfse_eventos"."ambiente" IN ('SIMULACAO', 'HOMOLOGACAO', 'PRODUCAO')),
	CONSTRAINT "chk_nfse_eventos_tipo" CHECK ("nfse_eventos"."tipo" IN ('CANCELAMENTO')),
	CONSTRAINT "chk_nfse_eventos_estado" CHECK ("nfse_eventos"."estado" IN ('SOLICITADO', 'ACEITO', 'REJEITADO')),
	CONSTRAINT "chk_nfse_eventos_sequencia" CHECK ("nfse_eventos"."sequencia" >= 1)
);
--> statement-breakpoint
ALTER TABLE "nfse_comando_tentativas" ADD CONSTRAINT "nfse_comando_tentativas_comando_id_nfse_comandos_id_fk" FOREIGN KEY ("comando_id") REFERENCES "public"."nfse_comandos"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nfse_comandos" ADD CONSTRAINT "nfse_comandos_emissao_id_nfse_emissoes_id_fk" FOREIGN KEY ("emissao_id") REFERENCES "public"."nfse_emissoes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nfse_comandos" ADD CONSTRAINT "nfse_comandos_cliente_id_clientes_id_fk" FOREIGN KEY ("cliente_id") REFERENCES "public"."clientes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nfse_comandos" ADD CONSTRAINT "nfse_comandos_criado_por_user_id_fk" FOREIGN KEY ("criado_por") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nfse_dps_contadores" ADD CONSTRAINT "nfse_dps_contadores_cliente_id_clientes_id_fk" FOREIGN KEY ("cliente_id") REFERENCES "public"."clientes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nfse_emissao_historico" ADD CONSTRAINT "nfse_emissao_historico_emissao_id_nfse_emissoes_id_fk" FOREIGN KEY ("emissao_id") REFERENCES "public"."nfse_emissoes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nfse_emissao_historico" ADD CONSTRAINT "nfse_emissao_historico_ator_user_id_user_id_fk" FOREIGN KEY ("ator_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nfse_emissoes" ADD CONSTRAINT "nfse_emissoes_cliente_id_clientes_id_fk" FOREIGN KEY ("cliente_id") REFERENCES "public"."clientes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nfse_emissoes" ADD CONSTRAINT "nfse_emissoes_configuracao_id_nfse_emissor_configuracoes_id_fk" FOREIGN KEY ("configuracao_id") REFERENCES "public"."nfse_emissor_configuracoes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nfse_emissoes" ADD CONSTRAINT "nfse_emissoes_criado_por_user_id_fk" FOREIGN KEY ("criado_por") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nfse_eventos" ADD CONSTRAINT "nfse_eventos_emissao_id_nfse_emissoes_id_fk" FOREIGN KEY ("emissao_id") REFERENCES "public"."nfse_emissoes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nfse_eventos" ADD CONSTRAINT "nfse_eventos_criado_por_user_id_fk" FOREIGN KEY ("criado_por") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_nfse_comando_tentativas_numero" ON "nfse_comando_tentativas" USING btree ("comando_id","numero");--> statement-breakpoint
CREATE INDEX "idx_nfse_comando_tentativas_comando" ON "nfse_comando_tentativas" USING btree ("comando_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_nfse_comandos_idempotencia" ON "nfse_comandos" USING btree ("cliente_id","ambiente","tipo","chave_idempotencia");--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_nfse_comandos_emissao_unica" ON "nfse_comandos" USING btree ("emissao_id") WHERE "nfse_comandos"."tipo" = 'EMISSAO';--> statement-breakpoint
CREATE INDEX "idx_nfse_comandos_fila" ON "nfse_comandos" USING btree ("estado","proxima_tentativa_em") WHERE "nfse_comandos"."estado" IN ('PENDENTE', 'EM_EXECUCAO', 'INCERTO');--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_nfse_dps_contadores_escopo" ON "nfse_dps_contadores" USING btree ("cliente_id","ambiente","serie");--> statement-breakpoint
CREATE INDEX "idx_nfse_emissao_historico" ON "nfse_emissao_historico" USING btree ("emissao_id","criado_em");--> statement-breakpoint
CREATE INDEX "idx_nfse_emissoes_lista" ON "nfse_emissoes" USING btree ("cliente_id","ambiente","estado","competencia");--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_nfse_emissoes_numero_dps" ON "nfse_emissoes" USING btree ("cliente_id","ambiente","serie","numero_dps") WHERE "nfse_emissoes"."numero_dps" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_nfse_emissoes_dps_id" ON "nfse_emissoes" USING btree ("ambiente","dps_id") WHERE "nfse_emissoes"."dps_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_nfse_emissoes_chave" ON "nfse_emissoes" USING btree ("ambiente","chave_acesso") WHERE "nfse_emissoes"."chave_acesso" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_nfse_eventos_identidade" ON "nfse_eventos" USING btree ("ambiente","chave_acesso","tipo","sequencia");--> statement-breakpoint
CREATE INDEX "idx_nfse_eventos_emissao" ON "nfse_eventos" USING btree ("emissao_id","criado_em");