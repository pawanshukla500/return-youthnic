import type { AgentTask } from "./models.js"

/**
 * Pure decision rules for the claim agent, which runs in the desktop engine on the warehouse PC. The agent never
 * acts on a marketplace: filing and ticket reading do every portal action. Here it only chooses the next step for a
 * ticket and, when a model is needed, builds the prompt and checks the answer. Rules run first and cost nothing; a model is asked only to draft a reply or an
 * appeal, or to read wording no rule recognises.
 */

export type AgentAction = "wait" | "reply" | "appeal" | "operator" | "close"
export const AGENT_ACTIONS: readonly AgentAction[] = ["wait", "reply", "appeal", "operator", "close"]

export type HistoryEntry = { at?: string; outcome?: string; statusText?: string; normalizedStatus?: string }

export type ClaimContext = {
  claimId: number
  followUpId: number
  checkCount: number
  marketplace: string
  ticketId: string
  claimStatus: string
  claimReason: string
  issueLabel: string
  title: string
  description: string
  claimAmount: number
  sku: string
  dueDate: string
  evidence: string
  statusText: string
  normalizedStatus: string
  history: HistoryEntry[]
  priorAppeals: number
  /** The newest reply or appeal drafted for an earlier reading of this ticket (servers before 1.3.92 omit it). */
  lastDraft?: { statusText: string; action: string; draftText: string; at: string } | null
}

export type Procedure = { id: number; title: string; steps: string[] }
export type PastCase = { claimId: number; outcome: string; issue: string; reason: string; lastTicketText: string; draft: string }

export type RuleDecision = { action: AgentAction; task: AgentTask | null; rationale: string }

export const MAX_APPEAL_DRAFTS = 2

// "Awaiting Seller Response" is Amazon SAFE-T asking the seller for something (it closes the claim if nobody answers).
const ASKS_FOR_SOMETHING =
  /awaiting\s+(?:seller|your)\s+response|action\s+required|proof\s+required|please\s+(provide|share|upload|send|attach)|(upload|share|provide|send|attach)\s+(the\s+|a\s+|an\s+)?(unboxing\s+)?(video|image|photo|picture|invoice|proof|evidence|details)|additional\s+(information|details|evidence)/i

/** True when the ticket text asks the seller for something (a reply, evidence, details). */
export function asksForSomething(text: string): boolean {
  return ASKS_FOR_SOMETHING.test(text)
}

export function decideByRules(ctx: Pick<ClaimContext, "normalizedStatus" | "statusText" | "priorAppeals">): RuleDecision {
  const status = ctx.normalizedStatus
  if (status === "approved" || status === "paid" || status === "reconciled") {
    return { action: "close", task: null, rationale: `The ticket reads ${status}. Nothing left to chase.` }
  }
  if (status === "rejected") {
    if (ctx.priorAppeals >= MAX_APPEAL_DRAFTS) {
      return { action: "operator", task: null, rationale: `Rejected again after ${ctx.priorAppeals} appeal drafts. A person should decide whether to push further.` }
    }
    return { action: "appeal", task: "rejection", rationale: "The ticket was rejected. Drafting an appeal from the claim record." }
  }
  if (ASKS_FOR_SOMETHING.test(ctx.statusText)) {
    return { action: "reply", task: "reply", rationale: "The marketplace is asking for something. Drafting a reply." }
  }
  if (status === "under_review" || status === "submitted" || status === "escalated" || status === "reclaim") {
    return { action: "wait", task: null, rationale: `The ticket is ${status.replace("_", " ")}. Waiting for the next check.` }
  }
  return { action: "operator", task: "classify", rationale: "The ticket wording matches no known state." }
}

/**
 * The marketplace repeats the same request on every check until someone answers it. A reply or appeal already drafted
 * for the same wording is reused, so a request gets one draft and one model call, not one per nightly check.
 */
export function draftAlreadyWritten(ctx: Pick<ClaimContext, "statusText" | "lastDraft">, action: AgentAction): { action: AgentAction; draftText: string; at: string } | null {
  const same = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase()
  const last = ctx.lastDraft
  if (!last || last.action !== action || !last.draftText.trim() || !ctx.statusText.trim()) return null
  return same(last.statusText) === same(ctx.statusText) ? { action, draftText: last.draftText, at: last.at } : null
}

/** Which actions a model may choose for each task. Closing and appealing a non-rejected ticket stay with rules. */
export const ALLOWED_ACTIONS: Record<AgentTask, AgentAction[]> = {
  classify: ["wait", "reply", "operator"],
  reply: ["reply", "operator"],
  rejection: ["appeal", "operator"],
}

const day = (iso?: string) => (iso ? iso.slice(0, 10) : "?")

/** The ticket's history, with repeated readings collapsed, so long-running tickets keep a short prompt. */
export function summarizeHistory(history: HistoryEntry[], keep = 8): string[] {
  const groups: Array<{ text: string; from?: string; to?: string; n: number }> = []
  for (const entry of history) {
    if (entry.outcome !== "status_read" || !entry.statusText) continue
    const last = groups[groups.length - 1]
    if (last && last.text === entry.statusText) {
      last.to = entry.at
      last.n += 1
    } else {
      groups.push({ text: entry.statusText, from: entry.at, to: entry.at, n: 1 })
    }
  }
  const lines = groups.slice(-keep).map((g) => `${day(g.from)}${g.n > 1 ? ` to ${day(g.to)} (${g.n} checks)` : ""}: ${g.text.slice(0, 300)}`)
  if (groups.length > keep) lines.unshift(`(${groups.length - keep} earlier states left out)`)
  return lines
}

