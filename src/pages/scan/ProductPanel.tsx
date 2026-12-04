import { PartnerBadge, Icon } from "../../ui"
import type { IssueCategory, LookupItem, LookupShipment } from "../../types"
import { chipLabel } from "./issue-themes"
import { type LineForm, conditionText, sizeFromSku } from "./scan-logic"
import { ZoomImage, catalogImageSrc } from "./ZoomImage"

export type SaveStatus =
  | { kind: "unsaved" }
  | { kind: "saving" }
  | { kind: "saved"; scanId: number; time: string; replayed: boolean }
  | { kind: "failed"; message: string }

const MATCHED_FIELD_LABELS: Record<string, string> = {
  tracking_id: "primary tracking ID",
  alt_tracking_id: "alternate tracking ID",
  order_number: "order ID (typed)",
}

const OBD_STATE_LABELS: Record<string, string> = {
  blank: "Blank — no issue recorded at OBD",
  no_issue: "No issue recorded at OBD",
  recorded: "Recorded at OBD",
  unrecognized: "Not recognised",
}

// The marketplace (channel) of an account: "Myntra VB" and "Myntra EJ" are both Myntra.
export function channelOf(account: string): string {
  const lower = account.toLowerCase()
  for (const name of ["Myntra", "Flipkart", "Meesho", "Amazon", "Ajio", "Shopify"]) {
    if (lower.includes(name.toLowerCase())) return name
  }
  return account
}

function itemIdLabel(item: LookupItem): string {
  if (item.displayIdentifierKind === "ajio_return_order_number") return "Return order"
  if (item.displayIdentifierKind === "amazon_shipment_id") return "Shipment ID"
  return "Order item ID"
}

