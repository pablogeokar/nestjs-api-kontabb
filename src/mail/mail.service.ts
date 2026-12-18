import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppLogger } from '../common/logger.service';
import { OBLIGATION_TYPE_LABELS, type ObligationType } from '../common/types';
import { MailLayoutService } from './mail-layout.service';
import { validatorEmail } from './validator-email';

interface SendEmailParams {
  to: string | string[];
  clientName: string;
  documentType: string;
  period: string;
  dueDate?: string | null;
  valor?: string | null;
  parcela?: string | null;
}

export interface OverdueObligationItem {
  tipo: string;
  periodo: string;
  vencimento: string | null;
  valor?: string | null;
}

@Injectable()
export class MailService {
  private readonly apiToken?: string;
  private readonly senderEmail: string;
  private readonly senderName: string;
  private readonly apiUrl: string;
  private readonly portalUrl: string;
  private readonly emailAssetsBaseUrl: string;

  constructor(
    private configService: ConfigService,
    private logger: AppLogger,
    private layout: MailLayoutService,
  ) {
    this.apiToken = this.configService.get<string>('MAILTRAP_API_TOKEN');
    this.senderEmail =
      this.configService.get<string>('MAILTRAP_SENDER_EMAIL') ||
      'no-reply@demomailtrap.com';
    this.senderName =
      this.configService.get<string>('MAILTRAP_SENDER_NAME') ||
      'Kontabb Notificações';
    this.apiUrl =
      this.configService.get<string>('MAILTRAP_API_URL') ||
      'https://send.api.mailtrap.io/api/send';
    this.portalUrl = this.configService.getOrThrow<string>('APP_URL');
    this.emailAssetsBaseUrl =
      this.configService.get<string>('EMAIL_ASSETS_BASE_URL')?.trim() ||
      this.portalUrl;
  }

  async sendDocumentNotificationEmail(
    params: SendEmailParams,
  ): Promise<boolean> {
    const { to, clientName, documentType, period, dueDate, valor, parcela } =
      params;

    if (!this.apiToken) {
      this.logger.warn('mailtrap_not_configured', {
        operation: 'document_notification',
        result: 'skipped',
      });
      return false;
    }

    const documentLabel =
      OBLIGATION_TYPE_LABELS[documentType as ObligationType] || documentType;
    const formattedDueDate = this.formatDueDate(dueDate);
    const recipients = Array.isArray(to)
      ? to.map((email) => ({ email }))
      : [{ email: to }];

    const valorText = valor ? `\nValor: R$ ${valor}` : '';
    const parcelaText = parcela ? `\nParcela: ${parcela}` : '';

    const payload = {
      from: { email: this.senderEmail, name: this.senderName },
      to: recipients,
      subject: `${documentLabel} disponível · Período ${period}`,
      text: `Olá, ${clientName}\n\nUma nova guia de pagamento está disponível na sua área de cliente.\n\nDocumento: ${documentLabel}\nCompetência: ${period}\nVencimento: ${formattedDueDate}${valorText}${parcelaText}\n\nAcesse o portal para baixar: ${this.portalUrl}/cliente\n\nAviso: Nunca enviamos documentos em anexo por e-mail.\n\n—\nKontabb · Contabilidade Borges`,
      html: this.buildDocumentNotificationHtml({
        clientName,
        documentLabel,
        period,
        formattedDueDate,
        valor,
        parcela,
      }),
    };

    return this.sendEmail(payload, 'document_notification');
  }

  /**
   * Avisa o cliente de que o pagamento de uma guia, antes baixado, foi
   * estornado e que a guia voltou à lista de documentos pendentes. Melhor
   * esforço; nunca inclui o motivo interno informado pela equipe.
   */
  async sendPagamentoEstornadoEmail(params: {
    to: string | string[];
    clientName: string;
    documentType: string;
    period: string;
    dueDate?: string | null;
    valor?: string | null;
    parcela?: string | null;
  }): Promise<boolean> {
    if (!this.apiToken) {
      this.logger.warn('mailtrap_not_configured', {
        operation: 'pagamento_estornado',
        result: 'skipped',
      });
      return false;
    }
    const recipients = (Array.isArray(params.to) ? params.to : [params.to])
      .map((email) => email.trim())
      .filter(Boolean)
      .map((email) => ({ email }));
    if (recipients.length === 0) return false;

    const esc = (s: string) =>
      s
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    const documentLabel =
      OBLIGATION_TYPE_LABELS[params.documentType as ObligationType] ||
      params.documentType;
    const vencimento = this.formatDueDate(params.dueDate);
    const link = `${this.portalUrl.replace(/\/+$/, '')}/cliente`;
    const linhas = [
      `Documento: ${documentLabel}`,
      `Competência: ${params.period}`,
      `Vencimento: ${vencimento}`,
      ...(params.valor
        ? [`Valor: R$ ${this.formatCurrency(params.valor)}`]
        : []),
      ...(params.parcela ? [`Parcela: ${params.parcela}`] : []),
    ];
    const aviso =
      'O pagamento anteriormente informado para a guia abaixo foi estornado pela contabilidade. A guia voltou para a lista de documentos pendentes e o comprovante associado, se houver, foi removido.';
    const bodyContent = `
      <p style="margin:0 0 16px;font-size:20px;font-weight:700;color:#0B1F3A;">Olá, ${esc(params.clientName)}</p>
      <p style="margin:0 0 16px;color:#5F6B7A;line-height:1.6;">${esc(aviso)}</p>
      <p style="margin:0 0 16px;color:#0B1F3A;line-height:1.8;">${linhas.map(esc).join('<br>')}</p>
      <p style="margin:0 0 16px;color:#5F6B7A;line-height:1.6;">Caso o pagamento tenha sido realizado, informe-o novamente pelo painel, anexando o comprovante correto.</p>
      <p style="margin:0;"><a href="${esc(link)}" style="font-size:15px;font-weight:600;color:#1456A3;text-decoration:none;">Acessar o painel</a></p>
    `;
    const payload = {
      from: { email: this.senderEmail, name: this.senderName },
      to: recipients,
      subject: `Pagamento estornado · ${documentLabel} · Período ${params.period}`,
      text: `Olá, ${params.clientName}\n\n${aviso}\n\n${linhas.join('\n')}\n\nCaso o pagamento tenha sido realizado, informe-o novamente pelo painel, anexando o comprovante correto.\n\nAcesse o painel: ${link}\n\nAviso: Nunca enviamos documentos em anexo por e-mail.\n\n—\nKontabb · Contabilidade Borges`,
      html: this.layout.wrap(bodyContent),
    };
    return this.sendEmail(payload, 'pagamento_estornado');
  }

