export type Page = "dashboard" | "scan" | "recall" | "reports" | "tracking" | "iron" | "claims" | "uploads" | "admin"

export type IconName =
  | "grid"
  | "scan"
  | "report"
  | "claim"
  | "upload"
  | "users"
  | "chevron"
  | "search"
  | "bell"
  | "calendar"
  | "arrow"
  | "box"
  | "alert"
  | "check"
  | "close"
  | "file"
  | "settings"
  | "logout"
  | "video"
  | "iron"
  | "wifi"

export type SessionUser = {
  id: number
  initials: string
  name: string
  email: string
  role: string
  sidebarLabel: string
  assignedMarketplaces: string
  scansToday: string
  status: string
  lastActive: string
}

// A marketplace account the signed-in user may use. Lists of accounts come from /api/accounts, never from a fixed list.
export type AccountOption = { id: number; name: string }

// Dashboard "recent scans" row.
export type ReturnRow = {
  id: string
  order: string
  sku: string
  market: string
  courier: string
  type: string
  issue: string
  ticket: string
  status: string
  time: string
}

export type Stat = {
  label: string
  value: string
  delta: string
  icon: IconName
  tone: string
}

export type OperatorPerf = {
  operator_id: number
  operator_name: string
  shipments_count: number
  items_qty: number
  clear_count: number
  issue_count: number
  clear_rate: string
}

export type MarketplaceProcessing = {
  marketplace_id: number
  marketplace_name: string
  shipments_count: number
  items_qty: number
  clear_count: number
  issue_count: number
}

export type HourlyThroughput = {
  hour: number
  label: string
  shipments: number
  items_qty: number
}

export type WarehouseOperations = {
  scanned_qty_today: number
  scanned_shipments_today: number
  clear_today: number
  issues_today: number
  clear_total: number
  issues_total: number
  duplicate_attempts_today: number
  unmatched_awbs_today: number
  pending_validation_rows: number
  operators: OperatorPerf[]
  marketplaces: MarketplaceProcessing[]
  hourlyThroughput: HourlyThroughput[]
}

export type ShiftCard = {
  scanned: string
  correct: string
  issues: string
  // Units sent for ironing today. Iron Send is operational, so these returns are counted as correct.
  ironSend?: string
  accuracy: string
  progress: number
  targetLabel: string
}

export type IssueCategory = {
  code: string
  label: string
  isClear: boolean
  isMissing: boolean
  requiresTicket: boolean
  allowsSubIssue: boolean
  requiresSubIssue: boolean
  // Iron Send: recorded, but not a return issue (not in the issue figures, the claims or OMSGuru).
  isOperational?: boolean
}

export type SubIssue = { id: number; label: string; categoryCode: string }

// One line of a return, as the scan screen verifies it.
export type LookupItem = {
  itemId: number
  // The display identifier when there is one (Ajio return order number, Amazon shipment id), otherwise the order line.
  orderItemId: string
  displayIdentifierKind: string
  marketplaceSku: string
  productSku: string
  productSkuSource: string
  marketplaceSkuIdentifier: string
  marketplaceSkuIdentifierKind: string
  productName: string
  expectedQty: number
  imageUrl: string
  colorName: string
  keyDetail: string
  brandLabel: string
  setContents: string
  shipmentId?: string
}

// The return the scanned AWB matched. The scanned AWB and the leg it matched are shown to the scanner and saved with
// the scan.
export type LookupShipment = {
  shipmentId: number
  trackingId: string
  csvTrackingId: string
  urlTrackingId: string
  altTrackingId: string
  forwardTrackingId: string
  returnEventId: string
  trackingSource: string
  trackingValidation: string
  scannedTracking: string
  matchedTrackingField: string
  matchedLeg: string
  marketplace: string
  marketplaceId: number
  orderId: string
  courier: string
  logisticPartner: string
  partnerMethod: string
  returnType: string
  returnTypeRaw: string
  returnReason: string
  matchedFrom: string
  sourceFile: string
  sourceBatchId: number | null
  productTitle: string
  itemSummary: string
  isMulti: boolean
  items: LookupItem[]
  // Flipkart Open Box Delivery remarks for this tracking ID (server/register-rules.ts obdInfoFor). Optional: older
  // servers do not send it.
  obd?: ObdInfo
}

// The uploaded Flipkart "OBD Remarks" text, exactly as in the file, and which issue categories it covers.
export type ObdInfo = {
  applicable: boolean
  remarks: string
  state: "not_applicable" | "blank" | "no_issue" | "recorded" | "unrecognized"
  covers: Record<string, boolean>
}

// The server's OBD result for a saved scan. Advisory: a return is always saved; only "verified" counts as OBD-verified.
export type ObdCheck = "not_applicable" | "verified" | "not_recorded" | "unrecognized" | "mismatch"

export type LookupCandidate = {
  shipmentId: number | null
  accountId: number
  accountName: string
  alreadyReceived: boolean
  orderId: string
  itemCount: number
  receivedAt: string
  scannedBy: string
}

