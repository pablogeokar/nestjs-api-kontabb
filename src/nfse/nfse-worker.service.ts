import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, count, eq, inArray, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import {
  clientes,
  nfseComandoTentativas,
  nfseComandos,
  nfseEmissaoHistorico,
  nfseEmissoes,
  nfseEventos,
} from '../database/schema';
import { resultRows } from '../common/db-result';
import { AppLogger } from '../common/logger.service';
import { StorageService } from '../storage/storage.service';
import { ImportacaoXmlFiscalService } from '../fiscal/services/importacao-xml-fiscal.service';
import { temEmissaoNfse } from '../clientes/clientes.modulos';
import { ambienteDaImplantacao, type NfseAmbiente } from './nfse.constants';
import {
  NFSE_AUTORIZADOR,
  type NfseAutorizador,
  type ContextoChamada,
} from './autorizador/nfse-autorizador';
import { DestinoBloqueadoError } from './autorizador/nfse-destinos';
import { resumirNfse } from './autorizador/nfse-payload';
import {
  NfseCredencialService,
  type CredenciaisEmissao,
} from './nfse-credencial.service';
import {
  CredencialInvalidaError,
  assinarXml,
  verificarAssinatura,
} from './dps/dps-assinatura';
import {
  montarDadosDps,
  prepararDps,
  VERSAO_APLICATIVO,
  type SnapshotEmissao,
} from './dps/dps-preparacao';
import { dataHoraBrasilia } from './dps/dps-serializer-v102';
import {
  idPedidoEvento,
  serializarPedidoCancelamento,
  TIPO_EVENTO_CANCELAMENTO,
  type MotivoCancelamento,
} from './dps/evento-serializer';
import { validarEventoXsd } from './dps/dps-xsd.validator';
import {
  chaveObjetoNfse,
  gravarImutavel,
  lerVerificado,
  sha256,
} from './nfse-armazenamento';

type Comando = typeof nfseComandos.$inferSelect;
type Emissao = typeof nfseEmissoes.$inferSelect;

export interface ResumoProcessamento {
  processados: number;
  concluidos: number;
  pendentes: number;
  falhas: number;
}

const LEASE_MINUTOS = 5;
const LOTE = 20;
/** Após este prazo em incerteza, o comando exige conciliação operacional. */
const PRAZO_CONCILIACAO_MS = 24 * 60 * 60 * 1000;

/** Backoff limitado: 30 s, 60 s, 120 s ... até 1 h (6 h após o prazo). */
export function proximaTentativaMs(
  tentativas: number,
  idadeMs: number,
  repetirAposMs?: number,
): number {
  const teto = idadeMs > PRAZO_CONCILIACAO_MS ? 6 * 3_600_000 : 3_600_000;
  const base = Math.min(30_000 * 2 ** Math.max(0, tentativas - 1), teto);
  return Math.max(base, Math.min(repetirAposMs ?? 0, teto));
}

/**
 * Worker persistente dos comandos de NFS-e. Fila no PostgreSQL com
 * `FOR UPDATE SKIP LOCKED` e lease; chamadas externas sempre fora de
 * transação. Só consome comandos do ambiente desta implantação.
 */
@Injectable()
export class NfseWorkerService {
  constructor(
    private readonly database: DatabaseService,
    private readonly storage: StorageService,
    private readonly credenciais: NfseCredencialService,
    private readonly importacao: ImportacaoXmlFiscalService,
    private readonly logger: AppLogger,
    @Inject(NFSE_AUTORIZADOR) private readonly autorizador: NfseAutorizador,
  ) {}

