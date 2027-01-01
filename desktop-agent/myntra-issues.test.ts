import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { Window } from "happy-dom"
import {
  MYNTRA_SIGNED_IN_LOGIN_SCRIPT,
  MyntraAutomation,
  RELATIONSHIP_SCRIPT,
  applyClaimHrefScript,
  buildMyntraDescription,
  declarationScript,
  describeMyntraBlockers,
  myntraSubmitBlockersScript,
  detectMyntraEarlyBlocker,
  extractMyntraTicketId,
  myntraAccountMismatch,
  myntraConfirmSubmitScript,
  myntraOversizeFile,
  myntraVideoWaitTries,
  myntraSearchClickScript,
  myntraSelectScript,
  myntraSubmitScript,
  myntraUploadReportScript,
  myntraUploadSectionScript,
  pickMyntraEvidence,
  readMyntraClaimRows,
  readMyntraFormReturn,
  readMyntraSearch,
  resolveMyntraIssueLabel,
} from "./src/marketplaces/myntra.js"
import { resolvePortalLoginUrl } from "./src/portal-login.js"
import type { JobExecutionBundle } from "./src/agent-client.js"
import type { SupplierBrowserApi } from "./src/browser-adapter.js"

// Page text in the shape of the live SPF pages (2026-12-08), with synthetic numbers in the live formats.
const LIST_TEXT = "Style\tTicket Number\tOrder ID\tOrder Line ID\tReturn ID\tIssue Category\tCreated On\tUpdated On\tStatus\n\n\nYouthnic\n\nSYN Kurti Set\n\nSeller SKU: SYN-1\n\n\t10000077\t100000000999\t11000000999\t100000000111\tWrong Returns-Received other seller's product\t02 Dec 2026\t03 Dec 2026\t\nRejected\n\nYouthnic\n\nSYN Kurta\n\nSeller SKU: SYN-2\n\n\t9000001\t100000000888\t11000000888\t---\tReturn Not Received\t30 Nov 2026\tabout 6 hours ago\t\nPaid"
const SEARCH_HEAD = "Create New SPF Claim\nSearch Style IDs/ Returns eligible for SPF\nBusiness Model\nPPMP\nSJIT\nOrder ID/ Return ID/ Tracking ID\nSearch\nFor delayed Return and Return not received, Please upload fileHere"
const SEARCH_TEXT = `${SEARCH_HEAD}\nStyle\tTicket ID\tOrder Release ID\tOrder Line ID\tTracking Number\tReturn ID\tReturn Created Date\tAction\n\n\nYouthnic\n\nSYN Kurti\n\nSeller SKU: SYN-3\n\n\t---\t100000000123\t11000000456\tSYN-MYEC1\t100000000789\t27 Nov 2026, 10:51 AM\tApply Claim\n\n\nYouthnic\n\nSYN Kurti\n\nSeller SKU: SYN-4\n\n\t10000003\t100000000123\t11000000457\tSYN-MYSP1\t---\t---\tView Claim`

describe("Myntra issue reason mapping", () => {
  it("maps every app code to the live form's exact Issue Category", () => {
    assert.equal(resolveMyntraIssueLabel("wrong_return_other_seller"), "Wrong Returns-Received other seller's product")
    assert.equal(resolveMyntraIssueLabel("wrong_return_own_product"), "Wrong Returns-Received own product")
    assert.equal(resolveMyntraIssueLabel("damaged_return"), "Damaged Returns")
    assert.equal(resolveMyntraIssueLabel("stained_product"), "Stained Returns")
    assert.equal(resolveMyntraIssueLabel("damaged_packaging"), "Box Damaged")
    assert.equal(resolveMyntraIssueLabel("shortage_in_return"), "Shortage in Return")
    assert.equal(resolveMyntraIssueLabel("empty_box"), "Empty Box")
    assert.equal(resolveMyntraIssueLabel("fake_product"), "Fake Returns")
    assert.equal(resolveMyntraIssueLabel("missing_items"), "Partial Return")
    assert.equal(resolveMyntraIssueLabel("used_product"), "Used Returns")
    assert.equal(resolveMyntraIssueLabel("wrong_return"), "Wrong Returns-Received other seller's product")
  })

  it("returns null for unknown or empty issue codes to pause for manual review", () => {
    assert.equal(resolveMyntraIssueLabel("invalid_reason"), null)
    assert.equal(resolveMyntraIssueLabel(""), null)
    assert.equal(resolveMyntraIssueLabel("  "), null)
  })
})