  /**
   * Avisa o cliente de que a fatura de prestação de serviços está disponível
   * para consulta na Área do Cliente (sem anexos).
   */
  async sendFaturaDisponivelEmail(params: {
    to: string | string[];
    clientName: string;
    numero: string;
    competencia: string;
    dataVencimento: string;
    valorLiquido: string;
    decimoTerceiro: boolean;
  }): Promise<boolean> {
    const {
      to,
      clientName,
      numero,
      competencia,
      dataVencimento,
      valorLiquido,
      decimoTerceiro,
    } = params;
    if (!this.apiToken) {
      this.logger.warn('mailtrap_not_configured', {
        operation: 'fatura_disponivel',
        result: 'skipped',
      });
      return false;
    }
    const recipients = (Array.isArray(to) ? to : [to])
      .map((email) => email.trim())
      .filter(Boolean)
      .map((email) => ({ email }));
    if (recipients.length === 0) return false;
    const vencimento = this.formatDueDate(dataVencimento);
    const valor = this.formatCurrency(valorLiquido);
    const link = `${this.portalUrl.replace(/\/+$/, '')}/cliente/financeiro`;
    const cobranca = decimoTerceiro
      ? 'da 13ª mensalidade'
      : 'de prestação de serviços contábeis';
    const payload = {
      from: { email: this.senderEmail, name: this.senderName },
      to: recipients,
      subject: `Fatura disponível · ${decimoTerceiro ? '13ª mensalidade · ' : ''}Competência ${competencia}`,
      text: `Olá, ${clientName}\n\nA fatura ${cobranca} está disponível para consulta na Área do Cliente.\n\nFatura: ${numero}\nCompetência: ${competencia}\nVencimento: ${vencimento}\nValor total: R$ ${valor}\n\nAcesse a Área do Cliente para consultar: ${link}\n\nAviso: Nunca enviamos documentos em anexo por e-mail.\n\n—\nKontabb · Contabilidade Borges`,
      html: this.buildFaturaDisponivelHtml({
        clientName,
        cobranca,
        numero,
        competencia,
        vencimento,
        valor,
        link,
      }),
    };
    return this.sendEmail(payload, 'fatura_disponivel');
  }

  /**
   * Confirma o pagamento (total ou parcial) de uma fatura e informa que o
   * recibo está disponível nos detalhes da fatura, no painel financeiro.
   */
  async sendPagamentoFaturaEmail(params: {
    to: string | string[];
    clientName: string;
    numero: string;
    competencia: string;
    dataPagamento: string;
    valorRecebido: string;
    quitada: boolean;
    saldoAberto: string;
  }): Promise<boolean> {
    const {
      to,
      clientName,
      numero,
      competencia,
      dataPagamento,
      valorRecebido,
      quitada,
      saldoAberto,
    } = params;
    if (!this.apiToken) {
      this.logger.warn('mailtrap_not_configured', {
        operation: 'pagamento_fatura',
        result: 'skipped',
      });
      return false;
    }
    const recipients = (Array.isArray(to) ? to : [to])
      .map((email) => email.trim())
      .filter(Boolean)
      .map((email) => ({ email }));
    if (recipients.length === 0) return false;
    const data = this.formatDueDate(dataPagamento);
    const recebido = this.formatCurrency(valorRecebido);
    const saldo = this.formatCurrency(saldoAberto);
    const link = `${this.portalUrl.replace(/\/+$/, '')}/cliente/financeiro`;
    const situacao = quitada
      ? 'Fatura quitada'
      : `Pagamento parcial · saldo em aberto R$ ${saldo}`;
    const payload = {
      from: { email: this.senderEmail, name: this.senderName },
      to: recipients,
      subject: quitada
        ? `Pagamento confirmado · Fatura ${numero} quitada`
        : `Pagamento parcial confirmado · Fatura ${numero}`,
      text: `Olá, ${clientName}\n\nRecebemos o seu pagamento da fatura de prestação de serviços contábeis.\n\nFatura: ${numero}\nCompetência: ${competencia}\nData do pagamento: ${data}\nValor recebido: R$ ${recebido}\nSituação: ${situacao}\n\nO recibo está disponível no painel Financeiro: acesse os detalhes da fatura em ${link}\n\nAviso: Nunca enviamos documentos em anexo por e-mail.\n\n—\nKontabb · Contabilidade Borges`,
      html: this.buildPagamentoFaturaHtml({
        clientName,
        numero,
        competencia,
        data,
        recebido,
        situacao,
        quitada,
        link,
      }),
    };
    return this.sendEmail(payload, 'pagamento_fatura');
  }

  /**
   * Send password reset email with a link containing the token.
   */
  async sendPasswordResetEmail(params: {
    to: string;
    resetLink: string;
  }): Promise<boolean> {
    const { to, resetLink } = params;

    if (!this.apiToken) {
      this.logger.warn('mailtrap_not_configured', {
        operation: 'password_reset',
        result: 'skipped',
      });
      return false;
    }

    const esc = (s: string) =>
      s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const bodyContent = `
      <p style="font-size:20px;font-weight:700;color:#0B1F3A;">Redefinição de Senha</p>
      <p style="color:#5F6B7A;line-height:1.6;">Recebemos uma solicitação para redefinir sua senha no Kontabb. Clique no botão abaixo para criar uma nova senha:</p>
      <p style="text-align:center;margin:32px 0;">
        <a href="${esc(resetLink)}" style="display:inline-block;background:#1456A3;color:#fff;padding:14px 36px;border-radius:8px;text-decoration:none;font-weight:600;">Redefinir Senha</a>
      </p>
      <p style="color:#8896A6;font-size:13px;">Este link expira em 1 hora. Se você não solicitou essa alteração, ignore este e-mail.</p>
    `;

    const payload = {
      from: { email: this.senderEmail, name: this.senderName },
      to: [{ email: to }],
      subject: 'Redefinição de Senha — Kontabb',
      text: `Olá,\n\nRecebemos uma solicitação para redefinir sua senha na Kontabb.\n\nClique no link abaixo para criar uma nova senha:\n${resetLink}\n\nEste link expira em 1 hora.\n\nSe você não solicitou essa alteração, ignore este e-mail.\n\n—\nKontabb · Contabilidade Borges`,
      html: this.layout.wrap(bodyContent),
    };

    return this.sendEmail(payload, 'password_reset');
  }

  /**
   * Aviso de segurança de navegadores/autenticador. Texto fixo escolhido pelo
   * chamador: nunca inclui códigos, convites nem tokens. Melhor esforço.
   */
  async sendSecurityNoticeEmail(params: {
    to: string | string[];
    assunto: string;
    texto: string;
  }): Promise<boolean> {
    const recipients = (Array.isArray(params.to) ? params.to : [params.to])
      .map((email) => email.trim())
      .filter((email) => email.length > 0);
    if (recipients.length === 0) return false;
    if (!this.apiToken) {
      this.logger.warn('mailtrap_not_configured', {
        operation: 'security_notice',
        result: 'skipped',
      });
      return false;
    }
    const esc = (s: string) =>
      s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const bodyContent = `
      <p style="font-size:20px;font-weight:700;color:#0B1F3A;">${esc(params.assunto)}</p>
      <p style="color:#5F6B7A;line-height:1.6;">${esc(params.texto).replace(/\n/g, '<br>')}</p>
      <p style="color:#8896A6;font-size:13px;">Se você não reconhece esta atividade, avise um administrador do Kontabb imediatamente.</p>
    `;
    const payload = {
      from: { email: this.senderEmail, name: this.senderName },
      to: recipients.map((email) => ({ email })),
      subject: `${params.assunto} — Kontabb`,
      text: `${params.texto}\n\nSe você não reconhece esta atividade, avise um administrador do Kontabb imediatamente.\n\n—\nKontabb · Contabilidade Borges`,
      html: this.layout.wrap(bodyContent),
    };
    return this.sendEmail(payload, 'security_notice');
  }

