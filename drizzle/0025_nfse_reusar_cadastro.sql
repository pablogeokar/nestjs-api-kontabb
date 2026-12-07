-- Município emissor, IM e perfil fiscal passam a vir de clientes e
-- clientes_perfis_fiscais. Tabela sem dados em todos os ambientes na criação.
ALTER TABLE "nfse_emissor_configuracoes" DROP CONSTRAINT "chk_nfse_emissor_cfg_perfil";--> statement-breakpoint
ALTER TABLE "nfse_emissor_configuracoes" DROP CONSTRAINT "chk_nfse_emissor_cfg_municipio";--> statement-breakpoint
ALTER TABLE "nfse_emissor_configuracoes" DROP COLUMN "perfil_fiscal";--> statement-breakpoint
ALTER TABLE "nfse_emissor_configuracoes" DROP COLUMN "municipio_emissao_ibge";--> statement-breakpoint
ALTER TABLE "nfse_emissor_configuracoes" DROP COLUMN "inscricao_municipal";--> statement-breakpoint
ALTER TABLE "nfse_emissor_configuracoes" ADD COLUMN "optante_mei" boolean DEFAULT false NOT NULL;