describe("Myntra SPF page text", () => {
  it("reads the claim rows of the SPF list and of the claim search", () => {
    assert.deepEqual(readMyntraClaimRows(LIST_TEXT), [
      { ticket: "10000077", orderId: "100000000999", lineId: "11000000999", canApply: false },
      { ticket: "9000001", orderId: "100000000888", lineId: "11000000888", canApply: false },
    ])
    assert.deepEqual(readMyntraClaimRows(SEARCH_TEXT), [
      { ticket: null, orderId: "100000000123", lineId: "11000000456", canApply: true },
      { ticket: "10000003", orderId: "100000000123", lineId: "11000000457", canApply: false },
    ])
  })

  it("tells this order's answer from a page still showing other orders", () => {
    assert.deepEqual(readMyntraSearch("All Claims\nNO DATA FOUND", "100000000123"), { found: "none" })
    assert.deepEqual(readMyntraSearch(`${SEARCH_HEAD}\nError in fetching claim : No valid orders found /api/spf/fetchNewClaim?fetchAccio=true&id=1`, "100000000123"), { found: "none" })
    assert.equal(readMyntraSearch(LIST_TEXT, "100000000999"), null, "the whole account's list holds other orders too")
    assert.equal(readMyntraSearch(SEARCH_HEAD, "100000000123"), null, "nothing answered yet")
    const search = readMyntraSearch(SEARCH_TEXT, "100000000123")
    assert.equal(search?.found === "rows" && search.rows.length, 2)
  })

  it("reads which return an open claim form is for", () => {
    assert.deepEqual(readMyntraFormReturn("New SPF Claim\nOrder Release Id:\n100000000123\nReturn ID:\n100000000789\nOrder Line ID:\n11000000456\n"), {
      orderId: "100000000123",
      lineId: "11000000456",
    })
    assert.deepEqual(readMyntraFormReturn(LIST_TEXT), { orderId: "", lineId: "" }, "the list's column headers are not a form")
  })

  it("takes a 7-8 digit ticket Myntra names, never one already on the page or an unlabelled number", () => {
    assert.equal(extractMyntraTicketId("Claim raised. Ticket Number: 10000009"), "10000009")
    assert.equal(extractMyntraTicketId("Ticket ID: 9000009 created"), "9000009")
    assert.equal(extractMyntraTicketId("Ticket Number: 10000009", "older page: Ticket Number: 10000009"), null)
    assert.equal(extractMyntraTicketId("Order 100000000123 saved, item 11000000456"), null)
    assert.equal(extractMyntraTicketId(LIST_TEXT), null, "the list's rows are read by the list parser, not this fallback")
    assert.equal(extractMyntraTicketId("Ticket Number: 123456789"), null, "9 digits is not an SPF ticket")
  })

  it("reads a blocker from the claim search box's own line only", () => {
    assert.equal(
      detectMyntraEarlyBlocker(`${SEARCH_HEAD}\nError in fetching claim : No valid orders found /api/spf/fetchNewClaim?fetchAccio=true&id=1`),
      "Error in fetching claim : No valid orders found /api/spf/fetchNewClaim?fetchAccio=true&id=1",
    )
    assert.equal(detectMyntraEarlyBlocker(SEARCH_TEXT), null, "the box's own notes (delayed return, return not received) are not blockers")
    assert.equal(detectMyntraEarlyBlocker(""), null)
  })
})