  /**
   * Aviso ao titular de que um navegador foi cadastrado, com o link "não fui
   * eu". O token vai só no fragmento do link (nunca chega a servidor, log ou
   * Referer) e nunca é registrado em log. Melhor esforço.
   */
  async sendNovoNavegadorEmail(params: {
    to: string;
    nomeNavegador: string;
    quando: Date;
    ip: string | null;
    userAgent: string | null;
    token: string;
  }): Promise<boolean> {
    const to = params.to.trim();
    if (!to) return false;
    if (!this.apiToken) {
      this.logger.warn('mailtrap_not_configured', {
        operation: 'novo_navegador',
        result: 'skipped',
      });
      return false;
    }
    const esc = (s: string) =>
      s
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    const base = this.portalUrl.replace(/\/+$/, '');
    const link = `${base}/nao-fui-eu#t=${encodeURIComponent(params.token)}`;
    const quando = params.quando.toISOString().replace('T', ' ').slice(0, 19);
    const detalhes = [
      `Navegador: ${params.nomeNavegador}`,
      `Data (UTC): ${quando}`,
      `Endereço IP: ${params.ip ?? 'não informado'}`,
      `Aparelho: ${params.userAgent?.slice(0, 200) ?? 'não informado'}`,
    ];
    const aviso =
      'Um novo navegador foi cadastrado como confiável na sua conta no Kontabb.';
    const bodyContent = `
      <p style="font-size:20px;font-weight:700;color:#0B1F3A;">Novo navegador cadastrado</p>
      <p style="color:#5F6B7A;line-height:1.6;">${esc(aviso)}</p>
      <ul style="color:#5F6B7A;line-height:1.6;">${detalhes
        .map((linha) => `<li>${esc(linha)}</li>`)
        .join('')}</ul>
      <p style="color:#5F6B7A;line-height:1.6;">Se foi você, nada precisa ser feito. Se não foi você, <a href="${esc(link)}">clique aqui para a página "não fui eu"</a>.</p>
    `;
    const payload = {
      from: { email: this.senderEmail, name: this.senderName },
      to: [{ email: to }],
      subject: 'Novo navegador cadastrado — Kontabb',
      text: `${aviso}\n\n${detalhes.join('\n')}\n\nSe foi você, nada precisa ser feito. Se não foi você, abra o link e confirme: ${link}\n\n—\nKontabb · Contabilidade Borges`,
      html: this.layout.wrap(bodyContent),
    };
    return this.sendEmail(payload, 'novo_navegador');
  }

  /**
   * Código de verificação da ativação da proteção de CLIENTE. O código vai só
   * no corpo do e-mail e nunca é registrado em log. Melhor esforço.
   */
  async sendCodigoVerificacaoEmail(params: {
    to: string;
    codigo: string;
    validadeMinutos: number;
  }): Promise<boolean> {
    const to = params.to.trim();
    if (!to) return false;
    if (!this.apiToken) {
      this.logger.warn('mailtrap_not_configured', {
        operation: 'codigo_verificacao',
        result: 'skipped',
      });
      return false;
    }
    const esc = (s: string) =>
      s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const aviso = `Use o código abaixo para confirmar a proteção da sua conta no sistema Kontabb. Ele vale por ${params.validadeMinutos} minutos e só pode ser usado uma vez.`;
    const bodyContent = `
      <p style="font-size:20px;font-weight:700;color:#0B1F3A;">Código de verificação</p>
      <p style="color:#5F6B7A;line-height:1.6;">${esc(aviso)}</p>
      <p style="font-size:28px;font-weight:700;letter-spacing:4px;color:#0B1F3A;">${esc(params.codigo)}</p>
      <p style="color:#8896A6;font-size:13px;">Se você não pediu este código, ignore este e-mail e avise o escritório.</p>
    `;
    const payload = {
      from: { email: this.senderEmail, name: this.senderName },
      to: [{ email: to }],
      subject: 'Código de verificação — Kontabb',
      text: `${aviso}\n\nCódigo: ${params.codigo}\n\nSe você não pediu este código, ignore este e-mail e avise o escritório.\n\n—\nKontabb · Contabilidade Borges`,
      html: this.layout.wrap(bodyContent),
    };
    return this.sendEmail(payload, 'codigo_verificacao');
  }

  /**
   * Instruções para o usuário da empresa que passou a exigir a proteção da
   * conta. Texto fixo e link para o login, sem código nem token. Melhor esforço.
   */
  async sendInstrucoesProtecaoEmail(params: { to: string }): Promise<boolean> {
    const to = params.to.trim();
    if (!to) return false;
    if (!this.apiToken) {
      this.logger.warn('mailtrap_not_configured', {
        operation: 'instrucoes_protecao',
        result: 'skipped',
      });
      return false;
    }
    const esc = (s: string) =>
      s
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    const link = `${this.portalUrl.replace(/\/+$/, '')}/login`;
    const aviso =
      'O escritório passou a exigir a proteção extra da sua conta no sistema Kontabb. No próximo acesso, o sistema vai pedir a confirmação por código enviado a este e-mail e a configuração de um aplicativo autenticador. Guarde os códigos de recuperação que serão exibidos ao final.';
    const bodyContent = `
      <p style="font-size:20px;font-weight:700;color:#0B1F3A;">Proteção extra da sua conta</p>
      <p style="color:#5F6B7A;line-height:1.6;">${esc(aviso)}</p>
      <p style="color:#5F6B7A;line-height:1.6;"><a href="${esc(link)}">Acessar o Kontabb</a></p>
    `;
    const payload = {
      from: { email: this.senderEmail, name: this.senderName },
      to: [{ email: to }],
      subject: 'Proteção extra da sua conta — Kontabb',
      text: `${aviso}\n\nAcesse: ${link}\n\n—\nKontabb · Contabilidade Borges`,
      html: this.layout.wrap(bodyContent),
    };
    return this.sendEmail(payload, 'instrucoes_protecao');
  }

  /**
   * Send notification when a payroll document (folha de pagamento) is uploaded via the RH module.
   */
  async sendFolhaPagamentoNotificationEmail(params: {
    to: string | string[];
    clientName: string;
    competencia: string;
    totalFuncionarios: number;
    totalLiquido: string;
  }): Promise<boolean> {
    const { to, clientName, competencia, totalFuncionarios, totalLiquido } =
      params;

    if (!this.apiToken) {
      this.logger.warn('mailtrap_not_configured', {
        operation: 'folha_pagamento_notification',
        result: 'skipped',
      });
      return false;
    }

    const recipients = Array.isArray(to)
      ? to.map((email) => ({ email }))
      : [{ email: to }];

    if (recipients.length === 0) return false;

    const payload = {
      from: { email: this.senderEmail, name: this.senderName },
      to: recipients,
      subject: `Folha de Pagamento disponível · Competência ${competencia}`,
      text: `Olá, ${clientName}\n\nSua folha de pagamento referente à competência ${competencia} está disponível na área de RH do portal.\n\nResumo:\n• Competência: ${competencia}\n• Total de funcionários: ${totalFuncionarios}\n• Total líquido: R$ ${this.formatCurrency(totalLiquido)}\n\nAcesse o portal para consultar: ${this.portalUrl}/cliente\n\nAviso: Nunca enviamos documentos em anexo por e-mail.\n\n—\nKontabb · Contabilidade Borges`,
      html: this.buildFolhaPagamentoHtml({
        clientName,
        competencia,
        totalFuncionarios,
        totalLiquido,
      }),
    };

    return this.sendEmail(payload, 'folha_pagamento_notification');
  }

