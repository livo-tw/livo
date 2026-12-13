import { sprintGenericPatch, sprintHistoryReadScope, sprintReadback } from './sprintLifecycle';
import { taskWorkGenericPatch, taskWorkReadback } from './taskWork';
// db.ts — the /api/query engine: translates QueryRequest (PostgREST-subset)
// into D1 SQL. Every identifier interpolated into SQL is validated against
// IDENT_RE; every value is a bound parameter. Rows leaving the Worker pass
// through rowToWire(); client values written to D1 pass through valueToDb().
// Multi-row statements are chunked at <=80 bound params and run atomically
// via env.DB.batch(). This function NEVER throws — all failures come back as
// { data: null, error: { message } }.

import type { Ctx, Env, AuthCtx } from './env';
import { DEMO_BLOCKED_MESSAGE, DEFAULT_WORKSPACE, isDemoMember } from './env';
import type {
  QueryRequest,
  QueryResponse,
  QueryFilter,
  OrderSpec,
  ApiError,
  ChangeEvent,
} from './protocol';
import { TABLES } from './tables';
import { decideMembersUpdate } from './memberProfile';
import { protectTeamIntroTemplate } from './teamIntroTemplate';
import { parseDeploymentQueueSettings } from './deploymentQueue';
import { writeKnowledge } from './knowledge';
import { knowledgePermissionSql } from './knowledgeSql';
import { rowToWire, valueToDb, nowIso } from './meta';
import type { TableMeta, WriteRule } from './meta';
import { notifyChanges } from './notify';
import { liveMember } from './liveMember';
import { sendNotificationEmails } from './functions/emailNotify';
import { dispatchWebhooks } from './functions/webhooks';
import { deadlinePatch, deadlineVersionSql, livePlanningMember } from './taskPlanning';
import { isMemberLimitError, memberLimitFailure } from './memberQuota';

// Structural tables the hourly demo reset cannot heal — writes from demo
// users are blocked on these (see the demo write-guard in runQuery).
const DEMO_PROTECTED_TABLES = new Set([
  'system_settings',
  'members',
  'statuses',
  'status_transition_rules',
]);

const MAX_PARAMS = 80;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

type Row = Record<string, unknown>;

// ─── Server-side permission floor ─────────────────────────────────────────
// Role ranks (members.role): member < admin < super_admin. Exported for the
// route-level role middlewares in index.ts.
export const ROLE_RANK: Record<string, number> = { member: 0, admin: 1, super_admin: 2 };

export function roleRank(role: string | null | undefined): number {
  return ROLE_RANK[role ?? ''] ?? 0; // unknown roles get the lowest rank
}

// Strictness order for combining insert+update on upsert (least → most).
const RULE_STRICTNESS: Record<WriteRule, number> = { all: 0, own: 1, admin: 2, super: 3, none: 4 };

function stricterRule(a: WriteRule, b: WriteRule): WriteRule {
  return RULE_STRICTNESS[a] >= RULE_STRICTNESS[b] ? a : b;
}

/**
 * Columns an upsert may overwrite only on a row that already has the same
 * value. The permission floor checks the rows being written; ON CONFLICT DO
 * UPDATE would otherwise overwrite an existing row someone else owns (another
 * member's comment, notification or preference) with them.
 */
function upsertOwnerColumns(table: string, meta: TableMeta, rank: number): string[] {
  const cols = new Set<string>();
  if (table === 'comments' && rank < 2) cols.add('user_id');
  if (table === 'notifications' && rank < 2) cols.add('sender_id');
  const write = meta.write ?? DEFAULT_WRITE;
  if (rank < 1 && stricterRule(write.insert, write.update) === 'own' && write.ownerCol) cols.add(write.ownerCol);
  return [...cols];
}

// Secure-by-default fallback for a future full-access table whose registry
// entry forgot the write spec: admins keep working, members get 42501.
const DEFAULT_WRITE: NonNullable<TableMeta['write']> = {
  insert: 'admin',
  update: 'admin',
  delete: 'admin',
};

function permissionDenied(table: string): QueryResponse {
  return {
    data: null,
    error: { message: `permission denied for table ${table}`, code: '42501' },
  };
}

/** Normalize req.values to plain-object rows (malformed entries are skipped —
 *  prepareRows rejects them later with its own error). */
function valuesAsRows(reqValues: unknown): Row[] {
  const input = Array.isArray(reqValues) ? reqValues : [reqValues];
  return input.filter(
    (r): r is Row => r !== null && typeof r === 'object' && !Array.isArray(r)
  );
}

/**
 * Permission floor for /api/query mutations — the server-side replacement for
 * the permissive RLS this backend inherited. Runs BEFORE any mutation SQL.
 * Returns an error QueryResponse to short-circuit, or null to proceed.
 * For 'own' rules on update/delete it INJECTS an `ownerCol = member.id`
 * filter into req.filters (AND-composed with the client WHERE), so foreign
 * rows silently no-op — RLS-like semantics rather than a hard error.
 */