describe("Myntra evidence", () => {
  it("takes the label from its slot, up to 10 product photos and the video", () => {
    const files = new Map([
      ["shipping_label", ["/SYN/label.jpg"]],
      ["product_outer_packing", Array.from({ length: 12 }, (_, i) => `/SYN/p${i}.jpg`)],
      ["damaged_product_outer_packaging_video", ["/SYN/v.mp4"]],
    ])
    const picked = pickMyntraEvidence(files)
    assert.equal(picked.label, "/SYN/label.jpg")
    assert.equal(picked.photos.length, 10)
    assert.equal(picked.photos.includes("/SYN/label.jpg"), false)
    assert.equal(picked.video, "/SYN/v.mp4")
    assert.equal(pickMyntraEvidence(new Map([["reverse_waybill", ["/SYN/w.png"]]])).label, "/SYN/w.png", "an older waybill slot counts as the label")
  })

  it("takes the video from its own slot first, and knows .m4v videos and .jfif photos", () => {
    const picked = pickMyntraEvidence(new Map([
      ["shipping_label", ["/SYN/label.jfif"]],
      ["product_outer_packing", ["/SYN/p1.jfif", "/SYN/stray.mp4"]],
      ["damaged_product_outer_packaging_video", ["/SYN/unboxing.m4v"]],
    ]))
    assert.equal(picked.label, "/SYN/label.jfif")
    assert.deepEqual(picked.photos, ["/SYN/p1.jfif"])
    assert.equal(picked.video, "/SYN/unboxing.m4v", "the video slot wins over a stray video in another slot")
    assert.equal(pickMyntraEvidence(new Map([["product_outer_packing", ["/SYN/clip.m4v"]]])).video, "/SYN/clip.m4v")
  })

  it("waits 2 minutes for a video upload, longer for a large one", () => {
    assert.equal(myntraVideoWaitTries(19_120_625), 240, "claim 824's 19 MB video: 2 minutes")
    assert.equal(myntraVideoWaitTries(200 * 1024 * 1024), 839, "a 200 MB video: about 7 minutes at 4 Mbit/s")
    assert.equal(myntraVideoWaitTries(0), 240)
  })

  it("names a file over its box's limit (label 5 MB, photos 3 MB, video 200 MB)", () => {
    const evidence = { label: "/SYN/label.jpg", photos: ["/SYN/p1.jpg"], video: "/SYN/v.mp4" }
    const mb = (n: number) => n * 1024 * 1024
    assert.equal(myntraOversizeFile(evidence, () => mb(3)), null)
    assert.match(String(myntraOversizeFile(evidence, (f) => (f.endsWith("p1.jpg") ? mb(3) + 1 : 0))), /p1\.jpg .* at most 3 MB/)
    assert.match(String(myntraOversizeFile(evidence, (f) => (f.endsWith("label.jpg") ? mb(6) : 0))), /at most 5 MB/)
    assert.match(String(myntraOversizeFile(evidence, (f) => (f.endsWith(".mp4") ? mb(201) : 0))), /at most 200 MB/)
  })

  it("builds Additional Info from the job's facts, with the Order ID and the Order Line ID under their own names", () => {
    const claim = { orderNumber: "100000000123", subOrderId: "11000000456", trackingId: "SYN-MYER1", sku: "SYN-OTHER-LINE", remarks: "SYN internal\nManual action required: SYN reason" }
    const photos = ["a", "b", "c", "d"]
    assert.equal(
      buildMyntraDescription(claim, "Damaged Returns", { photos, video: "v" }),
      "Issue: Damaged Returns\nOrder ID: 100000000123\nOrder Line ID: 11000000456\nReturn Tracking ID: SYN-MYER1\nEvidence attached: 1 shipping label photo, 4 product and outer packing photos and 1 video",
    )
    const partial = buildMyntraDescription({ ...claim, trackingId: "", partialReturn: { amount: "350", parts: "SYN-Top + Dupatta x1", problem: "" } }, "Partial Return", { photos, video: null })
    assert.equal(partial, "Issue: Partial Return\nMissing from the set: SYN-Top + Dupatta x1\nDisputed amount: Rs 350\nOrder ID: 100000000123\nOrder Line ID: 11000000456\nEvidence attached: 1 shipping label photo, 4 product and outer packing photos")
  })

  it("presses Submit inside Myntra's Confirm Submission box, never the form's own Submit or another box", () => {
    const form = '<button id="btn">Submit</button>'
    const box = '<div class="aui-modal-modal"><h1>Confirm Submission</h1><h3>Are you sure you want to submit?</h3><div class="aui-modal-actions"><button>Submit</button><button>Cancel</button></div></div>'
    assert.equal(page(form).run(myntraConfirmSubmitScript(true)), false, "no box: nothing to confirm")
    assert.equal(page(`${form}<div class="aui-modal-modal"><h1>Example</h1><button>Submit</button></div>`).run(myntraConfirmSubmitScript(false)), false)
    const p = page(form + box)
    const clicked: string[] = []
    p.document.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => clicked.push(b.closest(".aui-modal-modal") ? `box ${b.textContent}` : "form")))
    assert.equal(p.run(myntraConfirmSubmitScript(false)), true)
    assert.deepEqual(clicked, [], "a check presses nothing")
    assert.equal(p.run(myntraConfirmSubmitScript(true)), true)
    assert.deepEqual(clicked, ["box Submit"])
  })

  it("the server seed's partners.myntra.com address opens the Partner Portal", () => {
    assert.equal(resolvePortalLoginUrl("Myntra EJ", "https://partners.myntra.com/returns"), "https://partners.myntrainfo.com/returns")
    assert.equal(resolvePortalLoginUrl("Myntra VB", "https://partners.myntrainfo.com/"), "https://partners.myntrainfo.com/")
  })
})