export type LookupResponse =
  | { status: "found"; trackingId: string; shipment: LookupShipment }
  | { status: "duplicate"; trackingId: string; marketplace: string; time: string; scannedBy: string }
  | { status: "choose"; trackingId: string; candidates: LookupCandidate[] }
  | { status: "not_found"; trackingId: string }

export type ScanReceipt = {
  replayed: boolean
  scan: {
    id: number
    marketplaceId?: number
    shipmentId?: number
    outcome?: string
    scannedAt: string
    timeLabel: string
    status: string
    marketplace: string
    trackingId: string
    originalTrackingId: string
    urlTrackingId: string
    orderId: string
    scannedTracking: string
    matchedTrackingField: string
    matchedLeg: string
    logisticPartner: string
    sourceFile: string
    sourceBatchId: number | null
  }
  itemCount: number
  issueCount: number
  ironSendQty?: number
  flyerId?: string
  flyerState?: string
  obd?: { check: ObdCheck; remarks: string }
  shift: ShiftCard
  claimsBadge: string
}

// ---- Iron Send tracking (server/iron.ts) ----

export type IronState = "pending" | "partial" | "overdue" | "received" | "cancelled" | "cleared"

export type IronHandoverStatus = "batch_created" | "ready_for_handover" | "handed_over"

export type IronReturnTeamStatus = "pending" | "completed"

export type IronRecord = {
  id: number
  scanId: number
  state: IronState
  marketplace: string
  marketplaceId: number | null
  trackingId: string
  orderId: string
  marketplaceSku: string
  productSku: string
  productName: string
  size: string
  imageUrl: string
  qtySent: number
  qtyReceived: number
  qtyPending: number
  sentAt: string
  sentBy: string
  ageDays: number
  lastReceivedAt: string | null
  notes: string
  batchId: number | null
  batchNo: string | null
  // When the line is due back: its batch's expected return date. Null until it is in a batch.
  dueAt: string | null
  receipts: { id: number; qty: number; receivedAt: string; receivedBy: string; notes: string }[]
}

export type IronBatchState = "open" | "partial" | "overdue" | "received"

export type IronBatch = {
  id: number
  batchNo: string
  batchDate: string
  // khaata: sent out on a challan. in_house: high-running pieces ironed at the return desk.
  location: "khaata" | "in_house"
  khaataName: string
  challanNo: string
  expectedDays: number
  expectedReturnAt: string
  notes: string
  createdBy: string
  createdAt: string
  state: IronBatchState
  returnTeamStatus: IronReturnTeamStatus
  handoverStatus: IronHandoverStatus
  readyForHandoverAt: string | null
  readyForHandoverBy: string
  handedOverAt: string | null
  handedOverBy: string
  handoverTo: string
  handoverNotes: string
  trackingIds: string[]
  lines: number
  qtySent: number
  qtyReceived: number
  qtyPending: number
  lastReceivedAt: string | null
}

export type IronSummary = {
  overdueAfterDays: number
  records: { open: number; pending: number; partial: number; overdue: number; received: number; cleared?: number }
  units: { sent: number; received: number; pending: number; overdue: number }
  receivedToday: number
  unbatched?: { lines: number; units: number; todayLines?: number; todayUnits?: number }
  batches?: {
    total: number
    batchCreated: number
    readyForHandover: number
    handedOver: number
    totalUnits: number
    todayBatches: number
  }
  cleared?: { lines: number; units: number }
}

// ---- Return analytics (server/analytics.ts) ----

export type AnalyticsCounts = {
  scans: number
  issueScans: number
  units: number
  issueUnits: number
  ironUnits: number
  rtoScans?: number
  customerScans?: number
  rtoUnits?: number
  customerUnits?: number
}

export type StructuredInsight = {
  id: string
  category: "alert" | "trend" | "catalog" | "channel" | "ops"
  severity: "critical" | "warning" | "info" | "positive"
  badge: string
  title: string
  detail: string
  metric?: string
  action?: string
}

export type AnalyticsReport = {
  filters: { dateFrom: string; dateTo: string; marketplaceId: number | null; categoryCode: string }
  totals: AnalyticsCounts & {
    clearScans: number
    expectedUnits: number
    missingUnits: number
    issueRatePct: number
    rtoRatioPct?: number
    customerRatioPct?: number
    skus: number
  }
  previous: AnalyticsCounts & {
    dateFrom: string
    dateTo: string
    rtoRatioPct?: number
    customerRatioPct?: number
  }
  byDay: (AnalyticsCounts & { day: string; rtoRatioPct?: number; customerRatioPct?: number })[]
  byWeek: (AnalyticsCounts & { weekStart: string; rtoRatioPct?: number; customerRatioPct?: number })[]
  byMarketplace: (AnalyticsCounts & {
    marketplaceId: number
    marketplace: string
    issueRatePct: number
    rtoRatioPct?: number
    customerRatioPct?: number
  })[]
  bySku: (AnalyticsCounts & { sku: string; marketplaceSku: string; productName: string; size: string; topReason: string })[]
  bySize: (AnalyticsCounts & { size: string; sharePct: number })[]
  byIssueCategory: { code: string; label: string; units: number; lines: number; operational: boolean }[]
  byReason: { reason: string; canonical: string; units: number; scans: number; issueUnits: number }[]
  insights: string[]
  detailedInsights?: StructuredInsight[]
  iron: IronSummary
}

