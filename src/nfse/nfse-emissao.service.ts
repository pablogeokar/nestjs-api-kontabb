import { createHash } from 'node:crypto';
import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, desc, eq, gte, isNull, lte, or, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import {
  nfseComandos,
  nfseDpsContadores,
  nfseEmissaoHistorico,
  nfseEmissoes,
  nfseEmissorConfiguracoes,
  nfseServicos,
} from '../database/schema';
import { montarDpsId, valorParaCentavos } from './nfse-documentos';
import { lerCadastroPrestador } from './nfse-cadastro';
import { perfilNfseNaCompetencia } from './nfse-perfil';
import { avaliarMatrizPiloto } from './dps/dps-matriz';
import { montarDadosDps, type SnapshotEmissao } from './dps/dps-preparacao';
import { ambienteDaImplantacao } from './nfse.constants';

type Tx = Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];
type Executor = Pick<Tx, 'select'>;
type Emissao = typeof nfseEmissoes.$inferSelect;
type Configuracao = typeof nfseEmissorConfiguracoes.$inferSelect;

export interface ResultadoConfirmacao {
  id: string;
  estado: string;
  dpsId: string;
  numeroDps: number;
  comandoId: string;
  repetida: boolean;
}

export interface ErroCampo {
  campo: string;
  mensagem: string;
}

interface Avaliacao {
  erros: ErroCampo[];
  pronta: {
    config: Configuracao;
    snapshotBase: Omit<SnapshotEmissao, 'numeroDps'> & Record<string, unknown>;
    cnpj: string;
    municipioIbge: string;
  } | null;
}

const hoje = sql`current_date`;

/** Confirmação do rascunho: congela snapshot, reserva a DPS e grava o comando. */
@Injectable()
export class NfseEmissaoService {
  constructor(private readonly database: DatabaseService) {}

  /** Reserva atômica do próximo número da série (sem reciclagem). */
  async reservarNumeroDps(
    tx: Tx,
    p: {
      clienteId: string;
      ambiente: string;
      serie: string;
      numeroInicial: number;
    },
  ): Promise<number> {
    const [linha] = await tx
      .insert(nfseDpsContadores)
      .values({
        clienteId: p.clienteId,
        ambiente: p.ambiente,
        serie: p.serie,
        ultimoNumero: p.numeroInicial,
      })
      .onConflictDoUpdate({
        target: [
          nfseDpsContadores.clienteId,
          nfseDpsContadores.ambiente,
          nfseDpsContadores.serie,
        ],
        set: {
          ultimoNumero: sql`${nfseDpsContadores.ultimoNumero} + 1`,
          atualizadoEm: sql`now()`,
        },
      })
      .returning({ numero: nfseDpsContadores.ultimoNumero });
    return linha.numero;
  }