/** Runs a filer script in happy-dom against markup shaped like the live form. */
function page(html: string) {
  const window = new Window()
  window.document.body.innerHTML = html
  const run = (script: string): unknown => (window as unknown as { eval(code: string): unknown }).eval(script)
  return { document: window.document, run }
}

describe("Myntra form scripts on the live markup", () => {
  it("reads why Submit is off from the form's fields and error text, and names nothing filled or hidden from use", () => {
    const p = page(`<input type="file"><input type="hidden" value=""><input role="combobox" value="">
      <input placeholder="Disputed Amount" value=""><input placeholder="Issue Category" value="SYN issue">
      <input placeholder="SYN Return ID" aria-invalid="true" value="x">
      <label><input type="checkbox">SYN I accept</label><textarea placeholder="type here">SYN text</textarea>
      <div class="p-form-errorText">SYN  Video is\n required</div><button id="btn" disabled>Submit</button>`)
    // A copy: the object comes from the test page's own realm.
    assert.deepEqual(JSON.parse(JSON.stringify(p.run(myntraSubmitBlockersScript()))), {
      button: "disabled",
      empty: ["Disputed Amount", "SYN I accept"],
      rejected: ["SYN Return ID"],
      messages: ["SYN Video is required"],
    })
    assert.equal(describeMyntraBlockers(null, ["SYN-photo.jpg", "Please add the SYN video"]), 'Myntra shows "Please add the SYN video"')
    assert.equal(describeMyntraBlockers({ button: "enabled", empty: [], rejected: [], messages: [] }, []), "the button is enabled now, so it was only slow")
    const relabelled = page(`<button id="btn">SYN Saving</button>`).run(myntraSubmitBlockersScript()) as Parameters<typeof describeMyntraBlockers>[0]
    assert.equal(describeMyntraBlockers(JSON.parse(JSON.stringify(relabelled)), []), 'the button is labelled "SYN Saving"')
  })

  // Myntra's own select (aui-input-select): the list opens on a mousedown, or (without page focus) on the combobox's focus event.
  function issueCategory(opensOn: "mousedown" | "focus") {
    const p = page(`<div class="aui-field-container"><label class="aui-field-title"><span>Issue Category *</span></label><div class="aui-input-select-trigger"><div class="aui-input-select-control"><div class="aui-input-select-input-container"><div class="aui-input-select-value" title=""><input class="aui-input-select-input" placeholder="Issue Category" readonly value=""></div><input class="aui-input-select-input" role="combobox" aria-controls="uikit-select-3-options" placeholder=" " value=""></div></div></div></div>`)
    const control = p.document.querySelector(".aui-input-select-control")!
    const combo = p.document.querySelector('input[role="combobox"]')!
    const shown = p.document.querySelector('input[placeholder="Issue Category"]') as unknown as { value: string }
    let opened = 0
    const open = () => {
      if (p.document.getElementById("uikit-select-3-options")) return
      opened++
      const list = p.document.createElement("ul")
      list.id = "uikit-select-3-options"
      list.setAttribute("role", "listbox")
      list.innerHTML = ["Damaged Returns", "Wrong Returns-Received other seller's product"]
        .map((name) => `<li role="option"><div><label><input type="radio" value="ok"><span> </span></label></div>${name}</li>`).join("")
      for (const item of Array.from(list.querySelectorAll("li"))) {
        item.addEventListener("click", () => { shown.value = (item.textContent || "").trim(); list.remove() })
      }
      p.document.body.appendChild(list)
    }
    if (opensOn === "mousedown") control.addEventListener("mousedown", open)
    else {
      // The desktop's background view: focus() moves the focus but the page fires no focus event, so only a sent one opens it.
      let silent = false
      const nativeFocus = (combo as unknown as { focus: () => void }).focus.bind(combo)
      ;(combo as unknown as { focus: () => void }).focus = () => { silent = true; nativeFocus(); silent = false }
      combo.addEventListener("focus", () => { if (!silent) open() })
    }
    return { run: p.run, opened: () => opened }
  }

  it("opens the Issue Category list, picks the exact option and reads it back, with or without page focus", () => {
    for (const opensOn of ["mousedown", "focus"] as const) {
      const select = issueCategory(opensOn)
      assert.equal(select.run(myntraSelectScript("open")), true)
      assert.equal(select.opened(), 1, `opened once (${opensOn})`)
      assert.equal(select.run(myntraSelectScript("pick", "Wrong Returns-Received other seller's product")), true)
      assert.equal(select.run(myntraSelectScript("value")), "Wrong Returns-Received other seller's product")
    }
    const select = issueCategory("mousedown")
    select.run(myntraSelectScript("open"))
    assert.equal(select.run(myntraSelectScript("pick", "Wrong Returns")), false, "a partial wording is not an option")
  })

  const uploadSections = `
    <div><div class="aui-layout-stack"><div class="aui-text-body"><span>Upload photo proof of <b> shipping label </b></span><span>*</span></div><p>(Maximum 1 Images, max size per image should be 5MB)</p></div>
      <div class="aui-grid-container"><div class="aui-grid-column"><div class="p-imageVideoProofs-module-css-uploadBox"><div class="p-imageVideoProofs-module-css-imageBox"><div><img src="https://myntrascmuistaticassets.blob.core.windows.net/spf-claims/SYN_1"></div><button>remove</button></div></div></div></div></div>
    <div><div class="aui-layout-stack"><div class="aui-text-body"><span>Upload photo proof of <b>product &amp; outer packing.</b></span><span>*</span></div></div>
      <div class="aui-grid-container">
        <div class="aui-grid-column"><div class="p-imageVideoProofs-module-css-uploadBox"><div><div class="p-imageVideoProofs-module-css-addMore"><button type="button"></button><p>Add Image</p><input hidden type="file" accept="image/*" id="free"></div></div></div></div>
        <div class="aui-grid-column"><div class="p-imageVideoProofs-module-css-uploadBox"><div><div class="p-imageVideoProofs-module-css-addMore"><button type="button" disabled></button><p>Add Image</p><input hidden type="file" accept="image/*" id="locked"></div></div></div></div>
      </div></div>`

  it("counts a section's uploads and tags only its free file box", () => {
    const p = page(uploadSections)
    assert.equal(p.run(myntraUploadSectionScript("Upload photo proof of shipping label", "label")), 1)
    assert.equal(p.document.querySelectorAll('[data-return-app-upload="label"]').length, 0, "a full label box has no input to tag")
    assert.equal(p.run(myntraUploadSectionScript("Upload photo proof of product & outer packing", "photos")), 0, "the label's upload is not counted here")
    assert.equal(p.document.querySelector('[data-return-app-upload="photos"]')?.id, "free")
    assert.equal(p.run(myntraUploadSectionScript("Upload video proof of damaged product or outer packaging", "video")), -1)
  })

  it("reports what an upload box shows, with picture addresses cut before any storage token", () => {
    const p = page(`<div><div class="aui-layout-stack"><div class="aui-text-body"><span>Upload photo proof of <b>product &amp; outer packing.</b></span></div></div>
      <div class="aui-grid-container"><div class="aui-grid-column"><div class="p-imageVideoProofs-module-css-uploadBox"><img src="https://myntrascmuistaticassets.blob.core.windows.net/spf-claims/SYN_1?sv=SYN-secret-token"><button>remove</button><p>File too large</p></div></div></div></div>`)
    const report = String(p.run(myntraUploadReportScript("Upload photo proof of product & outer packing")))
    assert.match(report, /remove/)
    assert.match(report, /File too large/)
    assert.match(report, /\[https:\/\/myntrascmuistaticassets\.blob\.core\.windows\.net\/spf-claims\/SYN_1\]$/)
    assert.equal(report.includes("SYN-secret-token"), false)
    assert.equal(page("<p>no box</p>").run(myntraUploadReportScript("Upload photo proof of product & outer packing")), "")
  })

  it("counts an upload once Myntra has the file, photo or video, even while the picture is still a blank placeholder", () => {
    // Markup read on the live form 2026-12-10; the placeholder is what the desktop saw for claim 824.
    const section = (box: string) => page(`<div><div class="aui-layout-stack"><div class="aui-text-body"><span>Upload video proof of <b>damaged product or outer packaging.</b></span></div></div>
      <div class="aui-grid-container"><div class="aui-grid-column"><div class="p-imageVideoProofs-module-css-uploadBox">${box}</div></div></div></div>`)
      .run(myntraUploadSectionScript("Upload video proof of damaged product or outer packaging", "video"))
    const done = (media: string) => `<div class="p-imageVideoProofs-module-css-imageBox">${media}<button class="aui-button-container p-imageVideoProofs-module-css-removeButton"></button></div>`
    const storage = "https://myntrascmuistaticassets.blob.core.windows.net/spf-claims/SYN_v"
    assert.equal(section('<div class="p-imageVideoProofs-module-css-addMore"><p>Add Video</p><input hidden type="file" accept="video/*"></div>'), 0, "an empty box")
    assert.equal(section("<div><p>100%</p></div>"), 0, "sent, but not stored yet")
    assert.equal(section(done('<img class="p-imageVideoProofs-module-css-image aui-image-img" src="data:image/gif;base64,R0lGODlhAQABAIAAAP">')), 1)
    assert.equal(section(done(`<video class="p-imageVideoProofs-module-css-image"><source src="${storage}"></video>`)), 1)
  })

  it("chooses FBM/PPMP/MDirect, never OR/SOR/JIT, then Done (its text is 'Done'; CSS shows it in capitals)", () => {
    const p = page(`<div class="aui-modal-modal"><h2>Select Relationship Type</h2>
      <div><label><input type="radio" name="rel" id="or"><span></span></label><div><h3>OR/SOR/JIT</h3><p>If you have an Outright, Sell or Return, Just in Time relationship with Myntra, select this option</p></div></div>
      <div><label><input type="radio" name="rel" id="fbm"><span></span></label><div><h3>FBM/PPMP/MDirect</h3><p>If you have marketplace relationship with Myntra, select this option</p></div></div>
      <button id="done" style="text-transform: uppercase">Done</button></div>`)
    let done = 0
    p.document.getElementById("done")!.addEventListener("click", () => done++)
    assert.equal(p.run(RELATIONSHIP_SCRIPT), true)
    assert.equal((p.document.getElementById("fbm") as unknown as { checked: boolean }).checked, true)
    assert.equal((p.document.getElementById("or") as unknown as { checked: boolean }).checked, false)
    assert.equal(done, 1)
    assert.equal(page("<p>Seller Protection Fund</p>").run(RELATIONSHIP_SCRIPT), true, "no box, nothing to do")
  })

  it("reads the signed-in login from the Partner Portal's left menu", () => {
    const menu = page(`<div class="p-Leftnav-module-css-profileWrapper"><div class="p-Leftnav-module-css-profile"><div class="p-Leftnav-module-css-profileDetails">
      <div class="p-Leftnav-module-css-profileName">SYN-ej@example.test</div><div class="p-Leftnav-module-css-profileEmail"> SYN-ej@example.test </div></div></div></div>`)
    assert.equal(menu.run(MYNTRA_SIGNED_IN_LOGIN_SCRIPT), "SYN-ej@example.test")
    assert.equal(page("<p>Select Relationship Type</p>").run(MYNTRA_SIGNED_IN_LOGIN_SCRIPT), "", "no menu yet: nothing read")
  })

  it("ticks the declaration and reads it back", () => {
    const p = page(`<div class="aui-layout-stack p-applyClaim-module-css-checkBox"><div><input type="checkbox" class="aui-input-checkbox-target"><div class="aui-input-checkbox-checkbox-input" role="checkbox"></div></div><p>I confirm that the information &amp; evidences provided by me via this ticket is true</p></div>`)
    assert.equal(p.run(declarationScript(false)), false)
    assert.equal(p.run(declarationScript(true)), true)
    assert.equal(p.run(declarationScript(true)), true, "an already ticked box is not unticked")
  })

  it("presses only the form's own enabled Submit, never Save Progress", () => {
    const p = page(`<button id="scroller">Save Progress</button><button id="btn" disabled>Submit</button>`)
    const clicks: string[] = []
    for (const id of ["scroller", "btn"]) p.document.getElementById(id)!.addEventListener("click", () => clicks.push(id))
    assert.equal(p.run(myntraSubmitScript(false)), false, "disabled until the form is complete")
    assert.equal(p.run(myntraSubmitScript(true)), false)
    ;(p.document.getElementById("btn") as unknown as { disabled: boolean }).disabled = false
    assert.equal(p.run(myntraSubmitScript(false)), true)
    assert.deepEqual(clicks, [], "a readiness check clicks nothing")
    assert.equal(p.run(myntraSubmitScript(true)), true)
    assert.deepEqual(clicks, ["btn"])
  })

  it("finds the Apply Claim link of this item's row and the right Search button", () => {
    const p = page(`<button id="list-search">Search</button><div class="aui-modal-modal"><button id="modal-search">Search</button><table>
      <tr><td>SYN</td><td>---</td><td>100000000123</td><td>11000000457</td><td><a href="/SPF?type=new&id=100000000700">Apply Claim</a></td></tr>
      <tr><td>SYN</td><td>---</td><td>100000000123</td><td>11000000456</td><td><a href="/SPF?type=new&id=100000000789">Apply Claim</a></td></tr></table></div>`)
    assert.equal(p.run(applyClaimHrefScript("11000000456")), "/SPF?type=new&id=100000000789")
    assert.equal(p.run(applyClaimHrefScript("11000000999")), "")
    const clicks: string[] = []
    for (const id of ["list-search", "modal-search"]) p.document.getElementById(id)!.addEventListener("click", () => clicks.push(id))
    assert.equal(p.run(myntraSearchClickScript(true)), true)
    p.run(myntraSearchClickScript(false))
    assert.deepEqual(clicks, ["modal-search", "list-search"])
    ;(p.document.getElementById("modal-search") as unknown as { disabled: boolean }).disabled = true
    assert.equal(p.run(myntraSearchClickScript(true)), false, "Search is off while the box holds no order")
  })
})

