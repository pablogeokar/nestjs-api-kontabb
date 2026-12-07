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
import { ambienteDaImplantacao } from './nfse.constants';

type Tx = Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];

export interface ResultadoConfirmacao {
  id: string;
  estado: string;
  dpsId: string;
  numeroDps: number;
  comandoId: string;
  repetida: boolean;
}

interface Erro {
  campo: string;
  mensagem: string;
}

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

  async confirmar(
    clienteId: string,
    id: string,
    revisao: number,
    chaveIdempotencia: string,
    atorUserId: string,
  ): Promise<ResultadoConfirmacao> {
    const ambiente = ambienteDaImplantacao();
    const hashConteudo = createHash('sha256')
      .update(`${id}:${revisao}`)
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

      const erros: Erro[] = [];
      const dados = doc.dados as {
        tomador?: Record<string, unknown>;
        servicoId?: string;
        descricao?: string;
      };
      if (!dados.tomador)
        erros.push({ campo: 'tomador', mensagem: 'Informe o tomador.' });
      if (!doc.competencia)
        erros.push({
          campo: 'competencia',
          mensagem: 'Informe a competência.',
        });
      else if (doc.competencia > new Date().toISOString().slice(0, 10)) {
        erros.push({
          campo: 'competencia',
          mensagem: 'A competência não pode ser futura.',
        });
      }
      if (!doc.valorServico || valorParaCentavos(doc.valorServico) <= 0n) {
        erros.push({
          campo: 'valor_servico',
          mensagem: 'Informe um valor maior que zero.',
        });
      }
      if (!dados.descricao)
        erros.push({
          campo: 'descricao',
          mensagem: 'Informe a discriminação do serviço.',
        });

      const cliente = await lerCadastroPrestador(tx, clienteId);
      if (!cliente?.municipioIbge) {
        erros.push({
          campo: 'prestador.municipio',
          mensagem:
            'Informe o código IBGE do município no cadastro da empresa.',
        });
      }

      const hoje = sql`current_date`;
      const [config] = await tx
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
      if (!config) {
        erros.push({
          campo: 'configuracao',
          mensagem: 'Configuração fiscal pendente.',
        });
      }

      const [servico] = dados.servicoId
        ? await tx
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
        erros.push({
          campo: 'servico_id',
          mensagem: 'Selecione um serviço homologado e vigente.',
        });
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
      if (config && cliente && doc.competencia && !perfil?.perfil) {
        erros.push({
          campo: 'prestador.regime',
          mensagem:
            'O regime tributário da empresa não está informado no cadastro.',
        });
      }
      const dpsPreview =
        config && cliente?.municipioIbge
          ? montarDpsId({
              municipioIbge: cliente.municipioIbge,
              cnpj: cliente.cnpj,
              serie: config.serie,
              numero: 1,
            })
          : null;
      if (config && cliente?.municipioIbge && !dpsPreview) {
        erros.push({
          campo: 'prestador',
          mensagem: 'CNPJ do prestador sem suporte na versão do leiaute.',
        });
      }
      if (
        erros.length ||
        !config ||
        !cliente?.municipioIbge ||
        !servico ||
        !perfil?.perfil
      ) {
        throw new UnprocessableEntityException({
          code: 'NFSE_VALIDACAO',
          message: 'Há pendências antes de confirmar a emissão.',
          errors: erros,
        });
      }

      const numero = await this.reservarNumeroDps(tx, {
        clienteId,
        ambiente,
        serie: config.serie,
        numeroInicial: config.numeroInicial,
      });
      const municipioIbge = cliente.municipioIbge;
      const dpsId = montarDpsId({
        municipioIbge,
        cnpj: cliente.cnpj,
        serie: config.serie,
        numero,
      })!;

      const snapshot = {
        prestador: {
          cnpj: cliente.cnpj,
          razaoSocial: cliente.razaoSocial,
          inscricaoMunicipal: cliente.inscricaoMunicipal,
          municipioEmissaoIbge: municipioIbge,
          perfilFiscal: perfil.perfil,
          // Proveniência do perfil (regime do cadastro na competência).
          perfilOrigem: {
            regimeCadastro: perfil.regimeCadastro,
            fonte: perfil.fonte,
            confianca: perfil.confianca,
            optanteMei: config.optanteMei,
          },
          regimeApuracaoSn: config.regimeApuracaoSn,
        },
        tomador: dados.tomador,
        servico: {
          id: servico.id,
          codigoTributacaoNacional: servico.codigoTributacaoNacional,
          codigoTributacaoMunicipal: servico.codigoTributacaoMunicipal,
          codigoNbs: servico.codigoNbs,
          aliquotaIss: servico.aliquotaIss,
          retencaoIss: servico.retencaoIss,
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
        numeroDps: numero,
      };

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
