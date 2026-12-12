import { randomBytes } from 'node:crypto';
import type {
  ContextoChamada,
  NfseAutorizador,
  ResultadoConsultaDps,
  ResultadoConsultaEvento,
  ResultadoEnvioDps,
  ResultadoEvento,
  ResultadoObterNfse,
} from './nfse-autorizador';
import { resumirNfse } from './nfse-payload';
import { escaparXml } from '../dps/xml-builder';
import { NFSE_NAMESPACE } from '../dps/nfse-artefatos';

export type CenarioSimulacao =
  | 'AUTORIZAR'
  | 'REJEITAR_CANCELAMENTO'
  | 'REJEITAR'
  | 'TIMEOUT_APOS_AUTORIZAR'
  | 'INDISPONIVEL'
  | 'LIMITE';

const ALFANUM = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const DIGITOS = '0123456789';

/** DV módulo 11 sobre a representação numérica (caractere - 48). */
export function dvModulo11(base: string): string {
  let peso = 2;
  let soma = 0;
  for (let i = base.length - 1; i >= 0; i--) {
    soma += (base.charCodeAt(i) - 48) * peso;
    peso = peso === 9 ? 2 : peso + 1;
  }
  const resto = soma % 11;
  return resto < 2 ? '0' : String(11 - resto);
}

/**
 * Autorizador simulado. Nunca usa rede. Gera NFS-e sintética marcada como
 * simulação, com chave no formato 1.02 (série + código alfanumérico).
 */
export class NfseSimuladorAdapter implements NfseAutorizador {
  readonly ambiente = 'SIMULACAO' as const;
  private readonly autorizadas = new Map<
    string,
    { chave: string; xml: Buffer }
  >();
  private numero = 0;

  private readonly eventos = new Map<string, Buffer>();
  private readonly dpsPorChave = new Map<string, string>();

  constructor(
    private readonly cenario: (dpsId: string) => CenarioSimulacao = () =>
      'AUTORIZAR',
    /**
     * Código aleatório da chave: numérico por padrão (aceito também pelo
     * pacote de eventos fixado); alfanumérico para testar leitores 1.02.
     */
    private readonly codigoAlfanumerico = false,
  ) {}

