import {
  deviceCookieName,
  deviceSecretFor,
  evaluateSession,
  isRequestOriginAllowed,
  type PolicyDecision,
  type PolicyInput,
  type SessionRow,
} from './session-policy';
import { sha256Hex } from './security-tokens';

const AGORA = new Date('2026-05-01T12:00:00Z');
const FUTURO = new Date('2026-05-02T12:00:00Z');
const PASSADO = new Date('2026-04-30T12:00:00Z');
const SEGREDO = 'segredo-do-navegador';

function linha(parcial: Partial<SessionRow> = {}): SessionRow {
  return {
    sessionId: 'sessao-1',
    tipo: 'WEB_STAFF',
    userId: 'user-1',
    userName: 'Staff',
    userEmail: 'staff@kontabb.com.br',
    userRole: 'ADMIN',
    expiresAt: FUTURO,
    navegadorId: 'nav-1',
    versaoSeguranca: 3,
    mfaConfirmadoEm: null,
    sessaoOrigemId: null,
    versaoAtual: 3,
    totpAtivadoEm: null,
    exigidaEm: null,
    empresaObrigatoria: null,
    navId: 'nav-1',
    navUserId: 'user-1',
    navSegredoHash: sha256Hex(SEGREDO),
    navExpiraEm: null,
    navRevogadoEm: null,
    origId: null,
    origTipo: null,
    origUserId: null,
    origExpiresAt: null,
    origNavegadorId: null,
    origVersaoSeguranca: null,
    ...parcial,
  };
}

function entrada(parcial: Partial<PolicyInput> = {}): PolicyInput {
  return {
    now: AGORA,
    transport: 'cookie',
    ambiguous: false,
    deviceSecret: SEGREDO,
    enforced: false,
    clienteProtecaoHabilitada: false,
    ...parcial,
  };
}

function extensao(parcial: Partial<SessionRow> = {}): SessionRow {
  return linha({
    tipo: 'EXTENSAO',
    sessaoOrigemId: 'sessao-web',
    expiresAt: new Date('2026-05-01T13:00:00Z'),
    origId: 'sessao-web',
    origTipo: 'WEB_STAFF',
    origUserId: 'user-1',
    origExpiresAt: FUTURO,
    origNavegadorId: 'nav-1',
    origVersaoSeguranca: 3,
    ...parcial,
  });
}

function codigo(decisao: PolicyDecision) {
  return decisao.ok ? 'OK' : `${decisao.status} ${decisao.code}`;
}

