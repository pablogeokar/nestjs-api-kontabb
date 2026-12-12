import type { NfseAmbiente } from '../nfse.constants';
import type {
  CodigoOficial,
  ContextoChamada,
  NfseAutorizador,
  ResultadoConsultaDps,
  ResultadoConsultaEvento,
  ResultadoEnvioDps,
  ResultadoEvento,
  ResultadoObterNfse,
} from './nfse-autorizador';
import { resolverDestino, tpAmbDoAmbiente } from './nfse-destinos';
import { compactarXml, descompactarXml, resumirNfse } from './nfse-payload';
import {
  FalhaTransporteError,
  type NfseTransporte,
  type RespostaHttp,
} from './nfse-transporte';

const TIMEOUT_MS = 30_000;

function texto(v: unknown): string {
  return typeof v === 'string' || typeof v === 'number' ? String(v) : '';
}
const LIMITE_RESPOSTA = 3_000_000;

/**
 * Adaptador da Sefin Nacional. Nomes de campos e status seguem o contrato de
 * referência da API v1 (dpsXmlGZipB64, nfseXmlGZipB64, chaveAcesso); devem
 * ser reconfirmados no OpenAPI da 1.02 antes de preencher o basePath.
 */
export class NfseSefinAdapter implements NfseAutorizador {
  constructor(
    readonly ambiente: Exclude<NfseAmbiente, 'SIMULACAO'>,
    private readonly transporte: NfseTransporte,
  ) {}

  private repetirApos(r: RespostaHttp): number | undefined {
    const v = r.headers['retry-after'];
    const s = Array.isArray(v) ? v[0] : v;
    const n = s ? Number(s) : NaN;
    return Number.isFinite(n) && n >= 0 ? Math.min(n, 3600) * 1000 : undefined;
  }

