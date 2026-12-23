import { Test } from '@nestjs/testing';
import { NestExpressApplication } from '@nestjs/platform-express';
import * as request from 'supertest';
import { AppModule } from './app.module';
import { HtmlToPdfService } from './html-to-pdf/html-to-pdf.service';
import { configureHttp } from './http-config';
import { configureSwagger } from './swagger';

describe('Swagger documentation', () => {
  let app: NestExpressApplication;
  const pdf = Buffer.from('%PDF-1.7\n');
  const render = jest.fn<
    ReturnType<HtmlToPdfService['htmlToPdf']>,
    Parameters<HtmlToPdfService['htmlToPdf']>
  >();

  async function start(env: NodeJS.ProcessEnv = {}) {
    render.mockReset().mockResolvedValue(pdf);
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(HtmlToPdfService)
      .useValue({ htmlToPdf: render })
      .compile();
    app = module.createNestApplication<NestExpressApplication>({
      bodyParser: false,
    });
    configureHttp(app, env);
    const document = configureSwagger(app, env);
    await app.init();
    return document;
  }

  afterEach(async () => {
    if (app) await app.close();
  });

  it('serves an OpenAPI contract with every PDF field, examples, binary success and JSON errors', async () => {
    const document = await start();
    await request(app.getHttpServer())
      .get('/docs-json')
      .expect(200)
      .expect('Content-Type', /application\/json/)
      .expect(JSON.stringify(document));
    expect(Object.keys(document.paths).sort()).toEqual(['/', '/html-to-pdf']);
    expect(document.paths['/html-to-pdf'].post).toMatchObject({
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/CreatePdfDto' },
            examples: {
              nicolini: { value: { format: 'A4', marginMm: 0 } },
              a3Landscape: {
                value: { format: 'A3', orientation: 'landscape' },
              },
              custom: {
                value: { format: 'custom', width: '148mm', height: '210mm' },
              },
              checklog: {
                value: { pageNumberStartPage: 2, headerExcludedPages: [1] },
              },
            },
          },
        },
      },
      responses: {
        '201': {
          content: {
            'application/pdf': { schema: { type: 'string', format: 'binary' } },
          },
          headers: {
            'Content-Disposition': { schema: { type: 'string' } },
            'Content-Length': { schema: { type: 'integer' } },
          },
        },
        '503': { headers: { 'Retry-After': { schema: { type: 'integer' } } } },
      },
    });
    const schema = document.components?.schemas?.CreatePdfDto;
    if (!schema || !('properties' in schema)) {
      throw new Error('PDF request schema was not generated');
    }
    expect(Object.keys(schema.properties ?? {}).sort()).toEqual(
      [
        'html',
        'marginMm',
        'footerHtml',
        'headerHtml',
        'format',
        'orientation',
        'width',
        'height',
        'leftMarginText',
        'rightMarginText',
        'headerExcludedPages',
        'footerExcludedPages',
        'pageNumberStartPage',
      ].sort(),
    );
    expect(schema.required).toEqual(['html']);
    expect(schema.properties).toMatchObject({
      format: { default: 'A4', enum: ['A3', 'A4', 'custom'] },
      marginMm: { minimum: 0, maximum: 50 },
      headerExcludedPages: {
        type: 'array',
        items: { type: 'integer', minimum: 1 },
      },
    });
    for (const status of ['400', '401', '413', '415', '500', '503']) {
      expect(
        document.paths['/html-to-pdf'].post?.responses[status],
      ).toMatchObject({
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/PdfErrorDto' },
          },
        },
      });
    }
    expect(render).not.toHaveBeenCalled();
  });

  it('serves the UI, local assets and YAML without a CDN or external validator', async () => {
    await start();
    const html = await request(app.getHttpServer())
      .get('/docs')
      .expect(200)
      .expect('Content-Type', /text\/html/);
    const assets = [
      ...html.text.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g),
    ];
    expect(assets.length).toBeGreaterThan(0);
    for (const [, path] of assets) {
      const url = new URL(path, 'http://localhost/docs');
      expect(url.origin).toBe('http://localhost');
      await request(app.getHttpServer()).get(url.pathname).expect(200);
    }
    const init = await request(app.getHttpServer())
      .get('/docs/swagger-ui-init.js')
      .expect(200);
    expect(init.text).toMatch(/"persistAuthorization":\s*false/);
    expect(init.text).toMatch(/"validatorUrl":\s*null/);
    await request(app.getHttpServer()).get('/docs/').expect(200);
    await request(app.getHttpServer())
      .get('/docs-yaml')
      .expect(200)
      .expect('Content-Type', /yaml/);
    expect(render).not.toHaveBeenCalled();
  });

  it.each([undefined, 'swagger-test-service-token-with-32-characters'])(
    'matches the deployed authentication requirement without exposing the configured token (%s)',
    async (token) => {
      const document = await start(
        token === undefined ? {} : { PDF_SERVICE_TOKEN: token },
      );
      expect(document.paths['/html-to-pdf'].post?.security).toEqual(
        token === undefined ? [] : [{ 'pdf-service-token': [] }],
      );
      await request(app.getHttpServer()).get('/docs').expect(200);
      if (token !== undefined) {
        expect(JSON.stringify(document)).not.toContain(token);
        const init = await request(app.getHttpServer())
          .get('/docs/swagger-ui-init.js')
          .expect(200);
        expect(init.text).not.toContain(token);
        await request(app.getHttpServer())
          .post('/html-to-pdf')
          .send({ html: '<p>Sem token</p>' })
          .expect(401);
        expect(render).not.toHaveBeenCalled();
      }
      const conversion = request(app.getHttpServer())
        .post('/html-to-pdf')
        .send({ html: '<p>Exemplo</p>', marginMm: 0 });
      if (token !== undefined) conversion.auth(token, { type: 'bearer' });
      const response = await conversion
        .expect(201)
        .expect('Content-Type', /application\/pdf/)
        .expect('Content-Disposition', 'attachment; filename="documento.pdf"')
        .expect('Content-Length', String(pdf.length));
      expect(response.body).toEqual(pdf);
      expect(render).toHaveBeenCalledWith(
        '<p>Exemplo</p>',
        undefined,
        undefined,
        expect.objectContaining({ marginMm: 0 }),
      );
    },
  );
});
