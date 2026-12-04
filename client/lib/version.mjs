// version.mjs — the versions a tool checks before it uses waystone. `cli` is package.json's version, `store` the board
// store's schema version (user_version) this code writes, `contract` the server contract in spec/VERSION (null when spec/ is not there),
// and `integration` the version of the integration surface in docs/integrations.md. The integration surface follows
// semver on its own: a change that breaks a tool bumps its major, an addition its minor.
import { readFileSync } from 'node:fs';
import { BOARD_SCHEMA_VERSION } from './store.mjs';

export const INTEGRATION_VERSION = '1.1.0';

const read = (rel) => { try { return readFileSync(new URL(rel, import.meta.url), 'utf8'); } catch { return null; } };

export function versions() {
  const pkg = JSON.parse(read('../../package.json') ?? '{}');
  return { cli: pkg.version ?? '0.0.0', store: BOARD_SCHEMA_VERSION, contract: read('../../spec/VERSION')?.trim() || null, integration: INTEGRATION_VERSION };
}
