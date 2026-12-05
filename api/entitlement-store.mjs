/**
 * Durable entitlement store for the Proof Stack delivery service (R-003).
 *
 * One JSON document in a private directory (0700, file 0600), mutated only
 * through a serialized transaction queue and published by an atomic rename
 * after an fsync, following the estate's ledger discipline. The store is
 * the delivery service's system of record for orders, mailbox challenges,
 * buyer sessions, download-grant nonces, reversal holds, the notification
 * outbox, the failed-delivery queue and the audit trail. Audit entries
 * never contain buyer email addresses, codes, tokens or provider secrets.
 */
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { randomBytes } from 'node:crypto';

const FILE_NAME = 'proof-stack-entitlement.json';
const AUDIT_LIMIT = 1000;

function emptyState() {
  return {
    schemaVersion: 1,
    orders: {},
    byStudioRef: {},
    holds: {},
    challenges: {},
    sessions: {},
    grants: {},
    events: {},
    outbox: [],
    queue: [],
    audit: []
  };
}

export class EntitlementStore {
  constructor(directory, { now = () => new Date() } = {}) {
    if (!isAbsolute(directory)) throw new Error('absolute entitlement store directory required');
    this.directory = directory;
    this.path = join(directory, FILE_NAME);
    this.now = now;
    this.state = null;
    this.turn = Promise.resolve();
  }

  async #load() {
    if (this.state) return this.state;
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    let text;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        this.state = emptyState();
        return this.state;
      }
      throw error;
    }
    const parsed = JSON.parse(text);
    if (!parsed || parsed.schemaVersion !== 1 || typeof parsed.orders !== 'object')
      throw new Error('entitlement store is corrupt; refusing to proceed');
    this.state = { ...emptyState(), ...parsed };
    return this.state;
  }

  async #persist() {
    const temp = join(this.directory, `.${FILE_NAME}.${randomBytes(8).toString('hex')}.tmp`);
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(this.state, null, 1)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temp, this.path);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  }

  /** Run fn(state) under the store's single turn; persist on success. */
  async transact(fn) {
    const run = this.turn.then(async () => {
      const state = await this.#load();
      const result = await fn(state);
      await this.#persist();
      return result;
    });
    this.turn = run.catch(() => {});
    return run;
  }

  /** Read-only view under the same turn (no write). */
  async read(fn) {
    const run = this.turn.then(async () => fn(await this.#load()));
    this.turn = run.catch(() => {});
    return run;
  }
}

export function audit(state, now, category, outcome, detail = {}) {
  state.audit.push({
    at: now().toISOString(),
    category,
    outcome,
    orderRef: detail.orderRef ?? null,
    archiveDigest: detail.archiveDigest ?? null,
    reason: detail.reason ?? null
  });
  if (state.audit.length > AUDIT_LIMIT) state.audit.splice(0, state.audit.length - AUDIT_LIMIT);
}

export function enqueueFailure(state, now, entry) {
  const existing = state.queue.find((item) =>
    item.sessionId === entry.sessionId && item.state === 'open');
  if (existing) {
    existing.attempts += 1;
    existing.reason = entry.reason;
    existing.stage = entry.stage;
    existing.lastAt = now().toISOString();
    existing.nextAction = entry.nextAction ?? 'operator_review';
    return existing;
  }
  const created = {
    id: `q_${randomBytes(8).toString('hex')}`,
    sessionId: entry.sessionId,
    orderRef: entry.orderRef ?? null,
    stage: entry.stage,
    reason: entry.reason,
    attempts: 1,
    owner: entry.owner ?? 'unassigned',
    nextAction: entry.nextAction ?? 'operator_review',
    state: 'open',
    firstAt: now().toISOString(),
    lastAt: now().toISOString()
  };
  state.queue.push(created);
  return created;
}
