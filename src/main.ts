import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { NestExpressApplication } from '@nestjs/platform-express';
import { configureHttp } from './http-config';
import { resolvePort } from './port';
import { configureSwagger } from './swagger';
import type { Server } from 'node:http';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false,
  });
  configureHttp(app);
  configureSwagger(app);
  app.enableShutdownHooks();
  const server: Server = app.getHttpServer();
  server.requestTimeout = 60_000;
  server.headersTimeout = 30_000;
  await app.listen(resolvePort(process.argv.slice(2), process.env.PORT));
}
void bootstrap();
