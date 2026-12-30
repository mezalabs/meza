import path from 'node:path';
import { app } from 'electron';

/** A file from build/, shipped as an extraResource in packaged builds. */
export function resourcePath(filename: string): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, filename)
    : path.join(import.meta.dirname, '../../build', filename);
}
