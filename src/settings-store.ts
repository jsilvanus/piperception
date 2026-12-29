import fs from 'node:fs';
import path from 'node:path';
import { PLACEMENTS, type Placement } from './types.js';

export interface StoredSettings {
  placement?: Placement | undefined;
}

/** A missing or unreadable file means nothing was saved. */
export function readSettings(file: string): StoredSettings {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { placement?: unknown };
    return PLACEMENTS.includes(raw.placement as Placement) ? { placement: raw.placement as Placement } : {};
  } catch {
    return {};
  }
}

export function writeSettings(file: string, settings: StoredSettings): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(settings)}\n`);
  fs.renameSync(`${file}.tmp`, file);
}
