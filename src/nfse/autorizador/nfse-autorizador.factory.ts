import { ambienteDaImplantacao, type NfseAmbiente } from '../nfse.constants';
import type { NfseAutorizador } from './nfse-autorizador';
import { NfseSefinAdapter } from './nfse-sefin.adapter';
import { NfseSimuladorAdapter } from './nfse-simulador.adapter';
import { NfseTransporteHttps, type NfseTransporte } from './nfse-transporte';

/**
 * Seleciona o autorizador pelo ambiente de implantação. Desenvolvimento, CI e
 * previews (SIMULACAO) nunca recebem o adaptador nacional.
 */
export function criarAutorizador(
  ambiente: NfseAmbiente = ambienteDaImplantacao(),
  transporte: NfseTransporte = new NfseTransporteHttps(),
): NfseAutorizador {
  if (ambiente === 'SIMULACAO') return new NfseSimuladorAdapter();
  return new NfseSefinAdapter(ambiente, transporte);
}
