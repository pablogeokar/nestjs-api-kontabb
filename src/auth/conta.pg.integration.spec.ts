import { FaturamentoService } from '../fiscal/services/faturamento.service';
import { randomUUID, createHash } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { eq } from 'drizzle-orm';
import { ClienteService } from '../cliente/cliente.service';
import { ClientesService } from '../clientes/clientes.service';
import { DatabaseService } from '../database/database.service';
import {
  account,
  clientes,
  eventosAuditoria,
  relatoriosFaturamento,
  session,
  user,
  verification,
} from '../database/schema';
import { AuthService } from './auth.service';
import { StaffDevicePolicyConfig } from './staff-device-policy.config';
import { RESET_PREFIX, StaffSecurityService } from './staff-security.service';
import { sha256Hex } from './security-tokens';

const url = process.env.DISPOSITIVOS_TEST_URL;
const suite = url ? describe : describe.skip;
suite('ciclo de acesso do cliente no PostgreSQL', () => {
  let database: DatabaseService;
  let auth: AuthService;
  let portal: ClienteService;
  let empresas: ClientesService;
  const userId = randomUUID();
  const email = userId + '@teste.local';
  const inicial = 'Teste-inicial-1';
  let clientId: string;
  const emitir = (versao: number) =>
    auth.createSession(
      {
        id: randomUUID(),
        userId,
        token: randomUUID(),
        ipAddress: null,
        userAgent: null,
        expiresAt: new Date(Date.now() + 60000),
      },
      versao,
    );
  const sessoes = () =>
    database.db
      .select({ id: session.id })
      .from(session)
      .where(eq(session.userId, userId));

  beforeAll(() => {
    const parsed = new URL(url!);
    if (
      !['localhost', '127.0.0.1'].includes(parsed.hostname) ||
      parsed.pathname !== '/kontabb_dispositivos_test'
    )
      throw new Error('Banco de teste local obrigatório');
    const config = new ConfigService({
      DATABASE_URL: url,
      NODE_ENV: 'test',
      APP_URL: 'http://localhost:3000',
    });
    database = new DatabaseService(config);
    auth = new AuthService(
      database,
      config,
      new StaffDevicePolicyConfig(config),
      new StaffSecurityService(),
    );
    const logger = { info: jest.fn() } as never;
    portal = new ClienteService(database, auth, logger);
    empresas = new ClientesService(
      database,
      logger,
      {} as never,
      {} as never,
      auth,
      {} as never,
    );
  });
  beforeEach(async () => {
    const db = database.db;
    await db
      .insert(user)
      .values({ id: userId, email, name: 'Teste', role: 'CLIENTE' });
    await db.insert(account).values({
      id: randomUUID(),
      userId,
      providerId: 'credential',
      accountId: userId,
      password: await auth.hashPassword(inicial),
    });
    const [empresa] = await db
      .insert(clientes)
      .values({
        userId,
        cnpj: String(Math.floor(Math.random() * 1e14)).padStart(14, '0'),
        razaoSocial: 'Teste',
        primeiroLogin: true,
      })
      .returning({ id: clientes.id });
    clientId = empresa.id;
    await emitir(1);
  });
  afterEach(async () => {
    const db = database.db;
    await db
      .delete(verification)
      .where(eq(verification.identifier, RESET_PREFIX + userId));
    await db
      .delete(eventosAuditoria)
      .where(eq(eventosAuditoria.atorUserId, userId));
    await db
      .delete(relatoriosFaturamento)
      .where(eq(relatoriosFaturamento.clienteId, clientId));
    await db.delete(clientes).where(eq(clientes.userId, userId));
    await db.delete(user).where(eq(user.id, userId));
  });
  afterAll(async () => database?.onModuleDestroy());

  it('usa o id do relatório e restringe o PDF ao titular ativo com senha definitiva', async () => {
    const pdf = Buffer.from('PDF sintético');
    const download = jest.fn().mockResolvedValue(pdf);
    const service = new FaturamentoService(
      database,
      { download } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const codigo = 'KTB-' + randomUUID().replaceAll('-', '').toUpperCase();
    const [relatorio] = await database.db
      .insert(relatoriosFaturamento)
      .values({
        clienteId: clientId,
        codigo,
        empresaNome: 'Teste',
        empresaDocumento: '00000000000000',
        meses: [],
        total: '0.00',
        periodoInicio: '2026-01',
        periodoFim: '2026-02',
        status: 'EMITIDO',
        pdfKey: 'teste.pdf',
        pdfSha256: createHash('sha256').update(pdf).digest('hex'),
      })
      .returning({ id: relatoriosFaturamento.id });
    await expect(
      service.documentoCliente(relatorio.id, userId),
    ).rejects.toMatchObject({ status: 404 });
    await database.db
      .update(clientes)
      .set({ primeiroLogin: false })
      .where(eq(clientes.id, clientId));
    await expect(
      service.documentoCliente(codigo, userId),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      service.documentoCliente(relatorio.id, randomUUID()),
    ).rejects.toMatchObject({ status: 404 });
    expect(download).not.toHaveBeenCalled();
    await expect(
      service.documentoCliente(relatorio.id, userId),
    ).resolves.toEqual(pdf);
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('conclui o primeiro acesso uma vez e invalida autenticações iniciadas antes da troca', async () => {
    const anterior = await auth.authenticateUser(email, inicial);
    const senhas = ['Teste-nova-1', 'Teste-nova-2'];
    const respostas = await Promise.all(
      senhas.map((newPassword) =>
        portal.completeFirstLogin({
          userId,
          currentPassword: inicial,
          newPassword,
        }),
      ),
    );
    expect(respostas.filter((r) => r.ok)).toHaveLength(1);
    expect(await auth.authenticateUser(email, inicial)).toBeNull();
    expect(
      await auth.authenticateUser(
        email,
        senhas[respostas.findIndex((r) => r.ok)],
      ),
    ).toMatchObject({ versaoSeguranca: 2 });
    expect(await sessoes()).toHaveLength(0);
    await expect(emitir(anterior!.versaoSeguranca)).rejects.toMatchObject({
      status: 401,
    });
  });
  it('revoga sessões e links nas transições, sem incrementar a versão por repetição', async () => {
    const link = await auth.createPasswordResetToken(email);
    const alterar = (suspenso: boolean) =>
      empresas.setClientSuspension({ clientId, actorUserId: userId, suspenso });
    expect(await alterar(true)).toBe(true);
    expect(await auth.createPasswordResetToken(email)).toBeNull();
    expect(await sessoes()).toHaveLength(0);
    expect(await auth.resetPasswordWithToken(link!.token, 'Outra-123')).toEqual(
      { ok: false },
    );
    await alterar(true);
    await emitir(2);
    await alterar(false);
    expect(await sessoes()).toHaveLength(0);
    await emitir(3);
  });
  it('mantém senha, primeiro acesso e sessão se falhar a revogação', async () => {
    const falha = jest
      .spyOn(auth, 'invalidateAccountAccess')
      .mockRejectedValueOnce(new Error('Falha simulada'));
    await expect(
      portal.completeFirstLogin({
        userId,
        currentPassword: inicial,
        newPassword: 'Outra-senha-1',
      }),
    ).rejects.toThrow('Falha simulada');
    falha.mockRestore();
    expect(await auth.authenticateUser(email, inicial)).toBeTruthy();
    expect(await sessoes()).toHaveLength(1);
    const [cliente] = await database.db
      .select({ primeiro: clientes.primeiroLogin })
      .from(clientes)
      .where(eq(clientes.id, clientId));
    expect(cliente.primeiro).toBe(true);
  });

  it('recusa links expirados sem alterar a sessão', async () => {
    const link = await auth.createPasswordResetToken(email);
    await database.db
      .update(verification)
      .set({ expiresAt: new Date(0) })
      .where(eq(verification.identifier, RESET_PREFIX + userId));
    expect(
      await auth.resetPasswordWithToken(link!.token, 'Outra-senha-2'),
    ).toEqual({ ok: false });
    expect(await sessoes()).toHaveLength(1);
  });

  it('guarda só o resumo, substitui o link e consome uma única vez sob concorrência', async () => {
    const anterior = await auth.createPasswordResetToken(email);
    const link = await auth.createPasswordResetToken(email);
    const [stored] = await database.db
      .select()
      .from(verification)
      .where(eq(verification.identifier, RESET_PREFIX + userId));
    expect(stored.value).toBe(sha256Hex(link!.token));
    expect(
      await auth.resetPasswordWithToken(anterior!.token, 'Outra-123'),
    ).toEqual({ ok: false });
    const results = await Promise.all(
      ['Teste-nova-1', 'Teste-nova-2'].map((p) =>
        auth.resetPasswordWithToken(link!.token, p),
      ),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await sessoes()).toHaveLength(0);
  });
});