  async processar(
    opcoes: { comandoIds?: string[]; limite?: number; requestId?: string } = {},
  ): Promise<ResumoProcessamento> {
    const ambiente = ambienteDaImplantacao();
    if (this.autorizador.ambiente !== ambiente) {
      this.logger.error('nfse_autorizador_divergente', new Error('ambiente'), {
        operation: 'nfse_worker',
      });
      return { processados: 0, concluidos: 0, pendentes: 0, falhas: 0 };
    }
    const lease = randomUUID();
    const filtro = opcoes.comandoIds?.length
      ? sql`AND id IN (${sql.join(
          opcoes.comandoIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})`
      : sql``;
    const claim = await this.database.db.execute(sql`
      WITH candidatos AS (
        SELECT id FROM nfse_comandos
        WHERE ambiente = ${ambiente}
          AND (
            (estado IN ('PENDENTE', 'INCERTO', 'SUSPENSO') AND proxima_tentativa_em <= now())
            OR (estado = 'EM_EXECUCAO' AND lease_ate < now())
          )
          ${filtro}
        ORDER BY proxima_tentativa_em
        FOR UPDATE SKIP LOCKED
        LIMIT ${Math.min(LOTE, Math.max(1, opcoes.limite ?? LOTE))}
      )
      UPDATE nfse_comandos AS k
      SET estado = 'EM_EXECUCAO',
          lease_id = ${lease}::uuid,
          lease_ate = now() + (${LEASE_MINUTOS} * interval '1 minute'),
          tentativas = k.tentativas + 1,
          atualizado_em = now()
      FROM candidatos
      WHERE k.id = candidatos.id
      RETURNING k.id::text
    `);
    const ids = resultRows<{ id: string }>(claim).map((r) => r.id);
    const resumo: ResumoProcessamento = {
      processados: ids.length,
      concluidos: 0,
      pendentes: 0,
      falhas: 0,
    };
    for (const id of ids) {
      const [cmd] = await this.database.db
        .select()
        .from(nfseComandos)
        .where(and(eq(nfseComandos.id, id), eq(nfseComandos.leaseId, lease)))
        .limit(1);
      if (!cmd) continue;
      try {
        const r =
          cmd.tipo === 'EMISSAO'
            ? await this.processarEmissao(cmd, lease)
            : await this.processarCancelamento(cmd, lease);
        resumo[r] += 1;
      } catch (error: unknown) {
        // Falha inesperada: mantém o lease até expirar; a retomada consulta
        // antes de qualquer reenvio.
        resumo.falhas += 1;
        this.logger.error('nfse_comando_erro', error, {
          requestId: opcoes.requestId,
          operation: 'nfse_worker',
          entityType: 'NFSE_COMANDO',
          entityId: cmd.id,
        });
      }
    }
    await this.reprojetarPendentes(opcoes.requestId);
    return resumo;
  }

  // ─── Utilidades de estado ───────────────────────────────────────────────

  private async acessoAtivo(clienteId: string): Promise<boolean> {
    const [c] = await this.database.db
      .select({
        suspenso: clientes.suspenso,
        modulos: clientes.modulosHabilitados,
      })
      .from(clientes)
      .where(eq(clientes.id, clienteId))
      .limit(1);
    return !!c && !c.suspenso && temEmissaoNfse(c.modulos);
  }

  private async atualizarComando(
    cmd: Comando,
    lease: string,
    valores: Partial<typeof nfseComandos.$inferInsert>,
  ) {
    await this.database.db
      .update(nfseComandos)
      .set({ ...valores, atualizadoEm: sql`now()` })
      .where(and(eq(nfseComandos.id, cmd.id), eq(nfseComandos.leaseId, lease)));
  }

  private async reagendar(
    cmd: Comando,
    lease: string,
    estado: 'PENDENTE' | 'INCERTO' | 'SUSPENSO',
    codigo: string,
    repetirAposMs?: number,
  ) {
    const idade = Date.now() - cmd.criadoEm.getTime();
    const espera = proximaTentativaMs(cmd.tentativas, idade, repetirAposMs);
    if (estado === 'INCERTO' && idade > PRAZO_CONCILIACAO_MS) {
      this.logger.warn('nfse_conciliacao_necessaria', {
        operation: 'nfse_worker',
        entityType: 'NFSE_COMANDO',
        entityId: cmd.id,
        codigo,
      });
    }
    await this.atualizarComando(cmd, lease, {
      estado,
      ultimoCodigo: codigo,
      leaseId: null,
      leaseAte: null,
      proximaTentativaEm: new Date(Date.now() + espera),
    });
  }

  private async transicionar(
    emissaoId: string,
    de: string[],
    para: string,
    extra: Partial<typeof nfseEmissoes.$inferInsert>,
    dados: Record<string, unknown>,
    atorUserId: string | null,
  ): Promise<boolean> {
    return this.database.db.transaction(async (tx) => {
      const [atual] = await tx
        .select({ estado: nfseEmissoes.estado })
        .from(nfseEmissoes)
        .where(eq(nfseEmissoes.id, emissaoId))
        .for('update')
        .limit(1);
      if (!atual || !de.includes(atual.estado)) return false;
      await tx
        .update(nfseEmissoes)
        .set({ ...extra, estado: para, atualizadoEm: sql`now()` })
        .where(eq(nfseEmissoes.id, emissaoId));
      if (atual.estado !== para) {
        await tx.insert(nfseEmissaoHistorico).values({
          emissaoId,
          estadoAnterior: atual.estado,
          estadoNovo: para,
          atorUserId,
          dados,
        });
      }
      return true;
    });
  }

