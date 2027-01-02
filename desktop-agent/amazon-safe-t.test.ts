import { describe, it } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { Window } from "happy-dom"
import type { JobExecutionBundle } from "./src/agent-client.js"
import type { SupplierBrowserApi } from "./src/browser-adapter.js"
import {
  AMAZON_DESCRIPTION_LIMIT,
  AMAZON_NOT_DEBITED,
  AMAZON_SIGN_OFF,
  AmazonAutomation,
  amazonClaimText,
  amazonDamageText,
  amazonMissingText,
  amazonSubReason,
  normalizeSafeTStatus,
  parseSafeTList,
  SAFET_LIST_URL,
  SAFET_WIZARD_URL,
} from "./src/marketplaces/amazon.js"

// Synthetic values. An Amazon order number must keep Amazon's 3-7-7 digit shape, so it is an all-nines/zeros one.
const ORDER = "999-0000000-0000001"
const OTHER_ORDER = "999-0000000-0000002"
const AWB = "SYN-AWB-0001"
const SKU = "SYN-KURTI-01"
const TITLE = "SYN Women's Linen Floral Print Kurti With Salwar Set"
const NEW_ID = "9990000000001-1-1"
const WRONG = "I received different item/ empty box"

function makeJob(requireApproval: boolean, overrides: Partial<JobExecutionBundle["claim"]> = {}): JobExecutionBundle {
  return {
    jobId: 801,
    claimId: 990,
    stage: "downloading_media",
    claimStatus: "ready_for_claim",
    marketplace: "Amazon",
    accountName: "Amazon",
    portalUrl: SAFET_LIST_URL,
    credentials: { username: "", password: "", authState: {} },
    automationMode: requireApproval ? "assisted" : "autonomous",
    requireApprovalBeforeSubmit: requireApproval,
    claim: {
      orderNumber: ORDER,
      subOrderId: "",
      trackingId: AWB,
      packetId: "",
      packetState: "Unknown",
      marketplaceIssueCode: "wrong_return",
      sku: SKU,
      customerName: "SYN Customer",
      totalPrice: 499,
      claimReason: "Wrong / Different Item Returned",
      claimTitle: "SYN wrong item",
      claimDescription: "SYN description",
      claimContent: "",
      remarks: "",
      returnType: "Customer Return",
      affectedQuantity: 1,
      ...overrides,
    },
    evidenceFiles: [],
  }
}

const PHOTOS = new Map<string, string[]>([
  ["return_contents", ["/SYN/contents-1.jpg", "/SYN/contents-2.jpg"]],
  ["return_package_with_shipping_label", ["/SYN/label-1.jpg"]],
])

type Item = { title: string; eligible?: boolean; note?: string; max?: number; asin?: string }
type Found = { orderId: string; items: Item[] }
type Row = { orderId: string; status: string; claimId: string; reason: string }
type SiteOptions = {
  list?: Row[]
  byTracking?: Record<string, Found>
  byOrder?: Record<string, Found>
  /** After a search the list shows neither rows nor Amazon's "no results" line (still loading). */
  listNeverSettles?: boolean
  photoNeverShows?: boolean
  /** What the list or wizard shows instead: Amazon's sign-in (read live: a signed-out /safet-claims goes to /ap/signin), the public sell.amazon.* site, or a page with no navigation yet. */
  listShows?: "signin" | "public" | "loading"
  wizardShows?: "signin" | "public" | "loading"
  /** The SAFE-T Claim ID Amazon lists after Submit; undefined: the list shows nothing new. */
  newClaimId?: string
  /** One ID per Submit, for a return that files more than one claim. */
  newClaimIds?: string[]
  /** The item rows, or the summary's declaration, are drawn after the rest of their page. */
  rowsLate?: boolean
  declarationLate?: boolean
}