function enforceWritePolicy(
  req: QueryRequest,
  table: string,
  meta: TableMeta,
  auth: AuthCtx
): QueryResponse | null {
  if (req.op === 'select') return null;
  const rank = roleRank(auth?.member?.role);
  const memberId = auth?.member?.id ?? '';

  if (!protectTeamIntroTemplate(req, rank)) return permissionDenied(table);

  // QA configuration has schema/identity and scoped-capability guards in its API.
  // The generic query endpoint must not bypass those guards with broad updates.
  if (table === 'system_settings') {
    const protectedKeys = ['qa_custom_fields', 'qa_workflow', 'qa_manual_state_visibility', 'qa_display_settings'];
    const values = Array.isArray(req.values) ? req.values : [req.values];
    if (values.some(value => value && typeof value === 'object' && protectedKeys.includes(String((value as Row).key)))) return permissionDenied(table);
    if (['update','delete'].includes(req.op)) req.filters = [...(req.filters || []), ...protectedKeys.map(key => ({ col: 'key', op: 'neq' as const, val: key }))];
    // Operator appointments are an explicit super_admin-only setting. Broad
    // administrator updates cannot replace or rename that protected row.
    const queueKey = 'deployment_queue';
    const rows = valuesAsRows(req.values);
    const superOnlyKeys = meta.superOnlyKeys || [queueKey];
    if (rank < 2 && (rows.some(row => Object.entries(row).some(([col, value]) => col.toLowerCase() === 'key' && superOnlyKeys.includes(String(value))))
      || req.filters?.some(filter => filter.col.toLowerCase() === 'key' && filter.op === 'eq' && superOnlyKeys.includes(String(filter.val))))) return permissionDenied(table);
    if (rank < 2 && req.op === 'update') req.filters = [...(req.filters || []), ...superOnlyKeys.map(key => ({ col: 'key', op: 'neq' as const, val: key }))];
    const touchesQueue = rows.some(row => row.key === queueKey)
      || req.filters?.some(filter => filter.col === 'key' && filter.op === 'eq' && filter.val === queueKey);
    if (rank < 2) {
      if (touchesQueue) return permissionDenied(table);
      if (req.op === 'update') req.filters = [...(req.filters || []), { col: 'key', op: 'neq', val: queueKey }];
    } else if (touchesQueue) {
      if (rows.some(row => row.key !== undefined && row.key !== queueKey)
        || (['insert','upsert'].includes(req.op) && rows.some(row => row.key === queueKey && row.value === undefined))
        || rows.some(row => row.value !== undefined && (!row.value || typeof row.value !== 'object' || Array.isArray(row.value) || !parseDeploymentQueueSettings(row.value)))) return permissionDenied(table);
    } else if (req.op === 'update') {
      // Keep a broad values patch away from the protected setting: its schema
      // and identity can only be changed by explicitly selecting this key.
      req.filters = [...(req.filters || []), { col: 'key', op: 'neq', val: queueKey }];
    }
  }

  // Notifications are shown and e-mailed in the name of sender_id: a client may only
  // send as itself, and a recipient may not re-address or re-attribute one it holds.
  // super_admin keeps restoring historical rows (JSON backup restore).
  if (table === 'notifications' && rank < 2) {
    const rows = valuesAsRows(req.values);
    if ((req.op === 'insert' || req.op === 'upsert') && rows.some((row) => row.sender_id !== memberId)) {
      return permissionDenied(table);
    }
    if (req.op === 'update' && rows.some((row) => row.sender_id !== undefined || row.recipient_id !== undefined)) {
      return permissionDenied(table);
    }
  }

  // Comments are shown (and, on Docker, posted to Slack) in the name of user_id:
  // same rule as notifications. Only super_admin restores or re-attributes them.
  if (table === 'comments' && rank < 2) {
    const rows = valuesAsRows(req.values);
    if ((req.op === 'insert' || req.op === 'upsert') && rows.some((row) => row.user_id !== memberId)) {
      return permissionDenied(table);
    }
    if (req.op === 'update' && rows.some((row) => row.user_id !== undefined)) {
      return permissionDenied(table);
    }
  }

  // ── members SPECIAL rule (checked before the generic rules) ──
  // insert/delete are server-only (manage-member function writes directly).
  // update: column rules in memberProfile.ts (super_admin unrestricted; admin
  // {theme, sort_order} on any row; member {theme, auth_id} on their
  // OWN row; everyone {auth_id, avatar, color} on their own row). Own-row goes through
  // an injected id filter — ANDs with the client's id/auth_id filter and
  // still matches their row in the login-linking flows.
  if (table === 'members') {
    if (req.op !== 'update') return permissionDenied(table); // insert/upsert/delete
    const patch =
      req.values !== null && typeof req.values === 'object' && !Array.isArray(req.values)
        ? (req.values as Row)
        : {};
    // decideMembersUpdate looks at the same column set db.ts will SET (keys
    // with defined values; db.ts adds no autofields on update).
    // Email ownership is server-owned; generic writes cannot certify a supplied address.
    if (Object.keys(patch).some(column =>
      (column.toLowerCase() === 'email_identity_verified' && patch[column] !== undefined) ||
      (column.toLowerCase() === 'email' && column !== 'email'))) return permissionDenied(table);
    const decision = decideMembersUpdate(rank, patch);
    if (decision === 'deny') return permissionDenied(table);
    if (decision === 'invalid') {
      return { data: null, error: { message: 'avatar must be 1-16 characters, color #RRGGBB, and job_title at most 200 characters', code: '22023' } };
    }
    if (rank < 2 && patch.auth_id !== undefined && patch.auth_id !== null && patch.auth_id !== auth.userId) return permissionDenied(table);
    if (decision === 'own-row' && req.filters && req.filters.length) {
      req.filters = [...req.filters, { col: 'id', op: 'eq', val: memberId }];
    }
    return null;
  }

  // ── Generic rules from the registry ──
  const write = meta.write ?? DEFAULT_WRITE;
  const rule: WriteRule =
    req.op === 'upsert' ? stricterRule(write.insert, write.update) : write[req.op];

  switch (rule) {
    case 'all':
      return null;
    case 'none':
      return permissionDenied(table);
    case 'admin':
      return rank >= 1 ? null : permissionDenied(table);
    case 'super':
      return rank >= 2 ? null : permissionDenied(table);
    case 'own': {
      if (rank >= 1) return null; // admin+ unrestricted
      const ownerCol = write.ownerCol;
      if (!ownerCol) return permissionDenied(table); // misconfig → deny
      if (req.op === 'update' || req.op === 'delete') {
        // Inject ownership into the WHERE. If the client sent no filters the
        // op keeps its original "without filters is not allowed" error.
        if (req.filters && req.filters.length) {
          req.filters = [...req.filters, { col: ownerCol, op: 'eq', val: memberId }];
        }
        return null;
      }
      // insert / upsert: every row must belong to the caller.
      for (const row of valuesAsRows(req.values)) {
        if (row[ownerCol] !== memberId) return permissionDenied(table);
      }
      return null;
    }
  }
}

