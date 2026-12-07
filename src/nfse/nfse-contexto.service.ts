import { Injectable } from '@nestjs/common';

export type NfseAmbiente = 'SIMULACAO' | 'HOMOLOGACAO' | 'PRODUCAO';

export interface NfsePendencia {
  codigo: string;
  mensagem: string;
}

/**
 * Ambiente fiscal vem somente de configuração confiável do servidor
 * (NFSE_AMBIENTE); qualquer valor ausente ou desconhecido cai em SIMULACAO.
 * A transmissão real é bloqueada nesta fase: não há adaptador oficial.
 */
@Injectable()
export class NfseContextoService {
  ambiente(): NfseAmbiente {
    const valor = process.env.NFSE_AMBIENTE;
    return valor === 'HOMOLOGACAO' || valor === 'PRODUCAO'
      ? valor
      : 'SIMULACAO';
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async obter(clienteId: string) {
    void clienteId;
    const pendencias: NfsePendencia[] = [
      {
        codigo: 'CONFIGURACAO_FISCAL_PENDENTE',
        mensagem:
          'A contabilidade ainda precisa concluir a configuração fiscal da emissão de NFS-e.',
      },
    ];
    return {
      ambiente: this.ambiente(),
      transmissao_ativa: false,
      pronto: false,
      pendencias,
    };
  }
}
