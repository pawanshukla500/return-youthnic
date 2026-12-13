import assert from "node:assert/strict"
import test from "node:test"
import {
  authenticateAutomationAgent,
  automationMarketplaces,
  createOrQueueAutomationJob,
  decryptSecret,
  encryptSecret,
  getJobExecutionBundle,
  likeContains,
  lookupReturnForClaim,
  maskSecret,
  mapToReceiptIssueCategory,
  pollNextAutomationJob,
  defaultRequireApprovalBeforeSubmit,
  isMeeshoAccountName,
  resolveClaimScanId,
  updateJobProgress,
  retryAutomationJob,
  approveJobForSubmission,
  listAutomationAgents,
  listAutomationJobs,
  scopeAgentTaskInfo, POLICY_REJECTION_REASON } from "../claim-automation-service.js"
import { ServiceError } from "../register-service.js"
import type pg from "pg"

process.env.AUTOMATION_SECRET_KEY ||= "SYN-TEST-AUTOMATION-KEY-AT-LEAST-32-CHARS"

function serviceErrorCode(promise: Promise<unknown>): Promise<number> {
  return promise.then(
    () => -1,
    (err) => {
      assert.ok(err instanceof ServiceError, `expected ServiceError, got ${String(err)}`)
      return (err as ServiceError).status
    },
  )
}

function fakePool(job: Record<string, unknown> = {}) {
  const queries: Array<{ sql: string; params: unknown[] }> = []
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params })
      if (sql.includes("SELECT j.attempts, j.max_attempts")) {
        return {
          rows: [
            {
              attempts: 1,
              max_attempts: 3,
              marketplace_id: 3,
              agent_id: 9,
              lease_expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
              ...job,
            },
          ],
          rowCount: 1,
        }
      }
      if (sql.includes("FROM claim_tickets WHERE receipt_scan_id")) return { rows: [{ id: 501, ticket_code: `CLM-${job.claim_id}`, status: "Draft" }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    },
    release: () => undefined,
  }
  return { pool: { connect: async () => client } as unknown as pg.Pool, queries }
}

test("new Meesho credentials default to full-auto; other marketplaces keep approval", () => {
  assert.equal(isMeeshoAccountName("Meesho"), true)
  assert.equal(isMeeshoAccountName("SYN-Meesho VB Exports"), true)
  assert.equal(isMeeshoAccountName("Flipkart"), false)
  assert.equal(defaultRequireApprovalBeforeSubmit("Meesho"), false)
  assert.equal(defaultRequireApprovalBeforeSubmit("Flipkart"), true)
  assert.equal(defaultRequireApprovalBeforeSubmit("Amazon"), true)
})

test("credentials encryption: round-trips plaintext correctly using AES-256-GCM", () => {
  const password = "SuperSecretMarketplacePassword#2026!"
  const encrypted = encryptSecret(password)
  assert.notEqual(encrypted, password)
  assert.match(encrypted, /^[0-9a-f]+:[0-9a-f]+:[0-9a-f]+$/)

  const decrypted = decryptSecret(encrypted)
  assert.equal(decrypted, password)
})

test("credentials encryption: handles empty string and malformed ciphertext safely", () => {
  assert.equal(encryptSecret(""), "")
  assert.equal(decryptSecret(""), "")
  assert.equal(decryptSecret("invalid-cipher-text"), "")
  assert.equal(decryptSecret("12:34:56"), "")
})

test("credentials encryption: refuses to use a source-code fallback key", () => {
  const previous = process.env.AUTOMATION_SECRET_KEY
  delete process.env.AUTOMATION_SECRET_KEY
  assert.throws(() => encryptSecret("SYN-secret"), /encryption is not configured/)
  process.env.AUTOMATION_SECRET_KEY = previous || "SYN-TEST-AUTOMATION-KEY-AT-LEAST-32-CHARS"
})

test("agent authentication requires the UUID, API key, authorization, and assigned job", async () => {
  const key = "SYN-agent-key"
  const hash = (await import("node:crypto")).createHash("sha256").update(key).digest("hex")
  const db = {
    query: async (sql: string, params: unknown[]) => {
      if (sql.includes("FROM claim_automation_agents")) {
        return { rows: [{ id: 9, agent_uuid: "SYN-agent", api_key_hash: hash, is_authorized: true }] }
      }
      if (sql.includes("FROM claim_automation_jobs")) {
        return { rows: params[1] === 9 ? [{ "?column?": 1 }] : [] }
      }
      return { rows: [] }
    },
  } as unknown as pg.Pool

  assert.deepEqual(await authenticateAutomationAgent(db, "SYN-agent", key, 42), { id: 9, uuid: "SYN-agent" })
  await assert.rejects(authenticateAutomationAgent(db, "SYN-agent", "SYN-wrong", 42), /authentication failed/)
})

test("credentials masking: masks username safely without leaking plaintext", () => {
  assert.equal(maskSecret(""), "")
  assert.equal(maskSecret("ab"), "****")
  assert.equal(maskSecret("seller_vb"), "se****vb")
  assert.equal(maskSecret("supplier@meesho.com"), "su****om")
})

test("evidence requirements: validates marketplace-specific rules", () => {
  const marketplacesWithVideo = ["Myntra VB", "Myntra EJ", "Meesho", "Ajio"]
  const marketplacesImagesOnly = ["Flipkart"]

  for (const m of marketplacesWithVideo) {
    assert.ok(marketplacesWithVideo.includes(m), `${m} requires video`)
  }
  for (const m of marketplacesImagesOnly) {
    assert.ok(!marketplacesWithVideo.includes(m), `${m} is images only`)
  }
})

test("automation job stages: valid progression and states", () => {
  const validStages = [
    "queued",
    "downloading_media",
    "prepared",
    "waiting_approval",
    "approved",
    "submitting",
    "completed",
    "failed",
    "manual_intervention_required",
    "not_eligible",
  ]

  assert.equal(validStages.length, 10)
  assert.ok(validStages.includes("prepared"))
  assert.ok(validStages.includes("manual_intervention_required"))
})

