import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { eq } from 'drizzle-orm';
import { AuthService } from '../auth/auth.service';
import { sha256Hex } from '../auth/security-tokens';
import { StaffDevicePolicyConfig } from '../auth/staff-device-policy.config';
import { StaffSecurityService } from '../auth/staff-security.service';
import { DatabaseService } from '../database/database.service';
import {
  account,
  desafiosAutenticacao,
  navegadoresAutorizados,
  session,
  user,
  usuariosSeguranca,
} from '../database/schema';
import { UsuariosService } from './usuarios.service';

const url = process.env.DISPOSITIVOS_TEST_URL;
const suite = url ? describe : describe.skip;

suite('invalidação de credenciais de staff no PostgreSQL', () => {
  let database: DatabaseService;
  let auth: AuthService;
  let usuarios: UsuariosService;
  const ator = randomUUID();
  const staff = randomUUID();
  const navegadorId = randomUUID();
  const segredo = 'segredo-navegador-de-teste';
  const idsCriados: string[] = [];

  const request = (token: string, device: string | null, method = 'GET') =>
    ({
      method,
      headers: {},
      cookies: device ? { 'kontabb-device': device } : {},
    }) as never;

  async function criarStaff(id: string, role: string) {
    await database.db.insert(user).values({
      id,
      name: 'Staff teste',
      email: `${id}@teste.local`,
      role,
    });
    await database.db.insert(account).values({
      id: randomUUID(),
      accountId: id,
      providerId: 'credential',
      userId: id,
      password: 'hash-antigo',
    });
    idsCriados.push(id);
  }

  async function semear(id: string) {
    await database.db.insert(navegadoresAutorizados).values({
      id: navegadorId,
      userId: id,
      nome: 'Navegador de teste',
      segredoHash: sha256Hex(segredo + id),
      criadoVia: 'PRIMEIRO',
    });
    const mais = new Date(Date.now() + 3_600_000);
    await database.db.insert(session).values([
      {
        id: `legada-${id}`,
        token: `legada-token-${id}`,
        userId: id,
        expiresAt: mais,
      },
      {
        id: `web-${id}`,
        tipo: 'WEB_STAFF',
        tokenHash: sha256Hex(`web-token-${id}`),
        userId: id,
        navegadorId,
        versaoSeguranca: 1,
        expiresAt: mais,
      },
      {
        id: `ext-${id}`,
        tipo: 'EXTENSAO',
        tokenHash: sha256Hex(`ext-token-${id}`),
        userId: id,
        navegadorId,
        versaoSeguranca: 1,
        sessaoOrigemId: `web-${id}`,
        expiresAt: new Date(Date.now() + 1_800_000),
      },
    ]);
    await database.db.insert(desafiosAutenticacao).values({
      userId: id,
      segredoHash: sha256Hex(`desafio-${id}`),
      versaoSeguranca: 1,
      expiraEm: mais,
    });
  }

  const sessoes = async (id: string) =>
    (
      await database.db
        .select({ id: session.id })
        .from(session)
        .where(eq(session.userId, id))
    )
      .map((s) => s.id)
      .sort();

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (
      !['localhost', '127.0.0.1'].includes(parsed.hostname) ||
      parsed.pathname !== '/kontabb_dispositivos_test'
    ) {
      throw new Error(
        'Use o PostgreSQL local de teste kontabb_dispositivos_test.',
      );
    }
    const config = new ConfigService({
      DATABASE_URL: url,
      NODE_ENV: 'test',
      APP_URL: 'http://localhost:3000',
    });
    database = new DatabaseService(config);
    const security = new StaffSecurityService();
    auth = new AuthService(
      database,
      config,
      new StaffDevicePolicyConfig(config),
      security,
    );
    // O import dinâmico de 'crypto' não roda no jest sem flag; o hash não é o foco.
    jest.spyOn(auth, 'hashPassword').mockResolvedValue('hash-novo');
    jest.spyOn(auth, 'verifyPassword').mockResolvedValue(true);
    usuarios = new UsuariosService(
      database,
      auth,
      security,
      { error: jest.fn() } as never,
      new StaffDevicePolicyConfig(config),
    );
    await database.db.insert(user).values({
      id: ator,
      name: 'Ator',
      email: `${ator}@teste.local`,
      role: 'ADMIN',
    });
    idsCriados.push(ator);
  });

  afterAll(async () => {
    for (const id of idsCriados) {
      await database.db.delete(user).where(eq(user.id, id));
    }
    await database.onModuleDestroy();
  });

  beforeEach(async () => {
    await database.db.delete(user).where(eq(user.id, staff));
    await criarStaff(staff, 'COLABORADOR');
  });

  it('autoriza a sessão web com uma consulta e recusa sem o cookie do navegador', async () => {
    await semear(staff);
    await database.db
      .update(navegadoresAutorizados)
      .set({ expiraEm: new Date(Date.now() + 3_600_000) })
      .where(eq(navegadoresAutorizados.userId, staff));
    // O segredo cru do navegador é `segredo + id` (hash gravado em semear).
    const cru = segredo + staff;
    const credencial = (token: string, transport: 'cookie' | 'bearer') => ({
      token,
      transport,
      ambiguous: false,
    });
    const ok = await auth.authorizeRequest(
      credencial(`web-token-${staff}`, 'cookie'),
      request('', cru),
    );
    expect(ok.ok).toBe(true);
    const copiada = await auth.authorizeRequest(
      credencial(`web-token-${staff}`, 'cookie'),
      request('', null),
    );
    expect(copiada).toMatchObject({ ok: false, code: 'NAVEGADOR_INVALIDO' });
    const comoBearer = await auth.authorizeRequest(
      credencial(`web-token-${staff}`, 'bearer'),
      request('', cru),
    );
    expect(comoBearer).toMatchObject({ ok: false, code: 'SESSAO_INVALIDA' });
    const extensao = await auth.authorizeRequest(
      credencial(`ext-token-${staff}`, 'bearer'),
      request('', null),
    );
    expect(extensao.ok).toBe(true);
    const legada = await auth.authorizeRequest(
      credencial(`legada-token-${staff}`, 'bearer'),
      request('', null),
    );
    expect(legada.ok).toBe(true);
  });

  it('troca de senha administrativa incrementa a versão e apaga só os tipos novos', async () => {
    await semear(staff);
    expect(
      await usuarios.changePassword({
        userId: staff,
        actorUserId: ator,
        password: 'nova-senha-123',
      }),
    ).toBe(true);
    expect(await sessoes(staff)).toEqual([`legada-${staff}`]);
    const [seguranca] = await database.db
      .select()
      .from(usuariosSeguranca)
      .where(eq(usuariosSeguranca.userId, staff));
    expect(seguranca.versaoSeguranca).toBe(2);
    const desafios = await database.db
      .select()
      .from(desafiosAutenticacao)
      .where(eq(desafiosAutenticacao.userId, staff));
    expect(desafios).toHaveLength(0);
    const [nav] = await database.db
      .select()
      .from(navegadoresAutorizados)
      .where(eq(navegadoresAutorizados.userId, staff));
    expect(nav.revogadoEm).toBeNull();
  });

  it('mudança de papel incrementa a versão; só renomear não', async () => {
    await semear(staff);
    await usuarios.updateSystemUser({
      userId: staff,
      actorUserId: ator,
      name: 'Outro nome',
    });
    expect(await sessoes(staff)).toHaveLength(3);
    await usuarios.updateSystemUser({
      userId: staff,
      actorUserId: ator,
      role: 'ADMIN',
    });
    expect(await sessoes(staff)).toEqual([`legada-${staff}`]);
    const [seguranca] = await database.db
      .select()
      .from(usuariosSeguranca)
      .where(eq(usuariosSeguranca.userId, staff));
    expect(seguranca.versaoSeguranca).toBe(2);
  });

  it('troca de senha pelo próprio usuário preserva o TOTP e a sessão LEGADA', async () => {
    await semear(staff);
    await database.db.insert(usuariosSeguranca).values({
      userId: staff,
      totpSegredoCifrado: 'v1:cifrado',
    });
    const hash = await auth.hashPassword('senha-atual-123');
    await database.db
      .update(account)
      .set({ password: hash })
      .where(eq(account.userId, staff));
    expect(
      await auth.changePassword({
        userId: staff,
        currentPassword: 'senha-atual-123',
        newPassword: 'senha-nova-456',
      }),
    ).toEqual({ ok: true });
    const [seguranca] = await database.db
      .select()
      .from(usuariosSeguranca)
      .where(eq(usuariosSeguranca.userId, staff));
    expect(seguranca.totpSegredoCifrado).toBe('v1:cifrado');
    expect(seguranca.versaoSeguranca).toBe(2);
    expect(await sessoes(staff)).toEqual([`legada-${staff}`]);
  });

  it('exclusão do usuário não deixa sessões nem navegadores', async () => {
    await semear(staff);
    expect(
      await usuarios.deleteSystemUser({ userId: staff, actorUserId: ator }),
    ).toBe(true);
    expect(await sessoes(staff)).toEqual([]);
    expect(
      await usuarios.deleteSystemUser({ userId: staff, actorUserId: ator }),
    ).toBe(false);
  });
});
