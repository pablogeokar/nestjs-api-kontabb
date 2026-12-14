import { randomUUID } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import { inArray } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { navegadoresAutorizados, session, user } from '../database/schema';
import { AuthService } from './auth.service';
import { NavegadoresService } from './navegadores.service';
import { generateToken, sha256Hex } from './security-tokens';
import { deviceCookieName } from './session-policy';
import { StaffDevicePolicyConfig } from './staff-device-policy.config';
import { StaffSecurityService } from './staff-security.service';

const url = process.env.DISPOSITIVOS_TEST_URL;
const suite = url ? describe : describe.skip;

suite('expansão STAFF_DEVICE_ENFORCE_ALL no PostgreSQL', () => {
  let database: DatabaseService;
  const ids: string[] = [];
  const env = (enforceAll?: string) => ({
    NODE_ENV: 'test',
    APP_URL: 'http://localhost:3000',
    BETTER_AUTH_SECRET: 's'.repeat(40),
    STAFF_DEVICE_ENFORCE_ALL: enforceAll,
  });
  const config = {
    get: (key: string) => env()[key as keyof ReturnType<typeof env>],
    getOrThrow: (key: string) => {
      if (key === 'DATABASE_URL') return url;
      return 's'.repeat(40);
    },
  };
  const servico = (enforceAll?: string) => {
    const cfg = {
      get: (key: string) =>
        env(enforceAll)[key as keyof ReturnType<typeof env>],
    } as unknown as ConfigService;
    return new AuthService(
      database,
      cfg,
      new StaffDevicePolicyConfig(cfg),
      new StaffSecurityService(),
    );
  };

  beforeAll(() => {
    const parsed = new URL(url!);
    if (
      !['localhost', '127.0.0.1'].includes(parsed.hostname) ||
      parsed.pathname !== '/kontabb_dispositivos_test'
    ) {
      throw new Error(
        'Use o PostgreSQL local de teste kontabb_dispositivos_test.',
      );
    }
    database = new DatabaseService(config as never);
  });

  afterAll(async () => {
    if (!database) return;
    try {
      if (ids.length > 0) {
        await database.db.delete(session).where(inArray(session.userId, ids));
        await database.db
          .delete(navegadoresAutorizados)
          .where(inArray(navegadoresAutorizados.userId, ids));
        await database.db.delete(user).where(inArray(user.id, ids));
      }
    } finally {
      await database.onModuleDestroy();
    }
  });

  async function criarUsuario(role: 'ADMIN' | 'CLIENTE') {
    const id = randomUUID();
    await database.db.insert(user).values({
      id,
      name: 'Conta de teste',
      email: `${id}@teste.local`,
      role,
    });
    ids.push(id);
    return id;
  }

  async function semearLegada(userId: string) {
    const token = generateToken();
    await database.db.insert(session).values({
      id: randomUUID(),
      tipo: 'LEGADA',
      tokenHash: sha256Hex(token),
      userId,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    return token;
  }

  async function semearWeb(userId: string) {
    const segredo = generateToken();
    const [nav] = await database.db
      .insert(navegadoresAutorizados)
      .values({
        userId,
        nome: 'Navegador semeado',
        segredoHash: sha256Hex(segredo),
        criadoVia: 'PRIMEIRO',
        expiraEm: NavegadoresService.calcularExpiracao('ADMIN'),
      })
      .returning({ id: navegadoresAutorizados.id });
    const token = generateToken();
    await database.db.insert(session).values({
      id: randomUUID(),
      tipo: 'WEB_STAFF',
      tokenHash: sha256Hex(token),
      userId,
      expiresAt: new Date(Date.now() + 3_600_000),
      versaoSeguranca: 1,
      mfaConfirmadoEm: new Date(),
      navegadorId: nav.id,
    });
    return { token, segredo };
  }

  const requisicao = (cookies: Record<string, string> = {}) =>
    ({ method: 'GET', headers: {}, cookies }) as never;
  const credencial = (token: string) => ({
    token,
    transport: 'cookie' as const,
    ambiguous: false,
  });

  it('LEGADA de ADMIN: 401 com a flag ligada, ok com a desligada', async () => {
    const userId = await criarUsuario('ADMIN');
    const token = await semearLegada(userId);
    const ligada = await servico('true').authorizeRequest(
      credencial(token),
      requisicao(),
    );
    expect(ligada).toMatchObject({
      ok: false,
      status: 401,
      code: 'SESSAO_LEGADA_NAO_PERMITIDA',
    });
    const desligada = await servico().authorizeRequest(
      credencial(token),
      requisicao(),
    );
    expect(desligada.ok).toBe(true);
  });

  it('WEB_STAFF válida segue válida com a flag ligada e desligada', async () => {
    const userId = await criarUsuario('ADMIN');
    const { token, segredo } = await semearWeb(userId);
    const cookies = { [deviceCookieName(false)]: segredo };
    for (const flag of ['true', undefined]) {
      const decisao = await servico(flag).authorizeRequest(
        credencial(token),
        requisicao(cookies),
      );
      expect(decisao.ok).toBe(true);
    }
  });

  it('LEGADA de CLIENTE segue ok com a flag ligada', async () => {
    const userId = await criarUsuario('CLIENTE');
    const token = await semearLegada(userId);
    const decisao = await servico('true').authorizeRequest(
      credencial(token),
      requisicao(),
    );
    expect(decisao.ok).toBe(true);
  });
});