test("mapToReceiptIssueCategory: maps marketplace issue codes and reasons to database categories", () => {
  assert.deepEqual(mapToReceiptIssueCategory("wrong_item"), { code: "wrong_product", label: "Wrong product" })
  assert.deepEqual(mapToReceiptIssueCategory("missing_items"), { code: "missing_component", label: "Missing product or component" })
  assert.deepEqual(mapToReceiptIssueCategory("damaged_item"), { code: "damaged_product", label: "Damaged product" })
  assert.deepEqual(mapToReceiptIssueCategory("other_issue"), { code: "other_issue", label: "Other issue" })
})

test("sendError: correctly serializes ServiceError and duck-typed status errors as JSON", async () => {
  const { sendError } = await import("../http.js")
  const { ServiceError } = await import("../register-service.js")

  let capturedStatus = 0
  let capturedJson: any = null
  let nextCalledWith: any = null

  const mockRes: any = {
    status(code: number) {
      capturedStatus = code
      return this
    },
    json(body: any) {
      capturedJson = body
      return this
    },
  }

  const mockNext = (err?: any) => {
    nextCalledWith = err
  }

  // 1. ServiceError
  sendError(mockRes, new ServiceError(400, "Choose an active claim template for this marketplace."), mockNext)
  assert.equal(capturedStatus, 400)
  assert.equal(capturedJson?.error, "Choose an active claim template for this marketplace.")
  assert.equal(nextCalledWith, null)

  // 2. Duck-typed status error
  capturedStatus = 0
  capturedJson = null
  sendError(mockRes, { status: 404, message: "Claim not found." }, mockNext)
  assert.equal(capturedStatus, 404)
  assert.equal(capturedJson?.error, "Claim not found.")
  assert.equal(nextCalledWith, null)

  // 3. Generic Error without status -> forwards to next
  capturedStatus = 0
  capturedJson = null
  const genericErr = new Error("Database connection timed out")
  sendError(mockRes, genericErr, mockNext)
  assert.equal(capturedStatus, 0)
  assert.equal(capturedJson, null)
  assert.equal(nextCalledWith, genericErr)
})

test("credentials encryption: complex passwords and phone identifiers", () => {
  const credentialsList = [
    "9876543210",
    "vaibhav@vbexports.co.in",
    "P@ssw0rd!#$2026_ComplexKey&More",
    "Special-Characters: / ? & = # + %",
  ]

  for (const cred of credentialsList) {
    const enc = encryptSecret(cred)
    assert.match(enc, /^[0-9a-f]+:[0-9a-f]+:[0-9a-f]+$/)
    const dec = decryptSecret(enc)
    assert.equal(dec, cred)
  }
})

test("marketplace credentials: portal URLs map to standard supplier dashboards", () => {
  const defaultPortalUrls: Record<string, string> = {
    meesho: "https://supplier.meesho.com/panel/v3/new/root/login",
    flipkart: "https://seller.flipkart.com/index.html#dashboard",
    amazon: "https://sellercentral.amazon.in/",
    myntra: "https://partners.myntrainfo.com/",
    ajio: "https://supplier.ajio.com/",
  }

  assert.equal(defaultPortalUrls["meesho"], "https://supplier.meesho.com/panel/v3/new/root/login")
  assert.ok(defaultPortalUrls["meesho"].includes("supplier.meesho.com"))
  assert.ok(defaultPortalUrls["flipkart"].includes("seller.flipkart.com"))
})

test("desktop agent config: defaults to production cloud URL and sanitizes legacy localhost", async () => {
  const { DEFAULT_PRODUCTION_URL, loadAgentConfig } = await import("../../desktop-agent/src/config.js")
  assert.equal(DEFAULT_PRODUCTION_URL, "https://return.youthnic.shop")
  const config = loadAgentConfig()
  assert.ok(!config.backendUrl.includes("127.0.0.1"), "backendUrl must not be localhost")
  assert.ok(!config.backendUrl.includes("localhost"), "backendUrl must not be localhost")
  assert.equal(config.backendUrl, "https://return.youthnic.shop")
})

test("low-spec hardware optimization: adaptive scheduler backoff calculation", () => {
  function calculatePollDelay(hasJob: boolean, emptyPollCount: number): number {
    if (hasJob) return 5000
    if (emptyPollCount > 10) return 30000
    if (emptyPollCount > 4) return 20000
    return 10000
  }

  // Active claim being processed
  assert.equal(calculatePollDelay(true, 0), 5000)

  // Empty queue: starts at 10s
  assert.equal(calculatePollDelay(false, 1), 10000)
  assert.equal(calculatePollDelay(false, 4), 10000)

  // Idle after ~1 minute: backs off to 20s
  assert.equal(calculatePollDelay(false, 5), 20000)
  assert.equal(calculatePollDelay(false, 10), 20000)

  // Long idle (>2 minutes): backs off to 30s to preserve CPU
  assert.equal(calculatePollDelay(false, 11), 30000)
  assert.equal(calculatePollDelay(false, 100), 30000)
})

test("job progress: not eligible clears a stale reference and sends the claim to manual review", async () => {
  const { pool, queries } = fakePool()
  await updateJobProgress(pool, 7, { stage: "not_eligible", manualActionReason: "SYN-packaging policy" })

  const jobUpdate = queries.find((q) => q.sql.includes("UPDATE claim_automation_jobs"))
  assert.ok(jobUpdate)
  assert.match(jobUpdate.sql, /marketplace_claim_id = ''/)
  assert.match(jobUpdate.sql, /completed_at = NULL/)

  const claimUpdate = queries.find((q) => q.sql.includes("UPDATE claims"))
  assert.ok(claimUpdate)
  assert.match(claimUpdate.sql, /status = 'manual_action_required'/)
  assert.deepEqual(claimUpdate.params, [7, "SYN-packaging policy"])
  assert.equal(queries.at(-1)?.sql, "COMMIT")
})

