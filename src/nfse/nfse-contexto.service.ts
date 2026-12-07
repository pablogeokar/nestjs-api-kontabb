import { Injectable } from '@nestjs/common';
import { NfseProntidaoService } from './nfse-prontidao.service';

export type { NfseAmbiente } from './nfse.constants';
export type { NfsePendencia } from './nfse-prontidao.service';

/** Contexto do módulo para o cliente. Nunca expõe segredo de certificado. */
@Injectable()
export class NfseContextoService {
  constructor(private readonly prontidao: NfseProntidaoService) {}

  obter(clienteId: string) {
    return this.prontidao.avaliar(clienteId);
  }
}
