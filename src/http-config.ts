import { Logger } from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import { NestExpressApplication } from '@nestjs/platform-express';
import type {
  ErrorRequestHandler,
  Request,
  Response,
  NextFunction,
} from 'express';

function boundedInteger(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (
    !/^\d+$/.test(raw) ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

export function pdfConcurrency(env: NodeJS.ProcessEnv = process.env) {
  return boundedInteger(env, 'PDF_MAX_CONCURRENT_REQUESTS', 1, 1, 8);
}

export function pdfQueueSize(env: NodeJS.ProcessEnv = process.env) {
  return boundedInteger(env, 'PDF_MAX_QUEUED_REQUESTS', 5, 0, 100);
}

export function pdfQueueTimeout(env: NodeJS.ProcessEnv = process.env) {
  return boundedInteger(env, 'PDF_QUEUE_TIMEOUT_MS', 30_000, 1_000, 300_000);
}

export function configureHttp(
  app: NestExpressApplication,
  env: NodeJS.ProcessEnv = process.env,
) {
  const maxBytes =
    env.PDF_MAX_REQUEST_BYTES === undefined || env.PDF_MAX_REQUEST_BYTES === 'unlimited'
      ? Infinity
      : boundedInteger(env, 'PDF_MAX_REQUEST_BYTES', Infinity, 1024, 100 * 1024 * 1024);
  const concurrency = pdfConcurrency(env);
  const queueSize = pdfQueueSize(env);
  const queueTimeout = pdfQueueTimeout(env);
  const admissionLimit = concurrency + queueSize;
  const serviceToken = env.PDF_SERVICE_TOKEN?.trim();
  if (serviceToken !== undefined && serviceToken.length < 32) {
    throw new Error('PDF_SERVICE_TOKEN must contain at least 32 characters.');
  }
  const logger = new Logger('PdfHttp');
  let admitted = 0;

  app.use('/html-to-pdf', (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'POST') return next();
    if (serviceToken !== undefined) {
      const supplied = req.get('authorization')?.match(/^Bearer (.+)$/)?.[1] ?? '';
      const expectedBytes = Buffer.from(serviceToken);
      const suppliedBytes = Buffer.from(supplied);
      if (expectedBytes.length !== suppliedBytes.length || !timingSafeEqual(expectedBytes, suppliedBytes)) {
        logger.warn('PDF request rejected: service authentication failed.');
        res.status(401).json({ statusCode: 401, message: 'Autenticacao de servico invalida.' });
        return;
      }
    }
    if (admitted >= admissionLimit) {
      res.setHeader('Retry-After', '5');
      logger.warn('PDF request rejected: active and queued request limit reached.');
      res.status(503).json({
        statusCode: 503,
        message: 'Servico PDF ocupado. Tente novamente em alguns segundos.',
      });
      return;
    }

    admitted++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      admitted--;
    };
    res.once('finish', release);
    res.once('close', release);
    next();
  });
  app.useBodyParser('json', { limit: maxBytes, inflate: false });
  const parserErrors: ErrorRequestHandler = (
    error: unknown,
    _req,
    res,
    next,
  ) => {
    if (
      error &&
      typeof error === 'object' &&
      'type' in error &&
      (error.type === 'encoding.unsupported' ||
        error.type === 'entity.parse.failed')
    ) {
      const status = error.type === 'encoding.unsupported' ? 415 : 400;
      logger.warn(`PDF request rejected: ${error.type}.`);
      res.status(status).json({
        statusCode: status,
        message:
          status === 415
            ? 'Envie JSON sem compressao.'
            : 'JSON invalido na requisicao PDF.',
      });
      return;
    }
    if (
      error &&
      typeof error === 'object' &&
      'type' in error &&
      error.type === 'entity.too.large'
    ) {
      logger.warn(`PDF request rejected: JSON exceeds ${maxBytes} bytes.`);
      res.status(413).json({
        statusCode: 413,
        message: `Requisicao PDF excede o limite de ${maxBytes} bytes. Reduza o lote ou ajuste PDF_MAX_REQUEST_BYTES no servico.`,
      });
      return;
    }
    next(error);
  };
  app.use(parserErrors);
  logger.log(
    `JSON limit: ${Number.isFinite(maxBytes) ? `${maxBytes} bytes` : 'unlimited'}; PDF renders: ${concurrency} concurrent, ${queueSize} queued, ${queueTimeout} ms queue timeout.`,
  );
}