describe('evaluateSession', () => {
  describe('sessão inexistente ou expirada', () => {
    it('recusa sessão inexistente', () => {
      expect(codigo(evaluateSession(null, entrada()))).toBe(
        '401 SESSAO_INVALIDA',
      );
    });
    it('recusa sessão expirada de qualquer tipo', () => {
      for (const tipo of ['LEGADA', 'WEB_STAFF', 'EXTENSAO']) {
        expect(
          codigo(
            evaluateSession(linha({ tipo, expiresAt: PASSADO }), entrada()),
          ),
        ).toBe('401 SESSAO_INVALIDA');
      }
    });
  });

  describe('LEGADA', () => {
    it.each(['ADMIN', 'COLABORADOR', 'CLIENTE'])(
      'mantém o comportamento atual de %s fora do piloto (cookie ou Bearer)',
      (userRole) => {
        for (const transport of ['cookie', 'bearer'] as const) {
          const decisao = evaluateSession(
            linha({ tipo: 'LEGADA', userRole, navegadorId: null }),
            entrada({ transport, deviceSecret: null }),
          );
          expect(decisao.ok).toBe(true);
          if (decisao.ok) {
            expect(decisao.user.role).toBe(userRole);
            expect(decisao.session.tipo).toBe('LEGADA');
          }
        }
      },
    );
    it('aceita LEGADA ambígua fora do piloto (precedência legada)', () => {
      expect(
        evaluateSession(
          linha({ tipo: 'LEGADA' }),
          entrada({ ambiguous: true, transport: 'bearer' }),
        ).ok,
      ).toBe(true);
    });
    it.each(['ADMIN', 'COLABORADOR'])(
      'recusa LEGADA de %s do piloto',
      (userRole) => {
        expect(
          codigo(
            evaluateSession(
              linha({ tipo: 'LEGADA', userRole }),
              entrada({ enforced: true }),
            ),
          ),
        ).toBe('401 SESSAO_LEGADA_NAO_PERMITIDA');
      },
    );
    it('LEGADA de staff com protecao_exigida_em é recusada mesmo sem config', () => {
      expect(
        codigo(
          evaluateSession(
            linha({
              tipo: 'LEGADA',
              userRole: 'COLABORADOR',
              exigidaEm: PASSADO,
            }),
            entrada({ enforced: false }),
          ),
        ),
      ).toBe('401 SESSAO_LEGADA_NAO_PERMITIDA');
    });
    it('CLIENTE LEGADA sem proteção segue 200, com ou sem a flag', () => {
      for (const clienteProtecaoHabilitada of [false, true]) {
        expect(
          evaluateSession(
            linha({
              tipo: 'LEGADA',
              userRole: 'CLIENTE',
              empresaObrigatoria: false,
            }),
            entrada({ clienteProtecaoHabilitada }),
          ).ok,
        ).toBe(true);
      }
    });
    it.each([
      ['autenticador ativo', { totpAtivadoEm: PASSADO }],
      ['empresa obrigatória', { empresaObrigatoria: true }],
    ])('CLIENTE LEGADA com %s e flag ligada recebe 401', (_nome, parcial) => {
      expect(
        codigo(
          evaluateSession(
            linha({ tipo: 'LEGADA', userRole: 'CLIENTE', ...parcial }),
            entrada({ clienteProtecaoHabilitada: true }),
          ),
        ),
      ).toBe('401 SESSAO_LEGADA_NAO_PERMITIDA');
    });
    it('CLIENTE LEGADA protegida segue 200 com a flag desligada', () => {
      expect(
        evaluateSession(
          linha({
            tipo: 'LEGADA',
            userRole: 'CLIENTE',
            totpAtivadoEm: PASSADO,
          }),
          entrada({ clienteProtecaoHabilitada: false }),
        ).ok,
      ).toBe(true);
    });
    it('CLIENTE segue válido mesmo se o ID estiver na lista', () => {
      expect(
        evaluateSession(
          linha({ tipo: 'LEGADA', userRole: 'CLIENTE' }),
          entrada({ enforced: true }),
        ).ok,
      ).toBe(true);
    });
  });

  describe('WEB_STAFF', () => {
    it('aceita cookie de sessão com cookie do navegador correto', () => {
      const decisao = evaluateSession(linha(), entrada());
      expect(decisao.ok).toBe(true);
      if (decisao.ok) {
        expect(decisao.session).toMatchObject({
          tipo: 'WEB_STAFF',
          transport: 'cookie',
          navegadorId: 'nav-1',
        });
      }
    });
    it('aceita COLABORADOR com navegador dentro da validade', () => {
      expect(
        evaluateSession(
          linha({ userRole: 'COLABORADOR', navExpiraEm: FUTURO }),
          entrada(),
        ).ok,
      ).toBe(true);
    });
    it('recusa sessão copiada sem o cookie do navegador', () => {
      expect(
        codigo(evaluateSession(linha(), entrada({ deviceSecret: null }))),
      ).toBe('401 NAVEGADOR_INVALIDO');
    });
    it('recusa cookie de outro navegador', () => {
      expect(
        codigo(
          evaluateSession(linha(), entrada({ deviceSecret: 'outro-segredo' })),
        ),
      ).toBe('401 NAVEGADOR_INVALIDO');
    });
    it('recusa navegador de outro usuário', () => {
      expect(
        codigo(evaluateSession(linha({ navUserId: 'user-2' }), entrada())),
      ).toBe('401 NAVEGADOR_INVALIDO');
    });
    it('recusa navegador revogado', () => {
      expect(
        codigo(evaluateSession(linha({ navRevogadoEm: PASSADO }), entrada())),
      ).toBe('401 NAVEGADOR_INVALIDO');
    });
    it('recusa navegador expirado de COLABORADOR', () => {
      expect(
        codigo(
          evaluateSession(
            linha({ userRole: 'COLABORADOR', navExpiraEm: PASSADO }),
            entrada(),
          ),
        ),
      ).toBe('401 NAVEGADOR_INVALIDO');
    });
    it('recusa navegador sem expiração para COLABORADOR', () => {
      expect(
        codigo(
          evaluateSession(
            linha({ userRole: 'COLABORADOR', navExpiraEm: null }),
            entrada(),
          ),
        ),
      ).toBe('401 NAVEGADOR_INVALIDO');
    });
    it('ADMIN sem expiração segue válido; ADMIN expirado não', () => {
      expect(evaluateSession(linha({ navExpiraEm: null }), entrada()).ok).toBe(
        true,
      );
      expect(
        codigo(evaluateSession(linha({ navExpiraEm: PASSADO }), entrada())),
      ).toBe('401 NAVEGADOR_INVALIDO');
    });
    it('recusa sessão sem navegador vinculado', () => {
      expect(
        codigo(
          evaluateSession(
            linha({ navegadorId: null, navId: null, navSegredoHash: null }),
            entrada(),
          ),
        ),
      ).toBe('401 NAVEGADOR_INVALIDO');
    });
    it('recusa versão de segurança antiga', () => {
      expect(
        codigo(evaluateSession(linha({ versaoAtual: 4 }), entrada())),
      ).toBe('401 SESSAO_INVALIDA');
    });
    it('trata ausência de linha de segurança como versão 1', () => {
      expect(
        evaluateSession(
          linha({ versaoSeguranca: 1, versaoAtual: null }),
          entrada(),
        ).ok,
      ).toBe(true);
      expect(
        codigo(
          evaluateSession(
            linha({ versaoSeguranca: 2, versaoAtual: null }),
            entrada(),
          ),
        ),
      ).toBe('401 SESSAO_INVALIDA');
    });
    it('recusa token de sessão web apresentado como Bearer', () => {
      expect(
        codigo(evaluateSession(linha(), entrada({ transport: 'bearer' }))),
      ).toBe('401 SESSAO_INVALIDA');
    });
    it('recusa CLIENTE promovido ou rebaixado (papel deixou de ser staff)', () => {
      expect(
        codigo(evaluateSession(linha({ userRole: 'CLIENTE' }), entrada())),
      ).toBe('401 SESSAO_INVALIDA');
    });
    it('recusa credenciais ambíguas', () => {
      expect(
        codigo(evaluateSession(linha(), entrada({ ambiguous: true }))),
      ).toBe('401 CREDENCIAL_AMBIGUA');
    });
    it('continua validando por inteiro se o ID saiu da lista piloto', () => {
      expect(
        codigo(
          evaluateSession(
            linha(),
            entrada({ enforced: false, deviceSecret: null }),
          ),
        ),
      ).toBe('401 NAVEGADOR_INVALIDO');
    });
  });

  describe('EXTENSAO', () => {
    const bearer = () => entrada({ transport: 'bearer', deviceSecret: null });
    it('aceita Bearer com origem WEB_STAFF válida e mesmo navegador/titular/versão', () => {
      const decisao = evaluateSession(extensao(), bearer());
      expect(decisao.ok).toBe(true);
      if (decisao.ok) {
        expect(decisao.session).toMatchObject({
          tipo: 'EXTENSAO',
          transport: 'bearer',
        });
      }
    });
    it('recusa EXTENSAO apresentada como cookie', () => {
      expect(
        codigo(evaluateSession(extensao(), entrada({ transport: 'cookie' }))),
      ).toBe('401 SESSAO_INVALIDA');
    });
    it.each<[string, Partial<SessionRow>]>([
      ['origem ausente', { origId: null, origTipo: null }],
      ['origem que não é WEB_STAFF', { origTipo: 'EXTENSAO' }],
      ['origem de outro titular', { origUserId: 'user-2' }],
      ['origem expirada', { origExpiresAt: PASSADO }],
      [
        'expiração acima da origem',
        { expiresAt: new Date('2026-05-03T00:00:00Z') },
      ],
      ['navegador diferente da origem', { origNavegadorId: 'nav-2' }],
      ['versão diferente da origem', { origVersaoSeguranca: 2 }],
      ['versão de segurança antiga', { versaoAtual: 4 }],
    ])('recusa %s', (_nome, parcial) => {
      expect(codigo(evaluateSession(extensao(parcial), bearer()))).toBe(
        '401 SESSAO_INVALIDA',
      );
    });
    it('recusa navegador revogado', () => {
      expect(
        codigo(evaluateSession(extensao({ navRevogadoEm: PASSADO }), bearer())),
      ).toBe('401 NAVEGADOR_INVALIDO');
    });
    it('recusa credenciais ambíguas', () => {
      expect(
        codigo(
          evaluateSession(
            extensao(),
            entrada({ transport: 'bearer', ambiguous: true }),
          ),
        ),
      ).toBe('401 CREDENCIAL_AMBIGUA');
    });
  });

  it('recusa tipo de sessão desconhecido', () => {
    expect(codigo(evaluateSession(linha({ tipo: 'OUTRO' }), entrada()))).toBe(
      '401 SESSAO_INVALIDA',
    );
  });
});