  /**
   * Send notification when a 13th-salary document (adiantamento / 1ª parcela or
   * 2ª parcela) is uploaded via the RH module. Multi-employee like the monthly
   * payroll.
   */
  async sendFolhaComplementarNotificationEmail(params: {
    tipo: 'ADIANTAMENTO_13' | 'DECIMO_TERCEIRO_2' | 'ADIANTAMENTO_SALARIAL';
    to: string | string[];
    clientName: string;
    competencia: string;
    totalFuncionarios: number;
    totalLiquido: string;
  }): Promise<boolean> {
    const {
      tipo,
      to,
      clientName,
      competencia,
      totalFuncionarios,
      totalLiquido,
    } = params;
    const textos = {
      ADIANTAMENTO_13: {
        titulo: 'Adiantamento do 13º Salário',
        sujeito: 'O adiantamento do 13º salário',
        operation: 'adiantamento13_notification',
      },
      DECIMO_TERCEIRO_2: {
        titulo: '2ª parcela do 13º Salário',
        sujeito: 'A 2ª parcela do 13º salário',
        operation: 'decimo_terceiro_2_notification',
      },
      ADIANTAMENTO_SALARIAL: {
        titulo: 'Adiantamento Salarial',
        sujeito: 'O adiantamento salarial',
        operation: 'adiantamento_salarial_notification',
      },
    }[tipo];
    const { titulo, sujeito, operation } = textos;
    if (!this.apiToken) {
      this.logger.warn('mailtrap_not_configured', {
        operation,
        result: 'skipped',
      });
      return false;
    }

    const recipients = Array.isArray(to)
      ? to.map((email) => ({ email }))
      : [{ email: to }];

    if (recipients.length === 0) return false;

    const payload = {
      from: { email: this.senderEmail, name: this.senderName },
      to: recipients,
      subject: `${titulo} disponível · Competência ${competencia}`,
      text: `Olá, ${clientName}\n\n${sujeito} referente à competência ${competencia} está disponível na área de RH do portal.\n\nResumo:\n• Competência: ${competencia}\n• Total de funcionários: ${totalFuncionarios}\n• Total líquido: R$ ${this.formatCurrency(totalLiquido)}\n\nAcesse o portal para consultar: ${this.portalUrl}/cliente\n\nAviso: Nunca enviamos documentos em anexo por e-mail.\n\n—\nKontabb · Contabilidade Borges`,
      html: this.buildFolhaComplementarHtml({
        titulo,
        introducao: `${sujeito} está disponível para consulta na área de RH do portal.`,
        clientName,
        competencia,
        totalFuncionarios,
        totalLiquido,
      }),
    };

    return this.sendEmail(payload, operation);
  }

  async sendFeriasNotificationEmail(params: {
    to: string | string[];
    clientName: string;
    funcionarioNome: string;
    competencia: string;
    periodoGozo: string;
    totalLiquido: string;
  }): Promise<boolean> {
    const {
      to,
      clientName,
      funcionarioNome,
      competencia,
      periodoGozo,
      totalLiquido,
    } = params;

    if (!this.apiToken) {
      this.logger.warn('mailtrap_not_configured', {
        operation: 'ferias_notification',
        result: 'skipped',
      });
      return false;
    }

    const recipients = Array.isArray(to)
      ? to.map((email) => ({ email }))
      : [{ email: to }];

    if (recipients.length === 0) return false;

    const payload = {
      from: { email: this.senderEmail, name: this.senderName },
      to: recipients,
      subject: `Recibo de Férias disponível · ${funcionarioNome}`,
      text: `Olá, ${clientName}\n\nO recibo de férias do colaborador ${funcionarioNome} referente ao período ${periodoGozo} (${competencia}) está disponível na área de RH do portal.\n\nResumo:\n• Colaborador: ${funcionarioNome}\n• Período de gozo: ${periodoGozo}\n• Total líquido: R$ ${this.formatCurrency(totalLiquido)}\n\nAcesse o portal para consultar e baixar o documento: ${this.portalUrl}/cliente\n\nAviso: Nunca enviamos documentos em anexo por e-mail.\n\n—\nKontabb · Contabilidade Borges`,
      html: this.buildFeriasHtml({
        clientName,
        funcionarioNome,
        competencia,
        periodoGozo,
        totalLiquido,
      }),
    };

    return this.sendEmail(payload, 'ferias_notification');
  }

  async sendRescisaoNotificationEmail(params: {
    to: string | string[];
    clientName: string;
    funcionarioNome: string;
    dataDesligamento: string;
    totalLiquido: string;
  }): Promise<boolean> {
    const { to, clientName, funcionarioNome, dataDesligamento, totalLiquido } =
      params;

    if (!this.apiToken) {
      this.logger.warn('mailtrap_not_configured', {
        operation: 'rescisao_notification',
        result: 'skipped',
      });
      return false;
    }

    const recipients = Array.isArray(to)
      ? to.map((email) => ({ email }))
      : [{ email: to }];

    if (recipients.length === 0) return false;

    const payload = {
      from: { email: this.senderEmail, name: this.senderName },
      to: recipients,
      subject: `Rescisão de contrato disponível · ${funcionarioNome}`,
      text: `Olá, ${clientName}\n\nA rescisão do colaborador ${funcionarioNome} (desligamento em ${dataDesligamento}) está disponível na área de RH do portal.\n\nResumo:\n• Colaborador: ${funcionarioNome}\n• Data de desligamento: ${dataDesligamento}\n• Total líquido da rescisão: R$ ${this.formatCurrency(totalLiquido)}\n\nAcesse o portal para consultar e baixar o TRCT e os demais documentos: ${this.portalUrl}/cliente\n\nAviso: Nunca enviamos documentos em anexo por e-mail.\n\n—\nKontabb · Contabilidade Borges`,
      html: this.buildRescisaoHtml({
        clientName,
        funcionarioNome,
        dataDesligamento,
        totalLiquido,
      }),
    };

    return this.sendEmail(payload, 'rescisao_notification');
  }

  async sendWelcomeEmail(params: {
    to: string | string[];
    clientName: string;
    loginIdentifier: string;
    loginEmail?: string;
    provisionalPassword: string;
    panelUrl?: string;
  }): Promise<boolean> {
    const { to, clientName, loginIdentifier, loginEmail, provisionalPassword } =
      params;

    if (!this.apiToken) {
      this.logger.warn('mailtrap_not_configured', {
        operation: 'welcome_email',
        result: 'skipped',
      });
      return false;
    }

    const recipients = (Array.isArray(to) ? to : [to])
      .map((email) => email.trim())
      .filter(Boolean)
      .map((email) => ({ email }));
    if (!recipients.length) {
      this.logger.warn('welcome_email_without_recipients', {
        operation: 'welcome_email',
        result: 'skipped',
      });
      return false;
    }

    const panelUrl =
      params.panelUrl ?? `${this.portalUrl.replace(/\/+$/, '')}/cliente`;
    const loginEmailText = loginEmail
      ? `\nE-mail técnico de acesso: ${loginEmail}`
      : '';
    const payload = {
      from: { email: this.senderEmail, name: this.senderName },
      to: recipients,
      subject: 'Bem-vindo(a) à Kontabb · Acesso ao seu painel',
      text: `Olá, ${clientName}\n\nBem-vindo(a) à Kontabb. Seu painel do cliente reúne obrigações, folhas de pagamento e o acompanhamento da sua rotina contábil.\n\nAcesse o painel: ${panelUrl}\nIdentificador de login: ${loginIdentifier}${loginEmailText}\nSenha provisória: ${provisionalPassword}\n\nNo primeiro acesso, será obrigatório trocar a senha provisória por uma senha nova e segura.\n\nConte com a nossa equipe sempre que precisar.\n\n—\nKontabb · Contabilidade Borges`,
      html: this.buildWelcomeHtml({
        clientName,
        loginIdentifier,
        loginEmail,
        provisionalPassword,
        panelUrl,
      }),
    };

    return this.sendEmail(payload, 'welcome_email');
  }