export type RegisterTicket = {
  id: number
  code: string
  status: string
  rejectionReason: string
}

export type RegisterIssue = {
  categoryCode: string
  categoryLabel: string
  subIssueLabel: string
  qty: number
  notes: string
  ticket: RegisterTicket | null
}

// One row of the register: one verified item of a scan (or one legacy line). The first fields are the 19 approved columns;
// the rest are the service and traceability columns shown in the record view and the operational export.
export type RegisterRow = {
  key: string
  source: "item" | "legacy"
  scanId: number
  scannedAt: string
  scanDay: string
  scanTime: string
  scanStatus: string
  scannedBy: string
  marketplaceId: number
  marketplace: string
  trackingId: string
  originalTrackingId: string
  urlTrackingId: string
  trackingSource: string
  forwardTrackingId: string
  returnEventId: string
  scannedTracking: string
  orderId: string
  orderItemId: string
  displayIdentifierKind: string
  marketplaceSku: string
  productSku: string
  productSkuSource: string
  marketplaceSkuIdentifier: string
  productName: string
  logisticPartner: string
  partnerMethod: string
  trackingValidation: string
  matchedTrackingField: string
  matchedLeg: string
  returnType: string
  returnTypeRaw: string
  returnReason: string
  expectedQty: number
  receivedQty: number | null
  sourceFile: string
  sourceBatchId: number | null
  amount: number | null
  claimAmount: number | null
  issues: RegisterIssue[]
  // Units sent for ironing on this line. Iron Send is operational and never listed in issues.
  ironSendQty?: number
  // Meesho flyer ID captured at the bench for an issue return (permanent claim evidence).
  flyerId?: string
  flyerState?: string
}

export type RegisterPage = {
  rows: RegisterRow[]
  total: number
  page: number
  pageSize: number
  sort: string
  direction: string
}

export type RegisterOptions = {
  marketplaces: AccountOption[]
  scanners: { id: number; name: string }[]
  partners: string[]
  issueCategories: { code: string; label: string }[]
  ticketStatuses: string[]
  today: string
  todayLabel: string
}

export type TicketHistoryEntry = {
  fromStatus: string
  toStatus: string
  reason: string
  changedBy: string
  changedAt: string
}

export type AdminIssueCategory = {
  code: string
  label: string
  isClear: boolean
  isMissing: boolean
  requiresTicket: boolean
  allowsSubIssue: boolean
  requiresSubIssue: boolean
  active: boolean
}

// Upload history row (GET /api/uploads). Only the accounts the user can see are listed.
export type UploadHistoryRow = {
  id: number
  filename: string
  marketplace: string
  rowCount: string
  scannableRows: number
  pendingRows: number
  rejectedRows: number
  uploadedAt: string
  status: string
  format: string
}

export type UploadCounts = {
  rows: number
  validRows: number
  scannableRows: number
  pendingRows: number
  duplicateRows: number
  unverifiedTrackingRows: number
  blankTrackingRows: number
  zeroQuantityRows: number
  errorRows: number
  cancelledRows: number
  exactDuplicateRows: number
  repeatedRows: number
  untrustedIdentifierRows: number
  trackingCorrectedRows: number
  trackingKeptRows: number
  trackingUncheckedRows: number
  warningRows: number
}

// The result of POST /api/uploads/preview. uploadId is null when the file is fatal, so there is nothing to activate.
export type UploadPreview = {
  uploadId: string | null
  filename: string
  marketplace: string
  profile: string
  profileVersion?: string
  headerRow?: number
  currentActiveRows?: number
  fatal: string
  headers: { found: string[]; missing: string[] }
  counts: UploadCounts
  blockers: string[]
  confirmations: string[]
  canActivate: boolean
  exceptions: UploadException[]
  errors: { line: number | null; message: string }[]
  trackingCorrections: {
    line: number | null
    trackingId: string
    csvTrackingId: string
    urlTrackingId: string
    validation: string
  }[]
  partners: { name: string; rows: number }[]
  productMapping: {
    checked: number
    mappedRows: number
    titledRows: number
    unmappedCount: number
    unmappedSample: string[]
    unmappedSkus?: string[]
  } | null
  warnings: string[]
  message: string
}

export type UploadException = {
  line: number | null
  status: "pending" | "rejected" | "duplicate" | "cancelled"
  reasons: string[]
  trackingId: string
  sourceTrackingId: string
  orderId: string
  shipmentId: string
  quantity: number
  returnType: string
  carrier: string
  listingSku: string
}