/** Validate an SQL identifier (table/column name). Throws on anything unsafe. */
function ident(name: string): string {
  if (typeof name !== 'string' || !IDENT_RE.test(name)) {
    throw new Error(`Invalid identifier: ${String(name)}`);
  }
  return name;
}

function getMeta(table: string): TableMeta {
  const meta = Object.prototype.hasOwnProperty.call(TABLES, table) ? TABLES[table] : undefined;
  if (!meta || meta.clientAccess !== 'full') {
    throw new Error(`Table "${table}" is not accessible`);
  }
  ident(table); // defense in depth — the name gets interpolated into SQL
  return meta;
}

// ─── Filters ─────────────────────────────────────────────────────────────

/** Coerce one client-supplied filter/write value to its D1 representation. */
function bindVal(col: string, val: unknown, meta: TableMeta): unknown {
  return valueToDb(col, val, meta);
}

const OR_OPS: Record<string, string> = {
  eq: '=',
  neq: '!=',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
};

/**
 * Parse a PostgREST .or() expression: comma-joined `col.op.value` conditions
 * with ops eq|neq|is|gt|gte|lt|lte; `col.is.null` → IS NULL.
 * Covers the app's single call site `project_id.eq.X,project_id.is.null`.
 */
function parseOr(expr: string, meta: TableMeta, params: unknown[]): string {
  const parts = expr
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.length) throw new Error('Empty or() expression');
  const conds = parts.map((part) => {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\.(eq|neq|is|gt|gte|lt|lte)\.([\s\S]*)$/.exec(part);
    if (!m) throw new Error(`Unsupported or() condition: ${part}`);
    const col = m[1];
    const op = m[2];
    const raw = m[3];
    if (col === undefined || op === undefined || raw === undefined) {
      throw new Error(`Unsupported or() condition: ${part}`);
    }
    ident(col);
    if (op === 'is') {
      if (raw === 'null') return `${col} IS NULL`;
      if (raw === 'true') return `${col} IS 1`;
      if (raw === 'false') return `${col} IS 0`;
      throw new Error(`or(): is only supports null/true/false, got "${raw}"`);
    }
    let val: unknown = raw;
    if ((meta.boolCols || []).includes(col)) {
      if (raw === 'true') val = 1;
      else if (raw === 'false') val = 0;
    }
    params.push(val);
    return `${col} ${OR_OPS[op]} ?`;
  });
  return `(${conds.join(' OR ')})`;
}

/** Build one SQL condition, pushing bound params. */
function buildCondition(f: QueryFilter, meta: TableMeta, params: unknown[]): string {
  if (f.op === 'or') {
    if (typeof f.val !== 'string') throw new Error('or() filter requires a string expression');
    return parseOr(f.val, meta, params);
  }
  const col = ident(f.col);
  switch (f.op) {
    case 'eq':
      params.push(bindVal(col, f.val, meta));
      return `${col} = ?`;
    case 'neq':
    case 'not.eq':
      params.push(bindVal(col, f.val, meta));
      return `${col} != ?`;
    case 'gt':
      params.push(bindVal(col, f.val, meta));
      return `${col} > ?`;
    case 'gte':
      params.push(bindVal(col, f.val, meta));
      return `${col} >= ?`;
    case 'lt':
      params.push(bindVal(col, f.val, meta));
      return `${col} < ?`;
    case 'lte':
      params.push(bindVal(col, f.val, meta));
      return `${col} <= ?`;
    case 'like':
      params.push(bindVal(col, f.val, meta));
      return `${col} LIKE ?`;
    case 'ilike':
      params.push(bindVal(col, f.val, meta));
      return `LOWER(${col}) LIKE LOWER(?)`;
    case 'is':
      if (f.val === null) return `${col} IS NULL`;
      if (typeof f.val === 'boolean') {
        params.push(f.val ? 1 : 0);
        return `${col} IS ?`;
      }
      throw new Error(`is filter accepts only null or boolean (col ${col})`);
    case 'not.is':
      if (f.val === null) return `${col} IS NOT NULL`;
      if (typeof f.val === 'boolean') {
        params.push(f.val ? 1 : 0);
        return `${col} IS NOT ?`;
      }
      throw new Error(`not.is filter accepts only null or boolean (col ${col})`);
    case 'in': {
      if (!Array.isArray(f.val)) throw new Error(`in filter requires an array (col ${col})`);
      if (f.val.length === 0) return '1=0';
      for (const v of f.val) params.push(bindVal(col, v, meta));
      return `${col} IN (${f.val.map(() => '?').join(', ')})`;
    }
    case 'not.in': {
      if (!Array.isArray(f.val)) throw new Error(`not.in filter requires an array (col ${col})`);
      if (f.val.length === 0) return '1=1';
      for (const v of f.val) params.push(bindVal(col, v, meta));
      return `${col} NOT IN (${f.val.map(() => '?').join(', ')})`;
    }
    default:
      throw new Error(`Unsupported filter op: ${String(f.op)}`);
  }
}