describe('deviceCookieName', () => {
  it('usa o prefixo __Host- só em produção', () => {
    expect(deviceCookieName(true)).toBe('__Host-kontabb-device');
    expect(deviceCookieName(false)).toBe('kontabb-device');
  });

  it.each([true, false])(
    'isola os cadastros por conta (produção %s)',
    (prod) => {
      const admin = deviceCookieName(prod, 'admin');
      const cliente = deviceCookieName(prod, 'cliente');
      expect(admin).toMatch(
        prod ? /^__Host-kontabb-device-/ : /^kontabb-device-/,
      );
      const cookies = { [admin]: 'a', [cliente]: 'c' };
      expect(deviceSecretFor(cookies, prod, 'admin')).toBe('a');
      expect(deviceSecretFor(cookies, prod, 'cliente')).toBe('c');
      expect(deviceSecretFor(cookies, prod, 'outra')).toBeNull();
    },
  );

  it('só consulta o cookie antigo na ausência de um cadastro específico', () => {
    const cookies = {
      [deviceCookieName(false)]: 'antigo',
      [deviceCookieName(false, 'cliente')]: 'novo',
    };
    expect(deviceSecretFor(cookies, false, 'admin')).toBe('antigo');
    expect(deviceSecretFor(cookies, false, 'cliente')).toBe('novo');
    expect(deviceSecretFor(cookies, true, 'cliente')).toBeNull();
  });
});

