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
import { TRACKING_PROFILES, trackingProfileFor } from "./return-tracking-policy.js"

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

const ajio: Entry = {
  matches: (name) => trackingProfileFor(name)?.id === "ajio",
  build: () => ({
    key: "ajio-dropship-spf",
    marketplace: "AJIO",
    title: "AJIO Dropship returns · claims",
    report: {
      what: "DropShip RTV report (.xlsx, sheet DropShipRtvReports) for the V B EXPORT seller. An Admin confirms once which account its POB ID belongs to.",
      format: ".xlsx with RETURN ORDER NUMBER, JioCode, SELLER SKU, Return Created Date, Return Status, Return QTY, Return Delivered Date and POB ID",
      monthRule: "Choose the month of Return Created Date. A line dated in another month is kept in upload history and not imported. A line with quantity 0 is skipped and counted.",
    },
    window: {
      opensDay: TRACKING_PROFILES.ajio.openDay, closesDay: TRACKING_PROFILES.ajio.closeDay, delayedDeliveryDays: TRACKING_PROFILES.ajio.disputeDays!,
      note: "Day 0 is Return Created Date (India time). A return with no delivery can be claimed from day 60 to day 90. A return AJIO says it delivered but the warehouse did not receive is a Delivery Dispute, within 7 days of the delivery date.",
    },
    portal: { name: "AJIO Seller Portal", where: "Manage Orders → Returns (third-party OMS: View Returns PO) → the return → More → Raise Ticket / Claim" },
    filedBy: "A person raises the ticket on AJIO and records its number on this page. The desktop never files or checks these.",
    categories: [
      { label: "Non-delivered return", when: "No delivery signal and no warehouse receipt, days 60 to 90.", evidence: [] },
      { label: "Delivery dispute", when: "AJIO reports it delivered and the warehouse did not receive it, within 7 days of delivery.", evidence: [] },
      {
        label: "Problem with what arrived (short, empty box, partial, damaged, different article or brand)",
        when: "Within 72 hours of the delivery time. These are bench claims: record them from the Scan tab.",
        evidence: ["Reverse unboxing CCTV (forward packing CCTV for an RTO)", "Image of the product that was sent", "Image of what was received, for partial, different or damaged", "Six-sided box images, for different brand, different article or damaged"],
      },
    ],
    identifiers: [
      { label: "Return order number", format: "as AJIO shows it; several lines can share one" },
      { label: "Customer order number", format: "as AJIO shows it" },
      { label: "Ticket number", format: "format not confirmed: copy it exactly and confirm when saving" },
    ],
    steps: [
      "Download the claim file (one line per return order) and open the AJIO Seller Portal.",
      "Find the return by return order, customer order, forward shipment or return AWB, then More → Raise Ticket / Claim.",
      "Check the details, choose the sub-issue, describe the facts, and press Create Ticket.",
      "Copy the ticket number, upload the evidence (at most 10 MB per attachment; larger files as a Google Drive link), and press Record ticket here.",
      "Follow the ticket in the AJIO Help Center.",
    ],
    checks: [
      "Upload a newer report first: a delivery after the last report is not known here.",
      "A virtual return (Virtual_Shipped) has no parcel and is never claimed.",
      "A rejected wrong or fake return is sent to AJIO's WFR mail with forward CCTV within 48 hours.",
      "A tampered parcel needs the POD marked \"tampered\".",
    ],
    coverageRule: "Nothing is claimed until an Admin switches the fulfilment type and DC code to Claim on Claim coverage.",
    unconfirmed: [
      "The format of an AJIO claim ticket number.",
      "Whether one claim covers a whole return order or each line.",
      "Claim coverage for replacement and self-ship returns (they are tracked only).",
    ],
    claimFile: { columns: ["Return Order Number", "Customer Order No", "Forward Shipment", "Return AWB", "Claim Type", "File By", "Units", "Seller SKUs"], policyVersion: TRACKING_PROFILES.ajio.policyVersion },
  }),
}

const flipkart: Entry = {
  matches: (name) => trackingProfileFor(name)?.id === "flipkart",
  build: () => ({
    key: "flipkart-spf",
    marketplace: "Flipkart",
    title: "Flipkart Seller Protection Fund · return not received",
    report: {
      what: "Returns report (.xlsx, sheet Returns; the Help sheet is not read). The file names no seller, so choose the account it came from.",
      format: ".xlsx with return_id, order_item_id, fulfilment_type, return_approval_date, return_status, return_type, reverse_logistics_tracking_id, sku and return_completion_type",
      monthRule: "Choose the month of return_approval_date. A line approved in another month is kept in upload history and not imported.",
    },
    window: {
      opensDay: TRACKING_PROFILES.flipkart.openDay, closesDay: TRACKING_PROFILES.flipkart.closeDay, delayedDeliveryDays: 0,
      note: "Day 0 is the approval date. The return has 60 days to arrive; a claim can be raised until day 120.",
    },
    portal: { name: "Flipkart Seller Hub", where: "Returns → All Returns → the location's Open Returns, or search; SPF claim upload" },
    filedBy: "A person submits the claim or bulk file on Flipkart and records the Incident ID here. Nothing is filed automatically.",
    categories: [{ label: "Return not received", when: "Approved return with no delivery and no warehouse receipt on days 60 to 120.", evidence: [] }],
    identifiers: [
      { label: "Order Item ID", format: "digits, always kept as text" },
      { label: "Incident ID (the ticket)", format: "IN followed by 20 digits; an SPF Claim ID is not accepted" },
    ],
    steps: [
      "On Flipkart, read each return's status; press Verify status here and save what it shows.",
      "Download the claim file: the first sheet lists each Order Item ID once.",
      "Copy column A into Flipkart's official SPF upload format and submit it.",
      "Press Mark submitted here with the batch reference, then record each Incident ID when Flipkart gives it.",
    ],
    checks: [
      "The report's \"completed\" does not say the parcel was delivered: check the status on Flipkart.",
      "A claim needs the status Return Approved or Expect Physical Delivery.",
      "A successful upload is not yet a claim: only an Incident ID is.",
    ],
    coverageRule: "Nothing is claimed until an Admin switches the fulfilment type to Claim. FBF stays track-only until the owner decides how FBF claims work.",
    unconfirmed: [
      "The official SPF upload columns and the result file's layout (the download is an internal list, not an upload-ready file).",
      "Whether day 60 and day 120 themselves count.",
      "Which warehouse receives FBF returns and whether FBF returns are claimed.",
      "The dispute process for a return Flipkart says it delivered but the warehouse did not receive.",
      "How the report's status values map to Return Approved and Expect Physical Delivery.",
    ],
    claimFile: { columns: ["Order Item ID"], policyVersion: TRACKING_PROFILES.flipkart.policyVersion },
  }),
}

const GUIDES: Entry[] = [myntra, ajio, flipkart]

/** The guide for an account, or null when none has been written for its marketplace yet. */
export function claimGuideFor(accountName: string): ClaimGuide | null {
  return GUIDES.find((entry) => entry.matches(accountName))?.build(accountName) ?? null
}
