// SQL-shape and rule tests for the operator task center. No database: a fake
// pool records queries and returns canned rows. Scope enforcement is asserted
// on the SQL sent (account conditions on marketplace_id) and on the 404s.

import test from "node:test"
import assert from "node:assert/strict"
import type pg from "pg"
import type { AccountScope } from "../access.js"
import { createTask, listTasks, resolveTask } from "../operator-tasks.js"

type Captured = { sql: string; params: unknown[] }

function fakeDb(handler: (sql: string, params: unknown[]) => Record<string, unknown>[]): { pool: pg.Pool; queries: Captured[] } {
  const queries: Captured[] = []
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params })
      const rows = handler(sql, params)
      return { rows, rowCount: rows.length }
    },
  } as unknown as pg.Pool
  return { pool, queries }
}

function taskRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 9,
    claim_id: 42,
    marketplace_id: 7,
    marketplace: "Meesho",
    kind: "tracking_failure",
    title: "SYN-Task",
    note: "SYN-Note",
    status: "open",
    owner: "",
    source: "worker",
    history: [{ at: "2026-01-01T00:00:00.000Z", by: "worker", note: "SYN-Note" }],
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    resolved_at: null,
    ...overrides,
  }
}

const allAccounts: AccountScope = { all: true }
const oneAccount: AccountScope = { all: false, marketplaceIds: [7] }

function claimLookup(hasClaim: boolean, marketplaceId = 7, name = "Meesho", openTask: Record<string, unknown> | null = null) {
  return (sql: string) => {
    if (/FROM operator_tasks\s+WHERE status = 'open'/.test(sql)) return openTask ? [openTask] : []
    if (/SELECT id FROM marketplaces WHERE lower\(name\)/.test(sql)) return [{ id: marketplaceId }]
    if (/FROM claims c LEFT JOIN marketplaces/.test(sql)) {
      return hasClaim ? [{ id: marketplaceId, name }] : []
    }
    if (/FROM marketplaces m WHERE m.id = \$1/.test(sql)) {
      return hasClaim ? [{ "?column?": 1 }] : []
    }
    return [taskRow()]
  }
}

test("creation validates kind and title before any write", async () => {
  const db = fakeDb(claimLookup(true))
  await assert.rejects(
    () => createTask(db.pool, allAccounts, { claimId: 42, kind: "invent_evidence", title: "SYN-T" }),
    /Unknown task kind/,
  )
  await assert.rejects(
    () => createTask(db.pool, allAccounts, { claimId: 42, kind: "tracking_failure", title: "   " }),
    /title is required/i,
  )
  assert.equal(db.queries.length, 0)
})

test("creation verifies the claim is in scope and writes history", async () => {
  const db = fakeDb(claimLookup(true))
  const task = await createTask(db.pool, oneAccount, {
    claimId: 42,
    kind: "tracking_failure",
    title: "SYN-Tracking failed",
    note: "SYN-Panel gave no state",
  })
  assert.equal(task.id, 9)
  assert.equal(task.status, "open")
  assert.equal(task.source, "worker")
  assert.match(db.queries[0].sql, /c\.marketplace_id = ANY\(\$2::integer\[\]\)/)
  const insert = db.queries.find((q) => /^INSERT INTO operator_tasks/.test(q.sql))
  assert.ok(insert)
  assert.match(String(insert?.sql), /'open'/)
  const history = JSON.parse(String(insert?.params[8]))
  assert.equal(history[0].by, "worker")
  assert.match(history[0].note, /SYN-Panel gave no state/)
})

