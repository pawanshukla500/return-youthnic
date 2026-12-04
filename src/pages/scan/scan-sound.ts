// Short tones for the bench, so the result is heard without looking: saved, saved to Iron Send, saved with an issue, or
// a problem (duplicate, not found, failed).
export type ChimeKind = "success" | "issue" | "error" | "iron" | "warning"

let shared: AudioContext | null = null

function audioContext(): AudioContext | null {
  try {
    const AudioContextClass = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    if (!AudioContextClass) return null
    // One context for the whole session: browsers cap how many can be open, and 2,000 scans a day would hit that cap.
    if (!shared || shared.state === "closed") shared = new AudioContextClass()
    if (shared.state === "suspended") void shared.resume()
    return shared
  } catch {
    return null
  }
}

export function playScanChime(kind: ChimeKind = "success") {
  const ctx = audioContext()
  if (!ctx) return
  try {
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.connect(gain)
    gain.connect(ctx.destination)
    const t = ctx.currentTime
    if (kind === "success") {
      osc.frequency.setValueAtTime(587.33, t)
      osc.frequency.setValueAtTime(880, t + 0.08)
      gain.gain.setValueAtTime(0.18, t)
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.25)
      osc.start(t)
      osc.stop(t + 0.25)
    } else if (kind === "iron") {
      // Two short equal beeps: saved, and set aside for ironing.
      osc.frequency.setValueAtTime(660, t)
      gain.gain.setValueAtTime(0.18, t)
      gain.gain.setValueAtTime(0.001, t + 0.09)
      gain.gain.setValueAtTime(0.18, t + 0.14)
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.26)
      osc.start(t)
      osc.stop(t + 0.27)
    } else if (kind === "issue") {
      osc.frequency.setValueAtTime(440, t)
      osc.frequency.setValueAtTime(349.23, t + 0.1)
      gain.gain.setValueAtTime(0.2, t)
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.3)
      osc.start(t)
      osc.stop(t + 0.3)
    } else if (kind === "warning") {
      // Rising two-tone: look at the screen before going on (OBD warning, flyer needed).
      osc.frequency.setValueAtTime(392, t)
      osc.frequency.setValueAtTime(523.25, t + 0.12)
      gain.gain.setValueAtTime(0.2, t)
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.34)
      osc.start(t)
      osc.stop(t + 0.34)
    } else {
      osc.frequency.setValueAtTime(220, t)
      gain.gain.setValueAtTime(0.25, t)
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.25)
      osc.start(t)
      osc.stop(t + 0.25)
    }
  } catch {
    // Audio is a convenience; a failure must never stop a scan.
  }
}
