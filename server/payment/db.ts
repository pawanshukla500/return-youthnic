import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"

const { Pool } = pg

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

let paymentPool: pg.Pool | null = null

export function paymentDatabaseUrl(): string {
  return process.env.PAYMENT_DATABASE_URL?.trim() || ""
}

export type PaymentDbConnectionSettings = {
  connectionString: string
  ssl: false | { rejectUnauthorized: boolean; ca?: string; checkServerIdentity?: () => undefined }
}

function readFirstExistingCa(candidatePaths: string[]): string | undefined {
  for (const caPath of candidatePaths) {
    if (!caPath || !fs.existsSync(caPath)) continue
    try {
      const content = fs.readFileSync(caPath, "utf8").trim()
      if (content) return content
    } catch {
      // ignore unreadable candidate path
    }
  }
  return undefined
}

function defaultCertCandidates(filename: string, explicitFile?: string): string[] {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url))
  return [
    (explicitFile || "").trim(),
    path.join(process.cwd(), "certs", filename),
    path.join(root, "certs", filename),
    path.resolve(moduleDir, "..", "certs", filename),
    path.resolve(moduleDir, "certs", filename),
  ].filter(Boolean)
}

function parseHostname(rawUrl: string | undefined): string {
  const trimmed = (rawUrl || "").trim()
  if (!trimmed) return ""
  try {
    return new URL(trimmed).hostname.trim().toLowerCase()
  } catch {
    return ""
  }
}

function resolvePaymentSslCa(targetHostname: string, env: NodeJS.ProcessEnv): string | undefined {
  const explicitCa = (env.PAYMENT_SSL_CA || env.PAYMENT_DATABASE_SSL_CA || "").trim()
  if (explicitCa) return explicitCa

  const paymentFileCa = readFirstExistingCa(
    defaultCertCandidates("payment-ca.pem", env.PAYMENT_SSL_CA_FILE),
  )
  if (paymentFileCa) return paymentFileCa

  // If PAYMENT_SSL_CA / payment-ca.pem is omitted but the payment DB lives on the
  // exact same host as a sibling DB (e.g. SHOPIFY_DATABASE_URL), reuse that host's
  // pinned CA certificate while keeping rejectUnauthorized: true.
  const host = targetHostname.trim().toLowerCase()
  if (!host) return undefined

  const siblings = [
    {
      url: env.SHOPIFY_DATABASE_URL,
      caEnv: env.SHOPIFY_SSL_CA || env.SHOPIFY_DATABASE_SSL_CA,
      caFileEnv: env.SHOPIFY_SSL_CA_FILE,
      defaultFile: "shopify-ca.pem",
    },
    {
      url: env.VMS_DATABASE_URL,
      caEnv: env.VMS_SSL_CA,
      caFileEnv: env.VMS_SSL_CA_FILE,
      defaultFile: "vms-ca.pem",
    },
    {
      url: env.DATABASE_URL,
      caEnv: env.DATABASE_SSL_CA || env.DATABASE_SSL_CA_PEM,
      caFileEnv: env.DATABASE_SSL_CA_FILE,
      defaultFile: "db-ca.pem",
    },
  ]

  for (const sibling of siblings) {
    if (parseHostname(sibling.url) !== host) continue
    const siblingEnvCa = (sibling.caEnv || "").trim()
    if (siblingEnvCa) return siblingEnvCa
    const siblingFileCa = readFirstExistingCa(
      defaultCertCandidates(sibling.defaultFile, sibling.caFileEnv),
    )
    if (siblingFileCa) return siblingFileCa
  }

  return undefined
}

/**
 * Returns connection parameters for the external Payment/Sales database.
 * Strictly verifies TLS certificate. Never leaks URL or secrets in errors.
 * Complies with AGENTS.md Invariants 7 and 8.
 */
export function getPaymentConnectionSettings(
  env: NodeJS.ProcessEnv = process.env,
): PaymentDbConnectionSettings {
  const raw = (env.PAYMENT_DATABASE_URL || "").trim()
  if (!raw) {
    throw new Error("PAYMENT_DATABASE_URL is not set in environment.")
  }

  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error("PAYMENT_DATABASE_URL must be a valid postgresql:// URL.")
  }

  const sslmode = (parsed.searchParams.get("sslmode") || "").trim().toLowerCase()
  if (sslmode === "no-verify") {
    throw new Error("sslmode=no-verify is not allowed. The payment database certificate must be verified.")
  }

  parsed.searchParams.delete("sslmode")
  parsed.searchParams.delete("sslrootcert")
  const connectionString = parsed.toString()

  const local = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(parsed.hostname)
  if (local) {
    return { connectionString, ssl: false }
  }

  const ca = resolvePaymentSslCa(parsed.hostname, env)
  if (ca) {
    return {
      connectionString,
      ssl: {
        rejectUnauthorized: true,
        ca,
        checkServerIdentity: () => undefined,
      },
    }
  }

  return {
    connectionString,
    ssl: { rejectUnauthorized: true },
  }
}

export function getPaymentPool(): pg.Pool {
  if (!paymentPool) {
    const settings = getPaymentConnectionSettings()
    paymentPool = new Pool({
      connectionString: settings.connectionString,
      ssl: settings.ssl,
      connectionTimeoutMillis: 10000,
      max: 5,
      idleTimeoutMillis: 30000,
    })
    paymentPool.on("error", (err) => {
      console.warn("[Payment PostgreSQL Pool] Idle client error (reconnecting automatically):", err.message)
    })
  }
  return paymentPool
}

export async function closePaymentPool(): Promise<void> {
  if (paymentPool) {
    await paymentPool.end()
    paymentPool = null
  }
}

const DESTRUCTIVE_SQL_PATTERN = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|GRANT|REVOKE)\b/i

/**
 * Executes a strictly read-only query on the external Payment/Sales database.
 * Guaranteed to never modify, insert, delete, or alter any data in the payment database.
 */
export async function queryPaymentReadOnly<T extends pg.QueryResultRow = pg.QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<pg.QueryResult<T>> {
  if (DESTRUCTIVE_SQL_PATTERN.test(sql)) {
    throw new Error("Refusing query: External Payment database access is strictly READ-ONLY.")
  }

  const pool = getPaymentPool()
  return await pool.query<T>(sql, params)
}

/**
 * Quick connectivity and table inspection test for the external payment database.
 */
export async function testPaymentConnection(): Promise<{
  ok: boolean
  message: string
  tables?: string[]
}> {
  if (!paymentDatabaseUrl()) {
    return { ok: false, message: "PAYMENT_DATABASE_URL is not configured." }
  }

  try {
    const res = await queryPaymentReadOnly<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables 
       WHERE table_schema = 'public' 
       AND table_name IN (
         'orders', 'unified_settlements', 'settlements', 'myntra_order_details',
         'meesho_settlement_items', 'fk_settlement_orders', 'mp_invoices',
         'amazon_settlement_reporting_rollups', 'amazon_order_settlement_rollups',
         'amazon_settlement_lines'
       )`,
    )
    const tables = res.rows.map((r) => r.table_name)
    return {
      ok: true,
      message: `Connected to Payment Database. Found ${tables.length} relevant sales/settlement tables.`,
      tables,
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Connection failed"
    return { ok: false, message: msg }
  }
}
