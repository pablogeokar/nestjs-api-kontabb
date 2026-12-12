import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, desc, eq, ne, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import {
  clientes,
  eventosAuditoria,
  nfseEmissorConfiguracoes,
  nfseServicos,
} from '../database/schema';
import type {
  CreateNfseServicoDto,
  EditarNfseServicoDto,
  UpdateNfseServicoDto,
  UpsertNfseConfiguracaoDto,
} from './nfse-admin.dto';

/** Origem gravada quando o formulário não informa uma (o ator já vai para a auditoria). */
function origemPadrao(atorUserId: string) {
  return `Painel administrativo (usuário ${atorUserId})`;
}

@Injectable()
export class NfseConfigService {
  constructor(private readonly database: DatabaseService) {}

  private async assertCliente(clienteId: string) {
    const rows = await this.database.db
      .select({ id: clientes.id })
      .from(clientes)
      .where(eq(clientes.id, clienteId))
      .limit(1);
    if (!rows[0]) throw new NotFoundException('Cliente não encontrado.');
  }

  async listarConfiguracoes(clienteId: string) {
    await this.assertCliente(clienteId);
    return this.database.db
      .select()
      .from(nfseEmissorConfiguracoes)
      .where(eq(nfseEmissorConfiguracoes.clienteId, clienteId))
      .orderBy(
        asc(nfseEmissorConfiguracoes.ambiente),
        desc(nfseEmissorConfiguracoes.vigenciaInicio),
      );
  }

  /**
   * Grava a configuração vigente. Uma nova vigência encerra a anterior em
   * aberto no dia anterior; a mesma vigência é atualizada no lugar.
   */
  async salvarConfiguracao(
    clienteId: string,
    dto: UpsertNfseConfiguracaoDto,
    atorUserId: string,
  ) {
    await this.assertCliente(clienteId);
    const valores = {
      autorizador: 'SEFIN_NACIONAL',
      versaoLeiaute: dto.versao_leiaute,
      optanteMei: dto.optante_mei ?? false,
      regimeApuracaoSn: dto.regime_apuracao_sn ?? null,
      cancelamentoDireto: dto.cancelamento_direto ?? false,
      orientacaoCancelamento: dto.orientacao_cancelamento?.trim() || null,
      serie: dto.serie,
      numeroInicial: dto.numero_inicial ?? 1,
      fonte: dto.fonte?.trim() || origemPadrao(atorUserId),
      evidenciaHomologacao: dto.evidencia_homologacao?.trim() || null,
    };
    return this.database.db.transaction(async (tx) => {
      const existente = await tx
        .select({ id: nfseEmissorConfiguracoes.id })
        .from(nfseEmissorConfiguracoes)
        .where(
          and(
            eq(nfseEmissorConfiguracoes.clienteId, clienteId),
            eq(nfseEmissorConfiguracoes.ambiente, dto.ambiente),
            eq(nfseEmissorConfiguracoes.vigenciaInicio, dto.vigencia_inicio),
            eq(nfseEmissorConfiguracoes.ativo, true),
          ),
        )
        .limit(1);
      let id: string;
      if (existente[0]) {
        id = existente[0].id;
        await tx
          .update(nfseEmissorConfiguracoes)
          .set({
            ...valores,
            atualizadoPor: atorUserId,
            atualizadoEm: sql`now()`,
          })
          .where(eq(nfseEmissorConfiguracoes.id, id));
      } else {
        await tx
          .update(nfseEmissorConfiguracoes)
          .set({
            vigenciaFim: sql`(${dto.vigencia_inicio}::date - 1)`,
            atualizadoPor: atorUserId,
            atualizadoEm: sql`now()`,
          })
          .where(
            and(
              eq(nfseEmissorConfiguracoes.clienteId, clienteId),
              eq(nfseEmissorConfiguracoes.ambiente, dto.ambiente),
              eq(nfseEmissorConfiguracoes.ativo, true),
              sql`${nfseEmissorConfiguracoes.vigenciaFim} IS NULL`,
              sql`${nfseEmissorConfiguracoes.vigenciaInicio} < ${dto.vigencia_inicio}::date`,
            ),
          );
        const [criado] = await tx
          .insert(nfseEmissorConfiguracoes)
          .values({
            clienteId,
            ambiente: dto.ambiente,
            vigenciaInicio: dto.vigencia_inicio,
            ...valores,
            criadoPor: atorUserId,
            atualizadoPor: atorUserId,
          })
          .returning({ id: nfseEmissorConfiguracoes.id });
        id = criado.id;
      }
      await tx.insert(eventosAuditoria).values({
        atorUserId,
        acao: 'NFSE_CONFIGURACAO_SALVA',
        entidadeTipo: 'CLIENTE',
        entidadeId: clienteId,
        dados: {
          configuracaoId: id,
          ambiente: dto.ambiente,
          versaoLeiaute: dto.versao_leiaute,
          optanteMei: dto.optante_mei ?? false,
          regimeApuracaoSn: dto.regime_apuracao_sn ?? null,
          cancelamentoDireto: dto.cancelamento_direto ?? false,
          vigenciaInicio: dto.vigencia_inicio,
          serie: dto.serie,
        },
      });
      return { id };
    });
  }