// Everything the bench needs to judge the parcel, on one screen: photo, both SKUs in full, name, size and quantities,
// where it came from, the Flipkart OBD remarks, its condition and whether it is saved.
export function ProductPanel({
  shipment,
  itemIndex,
  onSelectItem,
  lines,
  categories,
  scannedAwb,
  saveStatus,
  onOpenImage,
}: {
  shipment: LookupShipment
  itemIndex: number
  onSelectItem: (index: number) => void
  lines: Record<number, LineForm>
  categories: IssueCategory[]
  scannedAwb: string
  saveStatus: SaveStatus
  onOpenImage: (src: string, alt: string) => void
}) {
  const index = Math.min(itemIndex, shipment.items.length - 1)
  const item = shipment.items[index]
  const line = lines[item.itemId]
  const size = sizeFromSku(item.marketplaceSku, item.productSku, item.productName)
  const received = line && line.received !== "" ? line.received : String(item.expectedQty)
  const condition = conditionText(item, line, categories, chipLabel)
  const conditionTone = !line || !line.verified ? "muted" : line.issues.length ? "issue" : "ok"
  const masterResolved = Boolean(item.productSku)
  const multi = shipment.items.length > 1
  const obd = shipment.obd
  const awb = scannedAwb || shipment.scannedTracking || shipment.trackingId
  const matched = shipment.matchedTrackingField ? MATCHED_FIELD_LABELS[shipment.matchedTrackingField] : ""

  return (
    <section className="bench-product" aria-label="Returned product">
      <div className="bench-product-media">
        <ZoomImage
          imageUrl={item.imageUrl}
          alt={`Catalog photo of ${item.productName || item.marketplaceSku}`}
          onOpenLarge={
            catalogImageSrc(item.imageUrl)
              ? () => onOpenImage(catalogImageSrc(item.imageUrl), `Catalog photo of ${item.productName || item.marketplaceSku}`)
              : undefined
          }
        />
        {multi && (
          <div className="bench-item-switch" role="group" aria-label="Items in this return">
            <button type="button" onClick={() => onSelectItem(index - 1)} disabled={index === 0} aria-label="Previous item" title="Previous item">
              ‹
            </button>
            <span>
              Item <b>{index + 1}</b> of {shipment.items.length}
            </span>
            <button
              type="button"
              onClick={() => onSelectItem(index + 1)}
              disabled={index === shipment.items.length - 1}
              aria-label="Next item"
              title="Next item"
            >
              ›
            </button>
          </div>
        )}
      </div>

      <div className="bench-product-info">
        <div className="bench-sku-block">
          <span className="bench-label">Marketplace SKU</span>
          <strong className="bench-sku" data-testid="marketplace-sku">
            {item.marketplaceSku || "Not in the file"}
          </strong>
        </div>
        <div className={`bench-sku-block master${masterResolved ? "" : " unresolved"}`}>
          <span className="bench-label">Master SKU</span>
          <strong className="bench-sku" data-testid="master-sku">
            {masterResolved ? item.productSku : "Not resolved — check before accepting"}
          </strong>
        </div>
        <p className="bench-product-name" data-testid="product-name">
          {item.productName || "Product name not in the file"}
        </p>

        <div className="bench-qty-row">
          <div className="bench-qty size">
            <span>Size</span>
            <b>{size || "—"}</b>
          </div>
          <div className="bench-qty">
            <span>Expected</span>
            <b>{item.expectedQty}</b>
          </div>
          <div className={`bench-qty ${Number(received) < item.expectedQty ? "short" : "full"}`}>
            <span>Received</span>
            <b>{received}</b>
          </div>
        </div>

        <dl className="bench-facts">
          <div>
            <dt>Marketplace</dt>
            <dd>{channelOf(shipment.marketplace)}</dd>
          </div>
          <div>
            <dt>Seller account</dt>
            <dd>{shipment.marketplace}</dd>
          </div>
          <div>
            <dt>Tracking ID</dt>
            <dd className="mono" title={matched ? `Matched on the ${matched}` : undefined}>
              {awb}
              {shipment.trackingId !== awb && <small> · file {shipment.trackingId}</small>}
            </dd>
          </div>
          <div>
            <dt>Order ID</dt>
            <dd className="mono">{shipment.orderId || "—"}</dd>
          </div>
          <div>
            <dt>{itemIdLabel(item)}</dt>
            <dd className="mono">{item.orderItemId || "—"}</dd>
          </div>
          <div>
            <dt>Return type</dt>
            <dd>{shipment.returnType || shipment.returnTypeRaw || "—"}</dd>
          </div>
          <div>
            <dt>Logistics partner</dt>
            <dd>
              <PartnerBadge name={shipment.logisticPartner || shipment.courier || "Unknown / Pending Verification"} />
            </dd>
          </div>
          {shipment.returnReason && (
            <div className="span2">
              <dt>Return reason</dt>
              <dd>{shipment.returnReason}</dd>
            </div>
          )}
        </dl>

        {obd?.applicable && (
          <div className={`bench-obd state-${obd.state}`} data-testid="obd-remarks">
            <span className="bench-label">Flipkart OBD remarks</span>
            <strong>{obd.remarks || "Blank"}</strong>
            <small>{OBD_STATE_LABELS[obd.state] ?? obd.state}</small>
          </div>
        )}

        <div className="bench-status-row">
          <span className={`bench-condition ${conditionTone}`}>
            <Icon name={conditionTone === "issue" ? "alert" : "check"} size={14} />
            {multi ? `This item: ${condition}` : condition}
          </span>
          <SaveStatusChip status={saveStatus} />
        </div>
      </div>
    </section>
  )
}

export function SaveStatusChip({ status }: { status: SaveStatus }) {
  if (status.kind === "saving") return <span className="bench-save saving">Saving…</span>
  if (status.kind === "failed") return <span className="bench-save failed" title={status.message}>Not saved</span>
  if (status.kind === "saved")
    return (
      <span className="bench-save saved">
        {status.replayed ? "Already saved" : "Saved"} · #{status.scanId} · {status.time}
      </span>
    )
  return <span className="bench-save unsaved">Not saved yet</span>
}