  private gerar(dpsXml: string, dpsId: string) {
    const cMun = dpsId.slice(3, 10);
    const insc = dpsId.slice(11, 25);
    const serie = dpsId.slice(25, 30);
    const nNFSe = String(++this.numero);
    const aamm = new Date().toISOString().slice(2, 7).replace('-', '');
    const alfabeto = this.codigoAlfanumerico ? ALFANUM : DIGITOS;
    const aleat = Array.from(
      randomBytes(4),
      (b) => alfabeto[b % alfabeto.length],
    ).join('');
    // Amb.Ger. 2 (Sefin Nacional) e inscrição tipo 2 (CNPJ).
    const base = `${cMun}2${'2'}${insc}${nNFSe.padStart(13, '0')}${aamm}${serie}${aleat}`;
    const chave = `${base}${dvModulo11(base)}`;
    const dps = dpsXml.replace(/^<\?xml[^>]*\?>/, '');
    const xml =
      `<NFSe xmlns="${NFSE_NAMESPACE}" versao="1.02"><infNFSe Id="NFS${chave}">` +
      `<xLocEmi>${escaparXml('SIMULAÇÃO')}</xLocEmi><nNFSe>${nNFSe}</nNFSe>` +
      `<verAplic>SIMULADOR</verAplic><ambGer>2</ambGer><tpEmis>1</tpEmis>` +
      `<cStat>100</cStat><dhProc>${new Date().toISOString().slice(0, 19)}-03:00</dhProc>` +
      `<xOutInf>${escaparXml('SIMULAÇÃO - SEM VALIDADE JURÍDICA')}</xOutInf>` +
      `${dps}</infNFSe></NFSe>`;
    return { chave, xml: Buffer.from(xml, 'utf8') };
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async enviarDps(
    _ctx: ContextoChamada,
    dpsXmlAssinado: Buffer,
    dpsId: string,
  ): Promise<ResultadoEnvioDps> {
    const existente = this.autorizadas.get(dpsId);
    if (existente)
      return { tipo: 'INCERTO', motivo: 'DUPLICIDADE', httpStatus: 400 };
    const cenario = this.cenario(dpsId);
    if (cenario === 'REJEITAR') {
      return {
        tipo: 'REJEITADA',
        httpStatus: 400,
        codigos: [{ codigo: 'E0000', descricao: 'Rejeição simulada.' }],
      };
    }
    if (cenario === 'INDISPONIVEL')
      return { tipo: 'INCERTO', motivo: 'HTTP_5XX', httpStatus: 503 };
    if (cenario === 'LIMITE') {
      return {
        tipo: 'INCERTO',
        motivo: 'LIMITE_REQUISICOES',
        httpStatus: 429,
        repetirAposMs: 1000,
      };
    }
    const gerada = this.gerar(dpsXmlAssinado.toString('utf8'), dpsId);
    if (resumirNfse(gerada.xml)?.dpsId !== dpsId) {
      return { tipo: 'INCERTO', motivo: 'RESPOSTA_INVALIDA' };
    }
    this.autorizadas.set(dpsId, gerada);
    this.dpsPorChave.set(gerada.chave, dpsId);
    if (cenario === 'TIMEOUT_APOS_AUTORIZAR')
      return { tipo: 'INCERTO', motivo: 'TIMEOUT' };
    return {
      tipo: 'AUTORIZADA',
      chaveAcesso: gerada.chave,
      nfseXml: gerada.xml,
      httpStatus: 201,
    };
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async consultarDps(
    _ctx: ContextoChamada,
    dpsId: string,
  ): Promise<ResultadoConsultaDps> {
    const a = this.autorizadas.get(dpsId);
    return a
      ? { tipo: 'ENCONTRADA', chaveAcesso: a.chave }
      : { tipo: 'NAO_ENCONTRADA' };
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async obterNfse(
    _ctx: ContextoChamada,
    chave: string,
  ): Promise<ResultadoObterNfse> {
    for (const a of this.autorizadas.values()) {
      if (a.chave === chave) return { tipo: 'OBTIDA', nfseXml: a.xml };
    }
    return { tipo: 'NAO_ENCONTRADA' };
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async registrarEvento(
    _ctx: ContextoChamada,
    chave: string,
    pedido: Buffer,
  ): Promise<ResultadoEvento> {
    const dpsId = this.dpsPorChave.get(chave);
    if (!dpsId) {
      return {
        tipo: 'REJEITADO',
        httpStatus: 400,
        codigos: [
          { codigo: 'E1800', descricao: 'NFS-e inexistente (simulação).' },
        ],
      };
    }
    if (this.cenario(dpsId) === 'REJEITAR_CANCELAMENTO') {
      return {
        tipo: 'REJEITADO',
        httpStatus: 400,
        codigos: [
          { codigo: 'E0000', descricao: 'Cancelamento rejeitado (simulação).' },
        ],
      };
    }
    const existente = this.eventos.get(chave);
    if (existente)
      return { tipo: 'INCERTO', motivo: 'DUPLICIDADE', httpStatus: 400 };
    const pedidoXml = pedido.toString('utf8').replace(/^<\?xml[^>]*\?>/, '');
    const xml = Buffer.from(
      `<evento xmlns="${NFSE_NAMESPACE}" versao="1.02"><infEvento Id="EVT${chave}101101001">` +
        `<verAplic>SIMULADOR</verAplic><ambGer>2</ambGer><nSeqEvento>1</nSeqEvento>` +
        `<dhProc>${new Date().toISOString().slice(0, 19)}-03:00</dhProc><nDFSe>1</nDFSe>` +
        `${pedidoXml}</infEvento></evento>`,
      'utf8',
    );
    this.eventos.set(chave, xml);
    return { tipo: 'ACEITO', eventoXml: xml, httpStatus: 201 };
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async consultarEvento(
    _ctx: ContextoChamada,
    chave: string,
  ): Promise<ResultadoConsultaEvento> {
    const xml = this.eventos.get(chave);
    return xml
      ? { tipo: 'ENCONTRADO', eventoXml: xml }
      : { tipo: 'NAO_ENCONTRADO' };
  }
}