describe("Myntra VB and EJ account separation", () => {
  const dummyBrowser = { profileDirectory: "/tmp" } as unknown as SupplierBrowserApi
  const job = (marketplace: string, accountName = marketplace) => ({ accountName, marketplace, claim: {}, credentials: {} }) as unknown as JobExecutionBundle

  it("isolates VB and EJ accounts under separate marketplace names", () => {
    assert.equal(new MyntraAutomation(dummyBrowser, job("Myntra VB")).marketplaceName, "Myntra VB")
    assert.equal(new MyntraAutomation(dummyBrowser, job("Myntra EJ")).marketplaceName, "Myntra EJ")
  })

  it("names the account from the server's marketplace, the same input that picks the panel and its browser storage", () => {
    // An account name is free text: "Ejaz" must not turn a Myntra VB job into EJ while it runs in VB's partition.
    assert.equal(new MyntraAutomation(dummyBrowser, job("Myntra VB", "SYN-Myntra VB - Ejaz")).marketplaceName, "Myntra VB")
    assert.equal(new MyntraAutomation(dummyBrowser, job("Myntra EJ", "SYN-anything")).marketplaceName, "Myntra EJ")
  })
})

describe("Myntra signed-in account check", () => {
  it("matches the saved login without case or spaces, and names a different one masked", () => {
    assert.equal(myntraAccountMismatch("Myntra VB", " SYN-VB@Example.test ", "syn-vb@example.test"), null)
    const other = myntraAccountMismatch("Myntra VB", "SYN-ej@example.test", "SYN-vb@example.test") || ""
    assert.match(other, /Myntra VB window is signed in to another Myntra account \(SY…@example\.test\), not the Myntra VB login \(SY…@example\.test\)/)
    assert.equal(other.includes("SYN-ej@"), false, "the login is masked, never shown whole")
  })

  it("refuses when there is no saved login or the page shows none", () => {
    assert.match(myntraAccountMismatch("Myntra EJ", "SYN-ej@example.test", "") || "", /no saved Myntra EJ login/)
    assert.match(myntraAccountMismatch("Myntra EJ", "", "SYN-ej@example.test") || "", /Could not read which Myntra account/)
  })
})