test("creation returns the open task of the same kind and marketplace instead of a duplicate", async () => {
  const open = taskRow({ id: 5, kind: "expired_session", claim_id: 0 })
  const db = fakeDb(claimLookup(true, 7, "Meesho", open))
  const task = await createTask(db.pool, oneAccount, { marketplace: "Meesho", kind: "expired_session", title: "SYN-Log in again" })
  assert.equal(task.id, 5)
  assert.equal(db.queries.filter((q) => /^INSERT INTO operator_tasks/.test(q.sql)).length, 0)
  const lookup = db.queries.find((q) => /FROM operator_tasks\s+WHERE status = 'open'/.test(q.sql))
  assert.match(String(lookup?.sql), /\(\$3::int = 0 OR claim_id = \$3\)/)
  assert.deepEqual(lookup?.params, ["expired_session", 7, 0])
  // With a claim, the claim is part of the match.
  const forClaim = fakeDb(claimLookup(true))
  await createTask(forClaim.pool, oneAccount, { claimId: 42, kind: "tracking_failure", title: "SYN-T" })
  assert.deepEqual(forClaim.queries.find((q) => /FROM operator_tasks\s+WHERE status = 'open'/.test(q.sql))?.params, ["tracking_failure", 7, 42])
  assert.equal(forClaim.queries.filter((q) => /^INSERT INTO operator_tasks/.test(q.sql)).length, 1)
})

test("a server-raised flag deduped on its title is not hidden by another open task of its kind for the claim", async () => {
  const open = taskRow({ id: 11, title: "SYN-Flipkart: error needs review" })
  // The fake answers like the database: with a title in the match, only the same title is found.
  const handler = (sql: string, params: unknown[]) =>
    /FROM operator_tasks\s+WHERE status = 'open'/.test(sql) ? (params[3] === undefined || params[3] === open.title ? [open] : []) : claimLookup(true)(sql)
  const flag = fakeDb(handler)
  const task = await createTask(flag.pool, oneAccount, { claimId: 42, kind: "tracking_failure", title: "SYN-Incident ID not found", dedupeOnTitle: true })
  assert.equal(task.id, 9, "a new task, not the open one")
  const lookup = flag.queries.find((q) => /FROM operator_tasks\s+WHERE status = 'open'/.test(q.sql))
  assert.match(String(lookup?.sql), /AND title = \$4/)
  assert.deepEqual(lookup?.params, ["tracking_failure", 7, 42, "SYN-Incident ID not found"])
  assert.equal(flag.queries.filter((q) => /^INSERT INTO operator_tasks/.test(q.sql)).length, 1)
  // The same flag again reuses its own open task.
  const again = fakeDb(handler)
  assert.equal((await createTask(again.pool, oneAccount, { claimId: 42, kind: "tracking_failure", title: open.title as string, dedupeOnTitle: true })).id, 11)
  assert.equal(again.queries.filter((q) => /^INSERT INTO operator_tasks/.test(q.sql)).length, 0)
})