export type ScannerListCandidate = {
  expectedReturnId: number
  accountId: number
  accountName: string
  matchedTrackingField: string
  matchedLeg: string
  alreadyScanned: boolean
}

export type ScannerListEntry = {
  sheet: string
  sourceRow: number
  sourceColumn: number
  sourceValue: string
  normalizedValue: string
  status: string
  duplicate: boolean
  matchStatus: string
  candidates: ScannerListCandidate[]
  mappedAccount: string
}

export type ScannerListPreview = {
  kind: "scanner_list"
  filename: string
  sheets: {
    name: string
    sourceRows: number
    nonEmptyCells: number
    columns: number[]
    mappedAccount: string
  }[]
  accounts: AccountOption[]
  counts: {
    sheets: number
    entries: number
    matched: number
    unmatched: number
    ambiguous: number
    previouslyScanned: number
    unassigned: number
    malformed: number
    duplicateEntries: number
  }
  entries: ScannerListEntry[]
  message: string
}

// The result of POST /api/uploads/import.
export type UploadImportResult = {
  row: UploadHistoryRow
  activatedRows: number
  scannableRows: number
  pendingRows: number
  rejectedRows: number
  supersededRows: number
  cancelledRows: number
  confirmed: string[]
}

// The VB EXPORT product master (Admin "Product SKU master" tab). state is GET /api/admin/product-master.
export type ProductMasterRow = {
  marketplace: string
  listingSku: string
  masterSku: string
  category: string
  imageUrl: string
}

export type ProductMasterState = {
  rows: number
  listings: number
  masters: number
  withImage: number
  lastLoadedAt: string
  marketplaces: { marketplace: string; rows: number }[]
  sample: ProductMasterRow[]
}

// The result of POST /api/admin/product-master/preview. A fatal error means the file cannot be read.
export type ProductMasterPreview = {
  fatal: string
  rows: number
  listings: number
  masters: number
  withImage: number
  withoutImage: number
  invalidImages: number
  categories: number
  skipped: number
  // Listing SKUs the file gives more than one product SKU for. The last row wins; these are reported, never guessed.
  conflictCount: number
  conflictSample: { listingSku: string; marketplace: string; masterSkus: string[] }[]
  // The marketplace scope the rows will be stored under, with the row count for each.
  scopes: { marketplace: string; rows: number }[]
  sample: { listingSku: string; masterSku: string; category: string; imageUrl: string }[]
}

// The result of POST /api/admin/product-master/import/start: a staged upload the client drains in batches.
export type ProductMasterImportStart = {
  uploadId: string
  total: number
  filename: string
  marketplace: string
  mode: "merge" | "replace"
  preview: ProductMasterPreview
}

// The result of one POST /api/admin/product-master/import/batch call. When done is true the
// response also carries the final import result and the refreshed master state.
export type ProductMasterImportBatch = {
  uploadId: string
  processed: number
  total: number
  done: boolean
  batchInserted: number
  result?: { inserted: number; updated?: number; removed?: number; resolvedUnmapped?: number; imagesFilled?: number }
  state?: ProductMasterState
}

// Client-side progress for the staged product-master import loop (500 rows per batch call).
export type ProductMasterImportProgress = {
  uploadId: string
  processed: number
  total: number
  batches: number
}

export type UnmappedSkuSummary = {
  total: number
  totalUnmapped: number
  pendingResolution: number
  byMarketplace: { marketplace: string; count: number }[]
  sample: { marketplace: string; listingSku: string; lastSeenAt: string; sampleOrderNumber?: string; sampleTrackingId?: string }[]
}

export type UnmappedSkuItem = {
  id: number
  marketplace: string
  listingSku: string
  sampleOrderNumber: string
  sampleTrackingId: string
  firstSeenAt: string
  lastSeenAt: string
  status: string
}

export type UnmappedListResult = {
  items: UnmappedSkuItem[]
  total: number
  page: number
  pageSize: number
}

// ---- Claims foundation (server/claims-service.ts) ----

export type ClaimStatus =
  | "pending_evidence"
  | "ready_for_claim"
  | "waiting_for_approval"
  | "processing"
  | "submitted"
  | "under_review"
  | "approved"
  | "rejected"
  | "reconciled"
  | "paid"
  | "reclaim"
  | "escalated"
  | "failed"
  | "manual_action_required"

export const CLAIM_STATUS_LABELS: Record<ClaimStatus, string> = {
  pending_evidence: "Pending Evidence",
  ready_for_claim: "Ready for Claim",
  waiting_for_approval: "Waiting for Approval",
  processing: "Processing",
  submitted: "Submitted",
  under_review: "Under Review",
  approved: "Approved",
  rejected: "Rejected",
  reconciled: "Reconciled",
  paid: "Paid",
  reclaim: "Re-claim",
  escalated: "Escalated",
  failed: "Failed",
  manual_action_required: "Manual Action Required",
}