const SYSTEM_PROMPT = `You are the claim recovery assistant for an Indian e-commerce seller. You help recover legitimate compensation for returned parcels that arrived damaged, wrong or incomplete. You read a marketplace support ticket and the seller's stored claim record and choose the next step.
Rules:
1. Use only facts in the claim record, ticket history, procedures and past cases. Never invent order numbers, amounts, dates, evidence or policy clauses.
2. If the marketplace asks for something the record does not show the seller has, choose "operator" and list what is missing.
3. A reply or appeal is under 120 words, polite, factual, in English, written as the seller, and quotes the ticket number.
4. Never threaten, never mention legal action, never promise anything the record does not support.
5. A person reviews every draft before anything is sent.
Answer with one JSON object only, in this shape:
{"action": "<one of the allowed actions>", "draft": "<text, empty unless the action is reply or appeal>", "rationale": "<one sentence>", "missing": ["<evidence or fact a person must add>"]}`

const TASK_TEXT: Record<AgentTask, string> = {
  classify: "Work out what the latest ticket text means and the next step.",
  reply: "The marketplace asked the seller for something. Draft the seller's reply, or hand it to a person if the record lacks what was asked for.",
  rejection: "The claim was rejected. Draft an appeal that answers the rejection reason with facts from the record, or hand it to a person if the record cannot answer it.",
}

export function buildPrompt(ctx: ClaimContext, task: AgentTask, procedures: Procedure[], cases: PastCase[]): { system: string; user: string } {
  const record = [
    `Marketplace: ${ctx.marketplace || "unknown"}`,
    `Ticket number: ${ctx.ticketId || "unknown"}`,
    `Claim reason: ${ctx.claimReason}`,
    ctx.issueLabel && `Issue: ${ctx.issueLabel}`,
    ctx.title && `Title: ${ctx.title}`,
    ctx.description && `Description: ${ctx.description.slice(0, 800)}`,
    ctx.claimAmount > 0 && `Claim amount: Rs ${ctx.claimAmount}`,
    ctx.sku && `SKU: ${ctx.sku}`,
    ctx.dueDate && `Claim due date: ${ctx.dueDate}`,
    `Evidence on file: ${ctx.evidence || "none recorded"}`,
  ].filter(Boolean)
  const history = summarizeHistory(ctx.history)
  const user = [
    `Task: ${TASK_TEXT[task]}`,
    `Allowed actions: ${ALLOWED_ACTIONS[task].join(", ")}`,
    "",
    "Claim record:",
    ...record.map((line) => `- ${line}`),
    "",
    "Ticket history (oldest first):",
    ...(history.length ? history.map((line) => `- ${line}`) : ["- none"]),
    "",
    "Approved procedures for this marketplace:",
    ...(procedures.length ? procedures.map((p) => `- ${p.title}: ${p.steps.join(" / ").slice(0, 400)}`) : ["- none"]),
    "",
    "Similar past cases (drafts were reviewed by a person; whether each was sent is not recorded):",
    ...(cases.length
      ? cases.map((c) => `- Claim ${c.claimId}, outcome ${c.outcome}, issue ${c.issue || c.reason}. Last ticket text: ${c.lastTicketText.slice(0, 200)}${c.draft ? `. Draft written: ${c.draft.slice(0, 300)}` : ""}`)
      : ["- none"]),
  ].join("\n")
  return { system: SYSTEM_PROMPT, user }
}

export type ModelAnswer = { action: AgentAction; draft: string; rationale: string; missing: string[] }

/**
 * Checks a model's answer before it is stored. Refused: anything that is not the JSON shape, an action outside
 * the task's list, a reply or appeal with no real text, and drafts that would put facts in the seller's mouth:
 * a link, an email address, or any number of 4+ digits (ticket, order, amount, phone) not found in the prompt.
 */
export function validateModelAnswer(raw: string, task: AgentTask, promptText: string): { ok: true; answer: ModelAnswer } | { ok: false; reason: string } {
  let parsed: any
  try {
    parsed = JSON.parse(raw.replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/, ""))
  } catch {
    return { ok: false, reason: "not JSON" }
  }
  const action = String(parsed?.action || "") as AgentAction
  if (!ALLOWED_ACTIONS[task].includes(action)) return { ok: false, reason: `action "${action}" not allowed for ${task}` }
  const draft = typeof parsed.draft === "string" ? parsed.draft.trim() : ""
  const rationale = typeof parsed.rationale === "string" ? parsed.rationale.trim().slice(0, 400) : ""
  const missing = Array.isArray(parsed.missing) ? parsed.missing.filter((m: unknown) => typeof m === "string" && m.trim()).slice(0, 10).map((m: string) => m.slice(0, 200)) : []
  if (action === "reply" || action === "appeal") {
    if (draft.length < 20 || draft.length > 1500) return { ok: false, reason: "draft missing or too long" }
    if (/https?:\/\/|www\./i.test(draft)) return { ok: false, reason: "draft contains a link" }
    if (/[\w.+-]+@[\w-]+\.[\w.]+/.test(draft)) return { ok: false, reason: "draft contains an email address" }
    const invented = (draft.match(/\d{4,}/g) || []).find((n: string) => !promptText.includes(n))
    if (invented) return { ok: false, reason: `draft contains a number not in the record (${invented})` }
  }
  return { ok: true, answer: { action, draft: action === "reply" || action === "appeal" ? draft : "", rationale, missing } }
}