  private json(r: RespostaHttp): Record<string, unknown> | null {
    try {
      const v: unknown = JSON.parse(r.corpo.toString('utf8'));
      return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  private codigos(body: Record<string, unknown> | null): CodigoOficial[] {
    const lista = (body?.erros ?? body?.erro ?? []) as unknown;
    const itens = Array.isArray(lista) ? lista : [lista];
    return itens
      .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
      .map((e) => ({
        codigo: texto(e.Codigo ?? e.codigo),
        descricao: texto(e.Descricao ?? e.descricao).slice(0, 500),
      }))
      .filter((e) => e.codigo);
  }

  async enviarDps(
    ctx: ContextoChamada,
    dpsXmlAssinado: Buffer,
    dpsId: string,
  ): Promise<ResultadoEnvioDps> {
    const url = resolverDestino(ctx, 'ENVIAR_DPS', '/nfse', this.ambiente);
    const tpAmb = /<tpAmb>(\d)<\/tpAmb>/.exec(dpsXmlAssinado.toString('utf8'));
    if (tpAmb?.[1] !== tpAmbDoAmbiente(this.ambiente)) {
      return { tipo: 'INCERTO', motivo: 'RESPOSTA_INVALIDA' };
    }
    let resp: RespostaHttp;
    try {
      resp = await this.transporte.enviar({
        url,
        method: 'POST',
        corpo: Buffer.from(
          JSON.stringify({ dpsXmlGZipB64: compactarXml(dpsXmlAssinado) }),
        ),
        credencial: ctx.credencial,
        timeoutMs: TIMEOUT_MS,
        limiteRespostaBytes: LIMITE_RESPOSTA,
      });
    } catch (e: unknown) {
      return {
        tipo: 'INCERTO',
        motivo:
          e instanceof FalhaTransporteError && e.tipo === 'TIMEOUT'
            ? 'TIMEOUT'
            : 'CONEXAO',
      };
    }
    if (resp.status === 429) {
      return {
        tipo: 'INCERTO',
        motivo: 'LIMITE_REQUISICOES',
        httpStatus: 429,
        repetirAposMs: this.repetirApos(resp),
      };
    }
    if (resp.status >= 500) {
      return { tipo: 'INCERTO', motivo: 'HTTP_5XX', httpStatus: resp.status };
    }
    const body = this.json(resp);
    if (resp.status === 200 || resp.status === 201) {
      const b64 = body?.nfseXmlGZipB64;
      const chave = body?.chaveAcesso;
      if (typeof b64 !== 'string' || typeof chave !== 'string') {
        return {
          tipo: 'INCERTO',
          motivo: 'RESPOSTA_INVALIDA',
          httpStatus: resp.status,
        };
      }
      let xml: Buffer;
      try {
        xml = descompactarXml(b64);
      } catch {
        return {
          tipo: 'INCERTO',
          motivo: 'RESPOSTA_INVALIDA',
          httpStatus: resp.status,
        };
      }
      const resumo = resumirNfse(xml);
      if (
        !resumo ||
        resumo.dpsId !== dpsId ||
        resumo.tpAmb !== tpAmbDoAmbiente(this.ambiente) ||
        resumo.idNfse !== `NFS${chave}`
      ) {
        return {
          tipo: 'INCERTO',
          motivo: 'RESPOSTA_INVALIDA',
          httpStatus: resp.status,
        };
      }
      return {
        tipo: 'AUTORIZADA',
        chaveAcesso: chave,
        nfseXml: xml,
        httpStatus: resp.status,
      };
    }
    if (resp.status >= 400 && resp.status < 500) {
      const codigos = this.codigos(body);
      // E0014 (DPS já utilizada): possível emissão existente -> reconsultar.
      if (codigos.some((c) => c.codigo === 'E0014')) {
        return {
          tipo: 'INCERTO',
          motivo: 'DUPLICIDADE',
          httpStatus: resp.status,
        };
      }
      if (codigos.length === 0) {
        return {
          tipo: 'INCERTO',
          motivo: 'RESPOSTA_INVALIDA',
          httpStatus: resp.status,
        };
      }
      return { tipo: 'REJEITADA', codigos, httpStatus: resp.status };
    }
    return {
      tipo: 'INCERTO',
      motivo: 'RESPOSTA_INVALIDA',
      httpStatus: resp.status,
    };
  }

  async consultarDps(
    ctx: ContextoChamada,
    dpsId: string,
  ): Promise<ResultadoConsultaDps> {
    if (!/^DPS[0-9A-Z]{42}$/.test(dpsId)) {
      return { tipo: 'INCERTO', motivo: 'RESPOSTA_INVALIDA' };
    }
    const url = resolverDestino(
      ctx,
      'CONSULTAR_DPS',
      `/dps/${dpsId}`,
      this.ambiente,
    );
    let resp: RespostaHttp;
    try {
      resp = await this.transporte.enviar({
        url,
        method: 'GET',
        credencial: ctx.credencial,
        timeoutMs: TIMEOUT_MS,
        limiteRespostaBytes: 100_000,
      });
    } catch {
      return { tipo: 'INCERTO', motivo: 'CONEXAO' };
    }
    if (resp.status === 404) return { tipo: 'NAO_ENCONTRADA' };
    if (resp.status === 429) {
      return {
        tipo: 'INCERTO',
        motivo: 'LIMITE_REQUISICOES',
        repetirAposMs: this.repetirApos(resp),
      };
    }
    const chave = this.json(resp)?.chaveAcesso;
    if (
      resp.status === 200 &&
      typeof chave === 'string' &&
      /^[0-9A-Z]{50}$/.test(chave)
    ) {
      return { tipo: 'ENCONTRADA', chaveAcesso: chave };
    }
    return {
      tipo: 'INCERTO',
      motivo: resp.status >= 500 ? 'HTTP_5XX' : 'RESPOSTA_INVALIDA',
    };
  }

  async obterNfse(
    ctx: ContextoChamada,
    chaveAcesso: string,
  ): Promise<ResultadoObterNfse> {
    if (!/^[0-9A-Z]{50}$/.test(chaveAcesso)) {
      return { tipo: 'INCERTO', motivo: 'RESPOSTA_INVALIDA' };
    }
    const url = resolverDestino(
      ctx,
      'OBTER_NFSE',
      `/nfse/${chaveAcesso}`,
      this.ambiente,
    );
    let resp: RespostaHttp;
    try {
      resp = await this.transporte.enviar({
        url,
        method: 'GET',
        credencial: ctx.credencial,
        timeoutMs: TIMEOUT_MS,
        limiteRespostaBytes: LIMITE_RESPOSTA,
      });
    } catch {
      return { tipo: 'INCERTO', motivo: 'CONEXAO' };
    }
    if (resp.status === 404) return { tipo: 'NAO_ENCONTRADA' };
    const b64 = this.json(resp)?.nfseXmlGZipB64;
    if (resp.status === 200 && typeof b64 === 'string') {
      try {
        const xml = descompactarXml(b64);
        const resumo = resumirNfse(xml);
        if (
          resumo?.idNfse === `NFS${chaveAcesso}` &&
          resumo.tpAmb === tpAmbDoAmbiente(this.ambiente)
        ) {
          return { tipo: 'OBTIDA', nfseXml: xml };
        }
      } catch {
        // cai em resposta inválida
      }
    }
    return {
      tipo: 'INCERTO',
      motivo: resp.status >= 500 ? 'HTTP_5XX' : 'RESPOSTA_INVALIDA',
    };
  }

  async registrarEvento(
    ctx: ContextoChamada,
    chaveAcesso: string,
    pedidoXmlAssinado: Buffer,
  ): Promise<ResultadoEvento> {
    if (!/^[0-9A-Z]{50}$/.test(chaveAcesso)) {
      return { tipo: 'INCERTO', motivo: 'RESPOSTA_INVALIDA' };
    }
    const url = resolverDestino(
      ctx,
      'REGISTRAR_EVENTO',
      `/nfse/${chaveAcesso}/eventos`,
      this.ambiente,
    );
    let resp: RespostaHttp;
    try {
      resp = await this.transporte.enviar({
        url,
        method: 'POST',
        corpo: Buffer.from(
          JSON.stringify({
            pedidoRegistroEventoXmlGZipB64: compactarXml(pedidoXmlAssinado),
          }),
        ),
        credencial: ctx.credencial,
        timeoutMs: TIMEOUT_MS,
        limiteRespostaBytes: LIMITE_RESPOSTA,
      });
    } catch (e: unknown) {
      return {
        tipo: 'INCERTO',
        motivo:
          e instanceof FalhaTransporteError && e.tipo === 'TIMEOUT'
            ? 'TIMEOUT'
            : 'CONEXAO',
      };
    }
    if (resp.status === 429) {
      return {
        tipo: 'INCERTO',
        motivo: 'LIMITE_REQUISICOES',
        httpStatus: 429,
        repetirAposMs: this.repetirApos(resp),
      };
    }
    if (resp.status >= 500) {
      return { tipo: 'INCERTO', motivo: 'HTTP_5XX', httpStatus: resp.status };
    }
    const body = this.json(resp);
    if (resp.status === 200 || resp.status === 201) {
      const b64 = body?.eventoXmlGZipB64;
      if (typeof b64 === 'string') {
        try {
          const xml = descompactarXml(b64);
          if (xml.toString('utf8').includes(chaveAcesso)) {
            return { tipo: 'ACEITO', eventoXml: xml, httpStatus: resp.status };
          }
        } catch {
          // resposta inválida
        }
      }
      return {
        tipo: 'INCERTO',
        motivo: 'RESPOSTA_INVALIDA',
        httpStatus: resp.status,
      };
    }
    const codigos = this.codigos(body);
    if (resp.status >= 400 && codigos.length) {
      return { tipo: 'REJEITADO', codigos, httpStatus: resp.status };
    }
    return {
      tipo: 'INCERTO',
      motivo: 'RESPOSTA_INVALIDA',
      httpStatus: resp.status,
    };
  }

  async consultarEvento(
    ctx: ContextoChamada,
    chaveAcesso: string,
    tipoEvento: string,
    sequencia: number,
  ): Promise<ResultadoConsultaEvento> {
    if (
      !/^[0-9A-Z]{50}$/.test(chaveAcesso) ||
      !/^\d{6}$/.test(tipoEvento) ||
      !Number.isInteger(sequencia)
    ) {
      return { tipo: 'INCERTO', motivo: 'RESPOSTA_INVALIDA' };
    }
    const url = resolverDestino(
      ctx,
      'CONSULTAR_EVENTO',
      `/nfse/${chaveAcesso}/eventos/${tipoEvento}/${sequencia}`,
      this.ambiente,
    );
    let resp: RespostaHttp;
    try {
      resp = await this.transporte.enviar({
        url,
        method: 'GET',
        credencial: ctx.credencial,
        timeoutMs: TIMEOUT_MS,
        limiteRespostaBytes: LIMITE_RESPOSTA,
      });
    } catch {
      return { tipo: 'INCERTO', motivo: 'CONEXAO' };
    }
    if (resp.status === 404) return { tipo: 'NAO_ENCONTRADO' };
    const b64 = this.json(resp)?.eventoXmlGZipB64;
    if (resp.status === 200 && typeof b64 === 'string') {
      try {
        const xml = descompactarXml(b64);
        if (xml.toString('utf8').includes(chaveAcesso)) {
          return { tipo: 'ENCONTRADO', eventoXml: xml };
        }
      } catch {
        // resposta inválida
      }
    }
    return {
      tipo: 'INCERTO',
      motivo: resp.status >= 500 ? 'HTTP_5XX' : 'RESPOSTA_INVALIDA',
    };
  }
}
