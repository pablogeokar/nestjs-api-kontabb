ALTER TABLE "eventos_fiscais" ADD COLUMN "autoria" jsonb;--> statement-breakpoint
ALTER TABLE "fiscal_entregas" ADD COLUMN "autoria" jsonb;--> statement-breakpoint
ALTER TABLE "fiscal_pagamentos_eventos" ADD COLUMN "autoria" jsonb;--> statement-breakpoint
CREATE FUNCTION preservar_ator_evento_auditoria() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.dados := NEW.dados || jsonb_build_object('atorUserIdOriginal', OLD.ator_user_id);
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER preservar_ator_evento_auditoria
BEFORE UPDATE OF ator_user_id ON eventos_auditoria
FOR EACH ROW
WHEN (OLD.ator_user_id IS NOT NULL AND NEW.ator_user_id IS NULL)
EXECUTE FUNCTION preservar_ator_evento_auditoria();