function buildWhere(
  filters: QueryFilter[] | undefined,
  meta: TableMeta
): { sql: string; params: unknown[] } {
  if (!filters || !filters.length) return { sql: '', params: [] };
  const params: unknown[] = [];
  const conds = filters.map((f) => buildCondition(f, meta, params));
  return { sql: ` WHERE ${conds.join(' AND ')}`, params };
}

// ─── SELECT helpers ──────────────────────────────────────────────────────

function buildSelectCols(cols?: string): string {
  const c = (cols ?? '*').trim();
  if (c === '' || c === '*') return '*';
  return c
    .split(',')
    .map((s) => ident(s.trim()))
    .join(', ');
}

function buildOrder(order?: OrderSpec[]): string {
  if (!order || !order.length) return '';
  const parts: string[] = [];
  for (const o of order) {
    if (o.foreignTable) continue; // no embeds exist app-wide; skip foreign-table ordering
    let s = `${ident(o.col)} ${o.ascending === false ? 'DESC' : 'ASC'}`;
    if (o.nullsFirst !== undefined) s += o.nullsFirst ? ' NULLS FIRST' : ' NULLS LAST';
    parts.push(s);
  }
  return parts.length ? ` ORDER BY ${parts.join(', ')}` : '';
}

function buildLimitOffset(req: QueryRequest): string {
  let sql = '';
  const hasLimit = typeof req.limit === 'number' && Number.isFinite(req.limit);
  const hasOffset = typeof req.offset === 'number' && Number.isFinite(req.offset);
  if (hasLimit) sql += ` LIMIT ${Math.max(0, Math.floor(req.limit as number))}`;
  else if (hasOffset) sql += ' LIMIT -1'; // SQLite requires LIMIT before OFFSET
  if (hasOffset) sql += ` OFFSET ${Math.max(0, Math.floor(req.offset as number))}`;
  return sql;
}

/** Apply single/maybeSingle result shaping (PostgREST parity). */
function shapeRows(rows: Row[], req: QueryRequest): QueryResponse {
  if (req.single) {
    if (rows.length === 1) return { data: rows[0] ?? null, error: null };
    return {
      data: null,
      error: {
        message: 'JSON object requested, multiple (or no) rows returned',
        code: 'PGRST116',
      },
    };
  }
  if (req.maybeSingle) {
    if (rows.length <= 1) return { data: rows[0] ?? null, error: null };
    return {
      data: null,
      error: {
        message: 'JSON object requested, multiple (or no) rows returned',
        code: 'PGRST116',
      },
    };
  }
  return { data: rows, error: null };
}

// ─── Statement execution ─────────────────────────────────────────────────

/** Run 1..n RETURNING statements; >1 goes through batch() (atomic). */
async function runStatements(env: Env, stmts: D1PreparedStatement[]): Promise<Row[]> {
  if (stmts.length === 0) return [];
  if (stmts.length === 1) {
    const only = stmts[0];
    if (!only) return [];
    const res = await only.all<Row>();
    return res.results;
  }
  const results = await env.DB.batch<Row>(stmts);
  return results.flatMap((r) => r.results);
}

// ─── INSERT / UPSERT ─────────────────────────────────────────────────────

/** Normalize insert/upsert values to rows with registry defaults applied.
 *  `ws` is FORCED onto every row — a client can never write into another
 *  workspace regardless of what it sends. */
function prepareRows(
  reqValues: unknown,
  meta: TableMeta,
  ws: string
): { rows: Row[]; columns: string[] } {
  const input = Array.isArray(reqValues) ? reqValues : [reqValues];
  const rows: Row[] = [];
  for (const r of input) {
    if (r === null || typeof r !== 'object' || Array.isArray(r)) {
      throw new Error('insert/upsert values must be plain objects');
    }
    const row: Row = { ...(r as Row) };
    row.workspace_id = ws; // tenancy floor — overrides any client value
    if (meta.autoId && (row[meta.pk] === undefined || row[meta.pk] === null)) {
      row[meta.pk] = crypto.randomUUID();
    }
    for (const c of meta.autoNowCols || []) {
      if (row[c] === undefined || row[c] === null) row[c] = nowIso();
    }
    rows.push(row);
  }
  // Column set = union of keys across all rows (missing keys bind to NULL).
  const colSet = new Set<string>();
  for (const row of rows) {
    for (const k of Object.keys(row)) {
      if (row[k] !== undefined) colSet.add(ident(k));
    }
  }
  return { rows, columns: [...colSet] };
}