  private async registrarTentativa(
    cmd: Comando,
    resultado: string,
    detalhe: Record<string, unknown>,
  ): Promise<string> {
    const [t] = await this.database.db
      .insert(nfseComandoTentativas)
      .values({
        comandoId: cmd.id,
        numero:
          sql`(SELECT coalesce(max(numero), 0) + 1 FROM nfse_comando_tentativas WHERE comando_id = ${cmd.id}::uuid)` as never,
        resultado,
        detalhe,
      })
      .returning({ id: nfseComandoTentativas.id });
    return t.id;
  }

  private async concluirTentativa(
    id: string,
    resultado: string,
    extra: {
      httpStatus?: number;
      codigoOficial?: string;
      detalhe?: Record<string, unknown>;
    } = {},
  ) {
    await this.database.db
      .update(nfseComandoTentativas)
      .set({
        resultado,
        httpStatus: extra.httpStatus ?? null,
        codigoOficial: extra.codigoOficial ?? null,
        ...(extra.detalhe ? { detalhe: extra.detalhe } : {}),
        concluidoEm: sql`now()`,
      })
      .where(eq(nfseComandoTentativas.id, id));
  }

  /** Houve envio que pode ter chegado ao autorizador? */
  private async envioPossivel(cmd: Comando): Promise<boolean> {
    const [r] = await this.database.db
      .select({ n: count() })
      .from(nfseComandoTentativas)
      .where(
        and(
          eq(nfseComandoTentativas.comandoId, cmd.id),
          inArray(nfseComandoTentativas.resultado, [
            'INICIADA',
            'INCERTO',
            'AUTORIZADA',
          ]),
        ),
      );
    return Number(r?.n ?? 0) > 0;
  }

  private contexto(
    cmd: Comando,
    doc: Emissao,
    transporte: ContextoChamada['credencial'],
  ): ContextoChamada {
    return {
      ambienteComando: cmd.ambiente as NfseAmbiente,
      ambienteDocumento: doc.ambiente as NfseAmbiente,
      versaoLeiaute: doc.versaoLeiaute ?? cmd.versaoLeiaute,
      confirmacaoOperacaoReal: cmd.confirmacaoReal,
      credencial: transporte,
    };
  }

  private async carregarEmissao(cmd: Comando): Promise<Emissao | null> {
    const [doc] = await this.database.db
      .select()
      .from(nfseEmissoes)
      .where(
        and(
          eq(nfseEmissoes.id, cmd.emissaoId),
          eq(nfseEmissoes.clienteId, cmd.clienteId),
          eq(nfseEmissoes.ambiente, cmd.ambiente),
        ),
      )
      .limit(1);
    return doc ?? null;
  }

  private async falhaLocal(
    cmd: Comando,
    lease: string,
    doc: Emissao,
    codigo: string,
    detalhes: unknown[],
  ): Promise<'falhas'> {
    // Nada foi transmitido: a DPS reservada fica como lacuna registrada e o
    // usuário corrige em um novo rascunho derivado.
    await this.transicionar(
      doc.id,
      ['EM_PROCESSAMENTO'],
      'REJEITADA',
      { statusOficial: null },
      { origem: 'VALIDACAO_LOCAL', codigo, detalhes: detalhes.slice(0, 20) },
      null,
    );
    await this.atualizarComando(cmd, lease, {
      estado: 'FALHOU',
      ultimoCodigo: codigo,
      leaseId: null,
      leaseAte: null,
      resposta: { origem: 'VALIDACAO_LOCAL', codigo },
    });
    return 'falhas';
  }

  // ─── Emissão ────────────────────────────────────────────────────────────

