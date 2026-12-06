import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { isUUID } from 'class-validator';
import {
  and,
  count,
  desc,
  eq,
  exists,
  gte,
  ilike,
  lt,
  or,
  sql,
} from 'drizzle-orm';
import {
  buildPaginatedResponse,
  parsePaginationParams,
} from '../common/pagination';
import { DatabaseService } from '../database/database.service';
import {
  clientes,
  eventosAuditoria,
  funcionariosRh,
  user,
} from '../database/schema';
import { detalhesAuditoria } from './auditoria-detalhes';
import {
  nomeRegistrado,
  resolverReferencias,
  textoDaAuditoria,
  type BuscarReferencia,
} from './auditoria-referencias';
import type { ListarAuditoriaDto } from './auditoria.dto';

const atorOriginal = sql<
  string | null
>`${eventosAuditoria.dados}->>'atorUserIdOriginal'`;
const atorFuncionario = sql<string | null>`CASE
  WHEN ${eventosAuditoria.dados}->>'atorTipo' = 'COLABORADOR'
  THEN ${eventosAuditoria.dados}->>'funcionarioId'
END`;
const camposEvento = {
  id: eventosAuditoria.id,
  acao: eventosAuditoria.acao,
  entidadeTipo: eventosAuditoria.entidadeTipo,
  entidadeId: eventosAuditoria.entidadeId,
  criadoEm: eventosAuditoria.criadoEm,
  atorId: eventosAuditoria.atorUserId,
  atorNome: user.name,
  atorOriginal,
  funcionarioId: atorFuncionario,
  dados: eventosAuditoria.dados,
};

type Registro = Pick<
  typeof eventosAuditoria.$inferSelect,
  'id' | 'acao' | 'entidadeTipo' | 'entidadeId' | 'criadoEm' | 'dados'
> & {
  atorId: string | null;
  atorNome: string | null;
  atorOriginal: string | null;
  funcionarioId: string | null;
};

function apresentarEvento(registro: Registro, buscar: BuscarReferencia) {
  const {
    id,
    acao,
    entidadeTipo,
    entidadeId,
    criadoEm,
    dados,
    atorId,
    atorNome,
    atorOriginal,
    funcionarioId,
  } = registro;
  const entidade = buscar(entidadeTipo, entidadeId);
  const entidadeNome = nomeRegistrado(registro) ?? entidade?.nome ?? null;
  const clienteId = textoDaAuditoria(dados, 'clienteId') ?? entidade?.clienteId;
  const clienteNome =
    entidadeTipo === 'CLIENTE'
      ? null
      : (buscar('CLIENTE', clienteId)?.nome ?? null);

  return {
    id,
    acao,
    entidadeTipo,
    entidadeNome,
    clienteNome,
    criadoEm: criadoEm.toISOString(),
    ator: atorId
      ? { nome: atorNome, tipo: 'USUARIO' as const }
      : atorOriginal
        ? { nome: null, tipo: 'USUARIO_EXCLUIDO' as const }
        : funcionarioId
          ? {
              nome: buscar('FUNCIONARIO', funcionarioId)?.nome ?? null,
              tipo: 'FUNCIONARIO' as const,
            }
          : null,
  };
}

function contem(busca: string) {
  return `%${busca.replace(/[\\%_]/g, '\\$&')}%`;
}

function termoDaAcao(busca: string) {
  return busca
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/\s+/g, '_');
}

@Injectable()
export class AuditoriaService {
  constructor(private readonly database: DatabaseService) {}

