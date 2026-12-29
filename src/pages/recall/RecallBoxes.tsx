// What the recall screen shows about the whole recall: the count still to come per FSN, and each box with its units,
// photos and videos.
import type { Receipt, ReceiptBox, ReceiptUnit } from "./RecallBench"

export function ProductProgress({ view, boxId }: { view: Receipt; boxId: number | null }) {
  return (
    <table className="data-table">
      <thead>
        <tr>{["FSN", "SKU", "Product", "Expected", "Scanned", ...(boxId ? ["In this box"] : []), "Remaining"].map((h) => <th key={h}>{h}</th>)}</tr>
      </thead>
      <tbody>
        {view.products.map((product) => (
          <tr key={product.key} className={product.remaining <= 0 ? "done" : undefined}>
            <td className="mono">{product.fsn || "—"}</td>
            <td><strong>{product.skuId || "—"}</strong></td>
            <td>{product.productName}</td>
            <td>{product.expected}</td>
            <td>{product.scanned}</td>
            {boxId && <td>{view.units.filter((u) => u.boxId === boxId && u.lineId !== null && product.lineIds.includes(u.lineId)).length}</td>}
            <td><strong>{product.remaining}</strong></td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

export function RecallBoxes({ view, boxId, busy, describe, onOpen, onRemove }: {
  view: Receipt
  boxId: number | null
  busy: boolean
  describe: (unit: ReceiptUnit) => string
  onOpen: (box: ReceiptBox) => void
  onRemove: (box: ReceiptBox) => void
}) {
  const closed = Boolean(view.recall.closedAt)
  const loose = view.units.filter((u) => u.boxId === null).length
  return (
    <div className="recall-boxes">
      {!view.boxes.length && <p className="bench-empty-note">No box scanned yet.</p>}
      {view.boxes.map((box) => {
        const units = view.units.filter((u) => u.boxId === box.id)
        const empty = !units.length && !box.media.length
        return (
          <section key={box.id} className={`recall-box${box.id === boxId ? " current" : ""}`} aria-label={`Box ${box.code}`}>
            <header>
              <strong className="mono">{box.code}</strong>
              <span>{units.length} unit(s) · {box.media.length} photo/video file(s){box.createdByName ? ` · ${box.createdByName}` : ""}</span>
              {empty && !closed ? (
                <button type="button" className="bench-btn" disabled={busy} onClick={() => onRemove(box)}>Remove empty box</button>
              ) : null}
              {box.media.length > 0 && (
                <a className="bench-btn" href={`/api/recall/${view.recall.id}/boxes/${box.id}/zip`} download title="Every photo and video of this box as one ZIP" aria-label={`Download ZIP for box ${box.code}`}>
                  Download ZIP
                </a>
              )}
              <button type="button" className="bench-btn" disabled={closed || box.id === boxId}
                title={closed ? "This recall is marked complete" : box.id === boxId ? "This box is open" : "Scan items into this box"}
                onClick={() => onOpen(box)}>
                Open
              </button>
            </header>
            {units.length > 0 && (
              <ul>
                {units.map((unit) => <li key={unit.id}><b className="mono">{unit.code}</b> {describe(unit)}</li>)}
              </ul>
            )}
            {box.media.length > 0 && (
              <div className="recall-media">
                {box.media.map((file) => {
                  const src = `/api/recall/media/${file.id}`
                  return (
                    <figure key={file.id}>
                      {file.mimeType.startsWith("video/") ? (
                        <video controls preload="none" src={src} aria-label={file.filename} />
                      ) : (
                        <a href={src} target="_blank" rel="noreferrer"><img src={src} loading="lazy" alt={file.filename} /></a>
                      )}
                      <figcaption><a href={src} download={file.filename}>Download</a></figcaption>
                    </figure>
                  )
                })}
              </div>
            )}
          </section>
        )
      })}
      {loose > 0 && <p className="bench-empty-note">{loose} unit(s) were scanned without a box.</p>}
    </div>
  )
}