export const CLAIM_STATUS_TONES: Record<ClaimStatus, string> = {
  pending_evidence: "warning",
  ready_for_claim: "blue",
  waiting_for_approval: "purple",
  processing: "orange",
  submitted: "green",
  under_review: "purple",
  approved: "green",
  rejected: "danger",
  reconciled: "blue",
  paid: "green",
  reclaim: "warning",
  escalated: "orange",
  failed: "danger",
  manual_action_required: "danger",
}

export type ClaimTemplateField = {
  id: number
  fieldKey: string
  fieldLabel: string
  fieldType: string
  required: boolean
  minCount: number
  maxCount: number
  maxFileSizeMb: number
  sortOrder: number
  active: boolean
}

export type ClaimTemplate = {
  id: number
  marketplaceId: number | null
  marketplaceName: string
  name: string
  description: string
  active: boolean
  sortOrder: number
  fields: ClaimTemplateField[]
}

export type ClaimMediaRow = {
  id: number
  fieldKey: string
  contentHash: string
  sizeBytes: number
  mimeType: string
  originalFilename: string
  capturedAt: string | null
  uploadedBy: string
  uploadedAt: string
  active: boolean
  retentionUntil: string
  // Set when the file was deleted from storage because the claim was filed (Ajio: approved).
  purgedAt: string | null
}

export type ClaimStatusHistoryRow = {
  fromStatus: string
  toStatus: string
  reason: string
  changedBy: string
  changedAt: string
}

export type ClaimRow = {
  id: number
  receiptScanId: number | null
  returnTrackingId?: number | null
  spfState?: string
  spfTicketNumber?: string
  spfDeadline?: string
  spfCategory?: string
  marketplaceId: number
  marketplace: string
  claimTemplateId: number | null
  claimReason: string
  claimTitle: string
  claimDescription: string
  remarks: string
  status: string
  createdBy: string
  createdAt: string
  updatedAt: string
  trackingId: string
  orderId: string
  mediaCount: number
  purgedCount: number
  marketplaceIssueCode: string
  marketplaceIssueLabel: string
  subOrderId: string
  awb: string
  packetState: string
  packetId: string
  returnType: string
  receivedDate: string
  dueDate: string
  daysRemaining: number | null
  overdue: boolean
  missingAmount: number
  totalPrice: number
  claimAmount: number
  approvedAmount: number
  paidAmount: number
  payoutReference: string
  payoutDate: string
  manualActionReason?: string
  automationJobId?: number | null
  automationAttempts?: number
  automationMaxAttempts?: number
  marketplaceClaimId?: string
}

/** The claim's marketplace ticket follow-up (GET /api/claims/:id), null when the claim is not tracked. */
export type ClaimFollowUp = {
  isActive: boolean
  stage: string
  stopReason: string
  marketplaceClaimId: string
  lastCheckedAt: string | null
  nextCheckAt: string | null
  statusAtLastCheck: string
  lastStatusText: string
}

/** The claim agent's latest decision for a ticket (decided by the desktop engine, stored by server/claim-agent). Drafts are never sent by the agent. */
export type ClaimAgentDecision = {
  action: "wait" | "reply" | "appeal" | "operator" | "close"
  decidedBy: string
  rationale: string
  draftText: string
  missing: string[]
  statusText: string
  provider: string
  model: string
  costUsd: number
  outcome: string
  createdAt: string
}

/** One item of a multi-item Amazon return: what is claimed for it, and its SAFE-T Claim ID once filed. */
export type SafeTItem = {
  asin: string
  sku: string
  name: string
  maxQuantity: number
  issueCode: string
  quantity: number
  claimId: string
}

export type ClaimDetail = ClaimRow & {
  media: ClaimMediaRow[]
  history: ClaimStatusHistoryRow[]
  evidenceComplete: boolean
  missingEvidence: string[]
  followUp?: ClaimFollowUp | null
  agentDecision?: ClaimAgentDecision | null
  /** The Return Register ticket of the claim's scan; the last place a ticket is looked for. */
  registerTicketCode?: string
  safetItems?: SafeTItem[]
  /** An Amazon return of one item: the SAFE-T sub-reason it files under ("" when none is chosen) and the others. */
  safeTReason?: { subReason: string; observedCondition: string; options: Array<{ subReason: string; text: string; reason: string }> }
}

export type ClaimScanSearchRow = {
  scanId: number
  marketplaceId: number
  marketplace: string
  trackingId: string
  orderId: string
  scannedAt: string
  hasClaim: boolean
  claimId: number | null
}

export type MeeshoClaimIssueOption = {
  code: "wrong_return" | "missing_items" | "wrong_barcode_rto"
  label: string
  description: string
}

export type MeeshoClaimDraft = {
  scanId: number
  marketplaceId: number
  marketplace: string
  subOrderId: string
  orderId: string
  awb: string
  packetState: string
  packetId: string
  flyerState: string
  returnType: string
  receivedAt: string
  receivedDate: string
  dueDate: string
  tatDays: number
  daysRemaining: number
  overdue: boolean
  productNames: string[]
  missingItems: Array<{ label: string; quantity: number; amountEach: number; amount: number }>
  missingAmount: number
  issueOptions: MeeshoClaimIssueOption[]
}