  async listar(query: ListarAuditoriaDto) {
    if (query.inicio && query.fim && query.inicio > query.fim) {
      throw new BadRequestException(
        'A data final deve ser igual ou posterior à data inicial.',
      );
    }
    const pagination = parsePaginationParams(query);
    const busca = query.busca;
    const condicoes = and(
      query.entidadeTipo
        ? eq(eventosAuditoria.entidadeTipo, query.entidadeTipo)
        : undefined,
      query.inicio
        ? gte(
            eventosAuditoria.criadoEm,
            sql`(${query.inicio}::date::timestamp AT TIME ZONE 'America/Bahia') AT TIME ZONE 'UTC'`,
          )
        : undefined,
      query.fim
        ? lt(
            eventosAuditoria.criadoEm,
            sql`((${query.fim}::date + 1)::timestamp AT TIME ZONE 'America/Bahia') AT TIME ZONE 'UTC'`,
          )
        : undefined,
      busca
        ? or(
            ilike(eventosAuditoria.acao, contem(termoDaAcao(busca))),
            ilike(user.name, contem(busca)),
            exists(
              this.database.db
                .select({ id: funcionariosRh.id })
                .from(funcionariosRh)
                .where(
                  and(
                    eq(sql`${funcionariosRh.id}::text`, atorFuncionario),
                    ilike(funcionariosRh.nomeCompleto, contem(busca)),
                  ),
                ),
            ),
            ilike(
              sql`${eventosAuditoria.dados}->>'razaoSocial'`,
              contem(busca),
            ),
            ilike(
              sql`${eventosAuditoria.dados}->>'nomeUsuario'`,
              contem(busca),
            ),
            ilike(sql`${eventosAuditoria.dados}->>'numero'`, contem(busca)),
            exists(
              this.database.db
                .select({ id: clientes.id })
                .from(clientes)
                .where(
                  and(
                    ilike(clientes.razaoSocial, contem(busca)),
                    or(
                      and(
                        eq(eventosAuditoria.entidadeTipo, 'CLIENTE'),
                        eq(
                          sql`${clientes.id}::text`,
                          eventosAuditoria.entidadeId,
                        ),
                      ),
                      eq(
                        sql`${clientes.id}::text`,
                        sql`${eventosAuditoria.dados}->>'clienteId'`,
                      ),
                    ),
                  ),
                ),
            ),
            ilike(eventosAuditoria.entidadeId, contem(busca)),
            isUUID(busca) ? eq(eventosAuditoria.id, busca) : undefined,
            eq(eventosAuditoria.atorUserId, busca),
            eq(atorOriginal, busca),
            eq(atorFuncionario, busca),
          )
        : undefined,
    );

    const [[total], registros] = await Promise.all([
      this.database.db
        .select({ total: count() })
        .from(eventosAuditoria)
        .leftJoin(user, eq(eventosAuditoria.atorUserId, user.id))
        .where(condicoes),
      this.database.db
        .select(camposEvento)
        .from(eventosAuditoria)
        .leftJoin(user, eq(eventosAuditoria.atorUserId, user.id))
        .where(condicoes)
        .orderBy(desc(eventosAuditoria.criadoEm), desc(eventosAuditoria.id))
        .limit(pagination.limit)
        .offset(pagination.offset),
    ]);
    const buscar = await resolverReferencias(this.database.db, registros);
    return buildPaginatedResponse(
      registros.map((registro) => apresentarEvento(registro, buscar)),
      total.total,
      pagination,
    );
  }

  async obter(id: string) {
    const [registro] = await this.database.db
      .select(camposEvento)
      .from(eventosAuditoria)
      .leftJoin(user, eq(eventosAuditoria.atorUserId, user.id))
      .where(eq(eventosAuditoria.id, id))
      .limit(1);
    if (!registro)
      throw new NotFoundException('Evento de auditoria não encontrado.');
    const { dados } = registro;
    const buscar = await resolverReferencias(
      this.database.db,
      [registro],
      true,
    );
    const documentoNumero = textoDaAuditoria(dados, 'documentoNumero');
    const documentoNome =
      registro.entidadeTipo !== 'DOCUMENTO_FISCAL'
        ? (buscar('DOCUMENTO_FISCAL', textoDaAuditoria(dados, 'documentoId'))
            ?.nome ?? null)
        : null;
    const usuarioRepresentado =
      buscar('USUARIO', textoDaAuditoria(dados, 'usuarioRepresentadoId'))
        ?.nome ?? null;
    return {
      ...apresentarEvento(registro, buscar),
      contexto: { documentoNome, documentoNumero, usuarioRepresentado },
      detalhes: detalhesAuditoria(dados),
    };
  }
}