function buildInsertStatements(
  env: Env,
  table: string,
  rows: Row[],
  columns: string[],
  meta: TableMeta,
  conflictSql: string
): D1PreparedStatement[] {
  if (!columns.length) throw new Error('insert requires at least one column');
  const rowsPerChunk = Math.max(1, Math.floor(MAX_PARAMS / columns.length));
  const tuple = `(${columns.map(() => '?').join(', ')})`;
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += rowsPerChunk) {
    const chunk = rows.slice(i, i + rowsPerChunk);
    const sql =
      `INSERT INTO ${table} (${columns.join(', ')}) ` +
      `VALUES ${chunk.map(() => tuple).join(', ')}${conflictSql} RETURNING *`;
    const params: unknown[] = [];
    for (const row of chunk) {
      for (const c of columns) params.push(valueToDb(c, row[c], meta));
    }
    stmts.push(env.DB.prepare(sql).bind(...params));
  }
  return stmts;
}

/** Validate onConflict against the registry: must equal the pk or a declared unique set. */
function resolveConflictTarget(meta: TableMeta, onConflict?: string): string[] {
  if (!onConflict) return [meta.pk];
  const cols = onConflict.split(',').map((s) => ident(s.trim()));
  const key = (a: string[]) => [...a].sort().join(',');
  const wanted = key(cols);
  if (wanted === key([meta.pk])) return cols;
  for (const u of meta.uniques || []) {
    if (key(u) === wanted) return cols;
  }
  throw new Error(`onConflict "${onConflict}" does not match the primary key or a unique constraint`);
}

// ─── UPDATE / DELETE ─────────────────────────────────────────────────────

/**
 * Build statement(s) for `<prefixSql> WHERE <filters> RETURNING *`.
 * If the bound-param total exceeds MAX_PARAMS and there is a plain `in`
 * filter, its array is split across multiple statements (batched atomically)
 * — the unions of the per-chunk WHERE clauses are equivalent for `in`.
 */
function buildFilteredWriteStatements(
  env: Env,
  prefixSql: string,
  prefixParams: unknown[],
  filters: QueryFilter[],
  meta: TableMeta
): D1PreparedStatement[] {
  const whole = buildWhere(filters, meta);
  const single = () =>
    [env.DB.prepare(`${prefixSql}${whole.sql} RETURNING *`).bind(...prefixParams, ...whole.params)];

  if (prefixParams.length + whole.params.length <= MAX_PARAMS) return single();

  // Find the largest chunkable `in` filter (only plain `in` unions correctly).
  let bigIdx = -1;
  let bigLen = 0;
  filters.forEach((f, i) => {
    if (f.op === 'in' && Array.isArray(f.val) && f.val.length > bigLen) {
      bigIdx = i;
      bigLen = f.val.length;
    }
  });
  if (bigIdx === -1) return single(); // nothing to split; let D1 report the limit

  const big = filters[bigIdx];
  if (!big || !Array.isArray(big.val)) return single();
  const others = filters.filter((_, i) => i !== bigIdx);
  const othersParamCount = buildWhere(others, meta).params.length;
  const budget = MAX_PARAMS - prefixParams.length - othersParamCount;
  if (budget < 1) return single();

  const arr = big.val as unknown[];
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < arr.length; i += budget) {
    const sub: QueryFilter[] = filters.map((f, idx) =>
      idx === bigIdx ? { ...f, val: arr.slice(i, i + budget) } : f
    );
    const w = buildWhere(sub, meta);
    stmts.push(env.DB.prepare(`${prefixSql}${w.sql} RETURNING *`).bind(...prefixParams, ...w.params));
  }
  return stmts;
}

// ─── Change events ───────────────────────────────────────────────────────

function insertEvents(table: string, rows: Row[]): ChangeEvent[] {
  return rows.map((r) => ({ table, eventType: 'INSERT' as const, new: r, old: null }));
}

function updateEvents(table: string, rows: Row[], pk: string): ChangeEvent[] {
  return rows.map((r) => ({
    table,
    eventType: 'UPDATE' as const,
    new: r,
    old: { [pk]: r[pk] },
  }));
}

function deleteEvents(table: string, rows: Row[]): ChangeEvent[] {
  return rows.map((r) => ({ table, eventType: 'DELETE' as const, new: null, old: r }));
}

// ─── Post-mutation side-effects ──────────────────────────────────────────
// The single dispatch point after a successful mutation: realtime fan-out
// (always) + notification emails (INSERTs on `notifications`) + outbound
// webhooks (tasks/comments events). Both extras run via ctx.waitUntil, are
// internally demo-gated and never throw — the response is never blocked and
// a hook failure can never fail the write.

const WEBHOOK_EVENT: Record<string, string> = {
  'tasks:INSERT': 'task_created',
  'tasks:UPDATE': 'task_updated', // upsert emits UPDATE events → task_updated
  'tasks:DELETE': 'task_deleted',
  'comments:INSERT': 'comment_added',
};

function emitChanges(env: Env, ctx: Ctx, events: ChangeEvent[], ws: string): void {
  notifyChanges(env, ctx, events, ws);
  try {
    const first = events[0];
    if (!first) return;
    // All events of one call share table+eventType (see the builders above).
    const rows = events
      .map((e) => (e.eventType === 'DELETE' ? e.old : e.new))
      .filter((r): r is Row => r !== null);
    if (!rows.length) return;
    if (first.table === 'notifications' && first.eventType === 'INSERT') {
      ctx.waitUntil(sendNotificationEmails(env, rows));
      return;
    }
    const webhookEvent = WEBHOOK_EVENT[`${first.table}:${first.eventType}`];
    if (webhookEvent) ctx.waitUntil(dispatchWebhooks(env, webhookEvent, rows));
  } catch {
    /* side-effects are strictly best-effort */
  }
}