  /**
   * Validação completa de um rascunho, sem efeitos: campos, cadastro,
   * configuração vigente, serviço homologado, perfil comprovado e matriz do
   * piloto. Usada pela pré-validação e repetida na confirmação.
   */
  private async avaliar(
    db: Executor,
    clienteId: string,
    doc: Emissao,
  ): Promise<Avaliacao> {
    const ambiente = doc.ambiente;
    const erros: ErroCampo[] = [];
    const push = (campo: string, mensagem: string) =>
      erros.push({ campo, mensagem });
    const dados = doc.dados as {
      tomador?: SnapshotEmissao['tomador'];
      servicoId?: string;
      descricao?: string;
    };
    if (!dados.tomador) push('tomador', 'Informe o tomador.');
    if (!doc.competencia) push('competencia', 'Informe a competência.');
    else if (doc.competencia > new Date().toISOString().slice(0, 10)) {
      push('competencia', 'A competência não pode ser futura.');
    }
    if (!doc.valorServico || valorParaCentavos(doc.valorServico) <= 0n) {
      push('valor_servico', 'Informe um valor maior que zero.');
    }
    if (!dados.descricao) {
      push('descricao', 'Informe a discriminação do serviço.');
    }

    const cliente = await lerCadastroPrestador(db, clienteId);
    if (!cliente?.municipioIbge) {
      push(
        'prestador.municipio',
        'Informe o código IBGE do município no cadastro da empresa.',
      );
    }
    const [config] = await db
      .select()
      .from(nfseEmissorConfiguracoes)
      .where(
        and(
          eq(nfseEmissorConfiguracoes.clienteId, clienteId),
          eq(nfseEmissorConfiguracoes.ambiente, ambiente),
          eq(nfseEmissorConfiguracoes.ativo, true),
          lte(nfseEmissorConfiguracoes.vigenciaInicio, hoje as never),
          or(
            isNull(nfseEmissorConfiguracoes.vigenciaFim),
            gte(nfseEmissorConfiguracoes.vigenciaFim, hoje as never),
          ),
        ),
      )
      .orderBy(desc(nfseEmissorConfiguracoes.vigenciaInicio))
      .limit(1);
    if (!config) push('configuracao', 'Configuração fiscal pendente.');

    const [servico] = dados.servicoId
      ? await db
          .select()
          .from(nfseServicos)
          .where(
            and(
              eq(nfseServicos.id, dados.servicoId),
              eq(nfseServicos.clienteId, clienteId),
              eq(nfseServicos.ambiente, ambiente),
              eq(nfseServicos.ativo, true),
              eq(nfseServicos.homologado, true),
              lte(nfseServicos.vigenciaInicio, hoje as never),
              or(
                isNull(nfseServicos.vigenciaFim),
                gte(nfseServicos.vigenciaFim, hoje as never),
              ),
            ),
          )
          .limit(1)
      : [];
    if (!servico) {
      push('servico_id', 'Selecione um serviço homologado e vigente.');
    }

    const perfil =
      config && cliente && doc.competencia
        ? perfilNfseNaCompetencia(
            cliente.historico,
            doc.competencia,
            cliente.regimeTributario,
            config.optanteMei,
          )
        : null;
    if (config && cliente && doc.competencia) {
      if (!perfil?.perfil) {
        push(
          'prestador.regime',
          'O regime tributário da empresa não está informado no cadastro.',
        );
      } else if (perfil.confianca === 'BAIXA') {
        push(
          'prestador.regime',
          'O regime tributário da empresa não está comprovado para esta competência. Registre o perfil fiscal com vigência no cadastro da empresa.',
        );
      }
    }

    const municipioIbge = cliente?.municipioIbge ?? null;
    const dpsPreview =
      config && cliente && municipioIbge
        ? montarDpsId({
            municipioIbge,
            cnpj: cliente.cnpj,
            serie: config.serie,
            numero: 1,
          })
        : null;
    if (config && cliente && municipioIbge && !dpsPreview) {
      push('prestador', 'CNPJ do prestador sem suporte na versão do leiaute.');
    }

    if (
      erros.length ||
      !config ||
      !cliente ||
      !municipioIbge ||
      !servico ||
      !perfil?.perfil ||
      !dados.tomador ||
      !dados.descricao ||
      !doc.competencia ||
      !doc.valorServico ||
      !dpsPreview
    ) {
      return { erros, pronta: null };
    }

    const snapshotBase = {
      prestador: {
        cnpj: cliente.cnpj,
        razaoSocial: cliente.razaoSocial,
        inscricaoMunicipal: cliente.inscricaoMunicipal,
        municipioEmissaoIbge: municipioIbge,
        perfilFiscal: perfil.perfil,
        regimeApuracaoSn: config.regimeApuracaoSn,
        // Proveniência do perfil (regime do cadastro na competência).
        perfilOrigem: {
          regimeCadastro: perfil.regimeCadastro,
          fonte: perfil.fonte,
          confianca: perfil.confianca,
          optanteMei: config.optanteMei,
        },
      },
      tomador: dados.tomador,
      servico: {
        id: servico.id,
        codigoTributacaoNacional: servico.codigoTributacaoNacional,
        codigoTributacaoMunicipal: servico.codigoTributacaoMunicipal,
        codigoNbs: servico.codigoNbs,
        aliquotaIss: servico.aliquotaIss,
        retencaoIss: servico.retencaoIss as 'NAO_RETIDO' | 'RETIDO_TOMADOR',
        ibscbsCst: servico.ibscbsCst,
        ibscbsClassTrib: servico.ibscbsClassTrib,
        ibscbsIndOp: servico.ibscbsIndOp,
        descricao: dados.descricao,
      },
      valores: { valorServico: doc.valorServico },
      competencia: doc.competencia,
      leiaute: {
        versao: config.versaoLeiaute,
        autorizador: config.autorizador,
      },
      // Local da prestação no piloto: município emissor (prestação no Brasil).
      localPrestacaoIbge: municipioIbge,
      serie: config.serie,
    };

    // Matriz do piloto antes de reservar número: combinação fora da
    // cobertura não consome DPS.
    for (const p of avaliarMatrizPiloto(
      montarDadosDps(
        { ...snapshotBase, numeroDps: 1 },
        {
          ambiente: ambiente as SnapshotEmissaoAmbiente,
          dpsId: dpsPreview,
          agora: new Date(),
        },
      ),
    )) {
      push(p.campo, p.mensagem);
    }
    return erros.length
      ? { erros, pronta: null }
      : {
          erros,
          pronta: { config, snapshotBase, cnpj: cliente.cnpj, municipioIbge },
        };
  }

  /** Pré-validação sem efeitos (POST /:id/validar). */
  async validar(clienteId: string, id: string) {
    const ambiente = ambienteDaImplantacao();
    const [doc] = await this.database.db
      .select()
      .from(nfseEmissoes)
      .where(
        and(
          eq(nfseEmissoes.id, id),
          eq(nfseEmissoes.clienteId, clienteId),
          eq(nfseEmissoes.ambiente, ambiente),
        ),
      )
      .limit(1);
    if (!doc) throw new NotFoundException('NFS-e não encontrada.');
    if (doc.estado !== 'RASCUNHO') {
      return { valido: false, revisao: doc.revisao, erros: [] as ErroCampo[] };
    }
    const { erros } = await this.avaliar(this.database.db, clienteId, doc);
    return { valido: erros.length === 0, revisao: doc.revisao, erros };
  }