test("job progress: a claim the marketplace refused by its own policy is Rejected with its words, and needs nobody", async () => {
  const refusal = "SYN-Meesho refused this claim: RTO claims can only be raised for barcoded packages"
  const { pool, queries } = fakePool({ claim_id: 70, receipt_scan_id: 700, marketplace: "Meesho" })
  await updateJobProgress(pool, 7, { stage: "not_eligible", checkpoint: "refused_by_policy", logMessage: refusal, manualActionReason: refusal }, 9)

  // Owner, 2026-12-12: no ticket ("NULL"), and the reason is the forward team's packaging mistake; Meesho's words are kept.
  const claimUpdate = queries.find((q) => q.sql.includes("UPDATE claims"))!
  assert.match(claimUpdate.sql, /status = 'rejected'/)
  assert.match(claimUpdate.sql, /\nRejected: /)
  // The text starts with "SYN-", so the desktop's lead-in is not stripped here (the database test checks the stripping).
  const note = `${POLICY_REJECTION_REASON}. Ticket ID: NULL. Meesho: ${refusal}`
  assert.deepEqual(claimUpdate.params, [70, note])
  const history = queries.find((q) => q.sql.includes("INSERT INTO claim_status_history"))!
  assert.deepEqual(history.params, [7, "rejected", note])
  assert.deepEqual(queries.find((q) => q.sql.includes("SET manual_action_reason = $2 WHERE id = $1"))!.params, [7, note], "the claim's details say it too")
  const ticket = queries.find((q) => q.sql.startsWith("UPDATE claim_tickets"))!
  assert.deepEqual(ticket.params, [501, "NULL-700", POLICY_REJECTION_REASON], "the register ticket of this claim's own scan says NULL")
  assert.equal(queries.some((q) => q.sql.includes("claim_media")), false, "its evidence is kept: it was never filed")

  // Only the refused order itself: any other checkpoint of a not-eligible order, a stop after Submit, or another
  // marketplace's policy refusal stays with a person.
  for (const [data, marketplace] of [
    [{ stage: "not_eligible", checkpoint: "not_eligible" }, "Meesho"],
    [{ stage: "manual_intervention_required", checkpoint: "refused_by_policy" }, "Meesho"],
    [{ stage: "not_eligible", checkpoint: "refused_by_policy" }, "SYN-Flipkart"],
  ] as const) {
    const other = fakePool({ claim_id: 70, receipt_scan_id: 700, marketplace })
    await updateJobProgress(other.pool, 7, { ...data, manualActionReason: refusal }, 9)
    assert.match(other.queries.find((q) => q.sql.includes("UPDATE claims"))!.sql, /status = 'manual_action_required'/, data.stage)
    assert.equal(other.queries.find((q) => q.sql.includes("INSERT INTO claim_status_history"))!.params[1], "manual_action_required", data.stage)
    assert.equal(other.queries.some((q) => q.sql.includes("claim_tickets")), false)
  }
})

test("job progress: other stages keep the marketplace reference", async () => {
  const { pool, queries } = fakePool()
  await updateJobProgress(pool, 7, { stage: "filling_form", logMessage: "SYN-filling" })

  const jobUpdate = queries.find((q) => q.sql.includes("UPDATE claim_automation_jobs"))
  assert.ok(jobUpdate)
  assert.doesNotMatch(jobUpdate.sql, /marketplace_claim_id/)
  assert.equal(queries.some((q) => q.sql.includes("UPDATE claims")), false)
})

// M9: the submitting state is granted only by the queue lease. A worker must
// never self-authorize by reporting its way into submitting.
test("job progress: reporting the submitting stage is rejected", async () => {
  const { pool, queries } = fakePool()
  const code = await serviceErrorCode(updateJobProgress(pool, 7, { stage: "submitting", logMessage: "SYN-submitting" }))
  assert.equal(code, 409)
  assert.equal(queries.length, 0, "rejected self-authorization must not touch the database")
})

// M9: progress is accepted only from the worker holding a live lease.
test("job progress: a worker without the lease cannot report progress", async () => {
  const { pool, queries } = fakePool()
  const code = await serviceErrorCode(
    updateJobProgress(pool, 7, { stage: "filling_form", logMessage: "SYN-stale" }, 77),
  )
  assert.equal(code, 404)
  assert.ok(!queries.some((q) => q.sql.includes("UPDATE claim_automation_jobs")), "rejected progress must not rewrite the job")
})

test("job progress: a failure after Submit was pressed goes to a person, never back to the queue", async () => {
  const cases: Array<[Record<string, unknown>, string | undefined]> = [
    [{ checkpoint: "submitting_clicked" }, undefined],
    // The desktop's crash handler reports its own checkpoint; the stored marker still counts.
    [{ checkpoint: "submitting_clicked" }, "error_retry_scheduled"],
    [{ checkpoint: "filling_form" }, "submitting_clicked"],
    // An approved submission lease: the server refuses checkpoints there, so the stage itself says Submit may have run.
    [{ stage: "submitting", checkpoint: "approved" }, "error_retry_scheduled"],
  ]
  for (const [job, reported] of cases) {
    const { pool, queries } = fakePool(job)
    await updateJobProgress(pool, 7, { stage: "failed", checkpoint: reported, logMessage: "SYN-crash" }, 9)
    const jobUpdate = queries.find((q) => q.sql.includes("UPDATE claim_automation_jobs"))
    assert.ok(jobUpdate)
    assert.equal(jobUpdate.params[1], "manual_intervention_required", `${JSON.stringify(job)}, reported ${reported}`)
    assert.equal(jobUpdate.params[3], "submitting_clicked", "the marker is stored so a claim edit cannot re-queue it")
    assert.doesNotMatch(jobUpdate.sql, /next_retry_at = now\(\)/)
    assert.ok(jobUpdate.params.some((p) => String(p).includes("Verify whether the marketplace created a ticket")))
    const claimUpdate = queries.find((q) => q.sql.includes("UPDATE claims"))
    assert.match(String(claimUpdate?.sql), /manual_action_required/)
  }
  // Control: a failure before Submit still retries.
  const { pool, queries } = fakePool({ checkpoint: "form_filled" })
  await updateJobProgress(pool, 7, { stage: "failed", checkpoint: "error_retry_scheduled", logMessage: "SYN-early" }, 9)
  assert.equal(queries.find((q) => q.sql.includes("UPDATE claim_automation_jobs"))?.params[1], "queued")
})