/** GET /api/claims/analytics (server/claim-analytics.ts). Counts by the IST date a claim was raised; outcomes as of now. */
export type ClaimMetrics = {
  raised: number
  open: number
  submitted: number
  approved: number
  rejected: number
  approvalRate: number | null
  claimValue: number
  approvedValue: number
  recoveredValue: number
}

export type ClaimAnalytics = {
  range: { from: string; to: string; previousFrom: string; previousTo: string }
  marketplaceId: number | null
  current: ClaimMetrics
  previous: ClaimMetrics
  months: (ClaimMetrics & { month: string })[]
  marketplaces: (ClaimMetrics & { marketplaceId: number; name: string; previousRaised: number })[]
  /** Each column counted on the day it happened (filed, approved, rejected, marked Paid), newest month first. */
  statement: ClaimStatementRow[]
  unpaid: { count: number; value: number; withoutAmount: number }
  rejectionReasons: { reason: string; count: number; value: number; named: boolean; example: string }[]
  /** The period's rejected claims, newest first. */
  rejectedClaims: ClaimRejection[]
  departments: { department: string; count: number; value: number; open: number; resolved: number; reasons: { reason: string; count: number }[] }[]
}

export type ClaimRejection = {
  day: string
  marketplace: string
  claimId: number | null
  scanId: number | null
  orderId: string
  awb: string
  ticket: string
  value: number
  text: string
  reason: string
  department: string
  resolved: boolean
  note: string
}

export type ClaimStatementRow = {
  month: string
  marketplaceId: number
  name: string
  filed: number
  filedValue: number
  approved: number
  approvedValue: number
  rejected: number
  rejectedValue: number
  received: number
  receivedValue: number
}

export type ClaimListResult = {
  rows: ClaimRow[]
  total: number
  page: number
  pageSize: number
  // Per queue tab, under every filter except the tab and status.
  tabCounts: Record<"all" | "open" | "submitted" | "approved" | "rejected", number>
}

// ---- Desktop Claim Automation & Agent Sync ----

/** One supplier panel in the desktop heartbeat (C1). Never carries a local path or secret. */
export type AutomationPanelStatus = {
  key: string
  name: string
  automated: boolean
  state: string
  reloginRequired: boolean
  sessionSavedAt: string | null
  /** K1: ISO time of the last real check of the session; older desktops send neither field. */
  sessionCheckedAt?: string | null
  /** K1: true = signed in at that check, false = signed out, null/absent = never checked. */
  sessionValid?: boolean | null
  lastResult: string | null
  lastResultAt: string | null
  consecutiveErrors: number
}

/** What the desktop sends on every heartbeat (C1); every field optional because older desktops send less. */
export type AutomationAgentTaskInfo = {
  status?: "idle" | "busy"
  version?: string
  activeJobId?: number | null
  marketplace?: string
  panels?: AutomationPanelStatus[]
  lastError?: { message: string; at: string } | null
}

export type AutomationAgent = {
  id: number
  agentUuid: string
  agentName: string
  hostname: string
  platform: string
  version: string
  status: "online" | "busy" | "offline" | "error"
  lastHeartbeatAt: string
  currentTaskInfo: AutomationAgentTaskInfo
  isAuthorized: boolean
  /** C3: the one agent allowed to file now, decided by the server. */
  active?: boolean
}

export type AutomationJob = {
  id: number
  claimId: number
  marketplace: string
  accountName: string
  orderNumber: string
  trackingId: string
  claimReason: string
  claimTitle: string
  stage: string
  checkpoint?: string
  browserMode: string
  attempts: number
  maxAttempts: number
  nextRetryAt?: string | null
  failureReason?: string
  marketplaceClaimId: string
  submissionScreenshotPath: string
  manualActionReason: string
  // Entries written before C6 may lack a timestamp or level.
  logs: Array<{ timestamp?: string; level?: string; message: string }>
  claimStatus?: string
  leaseExpiresAt?: string | null
  agentName: string | null
  startedAt: string | null
  completedAt: string | null
  createdAt: string
  updatedAt: string
}

/** GET /api/automation/follow-ups `summary` (server/claim-follow-up-service.ts). */
export type FollowUpSummary = {
  active: number
  due: number
  dueSoon: number
  resolved: number
  stopped: number
  withErrors: number
}

/** GET /api/tasks (server/operator-tasks.ts). */
export type OperatorTask = {
  id: number
  claimId: number
  marketplaceId: number
  marketplace: string
  kind: string
  title: string
  note: string
  status: "open" | "resolved"
  owner: string
  source: string
  createdAt: string
  updatedAt: string
  resolvedAt: string | null
}

export type MarketplaceCredential = {
  id: number
  marketplaceId: number | null
  marketplaceName: string
  accountName: string
  portalUrl: string
  usernameMasked: string
  automationMode: string
  requireApprovalBeforeSubmit: boolean
  autoPrepare: boolean
  isActive: boolean
  lastLoginAt: string | null
}

