CREATE TABLE "nfse_emissor_configuracoes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cliente_id" uuid NOT NULL,
	"ambiente" varchar(12) NOT NULL,
	"autorizador" varchar(30) DEFAULT 'SEFIN_NACIONAL' NOT NULL,
	"versao_leiaute" varchar(10) NOT NULL,
	"perfil_fiscal" varchar(20) NOT NULL,
	"municipio_emissao_ibge" varchar(7) NOT NULL,
	"inscricao_municipal" text,
	"serie" varchar(5) NOT NULL,
	"numero_inicial" integer DEFAULT 1 NOT NULL,
	"vigencia_inicio" date NOT NULL,
	"vigencia_fim" date,
	"fonte" text NOT NULL,
	"evidencia_homologacao" text,
	"ativo" boolean DEFAULT true NOT NULL,
	"criado_por" text,
	"atualizado_por" text,
	"criado_em" timestamp with time zone DEFAULT now() NOT NULL,
	"atualizado_em" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_nfse_emissor_cfg_ambiente" CHECK ("nfse_emissor_configuracoes"."ambiente" IN ('SIMULACAO', 'HOMOLOGACAO', 'PRODUCAO')),
	CONSTRAINT "chk_nfse_emissor_cfg_perfil" CHECK ("nfse_emissor_configuracoes"."perfil_fiscal" IN ('REGULAR', 'SIMPLES_ME_EPP', 'MEI')),
	CONSTRAINT "chk_nfse_emissor_cfg_municipio" CHECK ("nfse_emissor_configuracoes"."municipio_emissao_ibge" ~ '^[0-9]{7}$'),
	CONSTRAINT "chk_nfse_emissor_cfg_serie" CHECK ("nfse_emissor_configuracoes"."serie" ~ '^[0-9]{1,5}$'),
	CONSTRAINT "chk_nfse_emissor_cfg_numero" CHECK ("nfse_emissor_configuracoes"."numero_inicial" >= 1),
	CONSTRAINT "chk_nfse_emissor_cfg_vigencia" CHECK ("nfse_emissor_configuracoes"."vigencia_fim" IS NULL OR "nfse_emissor_configuracoes"."vigencia_fim" >= "nfse_emissor_configuracoes"."vigencia_inicio")
);
--> statement-breakpoint
CREATE TABLE "nfse_servicos" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cliente_id" uuid NOT NULL,
	"ambiente" varchar(12) NOT NULL,
	"codigo_tributacao_nacional" varchar(6) NOT NULL,
	"codigo_tributacao_municipal" varchar(3),
	"codigo_nbs" varchar(9),
	"descricao" text NOT NULL,
	"aliquota_iss" numeric(5, 2),
	"retencao_iss" varchar(20) DEFAULT 'NAO_RETIDO' NOT NULL,
	"homologado" boolean DEFAULT false NOT NULL,
	"vigencia_inicio" date NOT NULL,
	"vigencia_fim" date,
	"fonte" text NOT NULL,
	"ativo" boolean DEFAULT true NOT NULL,
	"criado_por" text,
	"criado_em" timestamp with time zone DEFAULT now() NOT NULL,
	"atualizado_em" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_nfse_servicos_ambiente" CHECK ("nfse_servicos"."ambiente" IN ('SIMULACAO', 'HOMOLOGACAO', 'PRODUCAO')),
	CONSTRAINT "chk_nfse_servicos_ctribnac" CHECK ("nfse_servicos"."codigo_tributacao_nacional" ~ '^[0-9]{6}$'),
	CONSTRAINT "chk_nfse_servicos_ctribmun" CHECK ("nfse_servicos"."codigo_tributacao_municipal" IS NULL OR "nfse_servicos"."codigo_tributacao_municipal" ~ '^[0-9]{3}$'),
	CONSTRAINT "chk_nfse_servicos_nbs" CHECK ("nfse_servicos"."codigo_nbs" IS NULL OR "nfse_servicos"."codigo_nbs" ~ '^[0-9]{9}$'),
	CONSTRAINT "chk_nfse_servicos_descricao" CHECK (char_length("nfse_servicos"."descricao") BETWEEN 1 AND 2000),
	CONSTRAINT "chk_nfse_servicos_aliquota" CHECK ("nfse_servicos"."aliquota_iss" IS NULL OR ("nfse_servicos"."aliquota_iss" >= 0 AND "nfse_servicos"."aliquota_iss" <= 100)),
	CONSTRAINT "chk_nfse_servicos_retencao" CHECK ("nfse_servicos"."retencao_iss" IN ('NAO_RETIDO', 'RETIDO_TOMADOR')),
	CONSTRAINT "chk_nfse_servicos_vigencia" CHECK ("nfse_servicos"."vigencia_fim" IS NULL OR "nfse_servicos"."vigencia_fim" >= "nfse_servicos"."vigencia_inicio")
);
--> statement-breakpoint
ALTER TABLE "nfse_emissor_configuracoes" ADD CONSTRAINT "nfse_emissor_configuracoes_cliente_id_clientes_id_fk" FOREIGN KEY ("cliente_id") REFERENCES "public"."clientes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nfse_emissor_configuracoes" ADD CONSTRAINT "nfse_emissor_configuracoes_criado_por_user_id_fk" FOREIGN KEY ("criado_por") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nfse_emissor_configuracoes" ADD CONSTRAINT "nfse_emissor_configuracoes_atualizado_por_user_id_fk" FOREIGN KEY ("atualizado_por") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nfse_servicos" ADD CONSTRAINT "nfse_servicos_cliente_id_clientes_id_fk" FOREIGN KEY ("cliente_id") REFERENCES "public"."clientes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nfse_servicos" ADD CONSTRAINT "nfse_servicos_criado_por_user_id_fk" FOREIGN KEY ("criado_por") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_nfse_emissor_cfg_vigencia" ON "nfse_emissor_configuracoes" USING btree ("cliente_id","ambiente","vigencia_inicio") WHERE "nfse_emissor_configuracoes"."ativo";--> statement-breakpoint
CREATE INDEX "idx_nfse_emissor_cfg_cliente" ON "nfse_emissor_configuracoes" USING btree ("cliente_id","ambiente");--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_nfse_servicos_codigo_vigencia" ON "nfse_servicos" USING btree ("cliente_id","ambiente","codigo_tributacao_nacional","vigencia_inicio") WHERE "nfse_servicos"."ativo";--> statement-breakpoint
CREATE INDEX "idx_nfse_servicos_cliente" ON "nfse_servicos" USING btree ("cliente_id","ambiente");