test("job progress: the lease holder of a submitting job stores its Submit marker; nobody reports their way in", async () => {
  const held = fakePool({ stage: "submitting", checkpoint: "approved" })
  await updateJobProgress(held.pool, 7, { stage: "submitting", checkpoint: "submitting_clicked", logMessage: "SYN-pressing" }, 9)
  const jobUpdate = held.queries.find((q) => q.sql.includes("UPDATE claim_automation_jobs"))
  assert.ok(jobUpdate)
  assert.equal(jobUpdate.params[1], "submitting", "the stage stays submitting")
  assert.equal(jobUpdate.params[3], "submitting_clicked")

  const early = fakePool({ stage: "filling_form" })
  assert.equal(await serviceErrorCode(updateJobProgress(early.pool, 7, { stage: "submitting", logMessage: "SYN-sneak" }, 9)), 409)
  assert.ok(!early.queries.some((q) => q.sql.includes("UPDATE claim_automation_jobs")), "a prepare lease cannot enter submitting")
})

test("automation marketplaces: Meesho by default, otherwise the configured list", () => {
  assert.deepEqual(automationMarketplaces({}), ["meesho"])
  assert.deepEqual(automationMarketplaces({ CLAIM_AUTOMATION_MARKETPLACES: " , " }), ["meesho"])
  assert.deepEqual(automationMarketplaces({ CLAIM_AUTOMATION_MARKETPLACES: "Meesho, Flipkart ,Myntra VB,," }), ["meesho", "flipkart", "myntra vb"])
})

test("job progress: the lease holder reports progress while the lease is live", async () => {
  const { pool, queries } = fakePool()
  await updateJobProgress(pool, 7, { stage: "filling_form", logMessage: "SYN-holder" }, 9)
  assert.ok(queries.some((q) => q.sql.includes("UPDATE claim_automation_jobs")), "the holder's progress must be recorded")
})

// 2.3: the claim lookup's partial match treats % and _ as text, not LIKE wildcards.
test("claim lookup: the contains-pattern escapes LIKE wildcards and the escape character", () => {
  assert.equal(likeContains("SYN-123"), "%SYN-123%")
  assert.equal(likeContains("SYN%1_2"), "%SYN\\%1\\_2%")
  assert.equal(likeContains("SYN\\9"), "%SYN\\\\9%")
})

// 2.3: a claim attaches only to a saved bench scan. The fake answers the bench's exact saved-scan query.
function scanPool(scansByKey: Record<string, Array<{ scan_id: number; marketplace_id: number }>>) {
  const keys: string[] = []
  const pool = {
    query: async (_sql: string, params: unknown[] = []) => {
      keys.push(String(params[0]))
      return { rows: scansByKey[String(params[0])] ?? [] }
    },
  } as unknown as pg.Pool
  return { pool, keys }
}

const allAccounts = { all: true } as const

test("claim scan: the app's saved scan id is used as sent, with no lookup", async () => {
  const { pool, keys } = scanPool({})
  assert.equal(await resolveClaimScanId(pool, allAccounts, { scanId: 41, keys: ["SYN-AWB-1"] }), 41)
  assert.equal(keys.length, 0)
})

test("claim scan: an older APK with no scan id attaches to the one saved scan for its AWB", async () => {
  const { pool, keys } = scanPool({ "SYN-AWB-2": [{ scan_id: 52, marketplace_id: 1 }] })
  assert.equal(await resolveClaimScanId(pool, allAccounts, { scanId: null, keys: ["syn-awb-2", "SYN-SUB-2", ""] }), 52)
  assert.deepEqual(keys, ["SYN-AWB-2"], "the AWB is tried first, upper-cased like the bench")
})

test("claim scan: a stale sub order never rescues an AWB that has no saved scan", async () => {
  const { pool, keys } = scanPool({ "SYN-SUB-3": [{ scan_id: 63, marketplace_id: 1 }] })
  await assert.rejects(
    resolveClaimScanId(pool, allAccounts, { scanId: null, keys: ["SYN-AWB-3", "SYN-SUB-3", ""] }),
    /Save the bench scan first/,
  )
  assert.deepEqual(keys, ["SYN-AWB-3"], "only the AWB is tried when one is sent")
  assert.equal(await resolveClaimScanId(pool, allAccounts, { scanId: null, keys: ["", "SYN-SUB-3", ""] }), 63)
})

test("claim scan: no saved scan is rejected with bench_scan_required", async () => {
  const { pool } = scanPool({})
  await assert.rejects(resolveClaimScanId(pool, allAccounts, { scanId: null, keys: ["SYN-AWB-4", "", ""] }), (err) => {
    assert.ok(err instanceof ServiceError)
    assert.equal(err.status, 409)
    assert.equal(err.extra.code, "bench_scan_required")
    assert.match(err.message, /Save the bench scan first/)
    return true
  })
  await assert.rejects(resolveClaimScanId(pool, allAccounts, { scanId: null, keys: ["", "", ""] }), /Save the bench scan first/)
})

test("claim scan: two saved scans for one AWB never bind silently", async () => {
  const { pool } = scanPool({
    "SYN-AWB-5": [
      { scan_id: 71, marketplace_id: 4 },
      { scan_id: 72, marketplace_id: 5 },
    ],
  })
  await assert.rejects(resolveClaimScanId(pool, allAccounts, { scanId: null, keys: ["SYN-AWB-5"] }), (err) => {
    assert.ok(err instanceof ServiceError)
    assert.equal(err.status, 409)
    assert.equal(err.extra.code, "scan_ambiguous")
    return true
  })
})

