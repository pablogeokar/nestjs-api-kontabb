import { createHash } from 'node:crypto';
import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lte,
  or,
  sql,
} from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import {
  nfseComandos,
  nfseEmissaoHistorico,
  nfseEmissoes,
  nfseEmissorConfiguracoes,
  nfseEventos,
} from '../database/schema';
import { StorageService } from '../storage/storage.service';
import { ambienteDaImplantacao } from './nfse.constants';
import { gerarDanfse, REVISAO_DANFSE } from './danfse';
import {
  chaveObjetoNfse,
  gravarImutavel,
  lerVerificado,
} from './nfse-armazenamento';
import {
  MOTIVOS_CANCELAMENTO,
  type MotivoCancelamento,
} from './dps/evento-serializer';

const ESTADOS_COM_XML = [
  'AUTORIZADA',
  'CANCELAMENTO_EM_ANDAMENTO',
  'CANCELADA',
];

/** Detalhe, arquivos e pedidos sobre NFS-e já existentes, por empresa. */
@Injectable()
export class NfseDocumentoService {
  constructor(
    private readonly database: DatabaseService,
    private readonly storage: StorageService,
  ) {}

  private async carregar(clienteId: string, id: string) {
    const [doc] = await this.database.db
      .select()
      .from(nfseEmissoes)
      .where(
        and(
          eq(nfseEmissoes.id, id),
          eq(nfseEmissoes.clienteId, clienteId),
          eq(nfseEmissoes.ambiente, ambienteDaImplantacao()),
        ),
      )
      .limit(1);
    if (!doc) throw new NotFoundException('NFS-e não encontrada.');
    return doc;
  }

  private async configVigente(clienteId: string, ambiente: string) {
    const hoje = sql`current_date`;
    const [c] = await this.database.db
      .select({
        cancelamentoDireto: nfseEmissorConfiguracoes.cancelamentoDireto,
        orientacaoCancelamento: nfseEmissorConfiguracoes.orientacaoCancelamento,
      })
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
    return c ?? null;
  }

  async detalhe(clienteId: string, id: string) {
    const doc = await this.carregar(clienteId, id);
    const [historico, eventos, cfg, [emissao]] = await Promise.all([
      this.database.db
        .select({
          estadoAnterior: nfseEmissaoHistorico.estadoAnterior,
          estadoNovo: nfseEmissaoHistorico.estadoNovo,
          criadoEm: nfseEmissaoHistorico.criadoEm,
          dados: nfseEmissaoHistorico.dados,
        })
        .from(nfseEmissaoHistorico)
        .where(eq(nfseEmissaoHistorico.emissaoId, doc.id))
        .orderBy(asc(nfseEmissaoHistorico.criadoEm)),
      this.database.db
        .select({
          id: nfseEventos.id,
          tipo: nfseEventos.tipo,
          estado: nfseEventos.estado,
          motivoCodigo: nfseEventos.motivoCodigo,
          motivo: nfseEventos.motivo,
          codigoOficial: nfseEventos.codigoOficial,
          temXml: sql<boolean>`${nfseEventos.xmlKey} IS NOT NULL`,
          criadoEm: nfseEventos.criadoEm,
        })
        .from(nfseEventos)
        .where(eq(nfseEventos.emissaoId, doc.id))
        .orderBy(asc(nfseEventos.criadoEm)),
      this.configVigente(clienteId, doc.ambiente),
      this.database.db
        .select({
          estado: nfseComandos.estado,
          ultimoCodigo: nfseComandos.ultimoCodigo,
          tentativas: nfseComandos.tentativas,
        })
        .from(nfseComandos)
        .where(
          and(
            eq(nfseComandos.emissaoId, doc.id),
            eq(nfseComandos.tipo, 'EMISSAO'),
          ),
        )
        .limit(1),
    ]);
    const temXml = ESTADOS_COM_XML.includes(doc.estado) && !!doc.nfseXmlKey;
    const cancelamentoDireto = !!cfg?.cancelamentoDireto;
    return {
      id: doc.id,
      estado: doc.estado,
      revisao: doc.revisao,
      ambiente: doc.ambiente,
      competencia: doc.competencia,
      valorServico: doc.valorServico,
      tomadorNome: doc.tomadorNome,
      dados: doc.dados,
      serie: doc.serie,
      numeroDps: doc.numeroDps,
      chaveAcesso: doc.chaveAcesso,
      numeroNfse: doc.numeroNfse,
      statusOficial: doc.statusOficial,
      criadoEm: doc.criadoEm,
      atualizadoEm: doc.atualizadoEm,
      processamento: emissao
        ? {
            estado: emissao.estado,
            codigo: emissao.ultimoCodigo,
            tentativas: emissao.tentativas,
          }
        : null,
      historico: historico.map((h) => ({
        estadoAnterior: h.estadoAnterior,
        estadoNovo: h.estadoNovo,
        criadoEm: h.criadoEm,
        codigos:
          (h.dados as { codigos?: unknown; codigo?: unknown }).codigos ??
          (h.dados as { codigo?: unknown }).codigo ??
          null,
      })),
      eventos,
      cancelamento: {
        direto: cancelamentoDireto,
        orientacao: cancelamentoDireto
          ? null
          : (cfg?.orientacaoCancelamento ??
            'Fale com a contabilidade para cancelar esta nota.'),
      },
      acoes: {
        editar: doc.estado === 'RASCUNHO',
        emitir: doc.estado === 'RASCUNHO',
        cancelar: doc.estado === 'AUTORIZADA' && cancelamentoDireto,
        baixarXml: temXml,
        baixarDanfse: temXml,
        novoRascunho: doc.estado === 'REJEITADA',
      },
    };
  }