export type ClaimReturnLookup = {
  found: boolean
  scanId: number | null
  expectedReturnId: number
  marketplace: string
  marketplaceId: number
  subOrderId: string
  orderId: string
  trackingNumber: string
  awb: string
  packetState: string
  packetId: string
  customerName: string
  totalPrice: number
  totalAmount: number
  returnStatus: string
  shippedDate: string | null
  daysSinceShipped: number
  tatDays: number
  receivedDate: string | null
  dueDate: string | null
  daysRemaining: number | null
  overdue: boolean
  missingItems: Array<{
    label: string
    quantity: number
    amountEach: number
    amount: number
  }>
  missingAmount: number
  existingClaim: {
    id: number
    status: string
    reason: string
    title: string
    mediaCount: number
  } | null
  items: Array<{
    itemId: number
    sku: string
    masterSku: string
    title: string
    quantity: number
    imageUrl: string
    subOrderId: string
  }>
  templates: Array<{
    id: number
    name: string
    description: string
    fields: Array<{
      fieldKey: string
      fieldLabel: string
      fieldType: string
      required: boolean
      minCount: number
      maxCount: number
      maxFileSizeMb: number
    }>
  }>
  standardReasons: Array<{
    code: string
    label: string
    suggestedTitle: string
    suggestedContent: string
  }>
}

// ---- Return Tracking & SPF Policy v5.1 Aging (server/return-tracking.ts) ----
export type ReturnTrackingStatus =
  | "awaiting_receipt" | "eligible_rnr" | "expired_unclaimed"
  | "portal_delivered_discrepancy" | "received" | "received_late"
  | "delayed_rts_eligible" | "delayed_rts_expired" | "needs_verification"
  | "claim_draft" | "claim_submitted" | "received_after_filing"
  // AJIO and Flipkart only.
  | "virtual_closed" | "cancelled_closed" | "completion_unverified" | "status_unverified" | "tracked_only" | "claim_blocked"
  | "claim_pending_confirmation" | "portal_delivered" | "dispute_eligible" | "dispute_verify" | "dispute_expired"

export type ReturnTrackingProfile = "myntra" | "ajio" | "flipkart"

export type ReturnTrackingItem = {
  id: number
  marketplaceId: number
  marketplaceName: string
  sellerId: string
  orderId: string
  orderLineId: string
  returnId: string
  sellerOrderId: string
  orderGroupId: string
  storePacketId: string
  sellerPacketId: string
  returnTrackingNumber: string
  forwardTrackingNumber: string
  returnType: "Courier Return" | "Customer Return" | "Replacement" | "Self Ship" | "Other"
  profile?: ReturnTrackingProfile
  marketplaceSkuCode?: string
  portalDelivered?: boolean
  portalDeliveryDate?: string | null
  portalState?: string
  verifiedStatus?: string
  openDay?: number
  closeDay?: number
  /** AJIO: claims about what arrived close 72 hours after delivery. */
  inspectionDeadline?: string | null
  returnCreationDate: string | null
  effectiveDateSource: string
  returnCreatedDate: string | null
  orderRtoDate: string | null
  portalStatus: string
  portalSubStatus: string
  returnMode: string
  portalLastModifiedAt: string | null
  sku: string
  myntraSkuCode: string
  quantity: number
  model: string
  warehouseId: string
  firstReceiptAt: string | null
  actualDeliveredAt: string | null
  actualDeliverySource: string
  receiptScanId: number | null
  spfStatus: ReturnTrackingStatus
  /** Delivered: a dated delivery or a bench receipt. Portal delivered: the portal says so, with no date. */
  deliveryState: "delivered" | "portal_delivered" | "not_delivered"
  ageDays: number | null
  deadline: string | null
  daysRemaining: number | null
  expiringSoon: boolean
  deliveryRemark: string
  operatorNote: string
  reviewReasons: string[]
  claimId: number | null
  claimState: "" | "draft" | "submitted" | "invalidated"
  ticketNumber: string
  claimsOff: boolean
  benchSeenAt: string | null
  portalSnapshotAt: string | null
  otherClaimId: number | null
}

export type ReturnTrackingScope = {
  marketplaceId: number
  marketplace: string
  model: string
  warehouseId: string
  lines: number
  open: number
  active: boolean | null
}

export type ReturnTrackingOrderCount = {
  returnType: ReturnTrackingItem["returnType"]
  orders: number
  lines: number
  units: number
}

export type ReturnTrackingSummary = {
  refDay: string
  totalLines: number
  activelyEligible: number
  expiringSoon: number
  delayedDelivery: number
  portalDeliveredDiscrepancies: number
  receivedAfter60: number
  expired: number
  needsVerification: number
  awaitingReceipt: number
  received: number
  claimDrafts: number
  claimsSubmitted: number
  claimDemand: number
  claimDueSoon: number
  claimBlocked: number
  inTransit: number
  deliveredRecords: number
  opensSoon: number
  orders: ReturnTrackingOrderCount[]
}