  async confirmar(
    clienteId: string,
    id: string,
    revisao: number,
    chaveIdempotencia: string,
    atorUserId: string,
    confirmacaoReal = false,
  ): Promise<ResultadoConfirmacao> {
    const ambiente = ambienteDaImplantacao();
    const hashConteudo = createHash('sha256')
      .update(`${id}:${revisao}:${confirmacaoReal ? 1 : 0}`)
      .digest('hex');
    return this.database.db.transaction(async (tx) => {
      // Mesma chave: devolve a operação existente ou acusa conflito.
      const [anterior] = await tx
        .select()
        .from(nfseComandos)
        .where(
          and(
            eq(nfseComandos.clienteId, clienteId),
            eq(nfseComandos.ambiente, ambiente),
            eq(nfseComandos.tipo, 'EMISSAO'),
            eq(nfseComandos.chaveIdempotencia, chaveIdempotencia),
          ),
        )
        .limit(1);
      if (anterior) {
        if (anterior.hashConteudo !== hashConteudo) {
          throw new ConflictException({
            code: 'NFSE_IDEMPOTENCIA_CONFLITO',
            message: 'Esta chave de idempotência já foi usada em outro pedido.',
          });
        }
        const [doc] = await tx
          .select()
          .from(nfseEmissoes)
          .where(eq(nfseEmissoes.id, anterior.emissaoId))
          .limit(1);
        return {
          id: doc.id,
          estado: doc.estado,
          dpsId: doc.dpsId!,
          numeroDps: doc.numeroDps!,
          comandoId: anterior.id,
          repetida: true,
        };
      }

      // Barreira por documento: serializa confirmações concorrentes.
      const [doc] = await tx
        .select()
        .from(nfseEmissoes)
        .where(
          and(
            eq(nfseEmissoes.id, id),
            eq(nfseEmissoes.clienteId, clienteId),
            eq(nfseEmissoes.ambiente, ambiente),
          ),
        )
        .for('update')
        .limit(1);
      if (!doc) throw new NotFoundException('NFS-e não encontrada.');
      if (doc.estado !== 'RASCUNHO') {
        throw new ConflictException({
          code: 'NFSE_EMISSAO_EM_ANDAMENTO',
          message: 'Esta NFS-e já foi confirmada.',
        });
      }
      if (doc.revisao !== revisao) {
        throw new ConflictException({
          code: 'NFSE_REVISAO_DESATUALIZADA',
          message: 'O rascunho foi alterado. Revise antes de confirmar.',
        });
      }

      const { erros, pronta } = await this.avaliar(tx, clienteId, doc);
      if (!pronta) {
        throw new UnprocessableEntityException({
          code: 'NFSE_VALIDACAO',
          message: 'Há pendências antes de confirmar a emissão.',
          errors: erros,
        });
      }
      const { config, snapshotBase, cnpj, municipioIbge } = pronta;

      const numero = await this.reservarNumeroDps(tx, {
        clienteId,
        ambiente,
        serie: config.serie,
        numeroInicial: config.numeroInicial,
      });
      const dpsId = montarDpsId({
        municipioIbge,
        cnpj,
        serie: config.serie,
        numero,
      })!;
      const snapshot = { ...snapshotBase, numeroDps: numero };

      await tx
        .update(nfseEmissoes)
        .set({
          estado: 'EM_PROCESSAMENTO',
          snapshot,
          configuracaoId: config.id,
          versaoLeiaute: config.versaoLeiaute,
          serie: config.serie,
          numeroDps: numero,
          dpsId,
          revisao: sql`${nfseEmissoes.revisao} + 1`,
          atualizadoEm: sql`now()`,
        })
        .where(eq(nfseEmissoes.id, id));
      const [comando] = await tx
        .insert(nfseComandos)
        .values({
          emissaoId: id,
          clienteId,
          ambiente,
          tipo: 'EMISSAO',
          chaveIdempotencia,
          hashConteudo,
          versaoLeiaute: config.versaoLeiaute,
          confirmacaoReal,
          criadoPor: atorUserId,
        })
        .returning({ id: nfseComandos.id });
      await tx.insert(nfseEmissaoHistorico).values({
        emissaoId: id,
        estadoAnterior: 'RASCUNHO',
        estadoNovo: 'EM_PROCESSAMENTO',
        atorUserId,
        dados: { dpsId, comandoId: comando.id },
      });
      return {
        id,
        estado: 'EM_PROCESSAMENTO',
        dpsId,
        numeroDps: numero,
        comandoId: comando.id,
        repetida: false,
      };
    });
  }
}

type SnapshotEmissaoAmbiente = Parameters<typeof montarDadosDps>[1]['ambiente'];