/** A stand-in for Seller Central's SAFE-T pages as read live on 2026-12-12: Katal parts with open shadow roots, changed in place. */
function amazonSite(options: SiteOptions) {
  const window = new Window({ url: SAFET_LIST_URL })
  const W = window as unknown as Record<string, any>
  // The desktop project has no DOM types; happy-dom's document is used loosely here.
  const doc: any = window.document
  ;(W.HTMLElement.prototype as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, width: 100, height: 20, right: 100, bottom: 20 })
  const fire = (el: any, type: string) => el.dispatchEvent(new W.Event(type, { bubbles: true, composed: true }))
  W.customElements.define("kat-option", class extends W.HTMLElement {})
  W.customElements.define("kat-alert", class extends W.HTMLElement {})
  W.customElements.define("kat-link", class extends W.HTMLElement {})
  W.customElements.define("kat-dropdown", class extends W.HTMLElement {
    value = ""
    private list: Array<{ name: string; value: string }> = []
    constructor() { super(); this.attachShadow({ mode: "open" }) }
    get options() { return this.list }
    set options(list: Array<{ name: string; value: string }>) {
      this.list = list
      this.shadowRoot.innerHTML = ""
      for (const option of list) {
        const el = W.document.createElement("kat-option")
        el.setAttribute("value", option.value)
        el.textContent = option.name
        el.addEventListener("click", () => { this.value = option.value; fire(this, "change") })
        this.shadowRoot.appendChild(el)
      }
    }
  })
  W.customElements.define("kat-input", class extends W.HTMLElement {
    constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = "<input>" }
    get value() { return this.shadowRoot.querySelector("input").value }
  })
  W.customElements.define("kat-textarea", class extends W.HTMLElement {
    constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = "<textarea></textarea>" }
    get value() { return this.shadowRoot.querySelector("textarea").value }
  })
  W.customElements.define("kat-radiobutton", class extends W.HTMLElement {
    checked = false
    constructor() { super(); this.addEventListener("click", () => { for (const r of W.document.querySelectorAll("kat-radiobutton")) r.checked = r === this; fire(this, "change") }) }
  })
  W.customElements.define("kat-checkbox", class extends W.HTMLElement {
    checked = false
    constructor() {
      super()
      this.attachShadow({ mode: "open" }).innerHTML = '<div role="checkbox" aria-checked="false"></div>'
      this.shadowRoot.firstChild.addEventListener("click", () => {
        if (this.hasAttribute("disabled")) return
        this.checked = !this.checked
        // Katal redraws its shadow part on its next update, after the click returns.
        queueMicrotask(() => this.shadowRoot.firstChild.setAttribute("aria-checked", String(this.checked)))
        fire(this, "change")
      })
    }
  })
  W.customElements.define("kat-button", class extends W.HTMLElement {})

  const state = { claims: [...(options.list || [])], found: null as Found | null, submitted: 0, uploads: [] as string[], visited: [] as string[], searches: [] as string[], picked: [] as string[], texts: [] as string[] }
  const nav = '<div id="sc-navbar-container">Menu SYN-Store India<nav style="display:none"><a href="/sign-out">Log out</a></nav></div>'
  const button = (label: string, onClick: () => void, disabled = false) => {
    const b = doc.createElement("kat-button")
    b.setAttribute("label", label)
    if (disabled) b.setAttribute("disabled", "true")
    b.addEventListener("click", () => { if (!b.hasAttribute("disabled")) onClick() })
    return b
  }
  const enable = (label: string, on: boolean) => {
    const b = doc.querySelector(`kat-button[label="${label}"]`)
    if (on) b?.removeAttribute("disabled")
    else b?.setAttribute("disabled", "true")
  }
  const rowText = (r: Row) =>
    `Order ID: ${r.orderId}\tTue, Dec 08, 2026, 01:31 pm\t${r.status}\nProduct:\t${TITLE}\nQuantity:\t1\nClaim Amount:\t₹0.00\nSAFE-T Claim ID:\t${r.claimId}\nWarehouseId:\tSYN\nReason:\t${r.reason}\nSee more\n`

  const showList = () => {
    doc.body.innerHTML = `${nav}<h1>Manage SAFE-T Claims</h1><select id="date-filter-value-dropdown"><option value="30" selected>Last 30 days</option><option value="90">Last 90 days</option></select><input id="list-claims-search-panel-input" type="search"><span class="a-button"><input type="submit"><span>Search</span></span><div id="results"></div>`
    const results = doc.getElementById("results")!
    const show = (query: string) => {
      const rows = query ? state.claims.filter((r) => r.orderId === query || r.claimId === query) : state.claims
      results.innerHTML = ""
      if (query && options.listNeverSettles) return
      if (!rows.length) results.textContent = "Your search did not find any results."
      // One block per line: the live list's table gives innerText one line per row of cells, tab-separated.
      for (const r of rows) {
        for (const line of rowText(r).split("\n").filter(Boolean)) {
          const div = doc.createElement("div")
          div.textContent = line
          results.appendChild(div)
        }
      }
    }
    show("")
    doc.querySelector(".a-button input")!.addEventListener("click", () => {
      const query = doc.getElementById("list-claims-search-panel-input").value
      state.searches.push(query)
      show(query)
    })
  }

  const showChannel = () => {
    doc.body.innerHTML = `${nav}<h1>File a SAFE-T Claim</h1>`
    const dd = doc.createElement("kat-dropdown") as any
    dd.className = "ClaimTypeDropdown"
    doc.body.appendChild(dd)
    dd.options = [{ name: "Easy Ship/ Self Ship/ Seller Flex", value: "SAFET" }, { name: "Fee related disputes", value: "FEE_RELATED_DISPUTES" }]
    dd.addEventListener("change", () => enable("Next", dd.value === "SAFET"))
    doc.body.appendChild(button("Next", showLookup, true))
  }

  const showLookup = () => {
    doc.body.innerHTML = `${nav}<h1>File a SAFE-T Claim</h1>`
    for (const [value, name] of [["orderId", "Order ID"], ["trackingId", "Tracking ID"], ["returnId", "RMA ID"]]) {
      const r = doc.createElement("kat-radiobutton") as any
      r.setAttribute("value", value)
      r.setAttribute("name", name)
      r.checked = value === "orderId"
      // The default keeps its checked attribute after another radio is chosen (only the property changes).
      if (value === "orderId") r.setAttribute("checked", "")
      doc.body.appendChild(r)
    }
    const box = doc.createElement("kat-input")
    box.setAttribute("placeholder", "Order ID")
    doc.body.appendChild(box)
    doc.body.appendChild(button("Check Eligibility", () => {
      const kind = (Array.from(doc.querySelectorAll("kat-radiobutton")) as any[]).find((r) => r.checked)?.getAttribute("value")
      const found = (kind === "trackingId" ? options.byTracking : options.byOrder)?.[(box as any).value]
      // Amazon answers after a moment: until then the page keeps what it showed (an earlier miss's alert included).
      if (found && doc.querySelector("kat-alert")) {
        setTimeout(() => { state.found = found; showItems() }, 20)
        return
      }
      if (!found) {
        const alert = doc.createElement("kat-alert")
        alert.setAttribute("description", "SYN: no order matches what you entered.")
        doc.body.appendChild(alert)
        return
      }
      state.found = found
      showItems()
    }))
  }

  const showItems = () => {
    const found = state.found!
    doc.body.innerHTML = `${nav}<h1>File a SAFE-T Claim</h1><div>Order ID : <kat-link href="/orders-v3/order/${found.orderId}" label="${found.orderId}"></kat-link></div><p>Select the ASIN and enter quantity for which you want to file a SAFE-T claim</p>`
    const draw = () => {
    for (const item of found.items) {
      const row = doc.createElement("div")
      row.innerHTML = `<kat-checkbox class="QuantityCheckbox"${item.eligible === false ? ' disabled="true"' : ""}></kat-checkbox><div>${item.title}</div>${item.note ? `<div>${item.note}</div>` : ""}<div>Enter Quantity</div><div>Max Allowed : ${item.max ?? 1}</div><kat-input type="number" max="${item.max ?? 1}"${item.eligible === false ? ' disabled="true"' : ""}></kat-input>`
      ;(row.querySelector("kat-input") as any).shadowRoot.querySelector("input").value = "1"
      row.querySelector("kat-checkbox")!.addEventListener("change", () => enable("Next", Boolean(doc.querySelector("kat-checkbox"))))
      doc.body.appendChild(row)
    }
    // The reason step names the ASIN of the row that was ticked (the rows themselves show none).
    doc.body.appendChild(button("Next", () => {
      const ticked = (Array.from(doc.querySelectorAll("kat-checkbox.QuantityCheckbox")) as any[]).findIndex((box) => box.checked)
      showReason(found.items[ticked]?.asin)
    }, true))
    }
    if (options.rowsLate) setTimeout(draw, 5)
    else draw()
  }

  // Every sub-reason SAFE-T offered live on 2026-12-12 under these three reasons.
  const SUBS: Record<string, Array<{ name: string; value: string }>> = {
    NOCOT: [{ name: "Different item received", value: "NOCOT-a" }, { name: "Empty box received", value: "NOCOT-b" }, { name: "Fake/ replica/ counterfeit item received", value: "NOCOT-c" }],
    ADMGD: ["a", "b", "c", "d", "e", "f"].map((x) => ({ name: `SYN damage ${x}`, value: `ADMGD-${x}` })),
    MSNG: ["a", "b", "c"].map((x) => ({ name: `SYN missing ${x}`, value: `MSNG-${x}` })),
  }
  const showReason = (asin = "B0SYNTEST1") => {
    doc.body.innerHTML = `${nav}<h1>File a SAFE-T Claim</h1><p>File a SAFE-T Claim for ${asin}</p>`
    const reason = doc.createElement("kat-dropdown") as any
    reason.className = "reasonDropdown"
    reason.setAttribute("placeholder", "Select Claim Reason")
    const sub = doc.createElement("kat-dropdown") as any
    sub.setAttribute("placeholder", "Select Claim Sub-Reason")
    doc.body.append(reason, sub)
    reason.options = [{ name: "I received damaged/ used item", value: "ADMGD" }, { name: WRONG, value: "NOCOT" }, { name: "I received item with missing parts/ accessories or incorrect quantity", value: "MSNG" }]
    reason.addEventListener("change", () => { sub.options = SUBS[reason.value] || []; sub.value = ""; enable("Next", false) })
    sub.addEventListener("change", () => enable("Next", Boolean(reason.value && sub.value)))
    doc.body.appendChild(button("Next", () => { state.picked = [reason.value, sub.value]; showPhotos() }, true))
  }

  const showPhotos = () => {
    doc.body.innerHTML = `${nav}<h1>File a SAFE-T Claim</h1><div><p>Photographs of product, shipping label, serial number (for electronics) *</p><a href="#"><img alt="Sample" src="sample.png"></a><div class="ImageUploadView"><input type="file"><div class="thumbs"></div></div></div>`
    doc.body.appendChild(button("Next", showSummary, true))
  }

  const showSummary = () => {
    const found = state.found!
    doc.body.innerHTML = `${nav}<h1>File a SAFE-T Claim</h1><div>Order ID : <kat-link href="/orders-v3/order/${found.orderId}" label="${found.orderId}"></kat-link></div><p>Additional information</p><kat-textarea></kat-textarea>`
    const declare = () => {
      const line = doc.createElement("div")
      line.innerHTML = '<kat-checkbox class="declaration"></kat-checkbox><span>I confirm that the above mentioned details are true and that any mis-statement may lead to suspension of my selling privileges</span>'
      doc.body.appendChild(line)
      line.querySelector("kat-checkbox")!.addEventListener("change", () => enable("Submit SAFE-T Claim", true))
    }
    if (options.declarationLate) setTimeout(declare, 5)
    else declare()
    doc.body.appendChild(button("Submit SAFE-T Claim", () => {
      state.submitted++
      state.texts.push((doc.querySelector("kat-textarea") as any).value)
      const newId = options.newClaimIds?.[state.submitted - 1] ?? options.newClaimId
      if (newId) state.claims.push({ orderId: found.orderId, status: "Under Investigation", claimId: newId, reason: WRONG })
      doc.body.innerHTML = `${nav}<p>Your SAFE-T claim has been submitted.</p>`
    }, true))
  }

  const browser = {
    profileDirectory: "SYN-profile",
    connectToPage: async () => undefined,
    send: async () => undefined,
    navigate: async (url: string) => {
      state.visited.push(new URL(url).pathname)
      const wizard = url.startsWith(SAFET_WIZARD_URL)
      const shows = wizard ? options.wizardShows : options.listShows
      W.happyDOM.setURL(shows === "signin" ? "https://sellercentral.amazon.in/ap/signin?SYN=1" : shows === "public" ? "https://sell.amazon.in/?SYN=1" : url)
      if (shows === "signin") doc.body.innerHTML = "<form><input type='email'><input type='password'><input type='submit' value='Sign in'></form>"
      else if (shows === "public") doc.body.innerHTML = "<a href='/signin'>Log in</a><a>Start selling</a>"
      else if (shows === "loading") doc.body.innerHTML = "<div>SYN still loading</div>"
      else if (wizard) showChannel()
      else showList()
    },
    evaluate: async <T,>(script: string) => W.eval(script) as T,
    captureScreenshot: async (output: string) => output,
    detectCaptchaOrOtp: async () => ({ challengeDetected: false }),
    // One timer tick per wait, so the page's own delayed answers can arrive between reads.
    delay: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
    humanType: async () => { throw new Error("the SAFE-T filer types through page scripts") },
    humanClick: async () => { throw new Error("the SAFE-T filer clicks through page scripts") },
    clickByTextIncludes: async () => false,
    clickByExactText: async () => false,
    clickVisibleLabel: async () => false,
    clickLabelInDom: async () => ({ clicked: false, href: "" }),
    uploadViaChooser: async () => false,
    setFileInputFiles: async (selector: string, files: string[]) => {
      const input = doc.querySelector(selector)
      if (!input || files.length !== 1) return false
      state.uploads.push(path.basename(files[0]))
      if (!options.photoNeverShows) {
        const img = doc.createElement("img")
        img.setAttribute("src", `blob:${files[0]}`)
        doc.querySelector(".thumbs")!.appendChild(img)
        enable("Next", true)
      }
      return true
    },
    close: async () => undefined,
  } as unknown as SupplierBrowserApi
  return { browser, state, doc }
}

