import * as dotenv from 'dotenv';
import * as path from 'path';

// Cargar .env desde la raíz del monorepo
dotenv.config({ path: path.resolve(process.cwd(), '../.env') });

import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableCors({ origin: true });
  const port = Number(process.env.PORT || 3001);
  await app.listen(port);
  console.log(`LICIT-AI Backend activo en http://localhost:${port}`);
}
bootstrap();
