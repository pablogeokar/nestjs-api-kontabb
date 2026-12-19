import {
  BadRequestException,
  ForbiddenException,
  type INestApplication,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Server } from 'http';
import request from 'supertest';
import { GuiasController } from './guias.controller';
import { GuiasService } from './guias.service';
import { AppLogger } from '../common/logger.service';
import { RateLimitService } from '../common/rate-limit.service';
import type { CurrentUser } from '../common/types';
import { AuthGuard } from '../auth/auth.guard';
import { ROLES_KEY } from '../auth/roles.decorator';

const USER: CurrentUser = {
  id: 'user-id',
  name: 'User',
  email: 'user@example.com',
  role: 'CLIENTE',
};

const STAFF: CurrentUser = {
  ...USER,
  id: 'staff-id',
  role: 'ADMIN',
};

describe('GuiasController receipt URL', () => {
  const getAccessibleGuia = jest.fn();
  const getSignedUrl = jest.fn();
  const consume = jest.fn().mockResolvedValue(undefined);
  const controller = new GuiasController(
    {
      getAccessibleGuia,
      getSignedUrl,
    } as unknown as GuiasService,
    { generateRequestId: jest.fn() } as unknown as AppLogger,
    { consume } as unknown as RateLimitService,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    consume.mockResolvedValue(undefined);
  });

  it('returns a short-lived signed URL for an authorized receipt', async () => {
    getAccessibleGuia.mockResolvedValue({
      guia: { comprovanteKey: 'receipts/guia/receipt.pdf' },
      authorized: true,
    });
    getSignedUrl.mockResolvedValue('https://signed.example/receipt');

    await expect(
      controller.getReceiptSignedUrl(
        '5e207394-50e4-41d9-90c2-34f4f5f8e462',
        USER,
      ),
    ).resolves.toEqual({ url: 'https://signed.example/receipt' });
    expect(getSignedUrl).toHaveBeenCalledWith('receipts/guia/receipt.pdf');
  });

  it('allows staff to access an existing receipt', async () => {
    getAccessibleGuia.mockResolvedValue({
      guia: { comprovanteKey: 'receipts/guia/receipt.pdf' },
      authorized: true,
    });
    getSignedUrl.mockResolvedValue('https://signed.example/receipt');

    await expect(
      controller.getReceiptSignedUrl(
        '5e207394-50e4-41d9-90c2-34f4f5f8e462',
        STAFF,
      ),
    ).resolves.toEqual({ url: 'https://signed.example/receipt' });
    expect(getAccessibleGuia).toHaveBeenCalledWith(
      '5e207394-50e4-41d9-90c2-34f4f5f8e462',
      STAFF,
    );
  });

  it('returns 404 when the guia does not exist', async () => {
    getAccessibleGuia.mockResolvedValue({ guia: null, authorized: false });

    await expect(
      controller.getReceiptSignedUrl(
        '5e207394-50e4-41d9-90c2-34f4f5f8e462',
        USER,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('returns 403 for another client guia', async () => {
    getAccessibleGuia.mockResolvedValue({
      guia: { comprovanteKey: 'receipt.pdf' },
      authorized: false,
    });

    await expect(
      controller.getReceiptSignedUrl(
        '5e207394-50e4-41d9-90c2-34f4f5f8e462',
        USER,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('returns 404 when the guia has no receipt', async () => {
    getAccessibleGuia.mockResolvedValue({
      guia: { comprovanteKey: null },
      authorized: true,
    });

    await expect(
      controller.getReceiptSignedUrl(
        '5e207394-50e4-41d9-90c2-34f4f5f8e462',
        USER,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('GuiasController data real do pagamento', () => {
  const id = '08383b59-970d-48a1-b3fc-8a2c1c640779';
  const getAccessibleGuia = jest.fn();
  const confirmPayment = jest.fn();
  const controller = new GuiasController(
    { getAccessibleGuia, confirmPayment } as unknown as GuiasService,
    { generateRequestId: jest.fn() } as unknown as AppLogger,
    {
      consume: jest.fn().mockResolvedValue(undefined),
    } as unknown as RateLimitService,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    getAccessibleGuia.mockResolvedValue({
      guia: { status: 'PENDENTE' },
      authorized: true,
    });
    confirmPayment.mockResolvedValue({ ok: true });
  });

  it('permite à equipe registrar a data informada pelo e-CAC', async () => {
    await expect(
      controller.confirmPayment(
        id,
        { paid_at: '2026-10-20' },
        undefined,
        STAFF,
      ),
    ).resolves.toEqual({
      success: true,
      message: 'Pagamento registrado com sucesso.',
    });
    expect(confirmPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        guiaId: id,
        userId: STAFF.id,
        paidAtDate: '2026-10-20',
      }),
    );
  });

  it('impede que clientes informem uma data retroativa', async () => {
    await expect(
      controller.confirmPayment(id, { paid_at: '2026-10-20' }, undefined, USER),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(confirmPayment).not.toHaveBeenCalled();
  });

  it('rejeita data de pagamento impossível', async () => {
    await expect(
      controller.confirmPayment(
        id,
        { paid_at: '2026-02-30' },
        undefined,
        STAFF,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(confirmPayment).not.toHaveBeenCalled();
  });

  it('orienta conciliação quando a obrigação fiscal já está quitada', async () => {
    confirmPayment.mockResolvedValueOnce({
      ok: false,
      code: 'FISCAL_ALREADY_SETTLED',
    });
    await expect(
      controller.confirmPayment(id, {}, undefined, USER),
    ).rejects.toThrow('A obrigação fiscal vinculada já está quitada');
  });
});

describe('GuiasController comprovante de guia já paga', () => {
  const id = '08383b59-970d-48a1-b3fc-8a2c1c640779';
  const getAccessibleGuia = jest.fn();
  const attachReceiptToPaidGuia = jest.fn();
  const controller = new GuiasController(
    { getAccessibleGuia, attachReceiptToPaidGuia } as unknown as GuiasService,
    {
      generateRequestId: jest.fn().mockReturnValue('request-1'),
    } as unknown as AppLogger,
    {
      consume: jest.fn().mockResolvedValue(undefined),
    } as unknown as RateLimitService,
  );
  const file = {
    buffer: Buffer.from('%PDF-1.4\ncomprovante'),
    size: 21,
    mimetype: 'application/pdf',
  } as unknown as Express.Multer.File;

  beforeEach(() => {
    jest.clearAllMocks();
    getAccessibleGuia.mockResolvedValue({
      guia: { status: 'PAGO', comprovanteKey: null },
      authorized: true,
    });
    attachReceiptToPaidGuia.mockResolvedValue({ ok: true });
  });

  it('anexa PDF à guia paga sem registrar nova baixa', async () => {
    const handler = Object.getOwnPropertyDescriptor(
      GuiasController.prototype,
      'attachReceiptToPaidGuia',
    )?.value as (...args: unknown[]) => unknown;
    expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual([
      'ADMIN',
      'COLABORADOR',
    ]);
    await expect(
      controller.attachReceiptToPaidGuia(
        id,
        { observation: 'Documento oficial' },
        file,
        STAFF,
      ),
    ).resolves.toEqual({
      success: true,
      message: 'Comprovante anexado à guia já paga.',
    });
    expect(attachReceiptToPaidGuia).toHaveBeenCalledWith(
      expect.objectContaining({
        guiaId: id,
        userId: STAFF.id,
        observation: 'Documento oficial',
        receipt: expect.objectContaining({
          contentType: 'application/pdf',
          extension: 'pdf',
        }) as unknown,
      }),
    );
  });

  it('impede duplicação ou anexação em guia pendente', async () => {
    getAccessibleGuia.mockResolvedValueOnce({
      guia: { status: 'PAGO', comprovanteKey: 'receipt.pdf' },
      authorized: true,
    });
    await expect(
      controller.attachReceiptToPaidGuia(id, {}, file, STAFF),
    ).rejects.toBeInstanceOf(BadRequestException);
    getAccessibleGuia.mockResolvedValueOnce({
      guia: { status: 'PENDENTE', comprovanteKey: null },
      authorized: true,
    });
    await expect(
      controller.attachReceiptToPaidGuia(id, {}, file, STAFF),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(attachReceiptToPaidGuia).not.toHaveBeenCalled();
  });

  it('rejeita PDF com assinatura inválida', async () => {
    const invalid = {
      ...file,
      buffer: Buffer.from('HTML'),
      size: 4,
    } as Express.Multer.File;
    await expect(
      controller.attachReceiptToPaidGuia(id, {}, invalid, STAFF),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(attachReceiptToPaidGuia).not.toHaveBeenCalled();
  });
});

describe('GuiasController document access tracking', () => {
  const guiaId = '08383b59-970d-48a1-b3fc-8a2c1c640779';

  function createController() {
    const guiasService = {
      getAccessibleGuia: jest.fn(),
      getSignedUrl: jest.fn(),
      recordGuiaView: jest.fn(),
    };
    const rateLimit = { consume: jest.fn().mockResolvedValue(undefined) };
    const controller = new GuiasController(
      guiasService as never,
      {} as never,
      rateLimit as never,
    );
    return { controller, guiasService, rateLimit };
  }

  it('não atribui a prévia da guia ao titular', async () => {
    const { controller, guiasService } = createController();
    guiasService.getAccessibleGuia.mockResolvedValue({
      guia: { arquivoKey: 'guia.pdf' },
      isStaff: false,
      authorized: true,
    });
    guiasService.getSignedUrl.mockResolvedValue('https://storage.example/guia');
    await controller.getSignedUrl(guiaId, { ...USER, impersonatedBy: 'staff' });
    expect(guiasService.recordGuiaView).not.toHaveBeenCalled();
  });

  it('persiste o acesso do cliente antes de devolver a URL da guia', async () => {
    const { controller, guiasService } = createController();
    guiasService.getAccessibleGuia.mockResolvedValue({
      guia: { arquivoKey: 'guias/guia.pdf' },
      isStaff: false,
      authorized: true,
    });
    guiasService.getSignedUrl.mockResolvedValue('https://storage.example/guia');
    guiasService.recordGuiaView.mockResolvedValue(undefined);

    await expect(controller.getSignedUrl(guiaId, USER)).resolves.toEqual({
      url: 'https://storage.example/guia',
    });
    expect(guiasService.recordGuiaView).toHaveBeenCalledWith(guiaId, USER.id);
  });

  it('não entrega a URL ao cliente quando não consegue registrar o acesso', async () => {
    const { controller, guiasService } = createController();
    guiasService.getAccessibleGuia.mockResolvedValue({
      guia: { arquivoKey: 'guias/guia.pdf' },
      isStaff: false,
      authorized: true,
    });
    guiasService.getSignedUrl.mockResolvedValue('https://storage.example/guia');
    guiasService.recordGuiaView.mockRejectedValue(
      new Error('database unavailable'),
    );

    await expect(controller.getSignedUrl(guiaId, USER)).rejects.toThrow(
      'database unavailable',
    );
  });
});

describe('GuiasController receipt route validation', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [GuiasController],
      providers: [
        {
          provide: GuiasService,
          useValue: {
            getAccessibleGuia: jest.fn(),
            getSignedUrl: jest.fn(),
          },
        },
        {
          provide: AppLogger,
          useValue: { generateRequestId: jest.fn() },
        },
        {
          provide: RateLimitService,
          useValue: { consume: jest.fn() },
        },
      ],
    })
      .overrideGuard(AuthGuard)
      .useValue({
        canActivate: (context: {
          switchToHttp(): {
            getRequest(): { user?: CurrentUser };
          };
        }) => {
          context.switchToHttp().getRequest().user = USER;
          return true;
        },
      })
      .compile();

    app = module.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('returns 400 for an invalid receipt guia UUID', async () => {
    await request(app.getHttpServer() as Server)
      .get('/guias/not-a-uuid/comprovante')
      .expect(400);
  });
});
