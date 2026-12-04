import { type MouseEvent, useState } from "react"
import { Icon } from "../../ui"

// Only absolute http(s) links are shown. The app fetches and caches them, so a marketplace link renders without the
// browser asking the marketplace again. The server serves only links already stored for a SKU.
export function catalogImageSrc(value: string): string {
  if (!/^https?:\/\//i.test(value)) return ""
  return `/api/catalog-image?url=${encodeURIComponent(value)}`
}

// A product photo that magnifies in place: click to zoom in, move the pointer to look around, click again to zoom out.
// It is keyed by the image link, so a new parcel never shows the previous parcel's photo while its own one loads.
export function ZoomImage({
  imageUrl,
  alt,
  onOpenLarge,
  zoom = 2.6,
}: {
  imageUrl: string
  alt: string
  onOpenLarge?: () => void
  zoom?: number
}) {
  const src = catalogImageSrc(imageUrl)
  const [failedSrc, setFailedSrc] = useState("")
  const [zoomed, setZoomed] = useState(false)
  const [origin, setOrigin] = useState("50% 50%")

  if (!src || failedSrc === src) {
    return (
      <div className="bench-image empty" role="img" aria-label={src ? "Catalog image could not load" : "No catalog image for this SKU"}>
        <Icon name="box" size={34} />
        <span>{src ? "Catalog image could not load" : "No catalog image for this SKU"}</span>
      </div>
    )
  }

  const follow = (event: MouseEvent<HTMLElement>) => {
    const box = event.currentTarget.getBoundingClientRect()
    const x = ((event.clientX - box.left) / box.width) * 100
    const y = ((event.clientY - box.top) / box.height) * 100
    setOrigin(`${Math.max(0, Math.min(100, x))}% ${Math.max(0, Math.min(100, y))}%`)
  }

  return (
    <div className={`bench-image${zoomed ? " zoomed" : ""}`}>
      <button
        type="button"
        className="bench-image-stage"
        onClick={(event) => {
          follow(event)
          setZoomed((value) => !value)
        }}
        onMouseMove={zoomed ? follow : undefined}
        onMouseLeave={() => setZoomed(false)}
        aria-label={zoomed ? "Zoom out" : "Zoom in on the product photo"}
        title={zoomed ? "Click to zoom out" : "Click to zoom in"}
      >
        <img
          key={src}
          src={src}
          alt={alt}
          draggable={false}
          style={{ transform: zoomed ? `scale(${zoom})` : undefined, transformOrigin: origin }}
          onError={() => setFailedSrc(src)}
        />
      </button>
      {onOpenLarge && (
        <button type="button" className="bench-image-expand" onClick={onOpenLarge} aria-label="Open the photo full size" title="Open full size">
          <Icon name="search" size={16} />
        </button>
      )}
    </div>
  )
}
