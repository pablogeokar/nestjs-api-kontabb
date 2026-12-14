import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac } from 'node:crypto';
import type { Request, Response } from 'express';
import type {
  ContextoCliente,
  ResultadoAutenticado,
} from './staff-login.service';
import { deviceCookieName } from './session-policy';

const DIA_MS = 24 * 60 * 60 * 1000;
/** Teto prático de cookie persistente nos navegadores (400 dias). */
const MAX_COOKIE_MS = 400 * DIA_MS;

/**
 * Cookies do fluxo de navegador confiável. Em produção usam `__Host-`
 * (Secure, Path=/, sem Domain); fora dela, nomes sem prefixo e sem Secure.
 * O cookie de sessão mantém o nome e o formato assinado atuais.
 */
@Injectable()
export class StaffCookies {
  private readonly isProduction: boolean;
  private readonly secret: string;

  constructor(config: ConfigService) {
    this.isProduction = config.get<string>('NODE_ENV') === 'production';
    this.secret = config.getOrThrow<string>('BETTER_AUTH_SECRET');
  }

  get nomePreauth(): string {
    return this.isProduction ? '__Host-kontabb-preauth' : 'kontabb-preauth';
  }

  get nomeSolicitacao(): string {
    return this.isProduction
      ? '__Host-kontabb-solicitacao'
      : 'kontabb-solicitacao';
  }

  get nomeNavegador(): string {
    return deviceCookieName(this.isProduction);
  }

  ler(request: Request, nome: string): string | null {
    const cookies = (request.cookies ?? {}) as Record<string, unknown>;
    const valor = cookies[nome];
    return typeof valor === 'string' && valor.length > 0 ? valor : null;
  }

  contexto(req: Request): ContextoCliente {
    const userAgent = req.headers['user-agent'];
    return {
      ip: req.ip ?? req.socket?.remoteAddress ?? null,
      userAgent: typeof userAgent === 'string' ? userAgent : null,
      navegadorSecreto: this.ler(req, this.nomeNavegador),
    };
  }

  definirLogin(res: Response, resultado: ResultadoAutenticado): void {
    this.limparSolicitacao(res);
    this.definirNavegador(
      res,
      resultado.navegador.segredo,
      resultado.navegador.expiraEm,
    );
    this.definirSessao(res, resultado.sessao.token, resultado.sessao.expiraEm);
  }

  definirPreauth(res: Response, segredo: string, expiraEm: Date): void {
    this.definir(res, this.nomePreauth, segredo, expiraEm);
  }

  limparPreauth(res: Response): void {
    this.limpar(res, this.nomePreauth);
  }

  definirSolicitacao(res: Response, segredo: string, expiraEm: Date): void {
    this.definir(res, this.nomeSolicitacao, segredo, expiraEm);
  }

  limparSolicitacao(res: Response): void {
    this.limpar(res, this.nomeSolicitacao);
  }

  /** `expiraEm` nulo (ADMIN) usa o teto de cookie persistente, renovado a cada login. */
  definirNavegador(
    res: Response,
    segredo: string,
    expiraEm: Date | null,
  ): void {
    const limite = new Date(Date.now() + MAX_COOKIE_MS);
    const fim = expiraEm && expiraEm < limite ? expiraEm : limite;
    this.definir(res, this.nomeNavegador, segredo, fim);
  }

  definirSessao(res: Response, tokenCru: string, expiraEm: Date): void {
    const assinatura = createHmac('sha256', this.secret)
      .update(tokenCru)
      .digest('base64');
    const nome = this.isProduction
      ? '__Secure-better-auth.session_token'
      : 'better-auth.session_token';
    this.definir(res, nome, `${tokenCru}.${assinatura}`, expiraEm);
  }

  private definir(
    res: Response,
    nome: string,
    valor: string,
    expiraEm: Date,
  ): void {
    res.cookie(nome, valor, {
      httpOnly: true,
      secure: this.isProduction,
      sameSite: 'lax',
      path: '/',
      expires: expiraEm,
    });
  }

  private limpar(res: Response, nome: string): void {
    res.clearCookie(nome, {
      httpOnly: true,
      secure: this.isProduction,
      sameSite: 'lax',
      path: '/',
    });
  }
}