test("a desktop stop with a new title retitles the claim's open task instead of hiding behind the old title", async () => {
  const open = taskRow({ id: 12, kind: "operator_action", title: "SYN-Flipkart: manual filing needed for claim #42" })
  const handler = (sql: string, params: unknown[]) => {
    if (/^UPDATE operator_tasks SET title/.test(sql)) return [taskRow({ id: 12, kind: "operator_action", title: params[1], note: params[2] })]
    return /FROM operator_tasks\s+WHERE status = 'open'/.test(sql) ? [open] : claimLookup(true)(sql)
  }
  const filed = "SYN-Flipkart: claim #42 is filed; record its Incident ID (do not file again)"
  const db = fakeDb(handler)
  const task = await createTask(db.pool, oneAccount, { claimId: 42, kind: "operator_action", title: filed, note: "SYN-filed", source: "worker" })
  assert.equal(task.id, 12, "still one open task for the claim")
  assert.equal(task.title, filed)
  const update = db.queries.find((q) => /^UPDATE operator_tasks SET title/.test(q.sql))
  assert.deepEqual(update?.params.slice(0, 3), [12, filed, "SYN-filed"])
  assert.match(String(update?.params[3]), /SYN-filed/)
  assert.equal(db.queries.filter((q) => /^INSERT INTO operator_tasks/.test(q.sql)).length, 0)
  // A flag matched on its title keeps its title but takes the newer reason.
  const flagged = fakeDb(handler)
  const renoted = await createTask(flagged.pool, oneAccount, { claimId: 42, kind: "operator_action", title: open.title as string, note: "SYN-newer reason", source: "worker", dedupeOnTitle: true })
  assert.equal(renoted.id, 12)
  const renote = flagged.queries.find((q) => /^UPDATE operator_tasks SET title/.test(q.sql))
  assert.deepEqual(renote?.params.slice(0, 3), [12, open.title, "SYN-newer reason"])
  // The same title again, or a task with no claim, is reused as it is.
  for (const input of [{ claimId: 42, title: open.title as string }, { claimId: 0, marketplace: "Meesho", title: filed }]) {
    const same = fakeDb(handler)
    const reused = await createTask(same.pool, oneAccount, { ...input, kind: "operator_action", source: "worker" })
    assert.equal(reused.id, 12, "the open task itself is returned")
    assert.equal(reused.title, open.title, "with its title unchanged")
    assert.equal(same.queries.filter((q) => /^UPDATE operator_tasks/.test(q.sql)).length, 0)
    assert.equal(same.queries.filter((q) => /^INSERT INTO operator_tasks/.test(q.sql)).length, 0, "and no second task is inserted")
  }
})

test("creation refuses claims outside the scope", async () => {
  const db = fakeDb(claimLookup(false))
  await assert.rejects(
    () => createTask(db.pool, oneAccount, { claimId: 4242, kind: "tracking_failure", title: "SYN-T" }),
    /not found in scope/i,
  )
  assert.equal(db.queries.filter((q) => /^INSERT INTO operator_tasks/.test(q.sql)).length, 0)
})

test("listing scopes by marketplace and filters status", async () => {
  const db = fakeDb(() => [taskRow()])
  const tasks = await listTasks(db.pool, oneAccount, { status: "open" })
  assert.equal(tasks.length, 1)
  assert.match(db.queries[0].sql, /t\.marketplace_id = ANY\(\$1::integer\[\]\)/)
  assert.match(db.queries[0].sql, /t\.status = \$2/)
  assert.deepEqual(db.queries[0].params, [[7], "open"])
  const all = fakeDb(() => [])
  await listTasks(all.pool, allAccounts, {})
  assert.match(all.queries[0].sql, /TRUE/)
})

test("resolving needs a note, an open task, and scope", async () => {
  const db = fakeDb(() => [taskRow()])
  await assert.rejects(() => resolveTask(db.pool, allAccounts, 9, "SYN-Op", "   "), /resolution note/i)
  const done = fakeDb(() => [taskRow({ status: "resolved" })])
  await assert.rejects(() => resolveTask(done.pool, allAccounts, 9, "SYN-Op", "SYN-Done"), /already resolved/i)
  assert.equal(done.queries.filter((q) => /^UPDATE/i.test(q.sql)).length, 0)
  const missing = fakeDb(() => [])
  await assert.rejects(() => resolveTask(missing.pool, allAccounts, 99, "SYN-Op", "SYN-Done"), /not found in scope/i)
})

test("resolving appends history and stamps the resolution", async () => {
  const db = fakeDb((sql) => (/^UPDATE/i.test(sql) ? [taskRow({ status: "resolved" })] : [taskRow()]))
  const task = await resolveTask(db.pool, allAccounts, 9, "SYN-Op (#2)", "SYN-Verified on panel")
  assert.equal(task.status, "resolved")
  const update = db.queries.find((q) => /^UPDATE/i.test(q.sql))
  assert.match(String(update?.sql), /resolved_at = now\(\)/)
  const history = JSON.parse(String(update?.params[1]))
  assert.equal(history.length, 2)
  assert.equal(history[1].by, "SYN-Op (#2)")
  assert.equal(history[1].note, "SYN-Verified on panel")
})