describe('isRequestOriginAllowed', () => {
  const lista = ['https://kontabb.com.br'];
  const req = (headers: Record<string, string>) => ({ headers }) as never;
  it('aceita Origin da lista e recusa Origin fora dela', () => {
    expect(
      isRequestOriginAllowed(req({ origin: 'https://kontabb.com.br' }), lista),
    ).toBe(true);
    expect(
      isRequestOriginAllowed(req({ origin: 'https://evil.example' }), lista),
    ).toBe(false);
    expect(
      isRequestOriginAllowed(
        req({ origin: 'https://kontabb.com.br.evil.example' }),
        lista,
      ),
    ).toBe(false);
  });
  it('recusa Origin fora da lista mesmo com Sec-Fetch-Site same-origin', () => {
    expect(
      isRequestOriginAllowed(
        req({
          origin: 'https://evil.example',
          'sec-fetch-site': 'same-origin',
        }),
        lista,
      ),
    ).toBe(false);
  });
  it('sem Origin só aceita Sec-Fetch-Site ausente, same-origin ou none', () => {
    expect(isRequestOriginAllowed(req({}), lista)).toBe(true);
    expect(
      isRequestOriginAllowed(req({ 'sec-fetch-site': 'same-origin' }), lista),
    ).toBe(true);
    expect(
      isRequestOriginAllowed(req({ 'sec-fetch-site': 'none' }), lista),
    ).toBe(true);
    expect(
      isRequestOriginAllowed(req({ 'sec-fetch-site': 'cross-site' }), lista),
    ).toBe(false);
    expect(
      isRequestOriginAllowed(req({ 'sec-fetch-site': 'same-site' }), lista),
    ).toBe(false);
  });
});

