import {
  BadRequestException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { and, eq, ne, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { clientes } from '../database/schema';
import {
  CnpjLookupFailure,
  CnpjLookupService,
} from '../clientes/cnpj-lookup.service';
import { RateLimitService } from '../common/rate-limit.service';
import { AppLogger } from '../common/logger.service';
import { isValidCnpjNumerico, isValidCpf } from './nfse-documentos';
import { ambienteDaImplantacao } from './nfse.constants';

export type OrigemTomador = 'HISTORICO' | 'CADASTRO' | 'RECEITA';

export interface TomadorSugerido {
  tipo: 'CPF' | 'CNPJ';
  documento: string;
  nome: string;
  /** Só vem do histórico da própria empresa. */
  email: string | null;
  origem: OrigemTomador;
  /** Quantidade de NFS-e da empresa para este tomador (histórico). */
  notas?: number;
  ultimaEmissao?: string | null;
}

interface LinhaHistorico extends Record<string, unknown> {
  tipo: 'CPF' | 'CNPJ';
  documento: string;
  nome: string;
  email: string | null;
  notas: number;
  ultima: string | null;
}

/**
 * Tomadores para o assistente de emissão. Ordem da busca por documento:
 * 1) histórico da própria empresa; 2) cadastro do Kontabb (somente o nome,
 * correspondência exata); 3) consulta externa de CNPJ. CPF nunca vai para
 * fora. O histórico é sempre escopado por empresa e ambiente.
 */
@Injectable()
export class NfseTomadoresService {
  constructor(
    private readonly database: DatabaseService,
    private readonly cnpjLookup: CnpjLookupService,
    private readonly rateLimit: RateLimitService,
    private readonly logger: AppLogger,
  ) {}

  private async consultarHistorico(
    clienteId: string,
    filtro: { busca?: string; documento?: string },
    limite: number,
  ): Promise<LinhaHistorico[]> {
    const ambiente = ambienteDaImplantacao();
    const busca = filtro.busca?.trim() ?? '';
    const digitos = busca.replace(/\D/g, '');
    const condicaoBusca = filtro.documento
      ? sql`AND t.documento = ${filtro.documento}`
      : busca
        ? sql`AND (t.nome ILIKE ${`%${busca.replace(/[\\%_]/g, '\\$&')}%`}${
            digitos.length >= 3
              ? sql` OR t.documento LIKE ${`${digitos}%`}`
              : sql``
          })`
        : sql``;
    const resultado = await this.database.db.execute<LinhaHistorico>(sql`
      WITH t AS (
        SELECT
          e.dados->'tomador'->>'tipo' AS tipo,
          e.dados->'tomador'->>'documento' AS documento,
          e.dados->'tomador'->>'nome' AS nome,
          NULLIF(e.dados->'tomador'->>'email', '') AS email,
          e.estado,
          e.atualizado_em
        FROM nfse_emissoes e
        WHERE e.cliente_id = ${clienteId}::uuid
          AND e.ambiente = ${ambiente}
          AND e.dados ? 'tomador'
      ),
      ultimos AS (
        SELECT DISTINCT ON (t.documento)
          t.tipo, t.documento, t.nome, t.email, t.atualizado_em
        FROM t
        WHERE t.tipo IN ('CPF', 'CNPJ') ${condicaoBusca}
        ORDER BY t.documento, t.atualizado_em DESC
      )
      SELECT
        u.tipo, u.documento, u.nome, u.email,
        (SELECT count(*)::int FROM t WHERE t.documento = u.documento
           AND t.estado NOT IN ('RASCUNHO')) AS notas,
        (SELECT max(t.atualizado_em) FROM t WHERE t.documento = u.documento
           AND t.estado NOT IN ('RASCUNHO')) AS ultima
      FROM ultimos u
      ORDER BY notas DESC, u.atualizado_em DESC
      LIMIT ${limite}
    `);
    return [...resultado];
  }

  private paraSugestao(l: LinhaHistorico): TomadorSugerido {
    return {
      tipo: l.tipo,
      documento: l.documento,
      nome: l.nome,
      email: l.email,
      origem: 'HISTORICO',
      notas: Number(l.notas) || 0,
      ultimaEmissao: l.ultima ? new Date(l.ultima).toISOString() : null,
    };
  }

  /** Tomadores já usados pela empresa, filtrados por nome ou documento. */
  async listarHistorico(clienteId: string, busca: string | undefined) {
    const termo = (busca ?? '').slice(0, 100);
    const linhas = await this.consultarHistorico(
      clienteId,
      { busca: termo },
      8,
    );
    return { data: linhas.map((l) => this.paraSugestao(l)) };
  }

  /** Busca exata por CPF/CNPJ: histórico → cadastro → consulta externa. */
  async consultarDocumento(
    clienteId: string,
    userId: string,
    documentoBruto: string,
    requestId?: string,
  ): Promise<TomadorSugerido> {
    const documento = documentoBruto.replace(/\D/g, '');
    const tipo =
      documento.length === 11 && isValidCpf(documento)
        ? 'CPF'
        : documento.length === 14 && isValidCnpjNumerico(documento)
          ? 'CNPJ'
          : null;
    if (!tipo) {
      throw new BadRequestException({
        code: 'NFSE_TOMADOR_DOCUMENTO_INVALIDO',
        message: 'CPF ou CNPJ inválido.',
      });
    }
    // Evita varredura de documentos no cadastro e nos provedores externos.
    await this.rateLimit.consume({
      key: `nfse:tomador-consulta:usuario:${userId}`,
      limit: 30,
      windowMs: 60_000,
    });

    const [historico] = await this.consultarHistorico(
      clienteId,
      { documento },
      1,
    );
    if (historico) return this.paraSugestao(historico);

    const [cadastro] = await this.database.db
      .select({ nome: clientes.razaoSocial })
      .from(clientes)
      .where(
        and(
          eq(clientes.cnpj, documento),
          eq(clientes.tipoPessoa, tipo === 'CPF' ? 'PF' : 'PJ'),
          ne(clientes.id, clienteId),
        ),
      )
      .limit(1);
    if (cadastro) {
      return {
        tipo,
        documento,
        nome: cadastro.nome,
        email: null,
        origem: 'CADASTRO',
      };
    }

    if (tipo === 'CPF') {
      throw new NotFoundException({
        code: 'NFSE_TOMADOR_NAO_ENCONTRADO',
        message: 'CPF não encontrado. Preencha o nome do tomador.',
      });
    }
    await this.rateLimit.consume({
      key: `nfse:tomador-cnpj-externo:usuario:${userId}`,
      limit: 10,
      windowMs: 60_000,
    });
    try {
      const r = await this.cnpjLookup.lookup(documento, { requestId, userId });
      return {
        tipo,
        documento,
        nome: r.company_name,
        email: null,
        origem: 'RECEITA',
      };
    } catch (error) {
      if (error instanceof CnpjLookupFailure && error.code === 'NOT_FOUND') {
        throw new NotFoundException({
          code: 'NFSE_TOMADOR_NAO_ENCONTRADO',
          message: 'CNPJ não encontrado. Preencha a razão social do tomador.',
        });
      }
      this.logger.warn('nfse_tomador_consulta_indisponivel', {
        requestId,
        userId,
        operation: 'nfse_tomador_consulta',
      });
      throw new ServiceUnavailableException({
        code: 'NFSE_TOMADOR_CONSULTA_INDISPONIVEL',
        message:
          'Não foi possível consultar o CNPJ agora. Preencha a razão social manualmente.',
      });
    }
  }
}