  async xmlNfse(clienteId: string, id: string) {
    const doc = await this.carregar(clienteId, id);
    if (!ESTADOS_COM_XML.includes(doc.estado) || !doc.nfseXmlKey) {
      throw new NotFoundException('XML ainda não disponível.');
    }
    return {
      nome: `NFSe-${doc.chaveAcesso}.xml`,
      dados: await lerVerificado(this.storage, doc.nfseXmlKey, doc.nfseXmlHash),
    };
  }

  async xmlEvento(clienteId: string, id: string, eventoId: string) {
    const doc = await this.carregar(clienteId, id);
    const [ev] = await this.database.db
      .select()
      .from(nfseEventos)
      .where(
        and(eq(nfseEventos.id, eventoId), eq(nfseEventos.emissaoId, doc.id)),
      )
      .limit(1);
    if (!ev?.xmlKey)
      throw new NotFoundException('XML do evento não disponível.');
    return {
      nome: `Evento-${ev.tipo}-${doc.chaveAcesso}.xml`,
      dados: await lerVerificado(this.storage, ev.xmlKey, ev.xmlHash),
    };
  }

  /** DANFSe gerado do XML autorizado; cache por revisão, XML e situação. */
  async danfse(clienteId: string, id: string) {
    const doc = await this.carregar(clienteId, id);
    if (
      !ESTADOS_COM_XML.includes(doc.estado) ||
      !doc.nfseXmlKey ||
      !doc.nfseXmlHash
    ) {
      throw new NotFoundException('DANFSe ainda não disponível.');
    }
    const cancelada = doc.estado === 'CANCELADA';
    const nome = `danfse-${REVISAO_DANFSE}-${cancelada ? 'c' : 'a'}-${doc.nfseXmlHash.slice(0, 16)}.pdf`;
    const chave = chaveObjetoNfse(doc.ambiente, doc.clienteId, doc.id, nome);
    if (doc.danfseKey === chave) {
      return {
        nome: `DANFSe-${doc.numeroNfse ?? doc.id}.pdf`,
        dados: await this.storage.download(chave),
      };
    }
    const xml = await lerVerificado(
      this.storage,
      doc.nfseXmlKey,
      doc.nfseXmlHash,
    );
    const pdf = await gerarDanfse(xml, {
      cancelada,
      simulacao: doc.ambiente === 'SIMULACAO',
    });
    try {
      await gravarImutavel(this.storage, chave, pdf, 'application/pdf');
      await this.database.db
        .update(nfseEmissoes)
        .set({ danfseKey: chave })
        .where(
          and(eq(nfseEmissoes.id, doc.id), eq(nfseEmissoes.estado, doc.estado)),
        );
    } catch {
      // A falta do PDF armazenado é pendência de apresentação, não fiscal.
    }
    return { nome: `DANFSe-${doc.numeroNfse ?? doc.id}.pdf`, dados: pdf };
  }