  /**
   * Aviso de obrigações com status VENCIDO, orientando o cliente a informar
   * os pagamentos pelo painel.
   */
  async sendOverdueObligationsEmail(params: {
    to: string | string[];
    clientName: string;
    obligations: OverdueObligationItem[];
    panelUrl?: string;
  }): Promise<boolean> {
    const { clientName, obligations } = params;

    if (!this.apiToken) {
      this.logger.warn('mailtrap_not_configured', {
        operation: 'overdue_obligations_email',
        result: 'skipped',
      });
      return false;
    }

    const recipients = (Array.isArray(params.to) ? params.to : [params.to])
      .map((email) => email.trim())
      .filter(Boolean)
      .map((email) => ({ email }));
    if (!recipients.length || !obligations.length) {
      this.logger.warn('overdue_obligations_email_without_data', {
        operation: 'overdue_obligations_email',
        result: 'skipped',
      });
      return false;
    }

    const panelUrl =
      params.panelUrl ?? `${this.portalUrl.replace(/\/+$/, '')}/cliente`;
    const listText = obligations
      .map(
        (item) =>
          `• ${OBLIGATION_TYPE_LABELS[item.tipo as ObligationType] || item.tipo} · Competência ${item.periodo} · Vencimento ${this.formatDueDate(item.vencimento)}${item.valor ? ` · R$ ${this.formatCurrency(item.valor)}` : ''}`,
      )
      .join('\n');

    const payload = {
      from: { email: this.senderEmail, name: this.senderName },
      to: recipients,
      subject: 'Obrigações vencidas no sistema · Informe seus pagamentos',
      text: `Olá, ${clientName}\n\nConstam no sistema informações de obrigações vencidas. Isso não significa, necessariamente, que o pagamento não foi realizado: significa que o pagamento não foi informado através do sistema.\n\nObrigações vencidas:\n${listText}\n\nÉ importante que você informe à contabilidade, em tempo hábil, que o pagamento foi realizado. Assim, a baixa nos lançamentos contábeis é mais ágil e você ainda ajuda o seu controle interno de obrigações pendentes.\n\nEventualmente, o contador poderá consultar sites governamentais e realizar algumas baixas para agilizar o processo, mas essa não é a recomendação.\n\nAcesse o painel: ${panelUrl}\n\n—\nKontabb · Contabilidade Borges`,
      html: this.buildOverdueObligationsHtml({
        clientName,
        obligations,
        panelUrl,
      }),
    };

    return this.sendEmail(payload, 'overdue_obligations_email');
  }

  // ──────────────────────────────────────────────
  // Private helpers
  // ──────────────────────────────────────────────

  private async sendEmail(
    payload: Record<string, unknown>,
    operation: string,
  ): Promise<boolean> {
    try {
      const response = await fetch(this.apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiToken}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      });

      if (!response.ok) {
        this.logger.error(
          'mailtrap_request_failed',
          new Error(`MAILTRAP_HTTP_${response.status}`),
          { operation, result: 'failed' },
        );
        return false;
      }

