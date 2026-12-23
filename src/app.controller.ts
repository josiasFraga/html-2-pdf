import { Controller, Get } from '@nestjs/common';
import { AppService } from './app.service';
import {
  ApiOkResponse,
  ApiOperation,
  ApiProduces,
  ApiTags,
} from '@nestjs/swagger';

@ApiTags('Servico')
@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get()
  @ApiOperation({
    summary: 'Conferir a resposta basica do servidor',
    description:
      'Retorna Hello World!. Nao verifica o Chromium nem comprova que uma conversao PDF funciona.',
  })
  @ApiProduces('text/html')
  @ApiOkResponse({
    description: 'O servidor HTTP respondeu.',
    schema: { type: 'string', example: 'Hello World!' },
  })
  getHello(): string {
    return this.appService.getHello();
  }
}