  async listarServicos(clienteId: string) {
    await this.assertCliente(clienteId);
    return this.database.db
      .select()
      .from(nfseServicos)
      .where(eq(nfseServicos.clienteId, clienteId))
      .orderBy(
        asc(nfseServicos.ambiente),
        asc(nfseServicos.codigoTributacaoNacional),
      );
  }

  async criarServico(
    clienteId: string,
    dto: CreateNfseServicoDto,
    atorUserId: string,
  ) {
    await this.assertCliente(clienteId);
    return this.database.db.transaction(async (tx) => {
      const duplicado = await tx
        .select({ id: nfseServicos.id })
        .from(nfseServicos)
        .where(
          and(
            eq(nfseServicos.clienteId, clienteId),
            eq(nfseServicos.ambiente, dto.ambiente),
            eq(
              nfseServicos.codigoTributacaoNacional,
              dto.codigo_tributacao_nacional,
            ),
            eq(nfseServicos.vigenciaInicio, dto.vigencia_inicio),
            eq(nfseServicos.ativo, true),
          ),
        )
        .limit(1);
      if (duplicado[0]) {
        throw new ConflictException({
          code: 'NFSE_SERVICO_DUPLICADO',
          message: 'Serviço já cadastrado para esta vigência.',
        });
      }
      const [criado] = await tx
        .insert(nfseServicos)
        .values({
          clienteId,
          ambiente: dto.ambiente,
          codigoTributacaoNacional: dto.codigo_tributacao_nacional,
          codigoTributacaoMunicipal: dto.codigo_tributacao_municipal ?? null,
          codigoNbs: dto.codigo_nbs ?? null,
          descricao: dto.descricao.trim(),
          aliquotaIss: dto.aliquota_iss ?? null,
          retencaoIss: dto.retencao_iss ?? 'NAO_RETIDO',
          ibscbsCst: dto.ibscbs_cst ?? null,
          ibscbsClassTrib: dto.ibscbs_class_trib ?? null,
          ibscbsIndOp: dto.ibscbs_ind_op ?? null,
          vigenciaInicio: dto.vigencia_inicio,
          fonte: dto.fonte?.trim() || origemPadrao(atorUserId),
          criadoPor: atorUserId,
        })
        .returning({ id: nfseServicos.id });
      await tx.insert(eventosAuditoria).values({
        atorUserId,
        acao: 'NFSE_SERVICO_CRIADO',
        entidadeTipo: 'CLIENTE',
        entidadeId: clienteId,
        dados: {
          servicoId: criado.id,
          ambiente: dto.ambiente,
          codigoTributacaoNacional: dto.codigo_tributacao_nacional,
        },
      });
      return { id: criado.id };
    });
  }

  async atualizarServico(
    clienteId: string,
    servicoId: string,
    dto: UpdateNfseServicoDto,
    atorUserId: string,
  ) {
    const alteracoes: Partial<typeof nfseServicos.$inferInsert> = {};
    if (dto.homologado !== undefined) alteracoes.homologado = dto.homologado;
    if (dto.ativo !== undefined) alteracoes.ativo = dto.ativo;
    if (Object.keys(alteracoes).length === 0) return { id: servicoId };
    return this.database.db.transaction(async (tx) => {
      const rows = await tx
        .update(nfseServicos)
        .set({ ...alteracoes, atualizadoEm: sql`now()` })
        .where(
          and(
            eq(nfseServicos.id, servicoId),
            eq(nfseServicos.clienteId, clienteId),
          ),
        )
        .returning({ id: nfseServicos.id });
      if (!rows[0]) throw new NotFoundException('Serviço não encontrado.');
      await tx.insert(eventosAuditoria).values({
        atorUserId,
        acao: 'NFSE_SERVICO_ATUALIZADO',
        entidadeTipo: 'CLIENTE',
        entidadeId: clienteId,
        dados: { servicoId, ...alteracoes },
      });
      return { id: servicoId };
    });
  }