function filer(site: ReturnType<typeof amazonSite>, job: JobExecutionBundle, recorded: (checkpoint: string) => boolean = () => true) {
  const checkpoints: string[] = []
  const automation = new AmazonAutomation(site.browser, job, PHOTOS, "/SYN-work")
  automation.setProgressReporter(async (checkpoint) => {
    checkpoints.push(checkpoint)
    if (!recorded(checkpoint)) throw new Error("SYN: server did not record it")
  })
  return { automation, checkpoints }
}

const ELIGIBLE: Found = { orderId: ORDER, items: [{ title: TITLE, max: 1 }] }
const DAMAGE = { subReason: "ADMGD-b", observedCondition: "SYN scratch across the front panel.", missingParts: [], amount: "", amountBasis: "" }
const MISSING = {
  subReason: "MSNG-a",
  observedCondition: "",
  missingParts: [{ part: "SYN-Dupatta", quantity: 1, amount: "350.00" }, { part: "SYN-Bottom", quantity: 2, amount: "200.50" }],
  amount: "550.50",
  amountBasis: "the price per part set for these components",
}

describe("Amazon SAFE-T filer on the live wizard's shape", () => {
  it("files a wrong-item claim: Tracking ID lookup, the item, reasons, each photo, the text, then reads the SAFE-T Claim ID", async () => {
    const site = amazonSite({ byTracking: { [AWB]: ELIGIBLE }, newClaimId: NEW_ID })
    const { automation, checkpoints } = filer(site, makeJob(false))
    const result = await automation.execute("prepare")
    assert.equal(result.stage, "completed", result.manualActionReason)
    assert.equal(result.marketplaceClaimId, NEW_ID)
    assert.equal(site.state.submitted, 1)
    assert.deepEqual(site.state.uploads, ["contents-1.jpg", "contents-2.jpg", "label-1.jpg"], "every photo, one at a time, contents first")
    assert.ok(checkpoints.indexOf("submitting_clicked") > checkpoints.indexOf("details_filled"), "the submit step is recorded after filling")
    assert.equal(checkpoints.at(-1), "ticket_extracted")
    assert.deepEqual(site.state.searches, [ORDER, ORDER], "the list is searched before filing and after Submit")
  })

  it("an account that needs approval stops on the summary: everything filled, the declaration not ticked, nothing submitted", async () => {
    const site = amazonSite({ byTracking: { [AWB]: ELIGIBLE } })
    const { automation } = filer(site, makeJob(true))
    const result = await automation.execute("prepare")
    assert.equal(result.stage, "prepared")
    assert.equal(site.state.submitted, 0)
    const area = site.doc.querySelector("kat-textarea") as any
    assert.equal(area.value, amazonClaimText({ orderId: ORDER, sku: SKU, awb: AWB, shippedItem: TITLE }))
    assert.equal((site.doc.querySelector("kat-checkbox.declaration") as any).checked, false)
  })

  // The list shows no AWB, so a listed claim cannot be tied to this return: another return of the same order, or the
  // denied claim a Reclaim follows, would otherwise be recorded as this one.
  for (const [what, row] of [
    ["a claim with this claim's reason", { orderId: ORDER, status: "Granted", claimId: "9990000000002-1-1", reason: WRONG }],
    ["a denied claim (a Reclaim)", { orderId: ORDER, status: "Denied", claimId: "9990000000003-1-1", reason: WRONG }],
    ["a claim with another reason", { orderId: ORDER, status: "Granted", claimId: "9990000000004-1-1", reason: "Not received in original condition" }],
  ] as const) {
    it(`${what} already listed for the order stops for a person: never taken as this one, never filed again`, async () => {
      const site = amazonSite({ list: [row], byTracking: { [AWB]: ELIGIBLE }, newClaimId: NEW_ID })
      const result = await filer(site, makeJob(false)).automation.execute("prepare")
      assert.equal(result.stage, "manual_intervention_required")
      assert.equal(result.checkpoint, "safet_claims_existing")
      assert.equal(result.marketplaceClaimId, undefined)
      assert.match(String(result.manualActionReason), new RegExp(row.claimId))
      assert.equal(site.state.submitted, 0)
      assert.ok(!site.state.visited.includes("/safet-claims/create-v2"), "the wizard is never opened")
    })
  }

  it("a list still loading is never read as 'no claim yet': nothing is filed", async () => {
    const site = amazonSite({ listNeverSettles: true, byTracking: { [AWB]: ELIGIBLE } })
    const result = await filer(site, makeJob(false)).automation.execute("prepare")
    assert.equal(result.stage, "failed")
    assert.equal(result.checkpoint, "safet_list_unreadable")
    assert.ok(!site.state.visited.includes("/safet-claims/create-v2"))
  })

  for (const note of ["Seller needs to be debited to be eligible to file SAFE-T claim", "Order is not eligible for SAFE-T claim since your account has not yet been charged a refund for this item"]) {
    it(`Amazon not having charged the refund yet is a wait, not a refusal ("${note.slice(0, 30)}…")`, async () => {
      const site = amazonSite({ byTracking: { [AWB]: { orderId: ORDER, items: [{ title: TITLE, eligible: false, note }] } } })
      const result = await filer(site, makeJob(false)).automation.execute("prepare")
      assert.equal(result.stage, "not_eligible")
      assert.equal(result.checkpoint, "awaiting_refund_debit")
      assert.equal(site.state.submitted, 0)
    })
  }

  it("an AWB that opens another order stops for a person; nothing is filed", async () => {
    const site = amazonSite({ byTracking: { [AWB]: { orderId: OTHER_ORDER, items: [{ title: TITLE }] } } })
    const result = await filer(site, makeJob(false)).automation.execute("prepare")
    assert.equal(result.checkpoint, "order_mismatch")
    assert.equal(site.state.submitted, 0)
  })

  it("when Amazon finds nothing for the AWB, the Order ID is tried once", async () => {
    const site = amazonSite({ byOrder: { [ORDER]: ELIGIBLE }, newClaimId: NEW_ID })
    const result = await filer(site, makeJob(false)).automation.execute("prepare")
    assert.equal(result.stage, "completed", result.manualActionReason)
    assert.equal(result.marketplaceClaimId, NEW_ID)
  })

  for (const [issue, reason, sub, says] of [
    ["empty_box", "NOCOT", "NOCOT-b", /was an empty package/],
    ["fake_product", "NOCOT", "NOCOT-c", /fake or counterfeit item/],
    ["item_not_received", "MSNG", "MSNG-b", /was not in the returned parcel/],
    ["shortage_in_return", "MSNG", "MSNG-c", /full quantity/],
  ] as const) {
    it(`a claim a person marked ${sub} is filed under it, with its own statement`, async () => {
      const site = amazonSite({ byTracking: { [AWB]: ELIGIBLE }, newClaimId: NEW_ID })
      const result = await filer(site, makeJob(false, { marketplaceIssueCode: issue })).automation.execute("prepare")
      assert.equal(result.stage, "completed", result.manualActionReason)
      assert.deepEqual(site.state.picked, [reason, sub])
      assert.match(site.state.texts[0], says)
    })
  }

  it("rows drawn after the order number are waited for, never read as not eligible", async () => {
    const site = amazonSite({ byTracking: { [AWB]: ELIGIBLE }, newClaimId: NEW_ID, rowsLate: true })
    const result = await filer(site, makeJob(false)).automation.execute("prepare")
    assert.equal(result.stage, "completed", result.manualActionReason)
  })

  it("an order that never shows its rows is tried again, not refused", async () => {
    const site = amazonSite({ byTracking: { [AWB]: { orderId: ORDER, items: [] } } })
    const result = await filer(site, makeJob(false)).automation.execute("prepare")
    assert.equal(result.stage, "failed")
    assert.equal(result.checkpoint, "safet_items_unread")
  })

  it("a declaration drawn after the summary's text box is waited for", async () => {
    const site = amazonSite({ byTracking: { [AWB]: ELIGIBLE }, newClaimId: NEW_ID, declarationLate: true })
    const result = await filer(site, makeJob(false)).automation.execute("prepare")
    assert.equal(result.stage, "completed", result.manualActionReason)
  })

  it("a claim of another item of the order does not stop this one, and its ID is not recorded here", async () => {
    const other = "9990000000021-1-1"
    const site = amazonSite({ list: [{ orderId: ORDER, status: "Granted", claimId: other, reason: WRONG }], byTracking: { [AWB]: ELIGIBLE }, newClaimId: NEW_ID })
    const result = await filer(site, makeJob(false, { otherItemClaimIds: [other] })).automation.execute("prepare")
    assert.equal(result.stage, "completed", result.manualActionReason)
    assert.equal(result.marketplaceClaimId, NEW_ID)
  })

  it("an order with two items waits for a person to pick the item", async () => {
    const site = amazonSite({ byTracking: { [AWB]: { orderId: ORDER, items: [{ title: TITLE }, { title: `${TITLE} SYN second` }] } } })
    const result = await filer(site, makeJob(false)).automation.execute("prepare")
    assert.equal(result.checkpoint, "item_ambiguous")
    assert.equal(site.state.submitted, 0)
  })

  for (const [what, claim] of [
    ["a damaged return with no damage option", { marketplaceIssueCode: "damaged_return" }],
    ["a used return with no observed condition", { marketplaceIssueCode: "used_product", safeT: { ...DAMAGE, observedCondition: " " } }],
    ["a damaged return with a missing-part sub-reason", { marketplaceIssueCode: "damaged_return", safeT: { ...DAMAGE, subReason: "MSNG-a" } }],
    ["a missing-part return with no parts", { marketplaceIssueCode: "missing_items", safeT: { ...MISSING, missingParts: [] } }],
    ["a missing-part return with no amount", { marketplaceIssueCode: "missing_items", safeT: { ...MISSING, amount: "" } }],
    ["a missing-part return with no basis", { marketplaceIssueCode: "missing_items", safeT: { ...MISSING, amountBasis: "" } }],
  ] as Array<[string, Partial<JobExecutionBundle["claim"]>]>) {
    it(`${what} is not filed: a person records it on the phone, and no page is opened`, async () => {
      const site = amazonSite({ byTracking: { [AWB]: ELIGIBLE } })
      const result = await filer(site, makeJob(false, claim)).automation.execute("prepare")
      assert.equal(result.checkpoint, "safet_details_missing")
      assert.deepEqual(site.state.visited, [])
    })
  }

  it("an issue with no SAFE-T reason still waits for a person", async () => {
    const site = amazonSite({ byTracking: { [AWB]: ELIGIBLE } })
    const result = await filer(site, makeJob(false, { marketplaceIssueCode: "non_barcode_rto" })).automation.execute("prepare")
    assert.equal(result.checkpoint, "reason_unmapped")
    assert.deepEqual(site.state.visited, [])
  })

  it("files an RTO whose barcode or LPN did not match under Different item received (owner, 2026-12-14)", async () => {
    const site = amazonSite({ byTracking: { [AWB]: ELIGIBLE }, newClaimId: NEW_ID })
    const result = await filer(site, makeJob(false, { marketplaceIssueCode: "wrong_barcode_rto" })).automation.execute("prepare")
    assert.equal(result.stage, "completed", result.manualActionReason)
    assert.equal(result.marketplaceClaimId, NEW_ID)
    assert.deepEqual(site.state.picked, ["NOCOT", "NOCOT-a"])
  })

  for (const [issue, sub] of [["damaged_return", "ADMGD-b"], ["used_product", "ADMGD-f"]] as const) {
    it(`files a ${issue.replace("_", " ")} claim under ADMGD with the phone's damage option ${sub} and the damage text`, async () => {
      const site = amazonSite({ byTracking: { [AWB]: ELIGIBLE }, newClaimId: NEW_ID })
      const result = await filer(site, makeJob(false, { marketplaceIssueCode: issue, safeT: { ...DAMAGE, subReason: sub } })).automation.execute("prepare")
      assert.equal(result.stage, "completed", result.manualActionReason)
      assert.equal(result.marketplaceClaimId, NEW_ID)
      assert.deepEqual(site.state.picked, ["ADMGD", sub])
      assert.equal(site.state.submitted, 1)
    })
  }

  it("prepares a missing-part claim under MSNG-a with the parts, amount and basis, for one unit", async () => {
    const site = amazonSite({ byTracking: { [AWB]: ELIGIBLE } })
    const result = await filer(site, makeJob(true, { marketplaceIssueCode: "missing_items", affectedQuantity: 3, safeT: MISSING })).automation.execute("prepare")
    assert.equal(result.stage, "prepared", result.manualActionReason)
    assert.deepEqual(site.state.picked, ["MSNG", "MSNG-a"])
    assert.equal((site.doc.querySelector("kat-textarea") as any).value, amazonMissingText({ orderId: ORDER, sku: SKU, awb: AWB, parts: MISSING.missingParts, amount: MISSING.amount, basis: MISSING.amountBasis }))
    assert.equal(site.state.submitted, 0)
  })

  for (const [what, max] of [["allows more than one unit", 2], ["shows no Max Allowed", 0]] as const) {
    it(`a missing-part claim on an order that ${what} waits for a person to set the quantity`, async () => {
      const site = amazonSite({ byTracking: { [AWB]: { orderId: ORDER, items: [{ title: TITLE, max }] } } })
      const result = await filer(site, makeJob(false, { marketplaceIssueCode: "missing_items", safeT: MISSING })).automation.execute("prepare")
      assert.equal(result.checkpoint, "item_quantity_unclear")
      assert.equal(site.state.submitted, 0)
    })
  }

  it("a claim text over 1,000 characters is never cut: it goes to a person before the declaration", async () => {
    const parts = Array.from({ length: 20 }, (_, i) => ({ part: `SYN long component name number ${i} `.padEnd(80, "x"), quantity: 1, amount: "" }))
    const site = amazonSite({ byTracking: { [AWB]: ELIGIBLE }, newClaimId: NEW_ID })
    const result = await filer(site, makeJob(false, { marketplaceIssueCode: "missing_items", safeT: { ...MISSING, missingParts: parts } })).automation.execute("prepare")
    assert.equal(result.checkpoint, "description_too_long")
    assert.equal(site.state.submitted, 0)
  })

  it("a photo that never shows stops the claim before Submit", async () => {
    const site = amazonSite({ byTracking: { [AWB]: ELIGIBLE }, photoNeverShows: true })
    const result = await filer(site, makeJob(false)).automation.execute("prepare")
    assert.equal(result.checkpoint, "photo_not_shown")
    assert.equal(site.state.submitted, 0)
  })

  it("Submit is never pressed when the server did not record the submit step", async () => {
    const site = amazonSite({ byTracking: { [AWB]: ELIGIBLE }, newClaimId: NEW_ID })
    const result = await filer(site, makeJob(false), (checkpoint) => checkpoint !== "submitting_clicked").automation.execute("prepare")
    assert.equal(result.checkpoint, "submit_not_recorded")
    assert.equal(site.state.submitted, 0)
  })

  it("an approved run does not press Submit either when the server refuses the submit step (the claim was resolved by hand)", async () => {
    const site = amazonSite({ byTracking: { [AWB]: ELIGIBLE }, newClaimId: NEW_ID })
    const result = await filer(site, makeJob(true), (checkpoint) => checkpoint !== "submitting_clicked").automation.execute("submit")
    assert.equal(result.checkpoint, "submit_not_recorded")
    assert.equal(site.state.submitted, 0)
  })

  it("an approved run fills the claim again, ticks the declaration and submits", async () => {
    const site = amazonSite({ byTracking: { [AWB]: ELIGIBLE }, newClaimId: NEW_ID })
    const result = await filer(site, makeJob(true)).automation.execute("submit")
    assert.equal(result.stage, "completed", result.manualActionReason)
    assert.equal(result.marketplaceClaimId, NEW_ID)
    assert.equal(site.state.submitted, 1)
  })

  it("a submitted claim that the list does not show yet goes to a person, who records it", async () => {
    const site = amazonSite({ byTracking: { [AWB]: ELIGIBLE } })
    const result = await filer(site, makeJob(false)).automation.execute("prepare")
    assert.equal(site.state.submitted, 1)
    assert.equal(result.stage, "manual_intervention_required")
    assert.equal(result.checkpoint, "ticket_id_missing")
  })

  for (const [where, options] of [
    ["Manage SAFE-T Claims", { listShows: "signin" }],
    ["File a SAFE-T Claim", { wizardShows: "signin", byTracking: { [AWB]: ELIGIBLE } }],
    ["Manage SAFE-T Claims", { listShows: "public" }],
    ["File a SAFE-T Claim", { wizardShows: "public", byTracking: { [AWB]: ELIGIBLE } }],
  ] as Array<[string, SiteOptions]>) {
    it(`Amazon's sign-in (/ap/signin with a password box, or a redirect to sell.amazon.*: ${options.listShows || options.wizardShows}) on ${where} asks a person to sign in`, async () => {
      const site = amazonSite(options)
      const result = await filer(site, makeJob(false)).automation.execute("prepare")
      assert.equal(result.loginRequired, true)
      assert.equal(result.checkpoint, "login_required")
      assert.match(String(result.manualActionReason), new RegExp(where))
      assert.equal(site.state.submitted, 0)
    })
  }

  // On a slow PC Seller Central's navigation can take longer than the 15 s wait: that is not a sign-in, so the panel is not
  // held, the session is not marked signed out, and the claim is tried again.
  for (const [where, options, checkpoint] of [
    ["Manage SAFE-T Claims", { listShows: "loading" }, "safet_list_unreadable"],
    ["File a SAFE-T Claim", { wizardShows: "loading", byTracking: { [AWB]: ELIGIBLE } }, "safet_wizard_unreadable"],
  ] as Array<[string, SiteOptions, string]>) {
    it(`${where} still loading without Seller Central's navigation or a password box is retried, not a sign-in`, async () => {
      const site = amazonSite(options)
      const result = await filer(site, makeJob(false)).automation.execute("prepare")
      assert.equal(result.checkpoint, checkpoint)
      assert.equal(result.stage, "failed")
      assert.equal(result.portalDown, true)
      assert.equal(result.loginRequired, undefined)
      assert.equal(site.state.submitted, 0)
    })
  }

  it("a ticket check on a slow Manage SAFE-T Claims page is not a sign-in; Amazon's sign-in page is", async () => {
    const slow = await filer(amazonSite({ listShows: "loading" }), makeJob(false)).automation.checkClaimStatus(NEW_ID)
    assert.equal(slow.supported && slow.loginRequired, false)
    assert.match(String(slow.supported && slow.note), /did not show its search results/)
    const signedOut = await filer(amazonSite({ listShows: "signin" }), makeJob(false)).automation.checkClaimStatus(NEW_ID)
    assert.equal(signedOut.supported && signedOut.loginRequired, true)
  })

  // An approved run's lease is 'submitting': a 'failed' there would be read as a stop after Submit, so it stops for a person.
  for (const [where, options, checkpoint] of [
    ["Manage SAFE-T Claims", { listShows: "loading" }, "safet_list_unreadable"],
    ["File a SAFE-T Claim", { wizardShows: "loading", byTracking: { [AWB]: ELIGIBLE } }, "safet_wizard_unreadable"],
  ] as Array<[string, SiteOptions, string]>) {
    it(`an approved run on a slow ${where} stops for a person and says nothing was submitted`, async () => {
      const site = amazonSite(options)
      const result = await filer(site, makeJob(true)).automation.execute("submit")
      assert.equal(result.stage, "manual_intervention_required")
      assert.equal(result.checkpoint, checkpoint)
      assert.match(String(result.manualActionReason), /Nothing was submitted; retry this claim\./)
      assert.doesNotMatch(String(result.manualActionReason), /tried again shortly/)
      assert.equal(result.loginRequired, undefined)
      assert.equal(site.state.submitted, 0)
    })
  }

  it("reads a filed claim's state from Manage SAFE-T Claims by its SAFE-T Claim ID", async () => {
    const site = amazonSite({ list: [{ orderId: ORDER, status: "Granted", claimId: NEW_ID, reason: WRONG }] })
    const status = await filer(site, makeJob(false)).automation.checkClaimStatus(NEW_ID)
    assert.deepEqual(status, { supported: true, statusText: "Granted", normalizedStatus: "approved", note: `Order ${ORDER}, ${WRONG}` })
    const missing = await filer(amazonSite({}), makeJob(false)).automation.checkClaimStatus(NEW_ID)
    assert.equal(missing.supported && missing.statusText, "")
  })
})

