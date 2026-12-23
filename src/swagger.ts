import { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

export function configureSwagger(
  app: INestApplication,
  env: NodeJS.ProcessEnv = process.env,
) {
  const config = new DocumentBuilder()
    .setTitle('HTML to PDF API')
    .setVersion('1.0.0')
    .setDescription(
      [
        'Gerador de PDF compartilhado por Nicolini e Checklog. Recebe HTML confiavel e devolve os bytes do PDF, nao JSON nem uma URL.',
        '',
        '### Autenticacao',
        'Quando PDF_SERVICE_TOKEN esta configurado (minimo de 32 caracteres), use Authorize e informe somente o token de servico (nao e um JWT). O Swagger envia Authorization: Bearer <token>. Sem essa variavel, a conversao nao exige autenticacao.',
        '',
        '### Limites operacionais',
        '- Envie application/json sem compressao. PDF_MAX_REQUEST_BYTES aceita unlimited (padrao) ou um inteiro de 1024 a 104857600 bytes (100 MiB). Imagens e fontes base64 contam no JSON completo. Sem limite, requisicoes grandes podem esgotar a memoria.',
        '- PDF_MAX_CONCURRENT_REQUESTS: padrao 1 (1 a 8); PDF_MAX_QUEUED_REQUESTS: padrao 5 (0 a 100).',
        '- PDF_QUEUE_TIMEOUT_MS: padrao 30000 ms (1000 a 300000). Fila cheia ou expirada e encerramento do servico retornam 503. Rejeicoes por limite HTTP incluem Retry-After: 5; outros erros 503 podem omitir esse header.',
        '- O servidor Node limita o recebimento do corpo a 60 s e dos headers a 30 s; isso nao e um timeout total de renderizacao. Na Lambda, tambem valem os limites do API Gateway/Lambda.',
        '',
        '### Renderizacao',
        'O Chromium interpreta CSS, imagens e fontes do HTML e imprime fundos. Recursos externos precisam estar acessiveis ao servidor. Prefira recursos estaveis ou incorporados (data URLs).',
        'Cabecalho e rodape sao templates nativos isolados do CSS do documento. Exclusoes usam paginas fisicas e preservam o espaco do conteudo; textos laterais sao sobrepostos no PDF final.',
        '',
        '### Uso seguro',
        'Este servico nao e um sandbox para HTML hostil. Mantenha-o em rede privada ou atras dos controles de acesso apropriados. Try it out executa uma conversao real e consome recursos.',
      ].join('\n'),
    )
    .addTag('PDF', 'Conversao de HTML em PDF e opcoes de impressao.')
    .addTag('Servico', 'Resposta basica do servidor HTTP.')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        description:
          'Token de servico definido em PDF_SERVICE_TOKEN. Informe somente o valor, sem o prefixo Bearer.',
      },
      'pdf-service-token',
    )
    .build();

  const document = SwaggerModule.createDocument(app, config);
  const operation = document.paths['/html-to-pdf'].post!;
  operation.security =
    env.PDF_SERVICE_TOKEN === undefined ? [] : [{ 'pdf-service-token': [] }];

  SwaggerModule.setup('docs', app, document, {
    customSiteTitle: 'HTML to PDF - Documentacao',
    swaggerOptions: {
      persistAuthorization: false,
      validatorUrl: null,
      displayRequestDuration: true,
      filter: true,
      docExpansion: 'list',
    },
  });
  return document;
}
