import os from "node:os"
import type { SupplierBrowserApi } from "../browser-adapter.js"
import type { JobExecutionBundle } from "../agent-client.js"
import { logger } from "../logger.js"

export type MarketplaceAutomationResult = {
  success: boolean
  // not_eligible: the marketplace refuses this order for a claim (for example Meesho's packaging policy). The bot does
  // not claim it, keeps it for manual review, and moves on to the next job. With checkpoint "refused_by_policy" the
  // marketplace's own policy is the final answer and the server rejects the claim.
  stage: "prepared" | "completed" | "manual_intervention_required" | "not_eligible" | "failed"
  marketplaceClaimId?: string
  /** Extra facts for the filed ticket's record (sent as the completion notes), e.g. Flipkart's Claim ID next to its Incident ID. */
  notes?: string
  screenshotPath?: string
  errorMessage?: string
  manualActionReason?: string
  loginRequired?: boolean
  checkpoint?: string
  /** The portal page itself would not work (not this claim): the panel waits before its next claim. */
  portalDown?: boolean
}

/**
 * Result of reading a filed ticket's state on a supplier portal.
 *
 * `supported: false` means this marketplace has no status reader yet. The engine
 * reports it back, and the server stops chasing that ticket instead of opening the
 * portal every two days for nothing.
 */
export type ClaimStatusCheckResult =
  | { supported: false; reason: string }
  | {
      supported: true
      /** Exactly what the portal shows for the ticket state. The server normalizes it. */
      statusText: string
      /** Optional normalized state when the portal wording is ambiguous. */
      normalizedStatus?: string
      loginRequired?: boolean
      screenshotPath?: string
      note?: string
      /** The ticket page's own text (capped), kept on the PC for the AI check of an unclear reading; never reported. */
      pageText?: string
      /** Flipkart: the Incident ID read on this claim's own details panel ("IN" + 20 digits), reported so the ticket ID can be corrected. */
      incidentId?: string
      /** Flipkart: this claim's own details panel was read, so a missing incidentId means none was shown (a review flag). */
      incidentChecked?: boolean
    }

/**
 * Lines of the page after Submit that were not on it just before: the portal's toast, dialog or field message, never the
 * header and side menu, which both reads share. Each line at most 200 characters.
 */
export function newPageLines(before: string, after: string): string[] {
  const clean = (line: string) => line.replace(/\s+/g, " ").trim()
  const seen = new Set(String(before || "").split("\n").map(clean))
  return String(after || "").split("\n").map(clean).filter((line) => line && !seen.has(line)).map((line) => line.slice(0, 200))
}

/** What a checkpoint can carry besides its message: Amazon's SAFE-T claim just filed for one item of a return. */
export type ProgressExtra = { safetItem?: { asin: string; claimId: string } }
export type ProgressReporter = (checkpoint: string, message?: string, extra?: ProgressExtra) => Promise<void>

export abstract class BaseMarketplaceAutomation {
  abstract readonly marketplaceName: string
  private progressReporter?: ProgressReporter

  constructor(
    protected browser: SupplierBrowserApi,
    protected job: JobExecutionBundle,
    protected evidenceFilesMap: Map<string, string[]> = new Map(),
    protected workDir: string = os.tmpdir(),
  ) {
    if (!this.workDir) this.workDir = os.tmpdir()
    if (!this.evidenceFilesMap) this.evidenceFilesMap = new Map()
  }

  public setProgressReporter(reporter: ProgressReporter): void {
    this.progressReporter = reporter
  }

  /** Reports a checkpoint to the server. Returns false when the server did not record it. */
  protected async reportCheckpoint(checkpoint: string, message?: string, extra?: ProgressExtra): Promise<boolean> {
    if (!this.progressReporter) return true
    return this.progressReporter(checkpoint, message, extra).then(
      () => true,
      () => false,
    )
  }

  abstract execute(action: "prepare" | "submit"): Promise<MarketplaceAutomationResult>

  /**
   * Read the state of a ticket that was filed on this marketplace earlier.
   *
   * The follow-up worker calls this with the supplier browser already open on the
   * panel's saved profile, so the stored session carries the sign-in. `statusText`
   * is whatever the portal shows; the server normalizes it and decides whether the
   * ticket is finished.
   *
   * The default says "not supported", which stops the follow-up for that
   * marketplace: the engine will not keep opening a portal every two days for a
   * check that does not exist. Implement it in a marketplace class to turn ticket
   * tracking on for that marketplace.
   */
  async checkClaimStatus(_marketplaceClaimId: string): Promise<ClaimStatusCheckResult> {
    return {
      supported: false,
      reason: `Automated ticket status check is not implemented for ${this.marketplaceName} yet.`,
    }
  }

  protected async delay(ms = 1000): Promise<void> {
    await this.browser.delay(ms)
  }

  protected async waitForSelector(selector: string, timeoutMs = 15000): Promise<boolean> {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      // A page still loading (a reload) can make the read time out: that is "not there yet", not a crash of the claim.
      const exists = await this.browser.evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`).catch(() => false)
      if (exists) return true
      await new Promise((r) => setTimeout(r, 500))
    }
    return false
  }

  protected async waitForContent(timeoutMs = 15000): Promise<boolean> {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      // A page still loading (a reload or a redirect) can make the read time out: that is "not ready yet", not a failure.
      const ready = await this.browser.evaluate<boolean>(`
        (() => {
          const text = document.body ? document.body.innerText.trim() : '';
          return text.length > 40;
        })()
      `).catch(() => false)
      if (ready) return true
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    return false
  }

  protected async humanType(selector: string, text: string): Promise<boolean> {
    logger.info(`[Human Type] Typing ${text.length} characters into: ${selector}`)
    return this.browser.humanType(selector, text)
  }

  protected async humanClick(selector: string): Promise<boolean> {
    logger.info(`[Human Click] Clicking element: ${selector}`)
    return this.browser.humanClick(selector)
  }

  protected async uploadFiles(selector: string, filePaths: string[]): Promise<boolean> {
    logger.info(`[File Upload] Attaching ${filePaths.length} files to input: ${selector}`)
    return this.browser.setFileInputFiles(selector, filePaths)
  }

  protected async typeText(selector: string, text: string): Promise<void> {
    await this.humanType(selector, text)
  }

  protected async clickElement(selector: string): Promise<void> {
    await this.humanClick(selector)
  }
}

