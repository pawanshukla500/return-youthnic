import { useCallback, useEffect, useRef, useState } from "react"

export type CameraStatus = "idle" | "connecting" | "ready" | "recording" | "error"

const STORAGE_KEY = "scanner_video_recording_enabled"

function storedEnabled(key: string): boolean {
  try {
    return localStorage.getItem(key) === "true"
  } catch {
    return false
  }
}

// Recall boxes keep their files: `onMedia` receives each photo and finished video with the label given to beginReturn.
type Options = { storageKey?: string; videoBitsPerSecond?: number; onMedia?: (blob: Blob, label: string) => void }

// The workstation webcam for unboxing evidence. Without `onMedia` (Return Scan) the video stays on this workstation and
// only the photo count and whether a video exists are saved. Recording uses refs, so callbacks see the live recorder.
export function useEvidenceCamera({ storageKey = STORAGE_KEY, videoBitsPerSecond, onMedia }: Options = {}) {
  const [enabled, setEnabledState] = useState<boolean>(() => storedEnabled(storageKey))
  const onMediaRef = useRef(onMedia)
  onMediaRef.current = onMedia
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled
  const [status, setStatus] = useState<CameraStatus>("idle")
  const [seconds, setSeconds] = useState(0)
  const [photos, setPhotos] = useState<string[]>([])
  const photosRef = useRef(photos)
  photosRef.current = photos
  const [savedCount, setSavedCount] = useState(0)
  const [lastAwb, setLastAwb] = useState("")
  const [hasLastVideo, setHasLastVideo] = useState(false)
  const videoRef = useRef<HTMLVideoElement>(null)
  const mounted = useRef(true)
  // Each connect attempt has a number; only the newest one may keep its camera stream.
  const connectSeq = useRef(0)
  const stream = useRef<MediaStream | null>(null)
  const recorder = useRef<MediaRecorder | null>(null)
  const chunks = useRef<Blob[]>([])
  const activeAwb = useRef("")
  const lastUrl = useRef("")
  // True when the recording for the current return produced a video. Read when that return is saved.
  const videoReady = useRef(false)
  // Resolves a pending stop request once the recorder has written its last chunk.
  const stopResolver = useRef<((hasVideo: boolean) => void) | null>(null)

  useEffect(() => {
    if (status !== "recording") return
    const timer = window.setInterval(() => setSeconds((value) => value + 1), 1000)
    return () => window.clearInterval(timer)
  }, [status])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (recorder.current?.state === "recording") recorder.current.stop()
      stream.current?.getTracks().forEach((track) => track.stop())
      if (lastUrl.current) URL.revokeObjectURL(lastUrl.current)
    }
  }, [])

  // Stops the current recording, if any. Resolves once the video is stored, with whether the current return has one.
  const stopRecording = useCallback(
    () =>
      new Promise<boolean>((resolve) => {
        const current = recorder.current
        if (!current || current.state !== "recording") {
          resolve(videoReady.current)
          return
        }
        stopResolver.current = resolve
        current.stop()
      }),
    [],
  )

  const connect = useCallback(async () => {
    const seq = ++connectSeq.current
    setStatus("connecting")
    let media: MediaStream | null = null
    try {
      media = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false })
      // The page was left, recording switched off, or a newer connect started while the browser was asking:
      // release this camera stream at once.
      if (!mounted.current || !enabledRef.current || seq !== connectSeq.current) {
        media.getTracks().forEach((track) => track.stop())
        return
      }
      stream.current = media
      if (videoRef.current) {
        videoRef.current.srcObject = media
        await videoRef.current.play()
      }
      setStatus("ready")
    } catch {
      // A camera that opened but could not play is released too, so a retry never leaves tracks running.
      media?.getTracks().forEach((track) => track.stop())
      if (stream.current === media) stream.current = null
      if (videoRef.current && videoRef.current.srcObject === media) videoRef.current.srcObject = null
      if (mounted.current && seq === connectSeq.current) setStatus("error")
    }
  }, [])

  // Stops the webcam. A recording in progress is finished first, so its video is kept.
  const disconnect = useCallback(async () => {
    connectSeq.current += 1
    await stopRecording()
    stream.current?.getTracks().forEach((track) => track.stop())
    stream.current = null
    if (videoRef.current) videoRef.current.srcObject = null
    setStatus("idle")
  }, [stopRecording])

  const setEnabled = useCallback(
    (value: boolean) => {
      setEnabledState(value)
      try {
        localStorage.setItem(storageKey, String(value))
      } catch {
        // Storage blocked: the choice lasts for this page only.
      }
      if (!value) void disconnect()
    },
    [disconnect, storageKey],
  )

  // Starts recording for one return.
  const startRecording = useCallback((awb: string) => {
    if (!enabledRef.current) return
    const media = stream.current
    if (!media || !media.active) return
    if (recorder.current?.state === "recording") return
    try {
      chunks.current = []
      activeAwb.current = awb
      videoReady.current = false
      setSeconds(0)
      const next = new MediaRecorder(media, videoBitsPerSecond ? { videoBitsPerSecond } : {})
      next.ondataavailable = (event) => {
        if (event.data.size) chunks.current.push(event.data)
      }
      next.onstop = () => {
        const blob = new Blob(chunks.current, { type: next.mimeType || "video/webm" })
        if (blob.size && onMediaRef.current) {
          onMediaRef.current(blob, activeAwb.current)
        } else if (blob.size) {
          videoReady.current = true
          if (lastUrl.current) URL.revokeObjectURL(lastUrl.current)
          lastUrl.current = URL.createObjectURL(blob)
          setHasLastVideo(true)
          setLastAwb(activeAwb.current)
          setSavedCount((count) => count + 1)
        }
        setStatus("ready")
        setSeconds(0)
        const resolve = stopResolver.current
        stopResolver.current = null
        resolve?.(videoReady.current)
      }
      recorder.current = next
      next.start(1000)
      setStatus("recording")
    } catch {
      setStatus("error")
    }
  }, [videoBitsPerSecond])

  // A new return: finish the previous recording, forget its photos and start recording this one.
  const beginReturn = useCallback(
    async (awb: string) => {
      // Cleared first, even with recording off, so photos of an earlier parcel are never counted for this one if the
      // camera is switched back on during its verification.
      photosRef.current = []
      setPhotos([])
      videoReady.current = false
      if (!enabledRef.current) return
      await stopRecording()
      videoReady.current = false
      startRecording(awb)
    },
    [startRecording, stopRecording],
  )

  const capturePhoto = useCallback((label = "") => {
    const video = videoRef.current
    if (!video || !video.videoWidth) return
    const canvas = document.createElement("canvas")
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
    canvas.getContext("2d")?.drawImage(video, 0, 0)
    if (onMediaRef.current) {
      canvas.toBlob((blob) => blob && onMediaRef.current?.(blob, label), "image/jpeg", 0.86)
      return
    }
    setPhotos((list) => [...list, canvas.toDataURL("image/jpeg", 0.86)].slice(-4))
  }, [])

  // What a save reports about evidence for the current return.
  const evidence = useCallback(
    () => ({
      photoCount: enabledRef.current ? photosRef.current.length : 0,
      hasVideo: enabledRef.current && (recorder.current?.state === "recording" || videoReady.current),
    }),
    [],
  )

  const recordingTime = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`

  return {
    enabled,
    setEnabled,
    status,
    seconds,
    recordingTime,
    photos,
    savedCount,
    lastAwb,
    hasLastVideo,
    videoRef,
    activeAwb,
    connect,
    disconnect,
    stopRecording,
    beginReturn,
    capturePhoto,
    evidence,
  }
}

export type EvidenceCamera = ReturnType<typeof useEvidenceCamera>