  /** Cria evento e comando de cancelamento (idempotente por chave). */
  async solicitarCancelamento(
    clienteId: string,
    id: string,
    p: {
      motivoCodigo: MotivoCancelamento;
      motivo: string;
      chaveIdempotencia: string;
      confirmacaoReal: boolean;
    },
    atorUserId: string,
  ) {
    const ambiente = ambienteDaImplantacao();
    const motivo = p.motivo.trim();
    if (
      !(p.motivoCodigo in MOTIVOS_CANCELAMENTO) ||
      motivo.length < 15 ||
      motivo.length > 255
    ) {
      throw new UnprocessableEntityException({
        code: 'NFSE_VALIDACAO',
        message: 'Informe o motivo e uma justificativa de 15 a 255 caracteres.',
        errors: [
          {
            campo: 'motivo',
            mensagem: 'Justificativa de 15 a 255 caracteres.',
          },
        ],
      });
    }
    const hashConteudo = createHash('sha256')
      .update(`${id}:${p.motivoCodigo}:${motivo}:${p.confirmacaoReal ? 1 : 0}`)
      .digest('hex');
    return this.database.db.transaction(async (tx) => {
      const [anterior] = await tx
        .select()
        .from(nfseComandos)
        .where(
          and(
            eq(nfseComandos.clienteId, clienteId),
            eq(nfseComandos.ambiente, ambiente),
            eq(nfseComandos.tipo, 'CANCELAMENTO'),
            eq(nfseComandos.chaveIdempotencia, p.chaveIdempotencia),
          ),
        )
        .limit(1);
      if (anterior) {
        if (
          anterior.hashConteudo !== hashConteudo ||
          anterior.emissaoId !== id
        ) {
          throw new ConflictException({
            code: 'NFSE_IDEMPOTENCIA_CONFLITO',
            message: 'Esta chave de idempotência já foi usada em outro pedido.',
          });
        }
        return {
          id,
          comandoId: anterior.id,
          eventoId: anterior.eventoId,
          repetida: true,
        };
      }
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
      if (doc.estado !== 'AUTORIZADA' || !doc.chaveAcesso) {
        throw new ConflictException({
          code: 'NFSE_CANCELAMENTO_INDISPONIVEL',
          message: 'Somente NFS-e autorizada pode ser cancelada.',
        });
      }
      const cfg = await this.configVigente(clienteId, ambiente);
      if (!cfg?.cancelamentoDireto) {
        throw new UnprocessableEntityException({
          code: 'NFSE_CANCELAMENTO_INDISPONIVEL',
          message:
            cfg?.orientacaoCancelamento ??
            'O cancelamento direto não está disponível. Fale com a contabilidade.',
        });
      }
      // Sem ações simultâneas: nenhum comando ativo para o documento.
      const [ativos] = await tx
        .select({ n: count() })
        .from(nfseComandos)
        .where(
          and(
            eq(nfseComandos.emissaoId, id),
            inArray(nfseComandos.estado, [
              'PENDENTE',
              'EM_EXECUCAO',
              'INCERTO',
              'SUSPENSO',
            ]),
          ),
        );
      if (Number(ativos.n) > 0) {
        throw new ConflictException({
          code: 'NFSE_OPERACAO_EM_ANDAMENTO',
          message: 'Há uma operação em andamento para esta NFS-e.',
        });
      }
      const [seq] = await tx
        .select({ n: count() })
        .from(nfseEventos)
        .where(
          and(
            eq(nfseEventos.emissaoId, id),
            eq(nfseEventos.tipo, 'CANCELAMENTO'),
          ),
        );
      const [evento] = await tx
        .insert(nfseEventos)
        .values({
          emissaoId: id,
          ambiente,
          chaveAcesso: doc.chaveAcesso,
          tipo: 'CANCELAMENTO',
          sequencia: Number(seq.n) + 1,
          motivoCodigo: p.motivoCodigo,
          motivo,
          criadoPor: atorUserId,
        })
        .returning({ id: nfseEventos.id });
      const [cmd] = await tx
        .insert(nfseComandos)
        .values({
          emissaoId: id,
          clienteId,
          ambiente,
          tipo: 'CANCELAMENTO',
          chaveIdempotencia: p.chaveIdempotencia,
          hashConteudo,
          versaoLeiaute: doc.versaoLeiaute ?? '1.02',
          confirmacaoReal: p.confirmacaoReal,
          eventoId: evento.id,
          criadoPor: atorUserId,
        })
        .returning({ id: nfseComandos.id });
      await tx
        .update(nfseEmissoes)
        .set({ estado: 'CANCELAMENTO_EM_ANDAMENTO', atualizadoEm: sql`now()` })
        .where(eq(nfseEmissoes.id, id));
      await tx.insert(nfseEmissaoHistorico).values({
        emissaoId: id,
        estadoAnterior: 'AUTORIZADA',
        estadoNovo: 'CANCELAMENTO_EM_ANDAMENTO',
        atorUserId,
        dados: { eventoId: evento.id, comandoId: cmd.id },
      });
      return { id, comandoId: cmd.id, eventoId: evento.id, repetida: false };
    });
  }

  /** Rejeição confirmada: novo rascunho derivado, preservando o anterior. */
  async novoRascunho(clienteId: string, id: string, atorUserId: string) {
    const doc = await this.carregar(clienteId, id);
    if (doc.estado !== 'REJEITADA') {
      throw new ConflictException({
        code: 'NFSE_NAO_REJEITADA',
        message: 'Somente NFS-e rejeitada gera novo rascunho.',
      });
    }
    const [novo] = await this.database.db
      .insert(nfseEmissoes)
      .values({
        clienteId,
        ambiente: doc.ambiente,
        competencia: doc.competencia,
        valorServico: doc.valorServico,
        tomadorNome: doc.tomadorNome,
        dados: doc.dados,
        derivadoDeId: doc.id,
        criadoPor: atorUserId,
      })
      .returning({ id: nfseEmissoes.id, revisao: nfseEmissoes.revisao });
    return novo;
  }
}