  private async processarEmissao(
    cmd: Comando,
    lease: string,
  ): Promise<keyof Omit<ResumoProcessamento, 'processados'>> {
    const doc = await this.carregarEmissao(cmd);
    if (!doc) {
      await this.atualizarComando(cmd, lease, {
        estado: 'FALHOU',
        ultimoCodigo: 'NFSE_DOCUMENTO_AUSENTE',
      });
      return 'falhas';
    }
    if (doc.estado === 'AUTORIZADA') {
      await this.atualizarComando(cmd, lease, {
        estado: 'CONCLUIDO',
        leaseId: null,
        leaseAte: null,
      });
      return 'concluidos';
    }
    const jaEnviado = await this.envioPossivel(cmd);
    // Revogação: suspende comandos ainda sem tentativa; com envio incerto,
    // segue a recuperação para preservar o resultado oficial.
    if (!jaEnviado && !(await this.acessoAtivo(cmd.clienteId))) {
      await this.reagendar(
        cmd,
        lease,
        'SUSPENSO',
        'NFSE_ACESSO_REVOGADO',
        3_600_000,
      );
      return 'pendentes';
    }
    const snapshot = doc.snapshot as unknown as SnapshotEmissao;
    let creds: CredenciaisEmissao;
    try {
      creds = await this.credenciais.carregar(
        cmd.clienteId,
        snapshot.prestador.cnpj,
        cmd.ambiente as NfseAmbiente,
      );
    } catch (e: unknown) {
      if (e instanceof CredencialInvalidaError) {
        if (jaEnviado) {
          await this.reagendar(cmd, lease, 'INCERTO', e.codigo);
          return 'pendentes';
        }
        await this.reagendar(cmd, lease, 'PENDENTE', e.codigo);
        return 'pendentes';
      }
      throw e;
    }

    // DPS assinada: gerada uma única vez e preservada byte a byte.
    let dpsXml: Buffer;
    if (!doc.dpsXmlKey) {
      const preparo = await prepararDps(
        montarDadosDps(snapshot, {
          ambiente: doc.ambiente as NfseAmbiente,
          dpsId: doc.dpsId!,
          agora: new Date(),
        }),
        creds.a1,
      );
      if (!preparo.ok) {
        return this.falhaLocal(
          cmd,
          lease,
          doc,
          preparo.pendencias[0]?.codigo ?? 'NFSE_VALIDACAO',
          preparo.pendencias,
        );
      }
      const chave = chaveObjetoNfse(
        doc.ambiente,
        doc.clienteId,
        doc.id,
        `dps-${preparo.sha256.slice(0, 16)}.xml`,
      );
      await gravarImutavel(this.storage, chave, preparo.xml, 'application/xml');
      const gravado = await this.database.db
        .update(nfseEmissoes)
        .set({
          dpsXmlKey: chave,
          dpsXmlHash: preparo.sha256,
          atualizadoEm: sql`now()`,
        })
        .where(
          and(
            eq(nfseEmissoes.id, doc.id),
            sql`${nfseEmissoes.dpsXmlKey} IS NULL`,
          ),
        )
        .returning({ id: nfseEmissoes.id });
      if (!gravado[0]) {
        // Outro processo gravou primeiro: usa o artefato registrado.
        const [atual] = await this.database.db
          .select({ k: nfseEmissoes.dpsXmlKey, h: nfseEmissoes.dpsXmlHash })
          .from(nfseEmissoes)
          .where(eq(nfseEmissoes.id, doc.id));
        dpsXml = await lerVerificado(this.storage, atual.k!, atual.h);
      } else {
        dpsXml = preparo.xml;
      }
    } else {
      dpsXml = await lerVerificado(this.storage, doc.dpsXmlKey, doc.dpsXmlHash);
    }

    const ctx = this.contexto(cmd, doc, creds.transporte);
    try {
      if (jaEnviado) {
        const t = await this.registrarTentativa(cmd, 'CONSULTA', {
          operacao: 'CONSULTAR_DPS',
        });
        const consulta = await this.autorizador.consultarDps(ctx, doc.dpsId!);
        if (consulta.tipo === 'ENCONTRADA') {
          await this.concluirTentativa(t, 'ENCONTRADA');
          return this.recuperarNfse(cmd, lease, doc, ctx, consulta.chaveAcesso);
        }
        if (consulta.tipo === 'INCERTO') {
          await this.concluirTentativa(t, 'CONSULTA_INCERTA', {
            codigoOficial: consulta.motivo,
          });
          await this.transicionar(
            doc.id,
            ['EM_PROCESSAMENTO', 'EM_CONSULTA'],
            'EM_CONSULTA',
            {},
            { motivo: consulta.motivo },
            null,
          );
          await this.reagendar(
            cmd,
            lease,
            'INCERTO',
            consulta.motivo,
            consulta.repetirAposMs,
          );
          return 'pendentes';
        }
        // NAO_ENCONTRADA: política do piloto permite reenviar os mesmos
        // bytes e a mesma identidade; duplicidade oficial volta à consulta.
        await this.concluirTentativa(t, 'NAO_ENCONTRADA');
      }
      const tentativa = await this.registrarTentativa(cmd, 'INICIADA', {
        operacao: 'ENVIAR_DPS',
        hash: doc.dpsXmlHash,
      });
      const r = await this.autorizador.enviarDps(ctx, dpsXml, doc.dpsId!);
      if (r.tipo === 'AUTORIZADA') {
        await this.concluirTentativa(tentativa, 'AUTORIZADA', {
          httpStatus: r.httpStatus,
        });
        return this.finalizarAutorizada(
          cmd,
          lease,
          doc,
          r.chaveAcesso,
          r.nfseXml,
        );
      }
      if (r.tipo === 'REJEITADA') {
        await this.concluirTentativa(tentativa, 'REJEITADA', {
          httpStatus: r.httpStatus,
          codigoOficial: r.codigos.map((c) => c.codigo).join(','),
        });
        await this.transicionar(
          doc.id,
          ['EM_PROCESSAMENTO', 'EM_CONSULTA'],
          'REJEITADA',
          {
            statusOficial: r.codigos
              .map((c) => c.codigo)
              .join(',')
              .slice(0, 200),
          },
          { origem: 'AUTORIZADOR', codigos: r.codigos },
          null,
        );
        await this.atualizarComando(cmd, lease, {
          estado: 'FALHOU',
          ultimoCodigo: 'NFSE_REJEITADA',
          leaseId: null,
          leaseAte: null,
          resposta: { origem: 'AUTORIZADOR', codigos: r.codigos },
        });
        return 'falhas';
      }
      await this.concluirTentativa(tentativa, 'INCERTO', {
        httpStatus: r.httpStatus,
        codigoOficial: r.motivo,
      });
      await this.transicionar(
        doc.id,
        ['EM_PROCESSAMENTO', 'EM_CONSULTA'],
        'EM_CONSULTA',
        {},
        { motivo: r.motivo },
        null,
      );
      await this.reagendar(cmd, lease, 'INCERTO', r.motivo, r.repetirAposMs);
      return 'pendentes';
    } catch (e: unknown) {
      if (e instanceof DestinoBloqueadoError) {
        // A barreira recusou antes do transporte: nada foi enviado.
        await this.database.db
          .update(nfseComandoTentativas)
          .set({
            resultado: 'BLOQUEADA',
            codigoOficial: e.codigo,
            concluidoEm: sql`now()`,
          })
          .where(
            and(
              eq(nfseComandoTentativas.comandoId, cmd.id),
              eq(nfseComandoTentativas.resultado, 'INICIADA'),
            ),
          );
        this.logger.warn('nfse_destino_bloqueado', {
          operation: 'nfse_worker',
          entityType: 'NFSE_COMANDO',
          entityId: cmd.id,
          codigo: e.codigo,
        });
        await this.reagendar(
          cmd,
          lease,
          jaEnviado ? 'INCERTO' : 'PENDENTE',
          e.codigo,
          15 * 60_000,
        );
        return 'pendentes';
      }
      throw e;
    }
  }