describe("Amazon SAFE-T helpers", () => {
  it("writes the wrong-item text from verified facts, within 1,000 characters, signed by the team", () => {
    const text = amazonClaimText({ orderId: ORDER, sku: SKU, awb: AWB, shippedItem: TITLE })
    assert.equal(
      text,
      `The return for Amazon order ${ORDER} (SKU ${SKU}, AWB ${AWB}) contained a different item from the one shipped. The item shipped was ${TITLE}. The attached photos show the returned contents and the shipping label.\n${AMAZON_SIGN_OFF}`,
    )
    assert.ok(!amazonClaimText({ orderId: ORDER, sku: SKU, awb: "", shippedItem: TITLE }).includes("AWB"), "no AWB phrase without an AWB")
    const long = amazonClaimText({ orderId: ORDER, sku: SKU, awb: AWB, shippedItem: "SYN ".repeat(400) })
    assert.ok(long.length <= AMAZON_DESCRIPTION_LIMIT, `${long.length} characters`)
    assert.ok(long.endsWith(AMAZON_SIGN_OFF))
  })

  it("writes the damaged and missing-part texts of the owner's document, amounts with two decimals", () => {
    assert.equal(
      amazonDamageText({ orderId: ORDER, sku: SKU, awb: AWB, condition: " SYN torn\nseam. ", subReason: "ADMGD-a" }),
      `The return for Amazon order ${ORDER} (SKU ${SKU}, AWB ${AWB}) showed SYN torn seam. The selected sub-reason is Product heavily damaged. The attached photos show the observed condition and shipping label.\n${AMAZON_SIGN_OFF}`,
    )
    assert.equal(
      amazonMissingText({ orderId: ORDER, sku: SKU, awb: "", parts: [{ part: "SYN-Top", quantity: 1, amount: "350" }, { part: "SYN-Belt", quantity: 2, amount: "" }], amount: "350.5", basis: "SYN basis." }),
      `The return for Amazon order ${ORDER} (SKU ${SKU}) is missing SYN-Top x1 (INR 350.00), SYN-Belt x2. We request INR 350.50 for the missing components, based on SYN basis. The attached photos show the contents received and the shipping label.\n${AMAZON_SIGN_OFF}`,
    )
  })

  it("takes a wrong item's fixed sub-reason and the phone's for the others", () => {
    assert.deepEqual(amazonSubReason("wrong_return", undefined), { subReason: "NOCOT-a", problem: "" })
    assert.deepEqual(amazonSubReason("used_product", DAMAGE), { subReason: "ADMGD-b", problem: "" })
    assert.deepEqual(amazonSubReason("missing_items", MISSING), { subReason: "MSNG-a", problem: "" })
    assert.deepEqual(amazonSubReason("missing_items", { ...MISSING, subReason: "MSNG-z" }), { subReason: "", problem: "the SAFE-T sub-reason" })
    assert.deepEqual(amazonSubReason("damaged_return", undefined), { subReason: "", problem: "the damage option, the observed condition" })
  })

  it("reads claims from the list's text", () => {
    const text = `Order ID: ${ORDER}\tTue, Dec 08, 2026, 01:31 pm\tGranted\nProduct:\t${TITLE}\nQuantity:\t1\nSAFE-T Claim ID:\t${NEW_ID}\nReason:\tNot received in original condition\nSee more\nOrder ID: ${OTHER_ORDER}\tTue, Dec 08, 2026, 01:27 pm\tAwaiting Seller Response\nProduct:\tSYN other\nQuantity:\t2\nSAFE-T Claim ID:\t9990000000004-1-1\nReason:\t${WRONG}\n`
    assert.deepEqual(parseSafeTList(text), [
      { orderId: ORDER, status: "Granted", claimId: NEW_ID, reason: "Not received in original condition" },
      { orderId: OTHER_ORDER, status: "Awaiting Seller Response", claimId: "9990000000004-1-1", reason: WRONG },
    ])
  })

  it("maps SAFE-T's claim states and its two not-charged-yet wordings", () => {
    assert.deepEqual(["Granted", "Denied", "Under Investigation", "Awaiting Seller Response", "SYN"].map(normalizeSafeTStatus), ["approved", "rejected", "under_review", "under_review", ""])
    assert.ok(AMAZON_NOT_DEBITED.test("Seller needs to be debited to be eligible to file SAFE-T claim"))
    assert.ok(AMAZON_NOT_DEBITED.test("Order is not eligible for SAFE-T claim since your account has not yet been charged a refund for this"))
    assert.ok(!AMAZON_NOT_DEBITED.test("Order is not eligible for SAFE-T claim: claim window closed"))
  })
})

