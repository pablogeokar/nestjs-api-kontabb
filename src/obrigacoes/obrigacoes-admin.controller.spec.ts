import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { Server } from 'node:http';
import request from 'supertest';
import { AuthGuard } from '../auth/auth.guard';
import { AuthService } from '../auth/auth.service';
import { SessionTokenService } from '../auth/session-token.service';
import { AppLogger } from '../common/logger.service';
import { ObrigacoesAdminController } from './obrigacoes-admin.controller';
import { ObrigacoesService } from './obrigacoes.service';

describe('endpoints administrativos de obrigações', () => {
  let app: INestApplication<Server>;
  let server: Server;
  const service = {
    painel: jest.fn().mockResolvedValue({}),
    detalhe: jest.fn().mockResolvedValue({}),
  };
  const painel = '/admin/obrigacoes/painel';
  const clienteId = '87857fec-9c58-4a78-9339-09d372902499';
  const detalhe = `/admin/clientes/${clienteId}/obrigacoes`;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [ObrigacoesAdminController],
      providers: [
        AuthGuard,
        Reflector,
        { provide: AppLogger, useValue: {} },
        {
          provide: SessionTokenService,
          useValue: {
            extractCredential: (req: { headers: Record<string, string> }) =>
              req.headers.authorization
                ? { token: req.headers.authorization, transport: 'bearer' }
                : null,
          },
        },
        {
          provide: AuthService,
          useValue: {
            authorizeRequest: (credential: { token: string } | null) =>
              credential
                ? {
                    ok: true,
                    user: { id: 'sessao', role: credential.token },
                    session: { id: 's', tipo: 'LEGADA' },
                  }
                : { ok: false, status: 401, code: 'SESSAO_INVALIDA' },
          },
        },
        { provide: ObrigacoesService, useValue: service },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
    server = app.getHttpServer();
  });

  afterAll(() => app.close());
  beforeEach(() => jest.clearAllMocks());

  it('bloqueia CLIENTE nos dois endpoints antes de consultar os dados', async () => {
    for (const path of [painel, detalhe]) {
      await request(server)
        .get(path)
        .set('Authorization', 'CLIENTE')
        .expect(403);
      await request(server).get(path).expect(401);
    }
    expect(service.painel).not.toHaveBeenCalled();
    expect(service.detalhe).not.toHaveBeenCalled();
  });

  it.each(['ADMIN', 'COLABORADOR'])(
    'permite %s e converte a paginação',
    async (role) => {
      await request(server)
        .get(`${painel}?page=2&pageSize=50&tipo=DAS-COMPL&meses=12`)
        .set('Authorization', role)
        .expect(200);
      expect(service.painel).toHaveBeenCalledWith(
        expect.objectContaining({
          page: 2,
          pageSize: 50,
          tipo: 'DAS-COMPL',
          meses: '12',
        }),
      );
      await request(server)
        .get(`${detalhe}?competencia=2026-12`)
        .set('Authorization', role)
        .expect(200);
      expect(service.detalhe).toHaveBeenCalledWith(clienteId, '2026-12');
    },
  );

  it.each([
    'competencia=0000-01',
    'competencia=2026-13',
    'status=VENCIDO',
    'tipo=FOLHA-PAGAMENTO',
    'pageSize=51',
    'page=1e3',
    'meses=7',
    'page=1&page=2',
  ])('rejeita %s', async (query) => {
    await request(server)
      .get(`${painel}?${query}`)
      .set('Authorization', 'ADMIN')
      .expect(400);
    expect(service.painel).not.toHaveBeenCalled();
  });
});
