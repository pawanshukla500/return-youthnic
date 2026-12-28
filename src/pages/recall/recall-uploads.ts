// Box photos and videos on their way to the server. Kept outside the screen, so leaving the Scan view never drops one:
// a failed one stays listed until it is retried, and closing the tab is warned about while any is unsaved.
import { useSyncExternalStore } from "react"
import { api } from "../../api"

export type BoxTarget = { orderId: number; boxId: number; boxCode: string }
export type Upload = BoxTarget & { key: number; blob: Blob; error: string }

let state: { items: Upload[]; saved: number } = { items: [], saved: 0 }
let keys = 0
const listeners = new Set<() => void>()
function set(items: Upload[], saved = state.saved) {
  state = { items, saved }
  listeners.forEach((listener) => listener())
}
const patch = (key: number, error: string) => set(state.items.map((item) => (item.key === key ? { ...item, error } : item)))

export async function sendUpload(item: Upload): Promise<void> {
  patch(item.key, "")
  const form = new FormData()
  // The server names and types the file from its bytes.
  form.append("file", item.blob, "box")
  try {
    await api(`/api/recall/${item.orderId}/boxes/${item.boxId}/media`, { method: "POST", body: form })
    set(state.items.filter((other) => other.key !== item.key), state.saved + 1)
  } catch (error) {
    patch(item.key, (error as Error).message || "Upload failed")
  }
}

export function queueUpload(target: BoxTarget, blob: Blob): void {
  const item = { ...target, key: ++keys, blob, error: "" }
  set([...state.items, item])
  void sendUpload(item)
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
export const useRecallUploads = () => useSyncExternalStore(subscribe, () => state)

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", (event) => {
    if (state.items.length) event.preventDefault()
  })
}
