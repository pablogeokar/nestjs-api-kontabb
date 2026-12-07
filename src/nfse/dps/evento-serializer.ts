import { NFSE_NAMESPACE } from './nfse-artefatos';
import { el, serializar } from './xml-builder';
import type { NfseAmbiente } from '../nfse.constants';

export const TIPO_EVENTO_CANCELAMENTO = '101101';
export const MOTIVOS_CANCELAMENTO = {
  '1': 'Erro na emissão',
  '2': 'Serviço não prestado',
  '9': 'Outros',
} as const;
export type MotivoCancelamento = keyof typeof MOTIVOS_CANCELAMENTO;

export interface PedidoCancelamento {
  ambiente: NfseAmbiente;
  versaoLeiaute: string;
  chaveAcesso: string;
  cnpjAutor: string;
  dhEvento: string;
  verAplic: string;
  motivoCodigo: MotivoCancelamento;
  motivo: string;
}

/** Id do pedido: "PRE" + chave (50) + tipo do evento (6). */
export function idPedidoEvento(chave: string, tipo: string): string {
  return `PRE${chave}${tipo}`;
}

/**
 * Pedido de registro do evento de cancelamento (e101101), estrutura do
 * pacote fixado. Contrato de eventos da 1.02 a reconfirmar (Anexo II).
 */
export function serializarPedidoCancelamento(p: PedidoCancelamento): string {
  if (p.versaoLeiaute !== '1.02') {
    throw new Error(`Versão de evento não suportada: ${p.versaoLeiaute}`);
  }
  const motivo = p.motivo.trim();
  if (motivo.length < 15 || motivo.length > 255) {
    throw new Error(
      'Justificativa do cancelamento deve ter de 15 a 255 caracteres.',
    );
  }
  return serializar(
    el(
      'pedRegEvento',
      [
        el(
          'infPedReg',
          [
            el('tpAmb', p.ambiente === 'PRODUCAO' ? '1' : '2'),
            el('verAplic', p.verAplic),
            el('dhEvento', p.dhEvento),
            el('CNPJAutor', p.cnpjAutor),
            el('chNFSe', p.chaveAcesso),
            el('e101101', [
              el('xDesc', 'Cancelamento de NFS-e'),
              el('cMotivo', p.motivoCodigo),
              el('xMotivo', motivo),
            ]),
          ],
          { Id: idPedidoEvento(p.chaveAcesso, TIPO_EVENTO_CANCELAMENTO) },
        ),
      ],
      { xmlns: NFSE_NAMESPACE, versao: '1.02' },
    ),
  );
}