  private async recuperarNfse(
    cmd: Comando,
    lease: string,
    doc: Emissao,
    ctx: ContextoChamada,
    chave: string,
  ) {
    const t = await this.registrarTentativa(cmd, 'CONSULTA', {
      operacao: 'OBTER_NFSE',
    });
    const r = await this.autorizador.obterNfse(ctx, chave);
    if (r.tipo === 'OBTIDA') {
      await this.concluirTentativa(t, 'OBTIDA');
      return this.finalizarAutorizada(cmd, lease, doc, chave, r.nfseXml);
    }
    await this.concluirTentativa(t, 'CONSULTA_INCERTA', {
      codigoOficial: r.tipo,
    });
    await this.reagendar(
      cmd,
      lease,
      'INCERTO',
      r.tipo === 'INCERTO' ? r.motivo : 'NFSE_NAO_DISPONIVEL',
      r.tipo === 'INCERTO' ? r.repetirAposMs : undefined,
    );
    return 'pendentes' as const;
  }

  private async finalizarAutorizada(
    cmd: Comando,
    lease: string,
    doc: Emissao,
    chave: string,
    xml: Buffer,
  ): Promise<'concluidos' | 'pendentes'> {
    const resumo = resumirNfse(xml);
    const snapshot = doc.snapshot as unknown as SnapshotEmissao;
    const tpAmb = doc.ambiente === 'PRODUCAO' ? '1' : '2';
    if (
      !resumo ||
      resumo.dpsId !== doc.dpsId ||
      resumo.idNfse !== `NFS${chave}` ||
      resumo.tpAmb !== tpAmb ||
      (resumo.cnpjPrestador && resumo.cnpjPrestador !== snapshot.prestador.cnpj)
    ) {
      await this.reagendar(cmd, lease, 'INCERTO', 'NFSE_RESPOSTA_DIVERGENTE');
      return 'pendentes';
    }
    const hash = sha256(xml);
    const objeto = chaveObjetoNfse(
      doc.ambiente,
      doc.clienteId,
      doc.id,
      `nfse-${hash.slice(0, 16)}.xml`,
    );
    await gravarImutavel(this.storage, objeto, xml, 'application/xml');
    const producao = doc.ambiente === 'PRODUCAO';
    await this.transicionar(
      doc.id,
      ['EM_PROCESSAMENTO', 'EM_CONSULTA'],
      'AUTORIZADA',
      {
        chaveAcesso: chave,
        numeroNfse: resumo.nNFSe,
        statusOficial: '100',
        nfseXmlKey: objeto,
        nfseXmlHash: hash,
        projecaoEstado: producao ? 'PENDENTE' : 'NAO_APLICAVEL',
      },
      { chaveAcesso: chave },
      null,
    );
    await this.atualizarComando(cmd, lease, {
      estado: 'CONCLUIDO',
      ultimoCodigo: null,
      leaseId: null,
      leaseAte: null,
      resposta: { chaveAcesso: chave },
    });
    this.logger.info('nfse_autorizada', {
      operation: 'nfse_worker',
      entityType: 'NFSE_EMISSAO',
      entityId: doc.id,
      ambiente: doc.ambiente,
      versao: doc.versaoLeiaute,
    });
    return 'concluidos';
  }

