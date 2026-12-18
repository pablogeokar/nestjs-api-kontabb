import { MailService } from './mail.service';

function makeService(configValues: Record<string, string | undefined>) {
  const configService = {
    get: jest.fn((key: string) => configValues[key]),
    getOrThrow: jest.fn((key: string) => {
      const value = configValues[key];
      if (!value) throw new Error(`Missing configuration: ${key}`);
      return value;
    }),
  };
  const logger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  const layout = {
    wrap: jest.fn((body: string) => `<html>${body}</html>`),
  };

  return {
    service: new MailService(
      configService as never,
      logger as never,
      layout as never,
    ),
    logger,
  };
}

it('envia a mesma prévia do validador com o link e as quatro imagens', async () => {
  const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true } as Response);
  try {
    const { service } = makeService({
      APP_URL: 'https://app.kontabb.example/',
      EMAIL_ASSETS_BASE_URL: 'https://assets.kontabb.example/',
      MAILTRAP_API_TOKEN: 'mailtrap-token',
    });
    const preview = service.buildValidatorEmail();
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(service.sendValidatorEmail(['a@example.org'])).resolves.toBe(true);
    const payload = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    expect(payload).toMatchObject({ ...preview, to: [{ email: 'a@example.org' }] });
    expect(preview.html).toContain('href="https://app.kontabb.example/#ibs-cbs"');
    expect(preview.text).toContain('https://app.kontabb.example/#ibs-cbs');
    for (const asset of [
      'email/validador_ibs_cbs.jpg',
      'email/validador_ibs_cbs_busca.jpg',
      'email/validador_ibs_cbs_resultado.jpg',
      'mascote/mascote_kontabb_apresentando.png',
    ]) {
      expect(preview.html).toContain(`src="https://assets.kontabb.example/${asset}"`);
    }
  } finally {
    fetchMock.mockRestore();
  }
});

