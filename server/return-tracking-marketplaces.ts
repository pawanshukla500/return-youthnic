// What a person needs to file a return-tracking claim on each marketplace, in one place.
//
// The Tracking page shows these guides and nothing else decides them. To add a marketplace (Ajio, Flipkart, ...), add one
// entry to GUIDES with the `matches` test for its account names; the route (GET /api/returns/tracking/marketplace-guides)
// and the page pick it up. Write only what has been read from the marketplace's own portal or given by the owner, and put
// the rest under `unconfirmed` so the page says so instead of guessing.
//
// Live coverage (which warehouses are claimed) is not here: an Admin decides it on the page and the route reads it from
// return_tracking_policy_scopes.

import { SPF_CSV_EXTRA_HEADERS, SPF_POLICY_VERSION, TRACKING_CSV_HEADERS, sellerAccounts } from "./return-tracking.js"

export type ClaimGuide = {
  key: string
  marketplace: string
  title: string
  report: { what: string; format: string; monthRule: string }
  window: { opensDay: number; closesDay: number; delayedDeliveryDays: number; note: string }
  portal: { name: string; where: string }
  filedBy: string
  categories: { label: string; when: string; evidence: string[] }[]
  identifiers: { label: string; format: string }[]
  steps: string[]
  checks: string[]
  coverageRule: string
  /** What the page cannot say yet: it is shown as a question for the owner, never filled in with a guess. */
  unconfirmed: string[]
  claimFile: { columns: string[]; policyVersion: string }
}

type Entry = { matches: (accountName: string) => boolean; build: (accountName: string) => ClaimGuide }

const myntra: Entry = {
  matches: (name) => /myntra/i.test(name),
  build: (name) => {
    const sellerId = Object.entries(sellerAccounts()).find(([, account]) => account === name)?.[0]
    return {
      key: "myntra-spf",
      marketplace: "Myntra",
      title: "Myntra Seller Protection Fund (SPF)",
      report: {
        what: `Seller Returns report from the Myntra Partner Portal, CSV, one seller account per file${sellerId ? ` (seller ${sellerId} is ${name})` : ""}. The account is read from the seller ID in the file, never from its name.`,
        format: ".csv with Order ID, Order Line ID, Return ID, return created date or RTO date, AWBs, model, warehouse and the LMDO column",
        monthRule: "Choose the month the returns were created in. A line dated in another month is kept in upload history and not imported, and a file with no line in that month is refused.",
      },
      window: {
        opensDay: 60, closesDay: 120, delayedDeliveryDays: 7,
        note: "Days count from the return creation date (an RTO's own RTO date), as India calendar days. A return delivered after day 120 can still be claimed as a delayed RTS/RTO for 7 days after its delivery.",
      },
      portal: { name: "Myntra Partner Portal", where: "Support → Seller Protection Fund (partners.myntrainfo.com/SPF), relationship type FBM/PPMP/MDirect, PPMP tab" },
      filedBy: "A person files the claim on Myntra and records its 7–8 digit ticket on this page. The desktop never files these claims.",
      categories: [
        {
          label: "Undelivered shipments (RTS / RTO / lost / cancelled)",
          when: "No delivery or warehouse receipt on days 60 to 120.",
          evidence: ["Forward QC video on Myntra VMS (mandatory for NPR)", "Order ID and Return ID"],
        },
        {
          label: "Delayed RTS / RTO deliveries (after 120 days)",
          when: "Delivered after day 120, claimed within 7 days of the delivery.",
          evidence: ["Proof of the delivery date", "Order ID and Return ID"],
        },
      ],
      identifiers: [
        { label: "Order ID", format: "12 digits" },
        { label: "Order Line ID", format: "11 digits" },
        { label: "Return ID", format: "12 digits (an RTO has none)" },
        { label: "SPF ticket number", format: "7–8 digits" },
      ],
      steps: [
        "Download the SPF claim file (one row per Order ID) and open the Partner Portal.",
        "Support → Seller Protection Fund → Create New Claim; search the Order ID, Return ID or tracking ID.",
        "Press Apply Claim on the matching return (a return already claimed shows its ticket and View Claim instead).",
        "Fill the form from the claim file's description and upload the evidence.",
        "Copy the new 7–8 digit ticket number and press Record SPF ticket on the return here.",
      ],
      checks: [
        "Upload a newer report first: a delivery after the last report is not known here.",
        "One compensation claim per Order ID: verify there is no earlier ticket.",
        "A handover validated by OTC or Swipe cannot be disputed.",
        "A delayed claim is invalid after the seller refused the delivery.",
        "Myntra takes the money back if the parcel is delivered after it paid.",
      ],
      coverageRule: "Only warehouses an Admin switched to Claim are offered. Owner decision 2026-12-11: Myntra VB, PPMP, warehouse 14417 is claimed; the FBM warehouses are tracked only.",
      unconfirmed: [
        "The exact Issue Category and evidence boxes Myntra shows for an undelivered (RNR) claim. The form read so far (docs/notes/myntra-spf-claim-flow.md) is the bench-claim form.",
      ],
      claimFile: { columns: [...TRACKING_CSV_HEADERS, ...SPF_CSV_EXTRA_HEADERS], policyVersion: SPF_POLICY_VERSION },
    }
  },
}

const GUIDES: Entry[] = [myntra]

/** The guide for an account, or null when none has been written for its marketplace yet. */
export function claimGuideFor(accountName: string): ClaimGuide | null {
  return GUIDES.find((entry) => entry.matches(accountName))?.build(accountName) ?? null
}