  // ─── Cancelamento ───────────────────────────────────────────────────────

  private async processarCancelamento(
    cmd: Comando,
    lease: string,
  ): Promise<keyof Omit<ResumoProcessamento, 'processados'>> {
    const doc = await this.carregarEmissao(cmd);
    const [evento] = cmd.eventoId
      ? await this.database.db
          .select()
          .from(nfseEventos)
          .where(eq(nfseEventos.id, cmd.eventoId))
          .limit(1)
      : [];
    if (!doc || !evento || !doc.chaveAcesso || evento.emissaoId !== doc.id) {
      await this.atualizarComando(cmd, lease, {
        estado: 'FALHOU',
        ultimoCodigo: 'NFSE_EVENTO_AUSENTE',
        leaseId: null,
        leaseAte: null,
      });
      return 'falhas';
    }
    if (evento.estado !== 'SOLICITADO') {
      await this.atualizarComando(cmd, lease, {
        estado: 'CONCLUIDO',
        leaseId: null,
        leaseAte: null,
      });
      return 'concluidos';
    }
    const jaEnviado = await this.envioPossivel(cmd);
    if (!jaEnviado && !(await this.acessoAtivo(cmd.clienteId))) {
      await this.reagendar(
        cmd,
        lease,
        'SUSPENSO',
        'NFSE_ACESSO_REVOGADO',
        3_600_000,
      );
      return 'pendentes';
    }
    const snapshot = doc.snapshot as unknown as SnapshotEmissao;
    let creds: CredenciaisEmissao;
    try {
      creds = await this.credenciais.carregar(
        cmd.clienteId,
        snapshot.prestador.cnpj,
        cmd.ambiente as NfseAmbiente,
      );
    } catch (e: unknown) {
      if (e instanceof CredencialInvalidaError) {
        await this.reagendar(
          cmd,
          lease,
          jaEnviado ? 'INCERTO' : 'PENDENTE',
          e.codigo,
        );
        return 'pendentes';
      }
      throw e;
    }

    let pedido: Buffer;
    if (!evento.pedidoXmlKey) {
      const xml = serializarPedidoCancelamento({
        ambiente: doc.ambiente as NfseAmbiente,
        versaoLeiaute: doc.versaoLeiaute ?? '1.02',
        chaveAcesso: doc.chaveAcesso,
        cnpjAutor: snapshot.prestador.cnpj,
        dhEvento: dataHoraBrasilia(new Date()),
        verAplic: VERSAO_APLICATIVO,
        motivoCodigo: (evento.motivoCodigo ?? '9') as MotivoCancelamento,
        motivo: evento.motivo ?? '',
      });
      const assinado = assinarXml(xml, creds.a1, 'infPedReg');
      const id = idPedidoEvento(doc.chaveAcesso, TIPO_EVENTO_CANCELAMENTO);
      const xsd = await validarEventoXsd(
        assinado,
        doc.versaoLeiaute ?? '1.02',
        doc.ambiente as NfseAmbiente,
      );
      if (
        !verificarAssinatura(assinado, id, creds.a1.certificadoPem, 'infPedReg')
          .valida ||
        !xsd.valido
      ) {
        await this.database.db
          .update(nfseEventos)
          .set({
            estado: 'REJEITADO',
            codigoOficial: 'NFSE_EVENTO_INVALIDO',
            atualizadoEm: sql`now()`,
          })
          .where(eq(nfseEventos.id, evento.id));
        await this.transicionar(
          doc.id,
          ['CANCELAMENTO_EM_ANDAMENTO'],
          'AUTORIZADA',
          {},
          { origem: 'VALIDACAO_LOCAL', erros: xsd.erros.slice(0, 5) },
          null,
        );
        await this.atualizarComando(cmd, lease, {
          estado: 'FALHOU',
          ultimoCodigo: 'NFSE_EVENTO_INVALIDO',
          leaseId: null,
          leaseAte: null,
        });
        return 'falhas';
      }
      pedido = Buffer.from(assinado, 'utf8');
      const hash = sha256(pedido);
      const objeto = chaveObjetoNfse(
        doc.ambiente,
        doc.clienteId,
        doc.id,
        `evento-${evento.id}-pedido-${hash.slice(0, 16)}.xml`,
      );
      await gravarImutavel(this.storage, objeto, pedido, 'application/xml');
      const ok = await this.database.db
        .update(nfseEventos)
        .set({
          pedidoXmlKey: objeto,
          pedidoXmlHash: hash,
          atualizadoEm: sql`now()`,
        })
        .where(
          and(
            eq(nfseEventos.id, evento.id),
            sql`${nfseEventos.pedidoXmlKey} IS NULL`,
          ),
        )
        .returning({ id: nfseEventos.id });
      if (!ok[0]) {
        const [atual] = await this.database.db
          .select()
          .from(nfseEventos)
          .where(eq(nfseEventos.id, evento.id));
        pedido = await lerVerificado(
          this.storage,
          atual.pedidoXmlKey!,
          atual.pedidoXmlHash,
        );
      }
    } else {
      pedido = await lerVerificado(
        this.storage,
        evento.pedidoXmlKey,
        evento.pedidoXmlHash,
      );
    }

    const ctx = this.contexto(cmd, doc, creds.transporte);
    try {
      if (jaEnviado) {
        const t = await this.registrarTentativa(cmd, 'CONSULTA', {
          operacao: 'CONSULTAR_EVENTO',
        });
        const c = await this.autorizador.consultarEvento(
          ctx,
          doc.chaveAcesso,
          TIPO_EVENTO_CANCELAMENTO,
          1,
        );
        if (c.tipo === 'ENCONTRADO') {
          await this.concluirTentativa(t, 'ENCONTRADA');
          return this.finalizarCancelamento(
            cmd,
            lease,
            doc,
            evento.id,
            c.eventoXml,
          );
        }
        if (c.tipo === 'INCERTO') {
          await this.concluirTentativa(t, 'CONSULTA_INCERTA', {
            codigoOficial: c.motivo,
          });
          await this.reagendar(
            cmd,
            lease,
            'INCERTO',
            c.motivo,
            c.repetirAposMs,
          );
          return 'pendentes';
        }
        await this.concluirTentativa(t, 'NAO_ENCONTRADA');
      }
      const tentativa = await this.registrarTentativa(cmd, 'INICIADA', {
        operacao: 'REGISTRAR_EVENTO',
      });
      const r = await this.autorizador.registrarEvento(
        ctx,
        doc.chaveAcesso,
        pedido,
      );
      if (r.tipo === 'ACEITO') {
        await this.concluirTentativa(tentativa, 'AUTORIZADA', {
          httpStatus: r.httpStatus,
        });
        return this.finalizarCancelamento(
          cmd,
          lease,
          doc,
          evento.id,
          r.eventoXml,
        );
      }
      if (r.tipo === 'REJEITADO') {
        const codigos = r.codigos.map((c) => c.codigo).join(',');
        await this.concluirTentativa(tentativa, 'REJEITADA', {
          httpStatus: r.httpStatus,
          codigoOficial: codigos,
        });
        await this.database.db
          .update(nfseEventos)
          .set({
            estado: 'REJEITADO',
            codigoOficial: codigos.slice(0, 200),
            atualizadoEm: sql`now()`,
          })
          .where(eq(nfseEventos.id, evento.id));
        // A nota continua autorizada; o evento guarda a rejeição.
        await this.transicionar(
          doc.id,
          ['CANCELAMENTO_EM_ANDAMENTO'],
          'AUTORIZADA',
          {},
          { origem: 'AUTORIZADOR', codigos: r.codigos },
          null,
        );
        await this.atualizarComando(cmd, lease, {
          estado: 'FALHOU',
          ultimoCodigo: 'NFSE_CANCELAMENTO_REJEITADO',
          leaseId: null,
          leaseAte: null,
          resposta: { codigos: r.codigos },
        });
        return 'falhas';
      }
      await this.concluirTentativa(tentativa, 'INCERTO', {
        httpStatus: r.httpStatus,
        codigoOficial: r.motivo,
      });
      await this.reagendar(cmd, lease, 'INCERTO', r.motivo, r.repetirAposMs);
      return 'pendentes';
    } catch (e: unknown) {
      if (e instanceof DestinoBloqueadoError) {
        await this.database.db
          .update(nfseComandoTentativas)
          .set({
            resultado: 'BLOQUEADA',
            codigoOficial: e.codigo,
            concluidoEm: sql`now()`,
          })
          .where(
            and(
              eq(nfseComandoTentativas.comandoId, cmd.id),
              eq(nfseComandoTentativas.resultado, 'INICIADA'),
            ),
          );
        await this.reagendar(
          cmd,
          lease,
          jaEnviado ? 'INCERTO' : 'PENDENTE',
          e.codigo,
          15 * 60_000,
        );
        return 'pendentes';
      }
      throw e;
    }
  }

