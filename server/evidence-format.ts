// The real format of an evidence file, read from its first bytes. A phone or browser may send a wrong or missing
// file extension, or the generic type application/octet-stream; the stored name and content type must come from
// the file itself so the console's gallery, video player and ZIP show it properly. Keep in step with
// evidenceContentError (claims-service.ts), which decides what is accepted.

export type EvidenceFormat = { mime: string; extension: string }

const ascii = (head: Uint8Array, from: number, to: number) => Buffer.from(head.subarray(from, to)).toString("ascii")

export function detectEvidenceFormat(head: Uint8Array): EvidenceFormat | null {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return { mime: "image/jpeg", extension: ".jpg" }
  if (head.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((value, index) => head[index] === value)) {
    return { mime: "image/png", extension: ".png" }
  }
  if (head.length >= 12 && ascii(head, 0, 4) === "RIFF" && ascii(head, 8, 12) === "WEBP") return { mime: "image/webp", extension: ".webp" }
  if (head.length >= 5 && ascii(head, 0, 5) === "%PDF-") return { mime: "application/pdf", extension: ".pdf" }
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return { mime: "video/webm", extension: ".webm" }
  if (head.length >= 12 && ascii(head, 4, 8) === "ftyp") {
    const brand = ascii(head, 8, 12)
    if (brand === "qt  ") return { mime: "video/quicktime", extension: ".mov" }
    // HEIC and AVIF photos share the ftyp box; they are not MP4, so the client's own name and type stand.
    if (/^(heic|heix|hevc|hevx|hevm|hevs|heim|heis|mif1|mif2|mif3|msf1|avif|avis|avci|avcs)$/.test(brand)) return null
    return { mime: "video/mp4", extension: ".mp4" }
  }
  return null
}

// "IMG 1.png" or "evidence" becomes "IMG 1.jpg" or "evidence.jpg" when the bytes are a JPEG; a name already right is kept.
export function nameWithExtension(filename: string, extension: string): string {
  const dot = filename.lastIndexOf(".")
  const base = dot > 0 && filename.length - dot <= 9 ? filename.slice(0, dot) : filename
  return filename.toLowerCase().endsWith(extension) ? filename : `${base || "evidence"}${extension}`
}
