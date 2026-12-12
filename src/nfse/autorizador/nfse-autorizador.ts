/** Token de injeção do autorizador escolhido pelo ambiente da implantação. */
export const NFSE_AUTORIZADOR = Symbol('NFSE_AUTORIZADOR');

import type { NfseAmbiente } from '../nfse.constants';

export type MotivoIncerto =
  | 'TIMEOUT'
  | 'CONEXAO'
  | 'HTTP_5XX'
  | 'LIMITE_REQUISICOES'
  | 'RESPOSTA_INVALIDA'
  | 'DUPLICIDADE';

export interface CodigoOficial {
  codigo: string;
  descricao: string;
}

export type ResultadoEnvioDps =
  | {
      tipo: 'AUTORIZADA';
      chaveAcesso: string;
      /** XML da NFS-e exatamente como recebido (bytes UTF-8 preservados). */
      nfseXml: Buffer;
      httpStatus: number;
    }
  | { tipo: 'REJEITADA'; codigos: CodigoOficial[]; httpStatus: number }
  | {
      tipo: 'INCERTO';
      motivo: MotivoIncerto;
      httpStatus?: number;
      repetirAposMs?: number;
    };

export type ResultadoConsultaDps =
  | { tipo: 'ENCONTRADA'; chaveAcesso: string }
  | { tipo: 'NAO_ENCONTRADA' }
  | { tipo: 'INCERTO'; motivo: MotivoIncerto; repetirAposMs?: number };

export type ResultadoObterNfse =
  | { tipo: 'OBTIDA'; nfseXml: Buffer }
  | { tipo: 'NAO_ENCONTRADA' }
  | { tipo: 'INCERTO'; motivo: MotivoIncerto; repetirAposMs?: number };

export type ResultadoEvento =
  | { tipo: 'ACEITO'; eventoXml: Buffer; httpStatus: number }
  | { tipo: 'REJEITADO'; codigos: CodigoOficial[]; httpStatus: number }
  | {
      tipo: 'INCERTO';
      motivo: MotivoIncerto;
      httpStatus?: number;
      repetirAposMs?: number;
    };

export type ResultadoConsultaEvento =
  | { tipo: 'ENCONTRADO'; eventoXml: Buffer }
  | { tipo: 'NAO_ENCONTRADO' }
  | { tipo: 'INCERTO'; motivo: MotivoIncerto; repetirAposMs?: number };

/** Credencial de transporte já validada, vinculada ao ambiente que a carregou. */
export interface CredencialTransporte {
  ambiente: NfseAmbiente;
  cnpj: string;
  thumbprint: string;
  chavePrivadaPem: string;
  certificadoPem: string;
}

/** Contexto que a barreira confere antes de qualquer chamada externa. */
export interface ContextoChamada {
  ambienteComando: NfseAmbiente;
  ambienteDocumento: NfseAmbiente;
  versaoLeiaute: string;
  /** Envio com efeito fiscal confirmado pelo usuário autorizado. */
  confirmacaoOperacaoReal: boolean;
  credencial: CredencialTransporte;
}

export interface NfseAutorizador {
  readonly ambiente: NfseAmbiente;
  enviarDps(
    ctx: ContextoChamada,
    dpsXmlAssinado: Buffer,
    dpsId: string,
  ): Promise<ResultadoEnvioDps>;
  consultarDps(
    ctx: ContextoChamada,
    dpsId: string,
  ): Promise<ResultadoConsultaDps>;
  obterNfse(
    ctx: ContextoChamada,
    chaveAcesso: string,
  ): Promise<ResultadoObterNfse>;
  registrarEvento(
    ctx: ContextoChamada,
    chaveAcesso: string,
    pedidoXmlAssinado: Buffer,
  ): Promise<ResultadoEvento>;
  consultarEvento(
    ctx: ContextoChamada,
    chaveAcesso: string,
    tipoEvento: string,
    sequencia: number,
  ): Promise<ResultadoConsultaEvento>;
}