describe('MailService - e-mail de boas-vindas', () => {
  it('não lança quando o Mailtrap não está configurado', async () => {
    const { service, logger } = makeService({
      APP_URL: 'https://app.kontabb.example',
    });

    await expect(
      service.sendWelcomeEmail({
        to: 'contato@empresa.example',
        clientName: 'Empresa Exemplo',
        loginIdentifier: '09157533000156',
        provisionalPassword: '123456',
      }),
    ).resolves.toBe(false);
    expect(logger.warn).toHaveBeenCalledWith('mailtrap_not_configured', {
      operation: 'welcome_email',
      result: 'skipped',
    });
  });

  it('normaliza destinatários e gera o HTML com imagens públicas', async () => {
    const originalFetch = global.fetch;
    const fetchMock = jest.fn().mockResolvedValue({ ok: true });
    global.fetch = fetchMock;
    try {
      const { service } = makeService({
        APP_URL: 'https://app.kontabb.example',
        EMAIL_ASSETS_BASE_URL: 'https://assets.kontabb.example/',
        MAILTRAP_API_TOKEN: 'mailtrap-token',
      });

      await expect(
        service.sendWelcomeEmail({
          to: ['financeiro@empresa.example', '  ', 'contato@empresa.example'],
          clientName: 'Empresa <Exemplo>',
          loginIdentifier: '09157533000156',
          provisionalPassword: 'senha<inicial>',
        }),
      ).resolves.toBe(true);

      const [, request] = fetchMock.mock.calls[0] as [string, RequestInit];
      const payload = JSON.parse(request.body as string) as {
        to: Array<{ email: string }>;
        html: string;
      };
      expect(payload.to).toEqual([
        { email: 'financeiro@empresa.example' },
        { email: 'contato@empresa.example' },
      ]);
      expect(payload.html).toContain('Empresa &lt;Exemplo&gt;');
      expect(payload.html).toContain('senha&lt;inicial&gt;');
      expect(payload.html).toContain(
        'https://assets.kontabb.example/email/login_area_do_cliente.jpg',
      );
      expect(payload.html).toContain(
        'https://assets.kontabb.example/email/painel_do_cliente_obrigacoes.jpg',
      );
      expect(payload.html).toContain(
        'https://assets.kontabb.example/email/painel_do_cliente_folhas_de_pagamento.jpg',
      );
      expect(payload.html).toContain(
        'https://assets.kontabb.example/email/modal_quitar_pagamento.jpg',
      );
    } finally {
      global.fetch = originalFetch;
    }
  });
});
describe('MailService - aviso de segurança', () => {
  it('não lança sem Mailtrap e não envia sem destinatário', async () => {
    const { service, logger } = makeService({
      APP_URL: 'https://app.kontabb.example',
    });
    await expect(
      service.sendSecurityNoticeEmail({
        to: 'staff@kontabb.example',
        assunto: 'Novo navegador autorizado',
        texto: 'Aviso.',
      }),
    ).resolves.toBe(false);
    expect(logger.warn).toHaveBeenCalledWith('mailtrap_not_configured', {
      operation: 'security_notice',
      result: 'skipped',
    });
    await expect(
      service.sendSecurityNoticeEmail({ to: ['  '], assunto: 'A', texto: 'B' }),
    ).resolves.toBe(false);
  });

  it('envia só o texto informado, escapando HTML', async () => {
    const { service } = makeService({
      APP_URL: 'https://app.kontabb.example',
      MAILTRAP_API_TOKEN: 'token-teste',
    });
    const originalFetch = global.fetch;
    const fetchMock = jest.fn().mockResolvedValue({ ok: true });
    global.fetch = fetchMock as never;
    try {
      await expect(
        service.sendSecurityNoticeEmail({
          to: ['a@kontabb.example', 'b@kontabb.example'],
          assunto: 'Aviso <x>',
          texto: 'Texto fixo.',
        }),
      ).resolves.toBe(true);
      const [, request] = fetchMock.mock.calls[0] as [string, RequestInit];
      const payload = JSON.parse(request.body as string) as {
        to: Array<{ email: string }>;
        subject: string;
        html: string;
        text: string;
      };
      expect(payload.to).toHaveLength(2);
      expect(payload.subject).toBe('Aviso <x> — Kontabb');
      expect(payload.html).toContain('Aviso &lt;x&gt;');
      expect(payload.text).toContain('Texto fixo.');
    } finally {
      global.fetch = originalFetch;
    }
  });
});
describe('MailService - novo navegador', () => {
  const params = {
    to: 'titular@exemplo.com.br',
    nomeNavegador: 'Chrome <script>',
    quando: new Date('2026-05-01T12:00:00Z'),
    ip: '127.0.0.1',
    userAgent: 'agente',
    token: 'tok-secreto_123',
  };
  it('não envia sem Mailtrap nem destinatário', async () => {
    const { service } = makeService({ APP_URL: 'https://app.kontabb.example' });
    await expect(service.sendNovoNavegadorEmail(params)).resolves.toBe(false);
    await expect(
      service.sendNovoNavegadorEmail({ ...params, to: ' ' }),
    ).resolves.toBe(false);
  });
  it('põe o token só no fragmento do link e não o registra em log', async () => {
    const { service, logger } = makeService({
      APP_URL: 'https://app.kontabb.example/',
      MAILTRAP_API_TOKEN: 'token-teste',
    });
    const originalFetch = global.fetch;
    const fetchMock = jest.fn().mockResolvedValue({ ok: true });
    global.fetch = fetchMock as never;
    try {
      await expect(service.sendNovoNavegadorEmail(params)).resolves.toBe(true);
      const [, request] = fetchMock.mock.calls[0] as [string, RequestInit];
      const payload = JSON.parse(request.body as string) as {
        html: string;
        text: string;
      };
      const link = 'https://app.kontabb.example/nao-fui-eu#t=tok-secreto_123';
      expect(payload.text).toContain(link);
      expect(payload.html).toContain(`href="${link}"`);
      expect(payload.html).toContain('Chrome &lt;script&gt;');
      expect(JSON.stringify(logger.info.mock.calls)).not.toContain(
        params.token,
      );
    } finally {
      global.fetch = originalFetch;
    }
  });
});

describe('MailService - proteção de CLIENTE', () => {
  it('envia o código de verificação só no corpo e nunca o registra em log', async () => {
    const originalFetch = global.fetch;
    const fetchMock = jest.fn().mockResolvedValue({ ok: true });
    global.fetch = fetchMock;
    try {
      const { service, logger } = makeService({
        APP_URL: 'https://app.kontabb.example',
        MAILTRAP_API_TOKEN: 'mailtrap-token',
      });
      await expect(
        service.sendCodigoVerificacaoEmail({
          to: 'titular@empresa.example',
          codigo: 'ABCD-2345',
          validadeMinutos: 10,
        }),
      ).resolves.toBe(true);
      const corpo = (fetchMock.mock.calls as [string, { body: string }][])[0][1]
        .body;
      expect(corpo).toContain('ABCD-2345');
      expect(JSON.stringify(logger.info.mock.calls)).not.toContain('ABCD-2345');
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('envia as instruções com link para o login e sem código', async () => {
    const originalFetch = global.fetch;
    const fetchMock = jest.fn().mockResolvedValue({ ok: true });
    global.fetch = fetchMock;
    try {
      const { service } = makeService({
        APP_URL: 'https://app.kontabb.example/',
        MAILTRAP_API_TOKEN: 'mailtrap-token',
      });
      await expect(
        service.sendInstrucoesProtecaoEmail({ to: 'titular@empresa.example' }),
      ).resolves.toBe(true);
      const corpo = (fetchMock.mock.calls as [string, { body: string }][])[0][1]
        .body;
      expect(corpo).toContain('https://app.kontabb.example/login');
    } finally {
      global.fetch = originalFetch;
    }
  });
});