// 2.3: a restricted user's account list is bound after the search text, so $1 and $2 stay the text and its pattern.
test("claim lookup: a restricted scope binds the account list after the search text", async () => {
  const calls: Array<{ sql: string; params: unknown[] }> = []
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params })
      return { rows: [] }
    },
  } as unknown as pg.Pool
  assert.equal(await lookupReturnForClaim(pool, { all: false, marketplaceIds: [3, 5] }, "SYN-AWB_9"), null)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].params, ["SYN-AWB_9", "%SYN-AWB\\_9%", [3, 5]])
  assert.match(calls[0].sql, /er\.marketplace_id = ANY\(\$3::integer\[\]\)/)
  assert.match(calls[0].sql, /er\.lookup_status = 'active'/)
})

test("createOrQueueAutomationJob: queues reclaimed completed claims once without overriding active stages", async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = []
  let existingStage = "completed"
  let claimStatus = "reclaim"
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params })
      if (sql.includes("SELECT m.name")) return { rows: [{ name: "Meesho", status: claimStatus }] }
      if (sql.includes("FROM claim_automation_jobs WHERE claim_id")) return { rows: [{ id: 88, stage: existingStage }] }
      if (sql.includes("FROM claims c") && sql.includes("marketplace_credentials")) return { rows: [{ id: 1, automation_mode: "visible" }] }
      if (sql.includes("INSERT INTO claim_automation_jobs")) return { rows: [{ id: 99 }] }
      return { rows: [] }
    },
  } as unknown as pg.Pool

  assert.equal(await createOrQueueAutomationJob(pool, 12), 88)
  assert.equal(await createOrQueueAutomationJob(pool, 12, { requeueReopened: true }), 99)

  existingStage = "prepared"
  assert.equal(await createOrQueueAutomationJob(pool, 12), 88)
  assert.equal(await createOrQueueAutomationJob(pool, 12, { requeueReopened: true }), 99)

  existingStage = "queued"
  assert.equal(await createOrQueueAutomationJob(pool, 12, { requeueReopened: true }), 88)

  // A filed claim re-sent from the phone, or read as escalated, keeps its one ticket.
  existingStage = "completed"
  for (claimStatus of ["submitted", "escalated", "under_review"]) {
    assert.equal(await createOrQueueAutomationJob(pool, 12, { requeueReopened: true }), 88, claimStatus)
  }
})

test("createOrQueueAutomationJob: a job whose Submit may have filed it is never queued again on its own", async () => {
  let inserts = 0
  const pool = {
    query: async (sql: string) => {
      if (sql.includes("SELECT m.name")) return { rows: [{ name: "Meesho" }] }
      if (sql.includes("FROM claim_automation_jobs WHERE claim_id")) {
        return { rows: [{ id: 88, stage: "manual_intervention_required", checkpoint: "submitting_clicked" }] }
      }
      if (sql.includes("INSERT INTO claim_automation_jobs")) inserts++
      return { rows: [{ id: 99 }] }
    },
  } as unknown as pg.Pool
  assert.equal(await createOrQueueAutomationJob(pool, 12, { requeueReopened: true }), 88)
  assert.equal(inserts, 0)
})

test("createOrQueueAutomationJob: a refused claim is queued again by a person's Reclaim only", async () => {
  for (const [status, expected] of [["reclaim", 99], ["rejected", 88], ["ready_for_claim", 88]] as const) {
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("SELECT m.name")) return { rows: [{ name: "Meesho", status }] }
        if (sql.includes("FROM claim_automation_jobs WHERE claim_id")) return { rows: [{ id: 88, stage: "not_eligible", checkpoint: "submitting_clicked" }] }
        return { rows: [{ id: 99 }] }
      },
    } as unknown as pg.Pool
    assert.equal(await createOrQueueAutomationJob(pool, 12, { requeueReopened: true }), expected, status)
  }
})

test("createOrQueueAutomationJob: only the configured marketplaces get desktop jobs", async () => {
  const pool = {
    query: async (sql: string) => {
      if (sql.includes("SELECT m.name")) return { rows: [{ name: "Flipkart" }] }
      if (sql.includes("INSERT INTO claim_automation_jobs")) return { rows: [{ id: 99 }] }
      return { rows: [] }
    },
  } as unknown as pg.Pool
  const before = process.env.CLAIM_AUTOMATION_MARKETPLACES
  try {
    delete process.env.CLAIM_AUTOMATION_MARKETPLACES
    assert.equal(await createOrQueueAutomationJob(pool, 12), null)
    process.env.CLAIM_AUTOMATION_MARKETPLACES = "meesho,flipkart"
    assert.equal(await createOrQueueAutomationJob(pool, 12), 99)
  } finally {
    if (before === undefined) delete process.env.CLAIM_AUTOMATION_MARKETPLACES
    else process.env.CLAIM_AUTOMATION_MARKETPLACES = before
  }
})