describe('evaluateSession WEB_CLIENTE', () => {
  const cliente = (parcial: Partial<SessionRow> = {}) =>
    linha({ tipo: 'WEB_CLIENTE', userRole: 'CLIENTE', ...parcial });
  it('aceita cookie, navegador válido sem expiração e cookie do navegador', () => {
    const decisao = evaluateSession(cliente(), entrada());
    expect(decisao.ok).toBe(true);
    if (decisao.ok) expect(decisao.session.tipo).toBe('WEB_CLIENTE');
  });
  it.each([
    ['Bearer', {}, { transport: 'bearer' as const }, '401 SESSAO_INVALIDA'],
    [
      'sem cookie do navegador',
      {},
      { deviceSecret: null },
      '401 NAVEGADOR_INVALIDO',
    ],
    [
      'cookie do navegador errado',
      {},
      { deviceSecret: 'outro' },
      '401 NAVEGADOR_INVALIDO',
    ],
    ['versão antiga', { versaoAtual: 4 }, {}, '401 SESSAO_INVALIDA'],
    [
      'navegador revogado',
      { navRevogadoEm: PASSADO },
      {},
      '401 NAVEGADOR_INVALIDO',
    ],
    [
      'navegador de outro usuário',
      { navUserId: 'user-2' },
      {},
      '401 NAVEGADOR_INVALIDO',
    ],
    ['papel de staff', { userRole: 'ADMIN' }, {}, '401 SESSAO_INVALIDA'],
    ['credencial ambígua', {}, { ambiguous: true }, '401 CREDENCIAL_AMBIGUA'],
  ])('recusa %s', (_nome, parcialLinha, parcialEntrada, esperado) => {
    expect(
      codigo(evaluateSession(cliente(parcialLinha), entrada(parcialEntrada))),
    ).toBe(esperado);
  });
  it('WEB_STAFF de CLIENTE continua inválida', () => {
    expect(
      codigo(evaluateSession(linha({ userRole: 'CLIENTE' }), entrada())),
    ).toBe('401 SESSAO_INVALIDA');
  });
  it('staff com protecao_exigida_em e config desligada sem navegador recebe 401', () => {
    expect(
      codigo(
        evaluateSession(
          linha({ tipo: 'LEGADA', userRole: 'ADMIN', exigidaEm: PASSADO }),
          entrada({ enforced: false, deviceSecret: null }),
        ),
      ),
    ).toBe('401 SESSAO_LEGADA_NAO_PERMITIDA');
  });
  it('COLABORADOR com navegador sem expiração segue inválido', () => {
    expect(
      codigo(
        evaluateSession(
          linha({ userRole: 'COLABORADOR', navExpiraEm: null }),
          entrada(),
        ),
      ),
    ).toBe('401 NAVEGADOR_INVALIDO');
  });
});
