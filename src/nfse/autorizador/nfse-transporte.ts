import { Agent, request } from 'node:https';
import type { CredencialTransporte } from './nfse-autorizador';

export interface RequisicaoHttp {
  url: URL;
  method: 'GET' | 'POST' | 'HEAD';
  corpo?: Buffer;
  headers?: Record<string, string>;
  credencial: CredencialTransporte;
  timeoutMs: number;
  limiteRespostaBytes: number;
}

export interface RespostaHttp {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  corpo: Buffer;
}

export class FalhaTransporteError extends Error {
  constructor(
    readonly tipo: 'TIMEOUT' | 'CONEXAO' | 'RESPOSTA_GRANDE',
    mensagem: string,
  ) {
    super(mensagem);
  }
}

/** Transporte HTTP injetável. Testes substituem por um duplo que conta chamadas. */
export interface NfseTransporte {
  enviar(req: RequisicaoHttp): Promise<RespostaHttp>;
}

/**
 * TLS mútuo com validação normal do servidor, sem seguir redirecionamentos
 * (node:https não segue). Um agente por ambiente e credencial; trocar o A1
 * gera novo thumbprint e descarta o agente antigo.
 */
export class NfseTransporteHttps implements NfseTransporte {
  private readonly agentes = new Map<string, Agent>();

  private agente(c: CredencialTransporte): Agent {
    const chave = `${c.ambiente}:${c.thumbprint}`;
    const existente = this.agentes.get(chave);
    if (existente) return existente;
    for (const [k, a] of this.agentes) {
      if (k.startsWith(`${c.ambiente}:`)) {
        a.destroy();
        this.agentes.delete(k);
      }
    }
    const novo = new Agent({
      keepAlive: true,
      maxSockets: 4,
      key: c.chavePrivadaPem,
      cert: c.certificadoPem,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
    });
    this.agentes.set(chave, novo);
    return novo;
  }

  enviar(req: RequisicaoHttp): Promise<RespostaHttp> {
    return new Promise((resolve, reject) => {
      const r = request(
        req.url,
        {
          method: req.method,
          agent: this.agente(req.credencial),
          headers: {
            Accept: 'application/json',
            ...(req.corpo
              ? {
                  'Content-Type': 'application/json',
                  'Content-Length': String(req.corpo.length),
                }
              : {}),
            ...req.headers,
          },
          timeout: req.timeoutMs,
        },
        (res) => {
          const partes: Buffer[] = [];
          let total = 0;
          res.on('data', (parte: Buffer) => {
            total += parte.length;
            if (total > req.limiteRespostaBytes) {
              res.destroy();
              reject(
                new FalhaTransporteError(
                  'RESPOSTA_GRANDE',
                  'Resposta acima do limite.',
                ),
              );
              return;
            }
            partes.push(parte);
          });
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              corpo: Buffer.concat(partes),
            }),
          );
          res.on('error', () =>
            reject(new FalhaTransporteError('CONEXAO', 'Conexão encerrada.')),
          );
        },
      );
      r.on('timeout', () => {
        r.destroy();
        reject(new FalhaTransporteError('TIMEOUT', 'Tempo esgotado.'));
      });
      r.on('error', (e) => {
        if (e instanceof FalhaTransporteError) return reject(e);
        reject(new FalhaTransporteError('CONEXAO', 'Falha de conexão.'));
      });
      if (req.corpo) r.write(req.corpo);
      r.end();
    });
  }
}