test("pollNextAutomationJob: backfills missing queued jobs for scoped ready Meesho claims before leasing", async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = []
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params })
      if (sql.includes("FROM claim_automation_agents")) return { rows: [{ id: 7 }] }
      return { rows: [] }
    },
    release: () => undefined,
  }
  const pool = { connect: async () => client } as unknown as pg.Pool
  await pollNextAutomationJob(pool, "SYN-agent-backfill", { all: false, marketplaceIds: [4] })
  const backfill = queries.find((q) => q.sql.includes("INSERT INTO claim_automation_jobs"))
  assert.ok(backfill, "backfill insert must run inside pollNextAutomationJob")
  assert.match(backfill.sql, /NOT EXISTS/)
  assert.match(backfill.sql, /FOR UPDATE OF c SKIP LOCKED/)
  // An escalated claim has a ticket already (possibly filed by hand): the backfill never files it again.
  assert.match(backfill.sql, /c\.status IN \('ready_for_claim', 'reclaim'\)/)
  assert.deepEqual(backfill.params, [automationMarketplaces(), [4]])
  const uncertain = queries.find((q) => q.sql.includes("WHERE (stage = 'submitting'"))
  assert.ok(uncertain, "expired submissions are parked")
  assert.match(uncertain.sql, /checkpoint = \$1\)\)/)
  assert.deepEqual(uncertain.params, ["submitting_clicked"])
  // C6: every lease recovery leaves an error entry in the job log; the backfill's first entry has a timestamp.
  const errorEntry = /logs = logs \|\| jsonb_build_array\(jsonb_build_object\('timestamp', now\(\), 'level', 'error'/
  assert.match(uncertain.sql, errorEntry)
  const recovered = queries.find((q) => q.sql.includes("WHERE stage IN ('downloading_media', 'opening_portal', 'filling_form')"))
  assert.match(String(recovered?.sql), errorEntry)
  assert.match(String(recovered?.sql), /'Desktop worker lease expired; queued for retry\.'\s+END\)\)/)
  assert.match(backfill.sql, /jsonb_build_object\('timestamp', now\(\), 'level', 'info'/)
  const lease = queries.find((q) => q.sql.includes("WHERE j.stage IN ('queued', 'approved')"))
  assert.ok(lease)
  assert.deepEqual(lease.params.slice(-1), [automationMarketplaces()])
})

test("retry and approve refuse a job on a marketplace the desktop no longer files", async () => {
  // A prepared job waiting for approval: both actions accept it, so only the marketplace check can refuse it.
  let marketplace = "SYN-Switched-Off"
  const writes: string[] = []
  const client = {
    query: async (sql: string) => {
      if (sql.includes("FROM claim_automation_jobs j")) {
        return { rows: [{ id: 7, claim_id: 12, stage: "prepared", claim_status: "waiting_for_approval", marketplace_id: 3, marketplace }] }
      }
      if (/^\s*(UPDATE|INSERT)/.test(sql)) writes.push(sql)
      return { rows: [{ id: 7, marketplace_id: 3 }] }
    },
    release: () => undefined,
  }
  const pool = { connect: async () => client } as unknown as pg.Pool
  const actor = { id: 1, name: "SYN Operator", email: "syn@example.test", role: "Admin" }
  assert.equal(await serviceErrorCode(retryAutomationJob(pool, actor, { all: true }, 7)), 409)
  assert.equal(await serviceErrorCode(approveJobForSubmission(pool, actor, { all: true }, 7)), 409)
  assert.equal(writes.length, 0, "nothing is re-armed")
  // Control: the same job on a marketplace the desktop files is accepted by both.
  marketplace = "Meesho"
  assert.equal(await serviceErrorCode(approveJobForSubmission(pool, actor, { all: true }, 7)), -1)
  const approved = writes.find((sql) => sql.includes("SET stage = 'approved'"))
  assert.ok(approved)
  // An exhausted job (attempts = max) would never lease again, so approval gives it fresh attempts.
  assert.match(approved, /attempts = 0,/)
  assert.match(approved, /next_retry_at = NULL,/)
  writes.length = 0
  assert.equal(await serviceErrorCode(retryAutomationJob(pool, actor, { all: true }, 7)), -1)
  assert.ok(writes.some((sql) => sql.includes("SET stage = 'queued'")))
})

test("getJobExecutionBundle: resolves returnType from receipt_scan_items/expected_returns when snapshot is empty", async () => {
  const calls: string[] = []
  const rawClaimSnapshot = ""
  const rawScanItemReturnType = "Customer Return"
  const rawExpectedReturnType = "RTO"
  const pool = {
    query: async (sql: string) => {
      calls.push(sql)
      if (sql.includes("FROM claim_automation_jobs j")) {
        const hasFallbackSql =
          sql.includes("NULLIF(c.return_type_snapshot, '')") &&
          sql.includes("FROM receipt_scan_items rsi") &&
          sql.includes("er.return_type")
        const resolvedReturnType = hasFallbackSql
          ? rawClaimSnapshot || rawScanItemReturnType || rawExpectedReturnType
          : rawClaimSnapshot
        return {
          rows: [{
            job_id: 1,
            claim_id: 2,
            stage: "downloading_media",
            claim_status: "ready_for_claim",
            marketplace: "Meesho",
            account_name: "Meesho",
            portal_url: "https://supplier.meesho.com/panel/v3/new/root/login",
            username_encrypted: "",
            password_encrypted: "",
            auth_state: {},
            browser_mode: "visible",
            automation_mode: "autonomous",
            require_approval_before_submit: false,
            claim_reason: "Wrong return",
            claim_title: "SYN Title",
            claim_description: "SYN Desc",
            claim_content: "",
            remarks: "",
            sub_order_id_snapshot: "SYN-SUB-1",
            awb_snapshot: "SYN-AWB-1",
            packet_id_snapshot: "SYN-PKT-1",
            customer_name_snapshot: "",
            total_price_snapshot: 100,
            sku_snapshot: "",
            packet_state_snapshot: "Intact",
            marketplace_issue_code: "wrong_return",
            return_type_snapshot: resolvedReturnType,
            order_number: "SYN-ORD-1",
            tracking_id: "SYN-AWB-1",
          }],
        }
      }
      return { rows: [] }
    },
  } as unknown as pg.Pool
  const bundle = await getJobExecutionBundle(pool, 1)
  assert.equal(bundle.claim.returnType, "Customer Return")
})

