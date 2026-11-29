import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { ValidationPipe } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { ConfigService } from '@nestjs/config';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  const config = app.get(ConfigService)

  const frontendDir = config.get<string>('CFOOD_UI_DIR')

  if(frontendDir){
    app.useStaticAssets(frontendDir)
  }

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true
    })
  )
  await app.listen(config.getOrThrow<number>('CFOOD_PORT'), '127.0.0.1');


  const parentPort = (
    process as typeof process & {
      parentPort?: {
        postMessage: (data: unknown) => void
      }
    }
  ).parentPort

  parentPort?.postMessage({type: 'ready'})
}

await bootstrap();
