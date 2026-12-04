// schemas.mjs — GET and POST /boards/{board}/schemas and GET /boards/{board}/schemas/{schemaRef} (R-SCHEMA-1 to
// R-SCHEMA-7). User schemas belong to one board (R-SCHEMA-6); the two built-ins are on every board (R-SCHEMA-4).
import { fail, usage } from '../errors.mjs';
import { cursorOf, emit } from '../model.mjs';
import { BUILTIN, checkDefinition, sortKeys } from '../schemas.mjs';

export const SCHEMA_REF_RE = /^[a-z][a-z0-9._-]{0,63}@[0-9]{1,6}$/;

export function parseSchemaRef(ref) {
  if (typeof ref !== 'string' || !SCHEMA_REF_RE.test(ref)) usage(`invalid schema reference ${JSON.stringify(String(ref).slice(0, 80))}`, 'a schema is name@version, with name matching ^[a-z][a-z0-9._-]{0,63}$');
  const at = ref.lastIndexOf('@');
  return { name: ref.slice(0, at), version: Number(ref.slice(at + 1)) };
}

export const schemaOf = (r) => ({ name: r.name, version: Number(r.version), description: r.description, definition: JSON.parse(r.definition) });
const rowOf = (store, board, name, version) => store.get('SELECT * FROM schemas WHERE board = ? AND name = ? AND version = ?', board, name, version);

// A board's schema by name and version: a built-in, or the board's own. null when the board has none.
export function findSchema(store, board, name, version) {
  const built = BUILTIN[`${name}@${version}`];
  if (built) return built;
  const r = rowOf(store, board, name, version);
  return r ? schemaOf(r) : null;
}

export const routes = [
  {
    name: 'listSchemas',
    method: 'GET',
    path: /^\/boards\/(?<board>[^/]+)\/schemas$/,
    board: 'board',
    perm: 'read',
    run(ctx) {
      const own = ctx.store.all('SELECT * FROM schemas WHERE board = ? ORDER BY name, version', ctx.board).map(schemaOf);
      return { status: 200, body: { schemas: [...Object.values(BUILTIN), ...own] } };
    },
  },
  {
    name: 'getSchema',
    method: 'GET',
    path: /^\/boards\/(?<board>[^/]+)\/schemas\/(?<ref>[^/]+)$/,
    board: 'board',
    perm: 'read',
    args: (ctx, input) => parseSchemaRef(input.params.ref),
    run(ctx, a) {
      const s = findSchema(ctx.store, ctx.board, a.name, a.version);
      if (!s) fail('schema_not_found', `board ${ctx.board} has no schema ${a.name}@${a.version}`, 'list the schemas with GET /boards/{board}/schemas');
      return { status: 200, body: s };
    },
  },
  {
    name: 'createSchema',
    method: 'POST',
    path: /^\/boards\/(?<board>[^/]+)\/schemas$/,
    board: 'board',
    perm: 'write',
    body: 'json',
    idempotent: true,
    write: true,
    // R-IDEM-3: a schema create is scoped by name@version, and replays its stored response (R-IDEM-4).
    idem: (ctx, a) => ({ kind: 'createSchema', target: `${a.name}@${a.version}` }),
    args(ctx, { body }) {
      const { name, version } = parseSchemaRef(body.schema);
      if (name.startsWith('waystone-')) fail('reserved_schema', `${name} is a reserved schema name`, 'waystone- schemas are built in; pick another name');
      if (body.description !== undefined && typeof body.description !== 'string') usage('description must be a string');
      if (body.definition === undefined) usage('a schema needs a definition', 'send definition as a JSON Schema object');
      checkDefinition(body.definition);
      return { name, version, definition: body.definition, description: body.description ?? '' };
    },
    run(ctx, a) {
      const existing = rowOf(ctx.store, ctx.board, a.name, a.version);
      if (existing) {
        // R-SCHEMA-2: the same definition, compared with keys sorted, is not a second create.
        if (JSON.stringify(sortKeys(JSON.parse(existing.definition))) !== JSON.stringify(sortKeys(a.definition))) {
          fail('schema_immutable', `${a.name}@${a.version} already exists on ${ctx.board} with another definition`, `publish the change as ${a.name}@${a.version + 1}`);
        }
        return { status: 200, body: { schema: schemaOf(existing), created: false, cursor: cursorOf(ctx.store.head()) } };
      }
      ctx.store.run('INSERT INTO schemas (board, name, version, description, definition, created_at) VALUES (?, ?, ?, ?, ?, ?)', ctx.board, a.name, a.version, a.description, JSON.stringify(a.definition), ctx.now);
      // R-SCHEMA-6: schema.created, with no message.
      const pos = emit(ctx, { type: 'schema.created', board: ctx.board, payload: { name: a.name, version: a.version } });
      return { status: 201, body: { schema: schemaOf(rowOf(ctx.store, ctx.board, a.name, a.version)), created: true, cursor: cursorOf(pos) } };
    },
  },
];