  private async finalizarCancelamento(
    cmd: Comando,
    lease: string,
    doc: Emissao,
    eventoId: string,
    xml: Buffer,
  ): Promise<'concluidos'> {
    const hash = sha256(xml);
    const objeto = chaveObjetoNfse(
      doc.ambiente,
      doc.clienteId,
      doc.id,
      `evento-${eventoId}-${hash.slice(0, 16)}.xml`,
    );
    await gravarImutavel(this.storage, objeto, xml, 'application/xml');
    await this.database.db
      .update(nfseEventos)
      .set({
        estado: 'ACEITO',
        xmlKey: objeto,
        xmlHash: hash,
        atualizadoEm: sql`now()`,
      })
      .where(eq(nfseEventos.id, eventoId));
    await this.transicionar(
      doc.id,
      ['CANCELAMENTO_EM_ANDAMENTO', 'AUTORIZADA'],
      'CANCELADA',
      doc.ambiente === 'PRODUCAO' ? { projecaoEstado: 'PENDENTE' } : {},
      { eventoId },
      null,
    );
    await this.atualizarComando(cmd, lease, {
      estado: 'CONCLUIDO',
      ultimoCodigo: null,
      leaseId: null,
      leaseAte: null,
    });
    return 'concluidos';
  }

  // ─── Projeção na escrituração ───────────────────────────────────────────

