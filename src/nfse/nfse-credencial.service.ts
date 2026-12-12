import { Injectable } from '@nestjs/common';
import { CertificadoService } from '../fiscal/services/certificado.service';
import {
  carregarCredencialA1,
  CredencialInvalidaError,
  type CredencialA1,
} from './dps/dps-assinatura';
import { credencialSimulacao } from './dps/credencial-simulacao';
import type { CredencialTransporte } from './autorizador/nfse-autorizador';
import type { NfseAmbiente } from './nfse.constants';

export interface CredenciaisEmissao {
  a1: CredencialA1;
  transporte: CredencialTransporte;
}

/**
 * Carrega o A1 do prestador no momento do envio e valida titularidade,
 * validade e par de chaves. Em SIMULACAO usa credencial sintética; o A1 real
 * só é lido fora da simulação, pelo serviço de autorização.
 */
@Injectable()
export class NfseCredencialService {
  constructor(private readonly certificados: CertificadoService) {}

  async carregar(
    clienteId: string,
    cnpj: string,
    ambiente: NfseAmbiente,
  ): Promise<CredenciaisEmissao> {
    let a1: CredencialA1;
    if (ambiente === 'SIMULACAO') {
      a1 = credencialSimulacao(cnpj);
    } else {
      const cert = await this.certificados.getDecryptedCertificate(clienteId);
      if (!cert) {
        throw new CredencialInvalidaError(
          'NFSE_CERTIFICADO_ILEGIVEL',
          'Certificado A1 do prestador não cadastrado.',
        );
      }
      a1 = carregarCredencialA1(cert.buffer, cert.senha, cnpj, new Date());
    }
    return {
      a1,
      transporte: {
        ambiente,
        cnpj,
        thumbprint: a1.thumbprint,
        chavePrivadaPem: a1.chavePrivadaPem,
        certificadoPem: a1.certificadoPem,
      },
    };
  }
}
