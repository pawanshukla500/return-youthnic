// Writes a ZIP archive to a stream, one file after another, without holding any file in memory. Each file is
// deflated as it arrives and its CRC and sizes follow it in a data descriptor (the streaming form every unzip tool
// reads through the central directory at the end).
// shortcut: no ZIP64, so each file and the archive must stay under 4 GB; evidence files are capped at 200 MB.

import { pipeline } from "node:stream/promises"
import type { Readable, Writable } from "node:stream"
import { crc32, createDeflateRaw } from "node:zlib"

export type ZipEntry = { name: string; open: () => Promise<Readable | null> }

const FLAGS = 0x0808 // bit 3: sizes in a data descriptor; bit 11: UTF-8 names
const DEFLATE = 8

function write(out: Writable, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    if (out.destroyed) return reject(new Error("The download was closed."))
    if (out.write(chunk)) return resolve()
    const cleanup = () => {
      out.off("drain", onDrain)
      out.off("close", onClose)
    }
    const onDrain = () => {
      cleanup()
      resolve()
    }
    const onClose = () => {
      cleanup()
      reject(new Error("The download was closed."))
    }
    out.once("drain", onDrain)
    out.once("close", onClose)
  })
}

function dosDateTime(date: Date): { time: number; day: number } {
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    day: ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  }
}

/** Writes the entries as one ZIP to `out` (not ended). An entry whose open() gives null is left out. Returns how many were written. */
export async function writeZip(out: Writable, entries: ZipEntry[], now = new Date()): Promise<number> {
  const { time, day } = dosDateTime(now)
  const central: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const source = await entry.open()
    if (!source) continue
    const name = Buffer.from(entry.name, "utf8")
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(FLAGS, 6)
    local.writeUInt16LE(DEFLATE, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(day, 12)
    local.writeUInt16LE(name.length, 26)
    await write(out, Buffer.concat([local, name]))

    let crc = 0
    let size = 0
    let compressed = 0
    await pipeline(
      source,
      async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          crc = crc32(chunk, crc)
          size += chunk.length
          yield chunk
        }
      },
      createDeflateRaw({ level: 1 }), // photos and videos are already compressed; the fastest level is enough
      async function (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          compressed += chunk.length
          await write(out, chunk)
        }
      },
    )
    const descriptor = Buffer.alloc(16)
    descriptor.writeUInt32LE(0x08074b50, 0)
    descriptor.writeUInt32LE(crc >>> 0, 4)
    descriptor.writeUInt32LE(compressed, 8)
    descriptor.writeUInt32LE(size, 12)
    await write(out, descriptor)

    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(20, 6)
    header.writeUInt16LE(FLAGS, 8)
    header.writeUInt16LE(DEFLATE, 10)
    header.writeUInt16LE(time, 12)
    header.writeUInt16LE(day, 14)
    header.writeUInt32LE(crc >>> 0, 16)
    header.writeUInt32LE(compressed, 20)
    header.writeUInt32LE(size, 24)
    header.writeUInt16LE(name.length, 28)
    header.writeUInt32LE(offset, 42)
    central.push(header, name)
    offset += local.length + name.length + compressed + descriptor.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(central.length / 2, 8)
  end.writeUInt16LE(central.length / 2, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  await write(out, Buffer.concat([directory, end]))
  return central.length / 2
}