export type ReturnTrackingResponse = {
  records: ReturnTrackingItem[]
  total: number
  page: number
  limit: number
  refDay: string
  reports: { marketplaceId: number; marketplaceName: string; reportAt: string | null }[]
  summary: ReturnTrackingSummary
}

export type ReturnTrackingOrderCountsResponse = {
  groupBy: "day" | "month"
  rows: (ReturnTrackingOrderCount & { period: string })[]
}

export type ReturnTrackingPreview = {
  filename: string
  fileHash: string
  marketplaceId: number | null
  marketplaceName: string | null
  sellerId: string | null
  reportFrom: string | null
  reportTo: string | null
  cohortMonths: string[]
  reportMonth: string
  monthCounts: Record<string, number>
  otherMonthRows: number
  exportAt: string | null
  exportPrecision: string
  blocked: boolean
  fatal: string[]
  headerMap: { header: string; canonical: string }[]
  unknownColumns: string[]
  counts: {
    accepted: number; review: number; quarantine: number; outside_range: number
    duplicate: number; total: number; customerReturns: number; courierReturns: number
  }
  rows: {
    lineNo: number; status: string; reasons: string[]; returnType: string
    returnCreationDate: string | null; dateSource: string; orderId: string; orderLineId: string
    returnId: string; returnAwb: string; forwardAwb: string; quantity: number | null
  }[]
  errorCsv: string
}

export type ReturnTrackingImportResult = {
  batchId: number
  idempotent: boolean
  marketplaceId: number
  marketplaceName: string
  counts: {
    inserted: number; updated: number; unchanged: number; olderSnapshot: number
    snapshotConflict: number; duplicate: number; review: number; quarantine: number
    outsideRange: number; matchedScans: number; failedScans?: number
  }
}


export type ReturnTrackingUpload = {
  id: number; marketplaceId: number; marketplaceName: string; filename: string
  month: string; monthChosen: boolean; reportFrom: string | null; reportTo: string | null
  exportAt: string | null; uploadedAt: string; uploadedBy: string
  rows: number; inserted: number; updated: number; unchanged: number
}

export type ReturnTrackingUploadsResponse = { months: string[]; uploads: ReturnTrackingUpload[] }

export type ReturnTrackingClaimGuide = {
  key: string; marketplace: string; title: string
  report: { what: string; format: string; monthRule: string }
  window: { opensDay: number; closesDay: number; delayedDeliveryDays: number; note: string }
  portal: { name: string; where: string }
  filedBy: string
  categories: { label: string; when: string; evidence: string[] }[]
  identifiers: { label: string; format: string }[]
  steps: string[]
  checks: string[]
  coverageRule: string
  unconfirmed: string[]
  claimFile: { columns: string[]; policyVersion: string }
}

export type ReturnTrackingImportJob = {
  id: number
  marketplaceId: number
  profile: ReturnTrackingProfile
  filename: string
  reportMonth: string
  status: "pending" | "parsing" | "validating" | "ready" | "committing" | "reconciling" | "completed" | "failed" | "cancelled"
  rowsDone: number
  preview: {
    sheet: string
    sellerId: string
    sellerName: string
    sellerConfirmed: boolean
    reportFrom: string | null
    reportTo: string | null
    counts: Record<string, number>
    monthCounts: Record<string, number>
    stats: {
      units: number; delivered: number; virtual: number; noSignal: number; verification: number; skippedZero: number
      cancelled: number; lost: number; completionUnverified: number; types: Record<string, number>; fulfilment: Record<string, number>
    }
    errors: { line: number; status: string; reasons: string[] }[]
    samples: { line: number; rawSku: string; sku: string; returnType: string; fulfilment: string; delivered: boolean }[]
  } | null
  result: { idempotent: boolean; counts: Record<string, number> } | null
  error: string
  createdAt: string
}

export type ReturnTrackingDeliveredCounts = {
  events: number; orders: number; lines: number; units: number; portalDelivered: number; scanned: number; matched: number
  portalOnly: number; scannedOnly: number; virtual: number; scanMissing: number; portalOnlyTracked: number; review: number
}

export type ReturnTrackingDeliveredSnapshot = {
  asOf: string
  rows: (ReturnTrackingDeliveredCounts & { marketplaceId: number; month: string; returnType: string; model: string })[]
  byType: (ReturnTrackingDeliveredCounts & { returnType: string })[]
  byAccount: (ReturnTrackingDeliveredCounts & { marketplaceId: number; reportAt: string | null })[]
  total: ReturnTrackingDeliveredCounts | null
}

export type ReturnTrackingGuideEntry = {
  marketplaceId: number
  marketplaceName: string
  guide: ReturnTrackingClaimGuide | null
  coverage: { claimed: { model: string; warehouseId: string; lines: number; open: number }[]; trackedOnly: number; undecided: number }
}
