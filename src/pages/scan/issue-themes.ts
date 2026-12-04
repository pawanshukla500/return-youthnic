// Names, colours and order of the issue buttons on the scan bench. The codes and stored labels come from the server.
import type { IssueCategory } from "../../types"

// Short names for the bench. The code and the stored label stay as they are.
const CHIP_LABEL: Record<string, string> = {
  no_issue: "Normal Return",
  iron_send: "Iron Send",
  damaged_product: "Damaged",
  missing_component: "Missing Item",
  wrong_product: "Wrong Product",
  sku_change: "SKU Change",
  size_change: "Size Change",
  other_issue: "Other",
}
const CHIP_ORDER = ["no_issue", "iron_send", "damaged_product", "wrong_product", "missing_component", "sku_change", "size_change", "other_issue"]

const FREQUENCY_STORAGE_KEY = "return_scan_issue_frequency"

// High baseline scores keep the usual order: No Issue first, Iron Send second, Damaged third, and so on.
const BASELINE_FREQUENCIES: Record<string, number> = {
  no_issue: 100000,
  iron_send: 50000,
  damaged_product: 40000,
  wrong_product: 30000,
  missing_component: 20000,
  sku_change: 15000,
  size_change: 10000,
  other_issue: 5000,
}

function issueFrequency(code: string): number {
  try {
    const raw = localStorage.getItem(FREQUENCY_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, number>
      if (typeof parsed[code] === "number") return (BASELINE_FREQUENCIES[code] ?? 0) + parsed[code]
    }
  } catch {
    // Storage blocked or corrupt: the baseline order still applies.
  }
  return BASELINE_FREQUENCIES[code] ?? 0
}

export function recordIssueUsage(code: string) {
  if (!code) return
  try {
    const raw = localStorage.getItem(FREQUENCY_STORAGE_KEY)
    const counts: Record<string, number> = raw ? JSON.parse(raw) : {}
    counts[code] = (counts[code] ?? 0) + 1
    localStorage.setItem(FREQUENCY_STORAGE_KEY, JSON.stringify(counts))
  } catch {
    // Storage blocked: the order simply does not learn.
  }
}

export type CategoryTheme = { primary: string; soft: string; border: string; text: string }

// Clear emerald, Iron Send blue, Damaged crimson, Wrong amber, Missing rose, SKU Change purple, Size Change teal, Other slate.
const CATEGORY_THEMES: Record<string, CategoryTheme> = {
  no_issue: { primary: "#059669", soft: "#ecfdf5", border: "#a7f3d0", text: "#065f46" },
  iron_send: { primary: "#2563eb", soft: "#eff6ff", border: "#bfdbfe", text: "#1d4ed8" },
  damaged_product: { primary: "#dc2626", soft: "#fef2f2", border: "#fecaca", text: "#b91c1c" },
  wrong_product: { primary: "#d97706", soft: "#fffbeb", border: "#fde68a", text: "#b45309" },
  missing_component: { primary: "#e11d48", soft: "#fff1f2", border: "#fecdd3", text: "#be123c" },
  sku_change: { primary: "#7c3aed", soft: "#f5f3ff", border: "#ddd6fe", text: "#6d28d9" },
  size_change: { primary: "#0d9488", soft: "#f0fdfa", border: "#99f6e4", text: "#0f766e" },
  other_issue: { primary: "#475569", soft: "#f8fafc", border: "#cbd5e1", text: "#334155" },
}
const FALLBACK_THEME: CategoryTheme = { primary: "#0284c7", soft: "#f0f9ff", border: "#bae6fd", text: "#0369a1" }

export function categoryTheme(code: string): CategoryTheme {
  return CATEGORY_THEMES[code] ?? FALLBACK_THEME
}

// CSS custom properties for one category, so buttons and steppers share one colour rule in scan.css.
export function themeStyle(code: string): Record<string, string> {
  const theme = categoryTheme(code)
  return { "--cat": theme.primary, "--cat-soft": theme.soft, "--cat-border": theme.border, "--cat-text": theme.text }
}

export function chipLabel(category: IssueCategory): string {
  return CHIP_LABEL[category.code] ?? category.label
}

export function orderedCategories(categories: IssueCategory[]): IssueCategory[] {
  return [...categories].sort((a, b) => {
    if (a.isClear && !b.isClear) return -1
    if (!a.isClear && b.isClear) return 1
    const freqA = issueFrequency(a.code)
    const freqB = issueFrequency(b.code)
    if (freqB !== freqA) return freqB - freqA
    const rankA = CHIP_ORDER.indexOf(a.code)
    const rankB = CHIP_ORDER.indexOf(b.code)
    const orderA = rankA === -1 ? CHIP_ORDER.length : rankA
    const orderB = rankB === -1 ? CHIP_ORDER.length : rankB
    if (orderA !== orderB) return orderA - orderB
    return a.label.localeCompare(b.label)
  })
}