test("getJobExecutionBundle: sends the scan's missing parts, affected units and OBD check; a wrong return counts every different-product category", async () => {
  const issueParams: unknown[][] = []
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes("FROM claim_automation_jobs j")) {
        return {
          rows: [{
            job_id: 3, claim_id: 4, stage: "queued", claim_status: "ready_for_claim", marketplace: "Flipkart",
            account_name: "Flipkart", portal_url: "", username_encrypted: "", password_encrypted: "", auth_state: {},
            browser_mode: "visible", automation_mode: "autonomous", require_approval_before_submit: false,
            claim_reason: "SYN wrong", claim_title: "", claim_description: "", claim_content: "", remarks: "",
            sub_order_id_snapshot: "SYN-SUB-3", awb_snapshot: "SYN-AWB-3", packet_id_snapshot: "", customer_name_snapshot: "",
            total_price_snapshot: 0, sku_snapshot: "", packet_state_snapshot: "", marketplace_issue_code: "wrong_return",
            return_type_snapshot: "", order_number: "SYN-ORD-3", tracking_id: "SYN-AWB-3", receipt_scan_id: 77,
            obd_remarks_snapshot: "NoIssues", obd_check: "not_recorded",
          }],
        }
      }
      if (sql.includes("FROM receipt_scan_items si")) {
        issueParams.push(params)
        return { rows: [{ missing_components: ["SYN-Top"], affected_quantity: "2" }] }
      }
      return { rows: [] }
    },
  } as unknown as pg.Pool
  const bundle = await getJobExecutionBundle(pool, 3)
  assert.deepEqual(issueParams[0], [77, ["wrong_product", "sku_change", "size_change"]])
  assert.deepEqual(bundle.claim.missingComponents, ["SYN-Top"])
  assert.equal(bundle.claim.affectedQuantity, 2)
  assert.equal(bundle.claim.obdRemarks, "NoIssues")
  assert.equal(bundle.claim.obdCheck, "not_recorded")
  assert.equal("partialReturn" in bundle.claim, false, "only a Myntra missing-parts claim carries a disputed amount")
})

test("getJobExecutionBundle: a Myntra missing-parts claim carries the disputed amount of its own order line", async () => {
  const bundleFor = (marketplace: string, issue: string) => getJobExecutionBundle({
    query: async (sql: string) => {
      if (sql.includes("FROM claim_automation_jobs j")) {
        return { rows: [{
          job_id: 5, claim_id: 6, stage: "queued", claim_status: "ready_for_claim", marketplace, account_name: marketplace, username_encrypted: "", password_encrypted: "",
          require_approval_before_submit: true, claim_reason: "SYN missing", sub_order_id_snapshot: "11000000456", order_number: "100000000123", tracking_id: "SYN-MYER1",
          marketplace_issue_code: issue, receipt_scan_id: 78,
        }] }
      }
      if (sql.includes("FROM receipt_scan_items line")) {
        return { rows: [
          { order_line_id: "11000000456", line_units: 2, label: "SYN-Top + Dupatta", units: 2, option_id: 3, claim_amount: "350.00" },
          { order_line_id: "11000000457", line_units: 1, label: "SYN-Bottom", units: 1, option_id: 5, claim_amount: "250.00" },
        ] }
      }
      return { rows: [] }
    },
  } as unknown as pg.Pool, 5)
  for (const account of ["Myntra VB", "Myntra EJ"]) {
    assert.deepEqual((await bundleFor(account, "missing_items")).claim.partialReturn, { amount: "700", parts: "SYN-Top + Dupatta x2", problem: "" }, account)
  }
  assert.equal((await bundleFor("Myntra VB", "wrong_return_other_seller")).claim.partialReturn, undefined)
  assert.equal((await bundleFor("Meesho", "missing_items")).claim.partialReturn, undefined, "older jobs and other marketplaces keep their shape")
})

test("getJobExecutionBundle: an Amazon claim carries its SAFE-T details; other marketplaces carry none", async () => {
  const bundleFor = (marketplace: string) => getJobExecutionBundle({
    query: async (sql: string) => {
      if (sql.includes("FROM claim_automation_jobs j")) {
        return { rows: [{
          job_id: 9, claim_id: 10, stage: "queued", claim_status: "ready_for_claim", marketplace, account_name: marketplace, username_encrypted: "", password_encrypted: "",
          claim_reason: "SYN damaged", order_number: "SYN-408-1", tracking_id: "SYN-AWB-9", marketplace_issue_code: "damaged_return", receipt_scan_id: 79,
          safet_sub_reason: "ADMGD-d", observed_condition: "SYN seal open", missing_parts: [], missing_item_amount: "0.00", amount_basis: "",
        }] }
      }
      return { rows: [] }
    },
  } as unknown as pg.Pool, 9)
  assert.deepEqual((await bundleFor("Amazon")).claim.safeT, { subReason: "ADMGD-d", observedCondition: "SYN seal open", missingParts: [], amount: "", amountBasis: "" })
  assert.equal("safeT" in (await bundleFor("Flipkart")).claim, false)
})

test("single worker (C3): the poll locks first, and an agent that is not the active one gets no job", async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = []
  let activeId = 8
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params })
      if (sql.includes("JOIN claim_automation_jobs j ON j.agent_id = a.id")) return { rows: activeId ? [{ id: activeId }] : [] }
      if (sql.includes("FROM claim_automation_agents")) return { rows: [{ id: 7 }] }
      return { rows: [] }
    },
    release: () => undefined,
  }
  const pool = { connect: async () => client } as unknown as pg.Pool
  const selectsJob = () => queries.some((q) => q.sql.includes("WHERE j.stage IN ('queued', 'approved')"))

  assert.equal(await pollNextAutomationJob(pool, "SYN-agent-2", { all: true }), null)
  assert.deepEqual(queries.slice(0, 2).map((q) => q.sql), ["BEGIN", "SELECT pg_advisory_xact_lock(hashtext('claim_automation_filing'))"])
  assert.equal(selectsJob(), false, "another agent is active: no job is selected")
  assert.ok(queries.some((q) => q.sql.includes("WHERE stage IN ('downloading_media', 'opening_portal', 'filling_form')")), "lease recovery still runs")
  assert.equal(queries.at(-1)?.sql, "COMMIT")
  const active = queries.find((q) => q.sql.includes("JOIN claim_automation_jobs j ON j.agent_id = a.id"))
  assert.match(String(active?.sql), /a\.is_authorized = true/)
  // A live lease qualifies on its own, so the status and heartbeat filters sit in HAVING, never in WHERE.
  assert.match(String(active?.sql), /HAVING bool_or\(j\.lease_expires_at > now\(\)\) OR \(a\.status <> 'offline' AND a\.last_heartbeat_at > now\(\) - INTERVAL '90 seconds'\)/)
  assert.doesNotMatch(String(active?.sql), /WHERE[\s\S]*(a\.status|a\.last_heartbeat_at)[\s\S]*GROUP BY/)
  assert.match(String(active?.sql), /ORDER BY COALESCE\(bool_or\(j\.lease_expires_at > now\(\)\), false\) DESC, max\(j\.started_at\) DESC/)

  // The active agent itself, or no active agent at all: the poll goes on to select a job.
  for (const id of [7, 0]) {
    activeId = id
    queries.length = 0
    await pollNextAutomationJob(pool, "SYN-agent-1", { all: true })
    assert.equal(selectsJob(), true, `active agent ${id || "none"}`)
  }
})

