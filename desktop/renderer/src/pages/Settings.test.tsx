import { test } from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToString } from 'react-dom/server'
import SettingsPage, { MARKETPLACES, channelStatusClass, channelStatusLabel, panelKeyForMarketplaceName, pingLabel } from './Settings'
import type { PortalChannelStatus, TestConnectionResult } from '../types/engine'

// tsx compiles JSX with the classic React.createElement transform when the
// suite runs from the repository root (the root tsconfig's include does not
// cover desktop/renderer), so Settings.tsx and the ui/* components resolve
// React as a global. Provide it here — this SSR test intentionally uses no
// DOM (see test-setup/register-dom.ts for the full component-test setup).
;(globalThis as { React?: typeof React }).React = React

/* Pure helper parity with the engine (desktop-agent/panel-queue.ts,
   desktop-app-server.ts dashboard script). */

test('panelKeyForMarketplaceName maps the six marketplaces to panel keys', () => {
  assert.equal(panelKeyForMarketplaceName('Meesho'), 'meesho')
  assert.equal(panelKeyForMarketplaceName('flipkart'), 'flipkart')
  assert.equal(panelKeyForMarketplaceName('Amazon'), 'amazon')
  assert.equal(panelKeyForMarketplaceName('Myntra VB'), 'myntra_vb')
  assert.equal(panelKeyForMarketplaceName('myntra_vb'), 'myntra_vb')
  assert.equal(panelKeyForMarketplaceName('Myntra EJ'), 'myntra_ej')
  assert.equal(panelKeyForMarketplaceName('myntra ej'), 'myntra_ej')
  assert.equal(panelKeyForMarketplaceName('Ajio'), 'ajio')
  assert.equal(panelKeyForMarketplaceName(''), 'unknown')
})

function channel(partial: Partial<PortalChannelStatus>): PortalChannelStatus {
  return { name: 'Meesho', configured: false, usernameMasked: '', sessionSavedAt: null, ...partial }
}

test('channelStatusLabel follows checked session > configured > missing', () => {
  const now = Date.parse('2026-11-04T12:00:00Z')
  const checked = { sessionSavedAt: '2026-11-04T00:00:00Z', sessionCheckedAt: '2026-11-04T09:00:00Z', sessionValid: true }
  assert.equal(channelStatusLabel(channel({}), now), 'Not connected')
  assert.equal(channelStatusLabel(channel({ configured: true, usernameMasked: 'ab***' }), now), 'ID saved')
  assert.equal(channelStatusLabel(channel({ configured: true, ...checked }), now), 'Signed in — checked 3h ago')
  assert.equal(channelStatusLabel(channel({ configured: true, autoSubmit: true, ...checked }), now), 'Signed in — checked 3h ago · claims submit automatically')
  assert.match(channelStatusLabel(channel({ configured: true, sessionSavedAt: '2026-11-04T00:00:00Z' }), now), /^Not checked — cookies saved .+/)
  const signedOut = { configured: true, sessionSavedAt: null, sessionCheckedAt: '2026-11-04T09:00:00Z', sessionValid: false }
  assert.equal(channelStatusLabel(channel({ name: 'Amazon', automated: false, ...signedOut }), now), 'Signed out — sign in again')
  assert.equal(
    channelStatusLabel(channel({ automated: true, ...signedOut }), now),
    'Signed out — the bot signs in again on its next claim',
    'same K2 meaning as the Dashboard chip for an automated panel',
  )
})

test('channelStatusClass is green only for a session checked signed in within 24 hours', () => {
  const now = Date.parse('2026-11-04T12:00:00Z')
  const saved = { configured: true, sessionSavedAt: '2026-11-01T00:00:00Z' }
  assert.equal(channelStatusClass(channel({ ...saved, sessionCheckedAt: '2026-11-04T09:00:00Z', sessionValid: true }), now), 'text-green-dark')
  assert.equal(channelStatusClass(channel(saved), now), 'text-orange', 'cookies saved but never checked')
  assert.equal(channelStatusClass(channel({ ...saved, sessionCheckedAt: '2026-11-02T09:00:00Z', sessionValid: true }), now), 'text-orange', 'checked over 24 h ago')
  assert.equal(channelStatusClass(channel({ ...saved, sessionCheckedAt: '2026-11-04T09:00:00Z', sessionValid: false }), now), 'text-orange', 'signed out')
  assert.equal(channelStatusClass(channel({ sessionSavedAt: '2026-11-01T00:00:00Z' }), now), 'text-muted')
})

test('pingLabel reports latency on success and the message on failure', () => {
  assert.equal(pingLabel({ ok: true, status: 200, message: 'OK', latencyMs: 123 }), '✓ Connected (123ms)')
  assert.equal(pingLabel({ ok: false, status: 503, message: 'No connection', latencyMs: 0 }), '✕ No connection')
})

/* SSR smoke render: effects do not run under renderToString, so the page must
   render its static shell (sections, the supplier-login disclosure, live
   regions) from empty state without the engine, the bridge, or a DOM. The
   supplier login form starts collapsed — opening it needs channel data or a
   deep link, both of which only arrive through effects. */

test('MARKETPLACES lists the six claim panels with engine-exact names', () => {
  assert.deepEqual(
    MARKETPLACES.map((entry) => entry.name),
    ['Meesho', 'Flipkart', 'Amazon', 'Myntra VB', 'Myntra EJ', 'Ajio'],
  )
})

test('SettingsPage renders its settings shell without the engine or a DOM', () => {
  const html = renderToString(<SettingsPage />)

  assert.match(html, /Settings/)
  // First-time setup panel.
  assert.match(html, /Connect each supplier panel/)
  assert.match(html, /Loading supplier panels/)
  // Supplier login section starts collapsed: compact summary + disclosure
  // button, no credential fields in the static shell.
  assert.match(html, /Supplier login/)
  assert.match(html, /Saved supplier logins stay on this PC/)
  assert.match(html, /Loading supplier login status…/)
  assert.match(html, /Fix or change a supplier login/)
  assert.ok(!html.includes('id="portal-marketplace"'), 'login form must stay hidden until opened')
  assert.ok(!html.includes('id="portal-password"'), 'password field must stay hidden until opened')
  assert.ok(!html.includes('type="password"'), 'no password input in the collapsed shell')
  // Backend server section.
  assert.match(html, /Backend server/)
  assert.match(html, /Test Ping/)
  assert.match(html, /signs you out on purpose/)
  // Security + app info panels.
  assert.match(html, /Security/)
  assert.match(html, /App info/)
  // Supplier browser controls.
  assert.match(html, /Show supplier browser/)
  assert.match(html, /Hide supplier browser/)
  assert.match(html, /Browsers tab/)
  // Result messages are announced to screen readers.
  assert.match(html, /aria-live="polite"/)
})
