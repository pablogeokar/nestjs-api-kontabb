import { and, eq } from 'drizzle-orm';
import type { DatabaseService } from '../database/database.service';
import { clientes, clientesPerfisFiscais } from '../database/schema';
import type { PerfilFiscalLinha } from '../fiscal/services/estabelecimento-perfil';

type Executor = Pick<DatabaseService['db'], 'select'>;

/** Dados do prestador lidos do cadastro (fonte única). */
export interface CadastroPrestador {
  tipoPessoa: string;
  cnpj: string;
  razaoSocial: string;
  municipioIbge: string | null;
  inscricaoMunicipal: string | null;
  regimeTributario: string | null;
  optanteSimplesNacional: boolean | null;
  historico: PerfilFiscalLinha[];
}

export async function lerCadastroPrestador(
  db: Executor,
  clienteId: string,
): Promise<CadastroPrestador | null> {
  const [c] = await db
    .select({
      tipoPessoa: clientes.tipoPessoa,
      cnpj: clientes.cnpj,
      razaoSocial: clientes.razaoSocial,
      municipioIbge: clientes.codigoMunicipioIbge,
      inscricaoMunicipal: clientes.inscricaoMunicipal,
      regimeTributario: clientes.regimeTributario,
      optanteSimplesNacional: clientes.optanteSimplesNacional,
    })
    .from(clientes)
    .where(eq(clientes.id, clienteId))
    .limit(1);
  if (!c) return null;
  const historico = await db
    .select({
      vigenciaInicio: clientesPerfisFiscais.vigenciaInicio,
      vigenciaFim: clientesPerfisFiscais.vigenciaFim,
      uf: clientesPerfisFiscais.uf,
      inscricaoEstadual: clientesPerfisFiscais.inscricaoEstadual,
      regimeTributario: clientesPerfisFiscais.regimeTributario,
      origem: clientesPerfisFiscais.origem,
    })
    .from(clientesPerfisFiscais)
    .where(
      and(
        eq(clientesPerfisFiscais.clienteId, clienteId),
        eq(clientesPerfisFiscais.ativo, true),
      ),
    );
  return {
    ...c,
    inscricaoMunicipal: c.inscricaoMunicipal?.trim() || null,
    historico: historico.map((h) => ({
      ...h,
      vigenciaFim: h.vigenciaFim ?? null,
    })),
  };
}
