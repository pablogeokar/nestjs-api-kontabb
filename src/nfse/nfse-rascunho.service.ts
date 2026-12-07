import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, count, desc, eq, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { nfseEmissoes, nfseServicos } from '../database/schema';
import { buildPaginatedResponse } from '../common/pagination';
import type { PaginationParams } from '../common/types';
import type {
  AtualizarRascunhoDto,
  SalvarRascunhoDto,
} from './nfse-rascunho.dto';
import { isValidCnpjNumerico, isValidCpf } from './nfse-documentos';
import { ambienteDaImplantacao } from './nfse.constants';

const COLUNAS = {
  id: nfseEmissoes.id,
  estado: nfseEmissoes.estado,
  revisao: nfseEmissoes.revisao,
  competencia: nfseEmissoes.competencia,
  valorServico: nfseEmissoes.valorServico,
  tomadorNome: nfseEmissoes.tomadorNome,
  ambiente: nfseEmissoes.ambiente,
  numeroNfse: nfseEmissoes.numeroNfse,
  chaveAcesso: nfseEmissoes.chaveAcesso,
  criadoEm: nfseEmissoes.criadoEm,
  atualizadoEm: nfseEmissoes.atualizadoEm,
};

/** Rascunhos de NFS-e, sempre escopados por empresa e ambiente. */
@Injectable()
export class NfseRascunhoService {
  constructor(private readonly database: DatabaseService) {}

  private async validar(clienteId: string, dto: SalvarRascunhoDto) {
    const erros: { campo: string; mensagem: string }[] = [];
    if (dto.tomador) {
      const valido =
        dto.tomador.tipo === 'CPF'
          ? isValidCpf(dto.tomador.documento)
          : isValidCnpjNumerico(dto.tomador.documento);
      if (!valido) {
        erros.push({
          campo: 'tomador.documento',
          mensagem: 'Documento do tomador inválido.',
        });
      }
    }
    if (dto.competencia) {
      const data = new Date(`${dto.competencia}T00:00:00Z`);
      if (
        Number.isNaN(data.getTime()) ||
        data.toISOString().slice(0, 10) !== dto.competencia
      ) {
        erros.push({ campo: 'competencia', mensagem: 'Data inválida.' });
      }
    }
    if (dto.servico_id) {
      const rows = await this.database.db
        .select({ id: nfseServicos.id })
        .from(nfseServicos)
        .where(
          and(
            eq(nfseServicos.id, dto.servico_id),
            eq(nfseServicos.clienteId, clienteId),
            eq(nfseServicos.ambiente, ambienteDaImplantacao()),
            eq(nfseServicos.ativo, true),
          ),
        )
        .limit(1);
      if (!rows[0]) {
        erros.push({
          campo: 'servico_id',
          mensagem: 'Serviço não disponível para a empresa.',
        });
      }
    }
    if (erros.length) {
      throw new UnprocessableEntityException({
        code: 'NFSE_RASCUNHO_INVALIDO',
        message: 'Corrija os campos indicados.',
        errors: erros,
      });
    }
  }

  private campos(dto: SalvarRascunhoDto) {
    const dados: Record<string, unknown> = {};
    if (dto.tomador) dados.tomador = dto.tomador;
    if (dto.servico_id !== undefined) dados.servicoId = dto.servico_id;
    if (dto.descricao !== undefined) dados.descricao = dto.descricao.trim();
    return {
      dados,
      competencia: dto.competencia,
      valorServico: dto.valor_servico,
      tomadorNome: dto.tomador?.nome.trim(),
    };
  }

  async criar(clienteId: string, dto: SalvarRascunhoDto, atorUserId: string) {
    await this.validar(clienteId, dto);
    const campos = this.campos(dto);
    const [criado] = await this.database.db
      .insert(nfseEmissoes)
      .values({
        clienteId,
        ambiente: ambienteDaImplantacao(),
        dados: campos.dados,
        competencia: campos.competencia,
        valorServico: campos.valorServico,
        tomadorNome: campos.tomadorNome,
        criadoPor: atorUserId,
      })
      .returning(COLUNAS);
    return criado;
  }