      this.logger.info('mailtrap_request_completed', {
        operation,
        result: 'success',
      });
      return true;
    } catch (error) {
      this.logger.error('mailtrap_request_failed', error, {
        operation,
        result: 'failed',
      });
      return false;
    }
  }

  private formatDueDate(isoDate?: string | null): string {
    if (!isoDate) return 'Não informado';
    try {
      const [year, month, day] = isoDate.split('-');
      if (!year || !month || !day) return isoDate;
      return `${day}/${month}/${year}`;
    } catch {
      return isoDate;
    }
  }

  /**
   * Formats a numeric string as BRL currency: "12345.67" → "12.345,67"
   */
  private formatCurrency(value: string): string {
    const num = parseFloat(value);
    if (isNaN(num)) return value;
    return num.toLocaleString('pt-BR', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }

  private buildWelcomeHtml(params: {
    clientName: string;
    loginIdentifier: string;
    loginEmail?: string;
    provisionalPassword: string;
    panelUrl: string;
  }): string {
    const {
      clientName,
      loginIdentifier,
      loginEmail,
      provisionalPassword,
      panelUrl,
    } = params;
    const esc = (value: string) =>
      value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    const loginEmailRow = loginEmail
      ? `<tr>
          <td style="padding:0 0 16px;">
            <span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">E-mail técnico</span><br>
            <span style="font-size:15px;font-weight:600;color:#0B1F3A;">${esc(loginEmail)}</span>
          </td>
        </tr>`
      : '';
    const feature = (params: {
      title: string;
      description: string;
      image: string;
      alt: string;
    }) => `
      <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:28px 0 0;">
        <tr>
          <td style="padding:0;">
            <p style="margin:0 0 8px;font-size:16px;font-weight:700;color:#0B1F3A;">${params.title}</p>
            <p style="margin:0 0 14px;color:#5F6B7A;line-height:1.6;">${params.description}</p>
            <img
              src="${esc(this.emailAssetUrl(params.image))}"
              alt="${params.alt}"
              width="508"
              style="display:block;max-width:100%;height:auto;border:0;"
            />
          </td>
        </tr>
      </table>`;

    const bodyContent = `
      <p style="margin:0 0 16px;font-size:20px;font-weight:700;color:#0B1F3A;">Olá, ${esc(clientName)}</p>
      <p style="margin:0;color:#5F6B7A;line-height:1.6;">Seja bem-vindo(a) à Kontabb. No seu painel do cliente, você acompanha obrigações, documentos e informações importantes da sua rotina contábil em um só lugar.</p>

      <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0;background:#f5f7fa;border:1px solid #e8ecf2;border-radius:12px;">
        <tr>
          <td style="padding:24px;">
            <p style="margin:0 0 18px;font-size:16px;font-weight:700;color:#0B1F3A;">Como acessar seu painel</p>
            <table width="100%" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td style="padding:0 0 16px;">
                  <span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Endereço</span><br>
                  <a href="${esc(panelUrl)}" style="font-size:15px;font-weight:600;color:#1456A3;text-decoration:none;">${esc(panelUrl)}</a>
                </td>
              </tr>
              <tr>
                <td style="padding:0 0 16px;">
                  <span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Identificador de login</span><br>
                  <span style="font-size:15px;font-weight:600;color:#0B1F3A;">${esc(loginIdentifier)}</span>
                </td>
              </tr>
              ${loginEmailRow}
              <tr>
                <td>
                  <span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Senha provisória</span><br>
                  <span style="display:inline-block;margin-top:4px;padding:8px 12px;background:#ffffff;border:1px solid #dce4ee;border-radius:6px;font-size:18px;font-weight:700;color:#0B1F3A;letter-spacing:1px;">${esc(provisionalPassword)}</span>
                </td>
              </tr>
            </table>
          </td>
        </tr>
      </table>

      <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 4px;background:#fff7e6;border:1px solid #f2d59c;border-radius:10px;">
        <tr>
          <td style="padding:16px 18px;color:#5F6B7A;line-height:1.6;">
            <strong style="color:#0B1F3A;">Importante no primeiro acesso:</strong> depois de entrar com a senha provisória, o sistema pedirá que você defina uma senha nova e segura. Essa etapa é obrigatória para continuar.
          </td>
        </tr>
      </table>

      <p style="margin:28px 0 0;font-size:18px;font-weight:700;color:#0B1F3A;">Conheça o painel</p>
      ${feature({
        title: 'Acesso à área do cliente',
        description:
          'Entre com seu identificador e senha para acompanhar todas as informações da sua empresa.',
        image: 'login_area_do_cliente.jpg',
        alt: 'Tela de login da área do cliente Kontabb',
      })}
      ${feature({
        title: 'Obrigações',
        description:
          'Consulte as obrigações disponíveis, seus vencimentos e os documentos necessários para cada competência.',
        image: 'painel_do_cliente_obrigacoes.jpg',
        alt: 'Painel de obrigações do cliente Kontabb',
      })}
      ${feature({
        title: 'Folhas de pagamento',
        description:
          'Acesse as folhas de pagamento e os documentos relacionados à sua equipe sempre que precisar.',
        image: 'painel_do_cliente_folhas_de_pagamento.jpg',
        alt: 'Painel de folhas de pagamento do cliente Kontabb',
      })}
      ${feature({
        title: 'Quitação de obrigações',
        description:
          'Informe pagamentos pelo painel para manter o acompanhamento das suas obrigações atualizado.',
        image: 'modal_quitar_pagamento.jpg',
        alt: 'Modal para informar a quitação de uma obrigação no Kontabb',
      })}

      <p style="margin:32px 0;text-align:center;">
        <a href="${esc(panelUrl)}" style="display:inline-block;background:#1456A3;color:#fff;padding:14px 36px;border-radius:8px;text-decoration:none;font-weight:600;">Acessar o painel</a>
      </p>
      <p style="margin:0;color:#5F6B7A;line-height:1.6;">Se precisar de ajuda, conte com a nossa equipe. Estamos à disposição para apoiar você no uso do painel.</p>
    `;

    return this.layout.wrap(bodyContent);
  }

  private buildOverdueObligationsHtml(params: {
    clientName: string;
    obligations: OverdueObligationItem[];
    panelUrl: string;
  }): string {
    const { clientName, obligations, panelUrl } = params;
    const esc = (value: string) =>
      value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    const rows = obligations
      .map((item) => {
        const label =
          OBLIGATION_TYPE_LABELS[item.tipo as ObligationType] || item.tipo;
        const valor = item.valor
          ? `R$ ${this.formatCurrency(item.valor)}`
          : '—';
        return `<tr>
          <td style="padding:10px 12px;border-top:1px solid #e8ecf2;font-size:14px;font-weight:600;color:#0B1F3A;">${esc(label)}</td>
          <td style="padding:10px 12px;border-top:1px solid #e8ecf2;font-size:14px;color:#5F6B7A;">${esc(item.periodo)}</td>
          <td style="padding:10px 12px;border-top:1px solid #e8ecf2;font-size:14px;color:#B42318;font-weight:600;">${esc(this.formatDueDate(item.vencimento))}</td>
          <td style="padding:10px 12px;border-top:1px solid #e8ecf2;font-size:14px;color:#5F6B7A;text-align:right;">${esc(valor)}</td>
        </tr>`;
      })
      .join('');

    const feature = (p: {
      title: string;
      description: string;
      image: string;
      alt: string;
    }) => `
      <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:28px 0 0;">
        <tr>
          <td style="padding:0;">
            <p style="margin:0 0 8px;font-size:16px;font-weight:700;color:#0B1F3A;">${p.title}</p>
            <p style="margin:0 0 14px;color:#5F6B7A;line-height:1.6;">${p.description}</p>
            <img src="${esc(this.emailAssetUrl(p.image))}" alt="${p.alt}" width="508" style="display:block;max-width:100%;height:auto;border:0;" />
          </td>
        </tr>
      </table>`;

    const bodyContent = `
      <p style="margin:0 0 16px;font-size:20px;font-weight:700;color:#0B1F3A;">Olá, ${esc(clientName)}</p>
      <p style="margin:0 0 16px;color:#5F6B7A;line-height:1.6;">Constam no sistema informações de <strong>obrigações vencidas</strong>. Isso não significa, necessariamente, que o pagamento não foi realizado, e sim que o pagamento <strong>não foi informado através do sistema</strong>.</p>

      <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:20px 0;background:#f5f7fa;border:1px solid #e8ecf2;border-radius:12px;">
        <tr>
          <td style="padding:20px 12px 8px;">
            <p style="margin:0 0 8px 12px;font-size:16px;font-weight:700;color:#0B1F3A;">Obrigações vencidas</p>
            <table width="100%" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td style="padding:6px 12px;font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Obrigação</td>
                <td style="padding:6px 12px;font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Competência</td>
                <td style="padding:6px 12px;font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Vencimento</td>
                <td style="padding:6px 12px;font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;text-align:right;">Valor</td>
              </tr>
              ${rows}
            </table>
          </td>
        </tr>
      </table>

      <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 4px;background:#fff7e6;border:1px solid #f2d59c;border-radius:10px;">
        <tr>
          <td style="padding:16px 18px;color:#5F6B7A;line-height:1.6;">
            <strong style="color:#0B1F3A;">Por que informar o pagamento?</strong> Ao enviar à contabilidade a informação de que o pagamento foi realizado, você agiliza a baixa nos lançamentos contábeis e, ao mesmo tempo, ajuda no seu controle interno de obrigações pendentes.
          </td>
        </tr>
      </table>

      <p style="margin:20px 0 0;color:#5F6B7A;line-height:1.6;">De forma esporádica, o contador poderá consultar sites governamentais e realizar algumas baixas para agilizar o processo. Essa, porém, não é a recomendação: é importante que você envie à contabilidade, em tempo hábil, as informações relativas aos pagamentos.</p>

      <p style="margin:28px 0 0;font-size:18px;font-weight:700;color:#0B1F3A;">Como informar o pagamento</p>
      ${feature({
        title: 'Localize a obrigação no painel',
        description:
          'Na listagem de obrigações do seu painel, identifique as que estão com status vencido.',
        image: 'painel_do_cliente_listagem_obrigacoes.jpg',
        alt: 'Listagem de obrigações no painel do cliente Kontabb',
      })}
      ${feature({
        title: 'Informe a quitação',
        description:
          'Use a opção de quitar para registrar que o pagamento foi realizado.',
        image: 'modal_quitar_pagamento.jpg',
        alt: 'Modal para informar a quitação de uma obrigação no Kontabb',
      })}

      <p style="margin:32px 0;text-align:center;">
        <a href="${esc(panelUrl)}" style="display:inline-block;background:#1456A3;color:#fff;padding:14px 36px;border-radius:8px;text-decoration:none;font-weight:600;">Acessar o painel</a>
      </p>
      <p style="margin:0;color:#5F6B7A;line-height:1.6;">Se precisar de ajuda, conte com a nossa equipe.</p>
    `;

    return this.layout.wrap(bodyContent);
  }

  buildValidatorEmail() {
    const { subject, text, body } = validatorEmail(
      this.portalUrl.replace(/\/+$/, '') + '/#ibs-cbs',
      this.emailAssetsBaseUrl.replace(/\/+$/, ''),
    );
    return { subject, text, html: this.layout.wrap(body) };
  }

  async sendValidatorEmail(to: string[]): Promise<boolean> {
    if (!this.apiToken || !to.length) return false;
    return this.sendEmail({
      from: { email: this.senderEmail, name: this.senderName },
      to: to.map((email) => ({ email })),
      ...this.buildValidatorEmail(),
    }, 'validator_email');
  }

  private emailAssetUrl(fileName: string): string {
    return `${this.emailAssetsBaseUrl.replace(/\/+$/, '')}/email/${fileName}`;
  }

  private buildDocumentNotificationHtml(params: {
    clientName: string;
    documentLabel: string;
    period: string;
    formattedDueDate: string;
    valor?: string | null;
    parcela?: string | null;
  }): string {
    const {
      clientName,
      documentLabel,
      period,
      formattedDueDate,
      valor,
      parcela,
    } = params;
    const esc = (s: string) =>
      s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const valorRow = valor
      ? `<tr><td style="padding:12px 0 0;border-top:1px solid #e8ecf2;">
          <span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Valor</span><br>
          <span style="font-size:18px;font-weight:700;color:#0B1F3A;">R$ ${esc(valor)}</span>
          ${parcela ? `&nbsp;&nbsp;<span style="font-size:14px;color:#5F6B7A;">Parcela ${esc(parcela)}</span>` : ''}
        </td></tr>`
      : '';

    const bodyContent = `
      <p style="font-size:20px;font-weight:700;color:#0B1F3A;">Olá, ${esc(clientName)}</p>
      <p style="color:#5F6B7A;">Uma nova guia de pagamento está disponível.</p>
      <table width="100%" style="background:#f5f7fa;border:1px solid #e8ecf2;border-radius:12px;margin:20px 0;"><tr><td style="padding:24px;">
        <span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Documento</span><br>
        <span style="font-size:16px;font-weight:700;color:#0B1F3A;">${esc(documentLabel)}</span>
        <table width="100%" style="margin-top:12px;"><tr>
          <td width="50%"><span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Competência</span><br><span style="font-size:15px;font-weight:600;color:#0B1F3A;">${esc(period)}</span></td>
          <td width="50%"><span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Vencimento</span><br><span style="font-size:15px;font-weight:600;color:#0B1F3A;">${esc(formattedDueDate)}</span></td>
        </tr></table>
        ${valorRow}
      </td></tr></table>
      <p style="text-align:center;">
        <a href="${esc(this.portalUrl)}/cliente" style="display:inline-block;background:#1456A3;color:#fff;padding:14px 36px;border-radius:8px;text-decoration:none;font-weight:600;">Acessar Portal</a>
      </p>
    `;

    return this.layout.wrap(bodyContent);
  }

  private buildFaturaDisponivelHtml(params: {
    clientName: string;
    cobranca: string;
    numero: string;
    competencia: string;
    vencimento: string;
    valor: string;
    link: string;
  }): string {
    const {
      clientName,
      cobranca,
      numero,
      competencia,
      vencimento,
      valor,
      link,
    } = params;
    const esc = (s: string) =>
      s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const bodyContent = `
      <p style="font-size:20px;font-weight:700;color:#0B1F3A;">Olá, ${esc(clientName)}</p>
      <p style="color:#5F6B7A;line-height:1.6;">A fatura ${esc(cobranca)} está disponível para consulta na Área do Cliente.</p>
      <table width="100%" style="background:#f5f7fa;border:1px solid #e8ecf2;border-radius:12px;margin:20px 0;"><tr><td style="padding:24px;">
        <span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Fatura</span><br>
        <span style="font-size:16px;font-weight:700;color:#0B1F3A;">${esc(numero)}</span>
        <table width="100%" style="margin-top:12px;"><tr>
          <td width="33%"><span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Competência</span><br><span style="font-size:15px;font-weight:600;color:#0B1F3A;">${esc(competencia)}</span></td>
          <td width="33%"><span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Vencimento</span><br><span style="font-size:15px;font-weight:600;color:#0B1F3A;">${esc(vencimento)}</span></td>
          <td width="34%"><span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Valor total</span><br><span style="font-size:15px;font-weight:600;color:#0B1F3A;">R$ ${esc(valor)}</span></td>
        </tr></table>
      </td></tr></table>
      <p style="text-align:center;">
        <a href="${esc(link)}" style="display:inline-block;background:#1456A3;color:#fff;padding:14px 36px;border-radius:8px;text-decoration:none;font-weight:600;">Consultar fatura</a>
      </p>
    `;
    return this.layout.wrap(bodyContent);
  }
  private buildPagamentoFaturaHtml(params: {
    clientName: string;
    numero: string;
    competencia: string;
    data: string;
    recebido: string;
    situacao: string;
    quitada: boolean;
    link: string;
  }): string {
    const {
      clientName,
      numero,
      competencia,
      data,
      recebido,
      situacao,
      quitada,
      link,
    } = params;
    const esc = (s: string) =>
      s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const cor = quitada ? '#15803d' : '#b45309';
    const bodyContent = `
      <p style="font-size:20px;font-weight:700;color:#0B1F3A;">Olá, ${esc(clientName)}</p>
      <p style="color:#5F6B7A;line-height:1.6;">Recebemos o seu pagamento da fatura de prestação de serviços contábeis. O recibo está disponível no painel Financeiro, nos detalhes da fatura.</p>
      <table width="100%" style="background:#f5f7fa;border:1px solid #e8ecf2;border-radius:12px;margin:20px 0;"><tr><td style="padding:24px;">
        <span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Fatura</span><br>
        <span style="font-size:16px;font-weight:700;color:#0B1F3A;">${esc(numero)}</span>
        <table width="100%" style="margin-top:12px;"><tr>
          <td width="33%"><span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Competência</span><br><span style="font-size:15px;font-weight:600;color:#0B1F3A;">${esc(competencia)}</span></td>
          <td width="33%"><span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Pagamento</span><br><span style="font-size:15px;font-weight:600;color:#0B1F3A;">${esc(data)}</span></td>
          <td width="34%"><span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Valor recebido</span><br><span style="font-size:15px;font-weight:600;color:#0B1F3A;">R$ ${esc(recebido)}</span></td>
        </tr></table>
        <p style="margin:16px 0 0;font-size:14px;font-weight:700;color:${cor};">${esc(situacao)}</p>
      </td></tr></table>
      <p style="text-align:center;">
        <a href="${esc(link)}" style="display:inline-block;background:#1456A3;color:#fff;padding:14px 36px;border-radius:8px;text-decoration:none;font-weight:600;">Ver fatura e recibo</a>
      </p>
    `;
    return this.layout.wrap(bodyContent);
  }
  private buildFolhaPagamentoHtml(params: {
    clientName: string;
    competencia: string;
    totalFuncionarios: number;
    totalLiquido: string;
  }): string {
    const { clientName, competencia, totalFuncionarios, totalLiquido } = params;
    const esc = (s: string) =>
      s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const bodyContent = `
      <p style="font-size:20px;font-weight:700;color:#0B1F3A;">Olá, ${esc(clientName)}</p>
      <p style="color:#5F6B7A;line-height:1.6;">Sua folha de pagamento está disponível para consulta na área de RH do portal.</p>
      <table width="100%" style="background:#f5f7fa;border:1px solid #e8ecf2;border-radius:12px;margin:20px 0;"><tr><td style="padding:24px;">
        <span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Folha de Pagamento</span><br>
        <span style="font-size:16px;font-weight:700;color:#0B1F3A;">Competência ${esc(competencia)}</span>
        <table width="100%" style="margin-top:16px;"><tr>
          <td width="50%"><span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Funcionários</span><br><span style="font-size:15px;font-weight:600;color:#0B1F3A;">${totalFuncionarios}</span></td>
          <td width="50%"><span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Total Líquido</span><br><span style="font-size:15px;font-weight:600;color:#0B1F3A;">R$ ${esc(this.formatCurrency(totalLiquido))}</span></td>
        </tr></table>
      </td></tr></table>
      <p style="text-align:center;">
        <a href="${esc(this.portalUrl)}/cliente" style="display:inline-block;background:#1456A3;color:#fff;padding:14px 36px;border-radius:8px;text-decoration:none;font-weight:600;">Acessar Portal</a>
      </p>
    `;

    return this.layout.wrap(bodyContent);
  }

  private buildFolhaComplementarHtml(params: {
    titulo: string;
    introducao: string;
    clientName: string;
    competencia: string;
    totalFuncionarios: number;
    totalLiquido: string;
  }): string {
    const {
      titulo,
      introducao,
      clientName,
      competencia,
      totalFuncionarios,
      totalLiquido,
    } = params;
    const esc = (s: string) =>
      s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const bodyContent = `
      <p style="font-size:20px;font-weight:700;color:#0B1F3A;">Olá, ${esc(clientName)}</p>
      <p style="color:#5F6B7A;line-height:1.6;">${esc(introducao)}</p>
      <table width="100%" style="background:#f5f7fa;border:1px solid #e8ecf2;border-radius:12px;margin:20px 0;"><tr><td style="padding:24px;">
        <span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">${esc(titulo)}</span><br>
        <span style="font-size:16px;font-weight:700;color:#0B1F3A;">Competência ${esc(competencia)}</span>
        <table width="100%" style="margin-top:16px;"><tr>
          <td width="50%"><span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Funcionários</span><br><span style="font-size:15px;font-weight:600;color:#0B1F3A;">${totalFuncionarios}</span></td>
          <td width="50%"><span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Total Líquido</span><br><span style="font-size:15px;font-weight:600;color:#0B1F3A;">R$ ${esc(this.formatCurrency(totalLiquido))}</span></td>
        </tr></table>
      </td></tr></table>
      <p style="text-align:center;">
        <a href="${esc(this.portalUrl)}/cliente" style="display:inline-block;background:#1456A3;color:#fff;padding:14px 36px;border-radius:8px;text-decoration:none;font-weight:600;">Acessar Portal</a>
      </p>
    `;

    return this.layout.wrap(bodyContent);
  }

  private buildFeriasHtml(params: {
    clientName: string;
    funcionarioNome: string;
    competencia: string;
    periodoGozo: string;
    totalLiquido: string;
  }): string {
    const {
      clientName,
      funcionarioNome,
      competencia,
      periodoGozo,
      totalLiquido,
    } = params;
    const esc = (s: string) =>
      s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const bodyContent = `
      <p style="font-size:20px;font-weight:700;color:#0B1F3A;">Olá, ${esc(clientName)}</p>
      <p style="color:#5F6B7A;line-height:1.6;">O recibo de férias de <strong>${esc(funcionarioNome)}</strong> está disponível para consulta e download no portal.</p>
      <table width="100%" style="background:#f5f7fa;border:1px solid #e8ecf2;border-radius:12px;margin:20px 0;"><tr><td style="padding:24px;">
        <span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Documento de Férias</span><br>
        <span style="font-size:16px;font-weight:700;color:#0B1F3A;">${esc(funcionarioNome)} · Competência ${esc(competencia)}</span>
        <table width="100%" style="margin-top:16px;"><tr>
          <td width="50%"><span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Período de Gozo</span><br><span style="font-size:15px;font-weight:600;color:#0B1F3A;">${esc(periodoGozo)}</span></td>
          <td width="50%"><span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Total Líquido</span><br><span style="font-size:15px;font-weight:600;color:#0B1F3A;">R$ ${esc(this.formatCurrency(totalLiquido))}</span></td>
        </tr></table>
      </td></tr></table>
      <p style="text-align:center;">
        <a href="${esc(this.portalUrl)}/cliente" style="display:inline-block;background:#1456A3;color:#fff;padding:14px 36px;border-radius:8px;text-decoration:none;font-weight:600;">Acessar Portal</a>
      </p>
    `;

    return this.layout.wrap(bodyContent);
  }

  private buildRescisaoHtml(params: {
    clientName: string;
    funcionarioNome: string;
    dataDesligamento: string;
    totalLiquido: string;
  }): string {
    const { clientName, funcionarioNome, dataDesligamento, totalLiquido } =
      params;
    const esc = (s: string) =>
      s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const bodyContent = `
      <p style="font-size:20px;font-weight:700;color:#0B1F3A;">Olá, ${esc(clientName)}</p>
      <p style="color:#5F6B7A;line-height:1.6;">A rescisão de contrato de <strong>${esc(funcionarioNome)}</strong> está disponível para consulta e download no portal.</p>
      <table width="100%" style="background:#f5f7fa;border:1px solid #e8ecf2;border-radius:12px;margin:20px 0;"><tr><td style="padding:24px;">
        <span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Rescisão de Contrato</span><br>
        <span style="font-size:16px;font-weight:700;color:#0B1F3A;">${esc(funcionarioNome)}</span>
        <table width="100%" style="margin-top:16px;"><tr>
          <td width="50%"><span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Desligamento</span><br><span style="font-size:15px;font-weight:600;color:#0B1F3A;">${esc(dataDesligamento)}</span></td>
          <td width="50%"><span style="font-size:11px;font-weight:600;text-transform:uppercase;color:#8896A6;">Total Líquido</span><br><span style="font-size:15px;font-weight:600;color:#0B1F3A;">R$ ${esc(this.formatCurrency(totalLiquido))}</span></td>
        </tr></table>
      </td></tr></table>
      <p style="text-align:center;">
        <a href="${esc(this.portalUrl)}/cliente" style="display:inline-block;background:#1456A3;color:#fff;padding:14px 36px;border-radius:8px;text-decoration:none;font-weight:600;">Acessar Portal</a>
      </p>
    `;

    return this.layout.wrap(bodyContent);
  }
}
