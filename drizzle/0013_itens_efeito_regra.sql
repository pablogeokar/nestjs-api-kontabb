ALTER TABLE "documentos_fiscais_itens" ADD COLUMN "regra_aplicada_id" uuid;--> statement-breakpoint
ALTER TABLE "documentos_fiscais_itens" ADD COLUMN "regra_apropria_credito_icms" boolean;--> statement-breakpoint
ALTER TABLE "documentos_fiscais_itens" ADD COLUMN "regra_apropria_credito_ipi" boolean;--> statement-breakpoint
ALTER TABLE "documentos_fiscais_itens" ADD COLUMN "regra_exige_ciap" boolean;--> statement-breakpoint
ALTER TABLE "documentos_fiscais_itens" ADD COLUMN "regra_exige_difal_entrada" boolean;