  async atualizar(clienteId: string, id: string, dto: AtualizarRascunhoDto) {
    await this.validar(clienteId, dto);
    const campos = this.campos(dto);
    const escopo = and(
      eq(nfseEmissoes.id, id),
      eq(nfseEmissoes.clienteId, clienteId),
      eq(nfseEmissoes.ambiente, ambienteDaImplantacao()),
    );
    const atualizado = await this.database.db
      .update(nfseEmissoes)
      .set({
        // `||` preserva os campos não enviados.
        dados: sql`${nfseEmissoes.dados} || ${JSON.stringify(campos.dados)}::jsonb`,
        ...(campos.competencia !== undefined && {
          competencia: campos.competencia,
        }),
        ...(campos.valorServico !== undefined && {
          valorServico: campos.valorServico,
        }),
        ...(campos.tomadorNome !== undefined && {
          tomadorNome: campos.tomadorNome,
        }),
        revisao: sql`${nfseEmissoes.revisao} + 1`,
        atualizadoEm: sql`now()`,
      })
      .where(
        and(
          escopo,
          eq(nfseEmissoes.estado, 'RASCUNHO'),
          eq(nfseEmissoes.revisao, dto.revisao),
        ),
      )
      .returning(COLUNAS);
    if (atualizado[0]) return atualizado[0];
    const existente = await this.database.db
      .select({ estado: nfseEmissoes.estado })
      .from(nfseEmissoes)
      .where(escopo)
      .limit(1);
    if (!existente[0]) throw new NotFoundException('NFS-e não encontrada.');
    throw new ConflictException({
      code:
        existente[0].estado === 'RASCUNHO'
          ? 'NFSE_REVISAO_DESATUALIZADA'
          : 'NFSE_NAO_EDITAVEL',
      message:
        existente[0].estado === 'RASCUNHO'
          ? 'O rascunho foi alterado em outro lugar. Recarregue para continuar.'
          : 'Esta NFS-e não pode mais ser editada.',
    });
  }

  async listar(
    clienteId: string,
    pagination: PaginationParams,
    filtros: { estado?: string; competencia?: string },
  ) {
    const condicoes = [
      eq(nfseEmissoes.clienteId, clienteId),
      eq(nfseEmissoes.ambiente, ambienteDaImplantacao()),
    ];
    if (filtros.estado) condicoes.push(eq(nfseEmissoes.estado, filtros.estado));
    if (filtros.competencia) {
      condicoes.push(
        sql`date_trunc('month', ${nfseEmissoes.competencia}) = date_trunc('month', ${filtros.competencia}::date)`,
      );
    }
    const where = and(...condicoes);
    const [dados, [total]] = await Promise.all([
      this.database.db
        .select(COLUNAS)
        .from(nfseEmissoes)
        .where(where)
        .orderBy(desc(nfseEmissoes.criadoEm), desc(nfseEmissoes.id))
        .limit(pagination.limit)
        .offset(pagination.offset),
      this.database.db
        .select({ total: count() })
        .from(nfseEmissoes)
        .where(where),
    ]);
    return buildPaginatedResponse(dados, total.total, pagination);
  }

  async obter(clienteId: string, id: string) {
    const rows = await this.database.db
      .select({ ...COLUNAS, dados: nfseEmissoes.dados })
      .from(nfseEmissoes)
      .where(
        and(
          eq(nfseEmissoes.id, id),
          eq(nfseEmissoes.clienteId, clienteId),
          eq(nfseEmissoes.ambiente, ambienteDaImplantacao()),
        ),
      )
      .limit(1);
    if (!rows[0]) throw new NotFoundException('NFS-e não encontrada.');
    return rows[0];
  }
}