  /**
   * Edita os dados do serviço. Notas já confirmadas não mudam: a emissão
   * copia o serviço no momento da confirmação. Se algum dado fiscal mudar em
   * um serviço homologado, a homologação é removida e precisa ser refeita.
   */
  async editarServico(
    clienteId: string,
    servicoId: string,
    dto: EditarNfseServicoDto,
    atorUserId: string,
  ) {
    return this.database.db.transaction(async (tx) => {
      const [atual] = await tx
        .select()
        .from(nfseServicos)
        .where(
          and(
            eq(nfseServicos.id, servicoId),
            eq(nfseServicos.clienteId, clienteId),
          ),
        )
        .for('update')
        .limit(1);
      if (!atual) throw new NotFoundException('Serviço não encontrado.');
      const [duplicado] = await tx
        .select({ id: nfseServicos.id })
        .from(nfseServicos)
        .where(
          and(
            eq(nfseServicos.clienteId, clienteId),
            eq(nfseServicos.ambiente, atual.ambiente),
            eq(
              nfseServicos.codigoTributacaoNacional,
              dto.codigo_tributacao_nacional,
            ),
            eq(nfseServicos.vigenciaInicio, dto.vigencia_inicio),
            eq(nfseServicos.ativo, true),
            ne(nfseServicos.id, servicoId),
          ),
        )
        .limit(1);
      if (duplicado) {
        throw new ConflictException({
          code: 'NFSE_SERVICO_DUPLICADO',
          message: 'Já existe outro serviço com este código e vigência.',
        });
      }
      const novo = {
        codigoTributacaoNacional: dto.codigo_tributacao_nacional,
        codigoTributacaoMunicipal: dto.codigo_tributacao_municipal ?? null,
        codigoNbs: dto.codigo_nbs ?? null,
        descricao: dto.descricao.trim(),
        aliquotaIss: dto.aliquota_iss ?? null,
        retencaoIss: dto.retencao_iss ?? 'NAO_RETIDO',
        ibscbsCst: dto.ibscbs_cst ?? null,
        ibscbsClassTrib: dto.ibscbs_class_trib ?? null,
        ibscbsIndOp: dto.ibscbs_ind_op ?? null,
        vigenciaInicio: dto.vigencia_inicio,
      };
      const texto = (v: string | null | undefined) => v ?? null;
      const igual = (k: keyof typeof novo) => {
        const antes = texto(atual[k]);
        const depois = texto(novo[k]);
        // numeric volta do banco como "2.00"; compara pelo número.
        if (k === 'aliquotaIss' && antes !== null && depois !== null) {
          return Number(antes) === Number(depois);
        }
        return antes === depois;
      };
      const mudou = (Object.keys(novo) as (keyof typeof novo)[]).filter(
        (k) => !igual(k),
      );
      if (mudou.length === 0) {
        return { id: servicoId, alterado: false, homologacaoRemovida: false };
      }
      const homologacaoRemovida = atual.homologado;
      await tx
        .update(nfseServicos)
        .set({
          ...novo,
          ...(homologacaoRemovida && { homologado: false }),
          ...(dto.fonte?.trim() && { fonte: dto.fonte.trim() }),
          atualizadoEm: sql`now()`,
        })
        .where(eq(nfseServicos.id, servicoId));
      await tx.insert(eventosAuditoria).values({
        atorUserId,
        acao: 'NFSE_SERVICO_EDITADO',
        entidadeTipo: 'CLIENTE',
        entidadeId: clienteId,
        dados: {
          servicoId,
          campos: mudou,
          antes: Object.fromEntries(mudou.map((k) => [k, atual[k]])),
          depois: Object.fromEntries(mudou.map((k) => [k, novo[k]])),
          homologacaoRemovida,
        },
      });
      return { id: servicoId, alterado: true, homologacaoRemovida };
    });
  }
}