// ─── Entry point ─────────────────────────────────────────────────────────

export async function runQuery(
  env: Env,
  ctx: Ctx,
  auth: AuthCtx,
  req: QueryRequest
): Promise<QueryResponse> {
  // Authorization: requireMember (valid active member) + the clientAccess
  // allowlist + enforceWritePolicy below (role floor / own-row scoping).
  try {
    const table = String(req.table ?? '');
    const meta = getMeta(table);

    // ── Tenancy floor ── every clientAccess:'full' table is workspace-scoped.
    // Reads/updates/deletes get a server-injected workspace filter (appended
    // AFTER the op-level "no filters" validations so their semantics keep
    // holding); inserts/upserts get workspace_id forced per-row in
    // prepareRows. Self-host/local installs live entirely in 'default'.
    const ws = auth?.member?.workspaceId || DEFAULT_WORKSPACE;
    // Ordinary inbox reads are recipient-scoped on the server. The existing
    // super-admin full JSON backup remains a privileged read of every inbox.
    let ownInbox = false;
    if (table === 'notifications' && req.op === 'select') {
      const current = await liveMember(env, auth, { strict: true });
      if (!current) return permissionDenied(table);
      ownInbox = current.role !== 'super_admin';
    }
    const withWs = (filters?: QueryFilter[]): QueryFilter[] => [
      { col: 'workspace_id', op: 'eq', val: ws },
      ...(ownInbox ? [{ col: 'recipient_id', op: 'eq', val: auth.member.id } as QueryFilter] : []),
      ...(table==='external_account_bindings'&&req.op!=='select'?[{col:'platform',op:'neq' as const,val:'slack'}]:[]),
      ...(table === 'task_reminder_preferences' ? [{ col: 'member_id', op: 'eq', val: auth.member.id } as QueryFilter] : []),
      ...(filters || []),
    ];
    if(table==='external_account_bindings'&&req.op!=='select'){
      const values=Array.isArray(req.values)?req.values:[req.values];
      if(values.some(value=>value&&typeof value==='object'&&
        ((value as Row).platform==='slack'||(value as Row).verified_by!=null)))return permissionDenied(table);
    }

    // Demo write-guard (contract T3): demo users may browse and move tasks,
    // but must not rewrite STRUCTURAL tables — the hourly demo reset only
    // restores business tables (tasks/projects/…), so damage here would be
    // permanent: system_settings (license/team config), members (role
    // self-escalation, deleting the team), statuses (breaking every board),
    // and status transition rules. Only writes are blocked; reads pass
    // through, and task play stays fully usable. Cloud-beta tenants are NOT
    // demo users (isDemoMember is workspace-scoped).
    if (
      DEMO_PROTECTED_TABLES.has(table) &&
      req.op !== 'select' &&
      isDemoMember(env, auth)
    ) {
      return { data: null, error: { message: DEMO_BLOCKED_MESSAGE } };
    }

    // Server-side permission floor (role-based write rules + own-row scoping).
    // A cached role must not let a demoted administrator grant themselves an ACL position or login identity.
    if (['system_settings', 'custom_fields'].includes(table) && req.op !== 'select') {
      // Both halves of required field settings must use the caller's live role
      // and login binding, including conditional updates after an edit session.
      const live = await liveMember(env, auth, { strict: true });
      if (!live) return permissionDenied(table);
      auth = { ...auth, member: { ...auth.member, role: live.role } };
    }
    if (table === 'members' && req.op !== 'select') {
      const live = await env.DB.prepare('SELECT role,is_active FROM members WHERE workspace_id=? AND id=?')
        .bind(ws,auth.member.id).first<{role:string;is_active:number}>();
      if (!live?.is_active) return permissionDenied(table);
      auth = { ...auth, member: { ...auth.member, role: live.role } };
    }
    if (['tasks','task_checks','task_todos'].includes(table) && ['insert','update','upsert'].includes(req.op)) {
      const prepareWork=(row:unknown)=>taskWorkGenericPatch(table,row as Row);
      req={...req,values:Array.isArray(req.values)?req.values.map(prepareWork):prepareWork(req.values)};
    }
    if (table === 'tasks' && ['insert','update','upsert'].includes(req.op)) {
      await livePlanningMember(env,auth);
      const prepare = (row: unknown) => deadlinePatch(row as Row,auth.member.id);
      req = { ...req, values: Array.isArray(req.values) ? req.values.map(prepare) : prepare(req.values) };
    }
    if(table==='sprints'&&req.op==='update'){
      const patch=(row:unknown)=>sprintGenericPatch(table,row as Row);
      req={...req,values:Array.isArray(req.values)?req.values.map(patch):patch(req.values)};
    }
    // A member may delete a task they created that nobody has picked up yet: never
    // started, not completed, still in the first open column (same rule as
    // canDeleteTaskRecord in the app and the Docker policy). The conditions go into
    // the DELETE's WHERE, so a task picked up meanwhile is simply not deleted.
    let creatorDelete = false;
    if (table === 'tasks' && req.op === 'delete' && roleRank(auth?.member?.role) < 1 && req.filters?.length) {
      const first = await env.DB.prepare(`SELECT id FROM statuses WHERE workspace_id=? AND is_done=0
        AND sort_order=(SELECT MIN(sort_order) FROM statuses WHERE workspace_id=? AND is_done=0)`).bind(ws, ws).all<{ id: string }>();
      req = { ...req, filters: [...req.filters,
        { col: 'creator_id', op: 'eq', val: auth.member.id }, { col: 'started_at', op: 'is', val: null },
        { col: 'completed_at', op: 'is', val: null }, { col: 'status_id', op: 'in', val: first.results.map(row => row.id) }] };
      creatorDelete = true;
    }
    const denied = creatorDelete ? null : enforceWritePolicy(req, table, meta, auth);
    if (denied) return denied;
    if (table.startsWith('kb_') && req.op !== 'select') return await writeKnowledge(env, ctx, auth, req);

    switch (req.op) {
      // ── SELECT ──────────────────────────────────────────────────────
      case 'select': {
        const cols = buildSelectCols(req.cols);
        const where = buildWhere(withWs(req.filters), meta);
        if (table.startsWith('kb_')) {
          const permission = knowledgePermissionSql(`${table}.${table === 'kb_pages' ? 'id' : 'page_id'}`, 'view', auth);
          where.sql += `${where.sql ? ' AND ' : ' WHERE '}${permission.sql}`;
          where.params.push(...permission.params);
        }
        if(table==='sprint_task_history'){const allowed=sprintHistoryReadScope(auth);where.sql+=`${where.sql?' AND ':' WHERE '}${allowed.sql}`;where.params.push(...allowed.params);}
        if (table === 'field_locks') {
          const permission = knowledgePermissionSql('substr(field_locks.lock_key,4)', 'view', auth);
          where.sql += `${where.sql ? ' AND ' : ' WHERE '}(lock_key NOT LIKE 'kb:%' OR ${permission.sql})`;
          where.params.push(...permission.params);
        }

        if (req.count === 'exact' && req.head) {
          const c = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM ${table}${where.sql}`)
            .bind(...where.params)
            .first<{ cnt: number }>();
          return { data: null, error: null, count: c?.cnt ?? 0 };
        }

        const sql = `SELECT ${cols} FROM ${table}${where.sql}${buildOrder(req.order)}${buildLimitOffset(req)}`;
        const res = await env.DB.prepare(sql).bind(...where.params).all<Row>();
        const rows = res.results.map((r) => rowToWire(r, meta));

        const shaped = shapeRows(rows, req);
        if (req.count === 'exact') {
          const c = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM ${table}${where.sql}`)
            .bind(...where.params)
            .first<{ cnt: number }>();
          return { ...shaped, count: c?.cnt ?? 0 };
        }
        return shaped;
      }

      // ── INSERT ──────────────────────────────────────────────────────
      case 'insert': {
        if (req.values === undefined || req.values === null) {
          throw new Error('insert requires values');
        }
        const { rows, columns } = prepareRows(req.values, meta, ws);
        if (!rows.length) {
          const empty = shapeRows([], req);
          return req.count === 'exact' ? { ...empty, count: 0 } : empty;
        }
        const stmts = buildInsertStatements(env, table, rows, columns, meta, '');
        const returned = (await runStatements(env, stmts)).map((r) => rowToWire(r, meta));
        emitChanges(env, ctx, insertEvents(table, returned), ws);
        const shaped = shapeRows(returned, req);
        return req.count === 'exact' ? { ...shaped, count: returned.length } : shaped;
      }

      // ── UPSERT ──────────────────────────────────────────────────────
      case 'upsert': {
        if (req.values === undefined || req.values === null) {
          throw new Error('upsert requires values');
        }
        const { rows, columns } = prepareRows(req.values, meta, ws);
        if (!rows.length) {
          const empty = shapeRows([], req);
          return req.count === 'exact' ? { ...empty, count: 0 } : empty;
        }
        // wsConflict tables carry workspace_id in a composite unique — extend
        // the client's LOGICAL target to the physical one, but ONLY when that
        // target really is composite: the pk needs wsPk (composite PRIMARY
        // KEY), a declared unique is always composite on wsConflict tables.
        // A plain upsert-by-id (notification_templates) must stay ON
        // CONFLICT (id) or SQLite rejects the statement outright.
        const logicalTarget = resolveConflictTarget(meta, req.onConflict);
        const isPlainPk = logicalTarget.length === 1 && logicalTarget[0] === meta.pk;
        const target =
          meta.wsConflict && (!isPlainPk || meta.wsPk)
            ? ['workspace_id', ...logicalTarget]
            : logicalTarget;
        const updateCols = columns.filter(
          (c) => !target.includes(c) && c !== meta.pk && c !== 'created_at' && c !== 'workspace_id',
        );
        // The DO UPDATE guard turns a conflict against ANOTHER workspace's
        // row (ids are client-suppliable) into a no-op instead of a hijack.
        const deadlineVersion = table === 'tasks' ? deadlineVersionSql(Object.fromEntries(columns.map(c=>[c,true])),true) : {sql:''};
        const doClause =
          req.ignoreDuplicates || updateCols.length === 0
            ? ' DO NOTHING'
            : ` DO UPDATE SET ${[...updateCols.map((c) => `${c} = excluded.${c}`), ...(deadlineVersion.sql ? [deadlineVersion.sql] : [])].join(', ')}` +
              ' WHERE workspace_id = excluded.workspace_id'+(table==='external_account_bindings'?" AND external_account_bindings.platform <> 'slack'":'') +
              upsertOwnerColumns(table, meta, roleRank(auth?.member?.role)).map((c) => ` AND ${table}.${ident(c)} = excluded.${ident(c)}`).join('');
        const conflictSql = ` ON CONFLICT (${target.join(', ')})${doClause}`;
        const stmts = buildInsertStatements(env, table, rows, columns, meta, conflictSql);
        const returned = (await sprintReadback(env,table,ws,await taskWorkReadback(env,table,ws,await runStatements(env, stmts)))).map((r) => rowToWire(r, meta));
        // Insert-vs-update is indistinguishable post-hoc; UPDATE is the safe
        // choice for the app's handlers (idempotent overwrite / refetch).
        emitChanges(env, ctx, updateEvents(table, returned, meta.pk), ws);
        const shaped = shapeRows(returned, req);
        return req.count === 'exact' ? { ...shaped, count: returned.length } : shaped;
      }

      // ── UPDATE ──────────────────────────────────────────────────────
      case 'update': {
        if (!req.filters || !req.filters.length) {
          throw new Error('update without filters is not allowed');
        }
        if (
          req.values === null ||
          typeof req.values !== 'object' ||
          Array.isArray(req.values)
        ) {
          throw new Error('update requires a values object');
        }
        const patch = req.values as Row;
        const setCols = Object.keys(patch)
          .filter((k) => patch[k] !== undefined && k !== 'workspace_id') // rows can never change workspace
          .map((k) => ident(k));
        if (!setCols.length) throw new Error('update requires at least one column');
        const setParams: unknown[] = [];
        const assignments = setCols.map((column) => {
          if (table === 'members' && column === 'is_qa_admin') {
            // Permission must remain live when the capability is actually granted.
            setParams.push(ws, auth.member.id, valueToDb(column, patch[column], meta));
            return `${column} = CASE WHEN EXISTS(SELECT 1 FROM members caller WHERE caller.workspace_id=? AND caller.id=? AND caller.is_active=1 AND caller.role='super_admin') THEN ? ELSE NULL END`;
          }
          setParams.push(valueToDb(column, patch[column], meta));
          return `${column} = ?`;
        });
        if (table === 'members' && patch.email !== undefined) {
          // Compare the previous row atomically; a changed address loses its ownership proof.
          assignments.push('email_identity_verified = CASE WHEN email IS ? THEN email_identity_verified ELSE 0 END');
          setParams.push(valueToDb('email', patch.email, meta));
        }
        const deadlineVersion = table === 'tasks' ? deadlineVersionSql(patch) : {sql:'',params:[]};
        if (deadlineVersion.sql) assignments.push(deadlineVersion.sql);
        setParams.push(...deadlineVersion.params);
        const setSql = assignments.join(', ');

        const stmts = buildFilteredWriteStatements(
          env,
          `UPDATE ${table} SET ${setSql}`,
          setParams,
          withWs(req.filters),
          meta
        );
        const returned = (await sprintReadback(env,table,ws,await taskWorkReadback(env,table,ws,await runStatements(env, stmts)))).map((r) => rowToWire(r, meta));
        if (returned.length) {
          emitChanges(env, ctx, updateEvents(table, returned, meta.pk), ws);
          // The work_task_move_subtasks trigger moved these parents' subtasks in the same
          // statement; publish them too so other clients do not keep a stale project.
          // Best-effort like every other side effect: the committed write never fails here.
          if (table === 'tasks' && setCols.includes('project_id')) {
            try {
              const parents = returned.map((r) => r.id);
              for (let i = 0; i < parents.length; i += 90) {
                const chunk = parents.slice(i, i + 90);
                const moved = await env.DB.prepare(
                  `SELECT * FROM tasks WHERE workspace_id = ? AND parent_task_id IN (${chunk.map(() => '?').join(', ')})`,
                ).bind(ws, ...chunk).all<Row>();
                if (moved.results.length) {
                  emitChanges(env, ctx, updateEvents(table, moved.results.map((r) => rowToWire(r, meta)), meta.pk), ws);
                }
              }
            } catch { /* realtime fan-out only */ }
          }
        }
        return shapeRows(returned, req);
      }

      // ── DELETE ──────────────────────────────────────────────────────
      case 'delete': {
        if (!req.filters || !req.filters.length) {
          throw new Error('delete without filters is not allowed');
        }
        const stmts = buildFilteredWriteStatements(
          env,
          `DELETE FROM ${table}`,
          [],
          withWs(req.filters),
          meta
        );
        const returned = (await runStatements(env, stmts)).map((r) => rowToWire(r, meta));
        if (returned.length) {
          emitChanges(env, ctx, deleteEvents(table, returned), ws);
        }
        return shapeRows(returned, req);
      }

      default:
        throw new Error(`Unsupported op: ${String(req.op)}`);
    }
  } catch (e) {
    if (isMemberLimitError(e)) {
      const failure = await memberLimitFailure(env, auth?.member?.workspaceId || DEFAULT_WORKSPACE);
      return { data: null, error: { code: failure.code, message: failure.message } };
    }
    const message = e instanceof Error ? e.message : String(e);
    const error: ApiError = { message };
    if (/UNIQUE constraint failed/i.test(message)) error.code = '23505';
    return { data: null, error };
  }
}