describe("Amazon SAFE-T on a return of two items: one claim per item", () => {
  const GREEN = { asin: "B0SYNGREEN", sku: "SYN-GREEN", name: "SYN green set", maxQuantity: 1, issueCode: "wrong_return", quantity: 1, claimId: "" }
  const MAROON = { asin: "B0SYNMAROO", sku: "SYN-MAROON", name: "SYN maroon set", maxQuantity: 1, issueCode: "item_not_received", quantity: 1, claimId: "" }
  const ID1 = "9990000000011-1-1"
  const ID2 = "9990000000012-1-1"
  // SAFE-T lists the rows in the other order, so the first row tried for the green item is the maroon one.
  const BOTH: Found = { orderId: ORDER, items: [{ title: "SYN maroon listing", asin: MAROON.asin }, { title: "SYN green listing", asin: GREEN.asin }] }
  const two = (items: NonNullable<JobExecutionBundle["claim"]["safeTItems"]>) => makeJob(false, { marketplaceIssueCode: "wrong_barcode_rto", safeTItems: items })

  function filing(site: ReturnType<typeof amazonSite>, job: JobExecutionBundle) {
    const filedItems: Array<{ asin: string; claimId: string }> = []
    const automation = new AmazonAutomation(site.browser, job, PHOTOS, "/SYN-work")
    automation.setProgressReporter(async (_checkpoint, _message, extra) => {
      if (extra?.safetItem) filedItems.push(extra.safetItem)
    })
    return { automation, filedItems }
  }

  it("files the wrong item and then the one not received, each on the row that names its ASIN, reporting each ID", async () => {
    const site = amazonSite({ byTracking: { [AWB]: BOTH }, newClaimIds: [ID1, ID2] })
    const { automation, filedItems } = filing(site, two([GREEN, MAROON]))
    const result = await automation.execute("prepare")
    assert.equal(result.stage, "completed", result.manualActionReason)
    assert.equal(result.marketplaceClaimId, `${ID1}, ${ID2}`)
    assert.equal(site.state.submitted, 2)
    assert.deepEqual(filedItems, [{ asin: GREEN.asin, claimId: ID1 }, { asin: MAROON.asin, claimId: ID2 }])
    assert.deepEqual(site.state.texts, [
      amazonClaimText({ orderId: ORDER, sku: GREEN.sku, awb: AWB, shippedItem: "SYN green listing" }),
      amazonClaimText({ orderId: ORDER, sku: MAROON.sku, awb: AWB, shippedItem: "SYN maroon listing", subReason: "MSNG-b" }),
    ])
    assert.deepEqual(site.state.picked, ["MSNG", "MSNG-b"])
  })

  it("with approval on, each item is approved on its own: an approval never files a form nobody saw", async () => {
    const site = amazonSite({ byTracking: { [AWB]: BOTH }, newClaimIds: [ID1, ID2] })
    const job = (items: Array<typeof GREEN>) => makeJob(true, { marketplaceIssueCode: "wrong_barcode_rto", safeTItems: items })
    const prepared = await filing(site, job([GREEN, MAROON])).automation.execute("prepare")
    assert.equal(prepared.stage, "prepared", prepared.manualActionReason)
    assert.equal(site.state.submitted, 0)
    const approved = filing(site, job([GREEN, MAROON]))
    const second = await approved.automation.execute("submit")
    assert.equal(second.stage, "prepared", second.manualActionReason)
    assert.equal(site.state.submitted, 1, "only the item whose form was seen")
    assert.deepEqual(approved.filedItems, [{ asin: GREEN.asin, claimId: ID1 }])
    const last = await filing(site, job([{ ...GREEN, claimId: ID1 }, MAROON])).automation.execute("submit")
    assert.equal(last.stage, "completed", last.manualActionReason)
    assert.equal(last.marketplaceClaimId, `${ID1}, ${ID2}`)
    assert.equal(site.state.submitted, 2)
  })

  it("stops before Amazon is opened while nobody has chosen what happened to each item", async () => {
    const site = amazonSite({ byTracking: { [AWB]: BOTH } })
    const result = await filing(site, two([])).automation.execute("prepare")
    assert.equal(result.checkpoint, "safet_items_unchosen")
    assert.deepEqual(site.state.visited, [])
  })

  it("resumes after a filed item: its claim on the list is not filed again", async () => {
    const site = amazonSite({ list: [{ orderId: ORDER, status: "Under Investigation", claimId: ID1, reason: WRONG }], byTracking: { [AWB]: BOTH }, newClaimIds: [ID2] })
    const result = await filing(site, two([{ ...GREEN, claimId: ID1 }, MAROON])).automation.execute("prepare")
    assert.equal(result.stage, "completed", result.manualActionReason)
    assert.equal(result.marketplaceClaimId, `${ID1}, ${ID2}`)
    assert.equal(site.state.submitted, 1)
  })

  for (const [what, list, checkpoint] of [
    ["a recorded ID Amazon does not list", [], "safet_claim_id_unknown"],
    ["a denied claim", [{ orderId: ORDER, status: "Denied", claimId: ID1, reason: WRONG }], "safet_claim_denied"],
  ] as const) {
    it(`${what} stops for a person; the other item is not filed`, async () => {
      const site = amazonSite({ list: [...list], byTracking: { [AWB]: BOTH }, newClaimIds: [ID2] })
      const result = await filing(site, two([{ ...GREEN, claimId: ID1 }, MAROON])).automation.execute("prepare")
      assert.equal(result.checkpoint, checkpoint)
      assert.equal(site.state.submitted, 0)
    })
  }

  it("waits when the item still to file has no refund charged yet, beside the row already claimed", async () => {
    const rows: Found = { orderId: ORDER, items: [
      { title: "SYN green listing", asin: GREEN.asin, eligible: false, note: "SYN a claim is already filed for this item" },
      { title: "SYN maroon listing", asin: MAROON.asin, eligible: false, note: "Seller needs to be debited to be eligible to file SAFE-T claim" },
    ] }
    const site = amazonSite({ list: [{ orderId: ORDER, status: "Under Investigation", claimId: ID1, reason: WRONG }], byTracking: { [AWB]: rows } })
    const result = await filing(site, two([{ ...GREEN, claimId: ID1 }, MAROON])).automation.execute("prepare")
    assert.equal(result.checkpoint, "awaiting_refund_debit", result.manualActionReason)
  })

  it("two orders in one parcel: the AWB opens the other one, so the Order ID is looked up and the row checked by ASIN", async () => {
    const site = amazonSite({
      byTracking: { [AWB]: { orderId: OTHER_ORDER, items: [{ title: "SYN other order's item" }] } },
      byOrder: { [ORDER]: { orderId: ORDER, items: [{ title: "SYN green listing", asin: GREEN.asin }] } },
      newClaimIds: [ID1],
    })
    const result = await filing(site, two([GREEN])).automation.execute("prepare")
    assert.equal(result.stage, "completed", result.manualActionReason)
    assert.equal(result.marketplaceClaimId, ID1)
  })

  it("files nothing when no row names the item's ASIN", async () => {
    const site = amazonSite({ byTracking: { [AWB]: BOTH } })
    const result = await filing(site, two([{ ...GREEN, asin: "B0SYNOTHER" }])).automation.execute("prepare")
    assert.equal(result.checkpoint, "item_not_found")
    assert.equal(site.state.submitted, 0)
  })

  it("reads both claims of one ticket: same result, one open, or granted beside denied", async () => {
    const check = async (first: string, second: string) => {
      const site = amazonSite({ list: [{ orderId: ORDER, status: first, claimId: ID1, reason: WRONG }, { orderId: ORDER, status: second, claimId: ID2, reason: WRONG }] })
      const read = await filer(site, makeJob(false)).automation.checkClaimStatus(`${ID1}, ${ID2}`)
      assert.equal(read.supported, true)
      return read.supported ? [read.statusText, read.normalizedStatus] : []
    }
    assert.deepEqual(await check("Granted", "Granted"), ["Granted", "approved"])
    assert.deepEqual(await check("Granted", "Under Investigation"), [`SAFE-T ${ID1}: Granted; SAFE-T ${ID2}: Under Investigation`, "under_review"])
    assert.deepEqual(await check("Granted", "Denied"), [`SAFE-T ${ID1}: Granted; SAFE-T ${ID2}: Denied`, "approved"])
  })
})