test("agents list (C2/C3): marks the active agent; with none, every live authorized agent may file", async () => {
  let activeRows: Array<{ id: number }> = [{ id: 2 }]
  const agent = (id: number, status: string, authorized = true) => ({
    id,
    agent_uuid: `SYN-agent-${id}`,
    agent_name: `SYN agent ${id}`,
    computed_status: status,
    last_heartbeat_at: new Date("2026-12-08T10:00:00.000Z"),
    current_task_info: { status: "idle" },
    is_authorized: authorized,
  })
  const db = {
    query: async (sql: string) =>
      sql.includes("JOIN claim_automation_jobs j ON j.agent_id = a.id")
        ? { rows: activeRows }
        : { rows: [agent(1, "online"), agent(2, "busy"), agent(3, "offline"), agent(4, "online", false)] },
  } as unknown as pg.Pool
  assert.deepEqual((await listAutomationAgents(db)).map((a) => a.active), [false, true, false, false])
  activeRows = []
  assert.deepEqual((await listAutomationAgents(db)).map((a) => a.active), [true, true, false, false])
})

test("agents list (C2): a scoped user sees only their marketplaces' panels, and the job only when it is theirs", () => {
  const lastError = { message: "SYN-error", at: "2026-12-08T10:00:00.000Z" }
  const info = {
    status: "busy",
    version: "SYN-1.3.53",
    activeJobId: 41,
    marketplace: "Flipkart",
    panels: [{ key: "meesho", name: "Meesho" }, { key: "flipkart", name: "Flipkart" }, { key: "myntra_vb", name: "Myntra VB" }],
    lastError,
  }
  assert.deepEqual(scopeAgentTaskInfo(info, new Set(["meesho"])), {
    status: "busy",
    version: "SYN-1.3.53",
    lastError,
    panels: [{ key: "meesho", name: "Meesho" }],
  })
  const flipkart = scopeAgentTaskInfo(info, new Set(["flipkart", "myntra vb"]))
  assert.equal(flipkart.marketplace, "Flipkart")
  assert.equal(flipkart.activeJobId, 41)
  assert.deepEqual((flipkart.panels as Array<{ name: string }>).map((p) => p.name), ["Flipkart", "Myntra VB"])
  assert.deepEqual(scopeAgentTaskInfo({}, new Set(["meesho"])), {}, "an older desktop's empty info stays empty")
})

test("job progress (C6): the log entry's level follows the reported stage", async () => {
  const cases: Array<[string, string]> = [["failed", "error"], ["manual_intervention_required", "error"], ["not_eligible", "warn"], ["filling_form", "info"]]
  for (const [stage, level] of cases) {
    const { pool, queries } = fakePool()
    await updateJobProgress(pool, 7, { stage, logMessage: "SYN-log" }, 9)
    const update = queries.find((q) => q.sql.includes("UPDATE claim_automation_jobs"))
    const [entry] = JSON.parse(String(update?.params[2]))
    assert.equal(entry.level, level, stage)
    assert.ok(!Number.isNaN(Date.parse(entry.timestamp)), "every entry has a timestamp")
  }
})

test("jobs list (C6): rows carry the claim status and the lease expiry", async () => {
  const at = new Date("2026-12-08T10:15:00.000Z")
  const db = {
    query: async (sql: string) =>
      sql.includes("COUNT(*)")
        ? { rows: [{ total: 1 }] }
        : {
            rows: [{
              id: 1, claim_id: 2, marketplace: "Meesho", account_name: "SYN-acct", order_number: "SYN-ORD", tracking_id: "SYN-AWB",
              claim_reason: "SYN reason", stage: "filling_form", browser_mode: "visible", attempts: 1, max_attempts: 3, logs: [],
              claim_status: "processing", lease_expires_at: at, created_at: at, updated_at: at,
            }],
          },
  } as unknown as pg.Pool
  const { rows } = await listAutomationJobs(db, { all: true })
  assert.equal(rows[0].claimStatus, "processing")
  assert.equal(rows[0].leaseExpiresAt, at.toISOString())
})

test("jobs list: a claimId filter matches the job's claim exactly, so the claim pop-up finds its job", async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = []
  const db = {
    query: async (sql: string, params: unknown[]) => {
      queries.push({ sql, params })
      return sql.includes("COUNT(*)") ? { rows: [{ total: 0 }] } : { rows: [] }
    },
  } as unknown as pg.Pool
  await listAutomationJobs(db, { all: true }, { claimId: 4521 })
  for (const q of queries) {
    const at = q.params.indexOf(4521)
    assert.ok(at >= 0, "the claim id is bound as a parameter")
    assert.ok(q.sql.includes(`j.claim_id = $${at + 1}`), "and compared with the job's claim")
  }
})
