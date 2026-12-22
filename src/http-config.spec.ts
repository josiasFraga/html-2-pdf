import { Test } from '@nestjs/testing';
import { NestExpressApplication } from '@nestjs/platform-express';
import * as request from 'supertest';
import { AppModule } from './app.module';
import { HtmlToPdfService } from './html-to-pdf/html-to-pdf.service';
import { configureHttp } from './http-config';

describe('PDF HTTP limits', () => {
  let app: NestExpressApplication;
  const render = jest.fn();
  const limit = 256 * 1024;
  beforeEach(async () => {
    render.mockReset().mockResolvedValue(Buffer.from('%PDF-1.7\n'));
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(HtmlToPdfService)
      .useValue({ htmlToPdf: render })
      .compile();
    app = module.createNestApplication<NestExpressApplication>({
      bodyParser: false,
    });

    configureHttp(app, {
      PDF_MAX_REQUEST_BYTES: String(limit),
      PDF_MAX_CONCURRENT_REQUESTS: '1',
      PDF_MAX_QUEUED_REQUESTS: '1',
    });
    await app.init();
  });
  afterEach(async () => {
    await app.close();
  });

  it('accepts the reported 185191-byte payload and the exact configured boundary', async () => {
    for (const size of [185191, limit]) {
      const body = JSON.stringify({ html: 'a'.repeat(size - 11) });
      expect(Buffer.byteLength(body)).toBe(size);
      await request(app.getHttpServer())
        .post('/html-to-pdf')
        .set('Content-Type', 'application/json')
        .send(body)
        .expect(201)
        .expect('Content-Type', /application\/pdf/);
    }
    expect(render).toHaveBeenCalledTimes(2);
  });
  it('rejects one byte over the limit with a clear 413 before rendering, then releases the slot', async () => {
    const response = await request(app.getHttpServer())
      .post('/html-to-pdf')
      .send({ html: 'a'.repeat(limit - 10) })
      .expect(413);
    expect(response.body).toHaveProperty(
      'message',
      expect.stringContaining('PDF_MAX_REQUEST_BYTES'),
    );
    expect(render).not.toHaveBeenCalled();
    await request(app.getHttpServer())
      .post('/html-to-pdf')
      .send({ html: '<p>OK</p>' })
      .expect(201);
  });
  it('measures bytes rather than characters', async () => {
    await request(app.getHttpServer())
      .post('/html-to-pdf')
      .send({ html: 'á'.repeat(limit / 2) })
      .expect(413);
    expect(render).not.toHaveBeenCalled();
  });
  it('rejects compressed JSON instead of allowing decompression expansion', async () => {
    await request(app.getHttpServer())
      .post('/html-to-pdf')
      .set('Content-Encoding', 'gzip')
      .send({ html: '<p>test</p>' })
      .expect(415);
    expect(render).not.toHaveBeenCalled();
  });
  it('rejects malformed JSON without echoing its content', async () => {
    const response = await request(app.getHttpServer())
      .post('/html-to-pdf')
      .set('Content-Type', 'application/json')
      .send('{"html":"private')
      .expect(400);
    expect(JSON.stringify(response.body)).not.toContain('private');
    expect(render).not.toHaveBeenCalled();
    await request(app.getHttpServer())
      .post('/html-to-pdf')
      .send({ html: '<p>valid after malformed JSON</p>' })
      .expect(201);
    expect(render).toHaveBeenCalledTimes(1);
  });
  it('admits only the configured active-plus-queued HTTP requests and releases capacity', async () => {
    let finishFirst!: (buffer: Buffer) => void;
    let finishSecond!: (buffer: Buffer) => void;
    let startedFirst!: () => void;
    let startedSecond!: () => void;
    const firstReady = new Promise<void>((resolve) => { startedFirst = resolve; });
    const secondReady = new Promise<void>((resolve) => { startedSecond = resolve; });
    render.mockImplementationOnce(() => {
      startedFirst();
      return new Promise<Buffer>((resolve) => { finishFirst = resolve; });
    }).mockImplementationOnce(() => {
      startedSecond();
      return new Promise<Buffer>((resolve) => { finishSecond = resolve; });
    });
    const first = request(app.getHttpServer())
      .post('/html-to-pdf')
      .send({ html: 'first' })
      .then((res) => res);
    await firstReady;
    const second = request(app.getHttpServer())
      .post('/html-to-pdf')
      .send({ html: 'second' })
      .then((res) => res);
    await secondReady;
    try {
      await request(app.getHttpServer())
        .post('/html-to-pdf').send({ html: 'overflow' })
        .expect(503)
        .expect('Retry-After', '5');
      expect(render).toHaveBeenCalledTimes(2);
    } finally {
      finishFirst(Buffer.from('%PDF-1.7\n'));
      finishSecond(Buffer.from('%PDF-1.7\n'));
    }
    expect((await first).status).toBe(201);
    expect((await second).status).toBe(201);
    await request(app.getHttpServer())
      .post('/html-to-pdf')
      .send({ html: 'third' })
      .expect(201);
  });
  it.each([
    { PDF_MAX_REQUEST_BYTES: '0' },
    { PDF_MAX_REQUEST_BYTES: String(101 * 1024 * 1024) },
    { PDF_MAX_CONCURRENT_REQUESTS: '9' },
    { PDF_MAX_QUEUED_REQUESTS: '101' },
    { PDF_QUEUE_TIMEOUT_MS: '999' },
  ])('refuses unsafe configuration %j', (env) => {
    expect(() => configureHttp(app, env)).toThrow('must be an integer');
  });
});