  /**
   * Projeta em documentos_fiscais somente XML autorizado de PRODUÇÃO.
   * Conflitos não alteram a autorização: ficam sinalizados para suporte.
   */
  async reprojetarPendentes(requestId?: string): Promise<number> {
    if (ambienteDaImplantacao() !== 'PRODUCAO') return 0;
    const pendentes = await this.database.db
      .select()
      .from(nfseEmissoes)
      .where(
        and(
          eq(nfseEmissoes.ambiente, 'PRODUCAO'),
          eq(nfseEmissoes.projecaoEstado, 'PENDENTE'),
          inArray(nfseEmissoes.estado, ['AUTORIZADA', 'CANCELADA']),
        ),
      )
      .limit(20);
    let feitos = 0;
    for (const doc of pendentes) {
      try {
        const xml = await lerVerificado(
          this.storage,
          doc.nfseXmlKey!,
          doc.nfseXmlHash,
        );
        const [cmd] = await this.database.db
          .select({ criadoPor: nfseComandos.criadoPor })
          .from(nfseComandos)
          .where(
            and(
              eq(nfseComandos.emissaoId, doc.id),
              eq(nfseComandos.tipo, 'EMISSAO'),
            ),
          )
          .limit(1);
        const ator = cmd?.criadoPor ?? doc.criadoPor;
        if (!ator) {
          await this.database.db
            .update(nfseEmissoes)
            .set({ projecaoEstado: 'CONFLITO' })
            .where(eq(nfseEmissoes.id, doc.id));
          continue;
        }
        const r = await this.importacao.projetarNfseEmitida({
          clienteId: doc.clienteId,
          xml,
          cancelada: doc.estado === 'CANCELADA',
          actorUserId: ator,
          requestId: requestId ?? randomUUID(),
        });
        await this.database.db
          .update(nfseEmissoes)
          .set(
            r.status === 'CONFLITO'
              ? { projecaoEstado: 'CONFLITO' }
              : {
                  projecaoEstado: 'CONCLUIDA',
                  documentoFiscalId: r.documentoId,
                },
          )
          .where(
            and(
              eq(nfseEmissoes.id, doc.id),
              eq(nfseEmissoes.projecaoEstado, 'PENDENTE'),
            ),
          );
        if (r.status === 'CONFLITO') {
          this.logger.warn('nfse_projecao_conflito', {
            operation: 'nfse_projecao',
            entityType: 'NFSE_EMISSAO',
            entityId: doc.id,
            motivo: r.motivo,
          });
        }
        feitos += 1;
      } catch (error: unknown) {
        this.logger.error('nfse_projecao_erro', error, {
          operation: 'nfse_projecao',
          entityType: 'NFSE_EMISSAO',
          entityId: doc.id,
        });
      }
    }
    return feitos;
  }
}
