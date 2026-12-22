// The deploy must never replace a running container with one that cannot read its database CA file
// (the 2026-12-22 outage). The guard in .github/scripts/deploy-remote.sh is run here in a scratch folder with
// SYN- values; it mirrors connectionSettingsFor in server/db.ts: inline CA, then DATABASE_SSL_CA_FILE, then sslrootcert.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const script = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.github/scripts/deploy-remote.sh"), "utf8")
const start = script.indexOf("if ! grep -qE '^DATABASE_SSL_CA(_PEM)?=.' .env; then")
const end = script.indexOf("ln -sf docker-compose.production.yml")
const guard = script.slice(start, end)

function run(env: string, withFile: boolean): number {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-guard-"))
  try {
    fs.mkdirSync(path.join(dir, "certs"))
    if (withFile) fs.writeFileSync(path.join(dir, "certs", "db-ca.pem"), "SYN-CA\n")
    fs.writeFileSync(path.join(dir, ".env"), env)
    return spawnSync("bash", ["-c", guard], { cwd: dir, stdio: "ignore" }).status ?? -1
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test("the guard block is found in the deploy script", () => {
  assert.ok(start > 0 && end > start, "the guard moved: update this test with it")
})

test("a readable CA file passes and a missing one stops the deploy", () => {
  assert.equal(run("DATABASE_SSL_CA_FILE=certs/db-ca.pem\n", true), 0)
  assert.equal(run("DATABASE_SSL_CA_FILE=certs/db-ca.pem\n", false), 1)
})

test("an inline CA needs no file", () => {
  assert.equal(run("DATABASE_SSL_CA=SYN-PEM\nDATABASE_SSL_CA_FILE=certs/db-ca.pem\n", false), 0)
})

test("sslrootcert in DATABASE_URL is checked when no CA file is set", () => {
  assert.equal(run("DATABASE_URL=postgresql://syn:syn@syn-host/syn?sslrootcert=certs/db-ca.pem\n", false), 1)
  assert.equal(run("DATABASE_URL=postgresql://syn:syn@syn-host/syn?sslrootcert=certs/db-ca.pem\n", true), 0)
})

test("a path inside the container (absolute) cannot be checked from the host and is not blocked", () => {
  assert.equal(run("DATABASE_SSL_CA_FILE=/app/certs/db-ca.pem\n", false), 0)
})

test("the script owns certs/ as the container user and rolls back a build that does not start", () => {
  assert.match(script, /chown -R 1000:1000 certs/)
  assert.match(script, /chmod 600 certs\/\*\.json/)
  assert.match(script, /docker tag return-app:previous return-app:latest/)
  // The saved image is the one the healthy container runs, not whatever the "latest" name points to after a build.
  assert.match(script, /docker inspect --format '\{\{\.Image\}\}' Return-App/)
  assert.doesNotMatch(script, /docker tag return-app:latest return-app:previous/)
})