describe('PDF HTTP without a size limit', () => {
  let app: NestExpressApplication;
  const render = jest.fn();
  afterEach(async () => {
    if (app) await app.close();
  });

  it.each([
    ['default', {}],
    ['explicit', { PDF_MAX_REQUEST_BYTES: 'unlimited' }],
  ])('accepts a request above the former 20 MiB limit with %s configuration', async (_label, env) => {
    render.mockReset().mockResolvedValue(Buffer.from('%PDF-1.7\n'));
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(HtmlToPdfService)
      .useValue({ htmlToPdf: render })
      .compile();
    app = module.createNestApplication<NestExpressApplication>({ bodyParser: false });
    configureHttp(app, env);
    await app.init();
    await request(app.getHttpServer())
      .post('/html-to-pdf')
      .send({ html: 'a'.repeat(20 * 1024 * 1024 + 1) })
      .expect(201);
    expect(render).toHaveBeenCalledTimes(1);
  });
});

describe('PDF service authentication', () => {
  let app: NestExpressApplication;
  const render = jest.fn();
  const token = 'service-token-with-at-least-32-characters';
  beforeEach(async () => {
    render.mockReset().mockResolvedValue(Buffer.from('%PDF-1.7\n'));
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(HtmlToPdfService)
      .useValue({ htmlToPdf: render })
      .compile();
    app = module.createNestApplication<NestExpressApplication>({ bodyParser: false });
    configureHttp(app, { PDF_SERVICE_TOKEN: token });
    await app.init();
  });
  afterEach(async () => { await app.close(); });

  it('requires the configured bearer token before parsing or rendering', async () => {
    const auth = ['Bearer', token].join(' ');
    await request(app.getHttpServer()).post('/html-to-pdf').send({ html: '<p>no auth</p>' }).expect(401);
    await request(app.getHttpServer()).post('/html-to-pdf')
      .set('Authorization', ['Bearer', 'wrong-token-with-at-least-32-characters'].join(' '))
      .send({ html: '<p>no auth</p>' }).expect(401);
    expect(render).not.toHaveBeenCalled();
    await request(app.getHttpServer()).post('/html-to-pdf')
      .set('Authorization', auth)
      .send({ html: '<p>authorized</p>' }).expect(201);
    expect(render).toHaveBeenCalledTimes(1);
  });

  it('rejects short service tokens during startup configuration', () => {
    expect(() => configureHttp(app, { PDF_SERVICE_TOKEN: 'short' })).toThrow('at least 32 characters');
  });
});
