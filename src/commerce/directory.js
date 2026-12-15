// This document is served only after owner authorization. Only static, local
// translations enter the template. All records are rendered with textContent.
const { t, lang, languages, confirmToken, maxReasonLength = 200 } = options
const byId = id => document.getElementById(id)
const tabs = ['users', 'orders', 'tasks', 'reviews', 'audit']
const fmt = new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeStyle: 'short' })
const fmtPrecise = new Intl.DateTimeFormat(lang, {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  timeZoneName: 'short',
})
let view = 'users', page = 0, query = '', current
byId('app').innerHTML = `
  <header><strong>a7S Builder</strong><span class="trail">/</span>
    <a href="/admin?lang=${lang}">← ${t.analytics}</a><span class="flex"></span>
    <select id="locale" aria-label="${t.language}">${Object.entries(languages).map(([key, label]) =>
      `<option value="${key}" ${key === lang ? 'selected' : ''}>${label}</option>`).join('')}</select>
    <button id="theme" aria-label="${t.theme}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 14A9 9 0 0 1 10 3a9 9 0 1 0 11 11"/></svg></button>
  </header>
  <main class="directory">
    <div><h1>${t.directory}</h1><p class="muted">${t.readOnly}</p></div>
    <div class="headline">
      <div class="period tools">${tabs.map(tab => `<button data-tab="${tab}">${t[tab]}</button>`).join('')}</div>
      <form class="tools" autocomplete="off"><input class="soft" type="search" aria-label="${t.query}" placeholder="${t.query}" maxlength="254">
        <button type="submit" class="primary">${t.search}</button><button id="clear" type="button">${t.reset}</button>
      </form>
    </div>
    <div id="status" role="status"></div><div id="results"></div>
    <div class="row">
      <a href="/?lang=${lang}#studio">← ${t.back}</a>
      <div id="pager" class="tools"><button class="soft" id="prev">${t.previous}</button><span id="number"></span>
        <button class="soft" id="next">${t.next}</button></div>
    </div>
  </main>
  <dialog id="actionModal" class="dir-modal" aria-labelledby="modalTitle"></dialog>`
const input = document.querySelector('input')
const modal = byId('actionModal')
function element(parent, type, text) {
  const node = document.createElement(type)
  node.textContent = text
  parent.append(node)
  return node
}
function jump(parent, value, text, tab) {
  const link = element(parent, 'button', text)
  link.onclick = () => { input.value = query = value; selectTab(tab) }
}
function formatPeriodRange(candidate) {
  return [
    fmtPrecise.format(candidate.starts * 1000) + ' → ' + fmtPrecise.format(candidate.expires * 1000),
    candidate.role,
    candidate.eventRef,
  ].filter(Boolean).join(' · ')
}
function formatQueuedPeriodNotice(periodConflict) {
  if (!periodConflict) return ''
  const count = Number(periodConflict.queuedEventsCount) || 0
  if (count <= 0 && !periodConflict.newerCandidate) return ''
  const parts = [t.queuedPeriods || 'Newer period updates queued for replay in arrival order']
  if (count > 0) parts.push(`(${count})`)
  if (periodConflict.newerCandidate) parts.push(formatPeriodRange(periodConflict.newerCandidate))
  return parts.join(' · ')
}
function openActionModal({ title, summary, danger, showDelta, periodConflict, onConfirm }) {
  modal.replaceChildren()
  const heading = element(modal, 'h2', title)
  heading.id = 'modalTitle'
  if (summary) {
    const note = element(modal, 'p', summary)
    note.className = danger ? 'dir-modal-warn' : 'muted'
  }
  const form = element(modal, 'form', '')
  let deltaInput
  let periodSelect
  // Stable per-intent idempotency key: preserved across network retries, refreshed if delta changes.
  let requestId = crypto.randomUUID()
  if (periodConflict && Array.isArray(periodConflict.candidates) && periodConflict.candidates.length > 0) {
    const label = element(form, 'label', t.selectPeriod || t.resolve)
    periodSelect = document.createElement('select')
    periodSelect.required = true
    const placeholder = document.createElement('option')
    placeholder.value = ''
    placeholder.textContent = '—'
    periodSelect.append(placeholder)
    periodConflict.candidates.forEach((candidate, idx) => {
      const option = document.createElement('option')
      option.value = String(idx)
      option.textContent = formatPeriodRange(candidate)
      periodSelect.append(option)
    })
    label.append(periodSelect)
    const queuedNotice = formatQueuedPeriodNotice(periodConflict)
    if (queuedNotice) {
      const hint = element(form, 'p', queuedNotice)
      hint.className = 'muted'
    }
  }
  if (showDelta) {
    const label = element(form, 'label', t.delta)
    deltaInput = document.createElement('input')
    deltaInput.type = 'number'
    deltaInput.step = '1'
    deltaInput.required = true
    deltaInput.value = '100'
    deltaInput.oninput = () => { requestId = crypto.randomUUID() }
    label.append(deltaInput)
  }
  const reasonLabel = element(form, 'label', t.reason)
  const reasonInput = document.createElement('input')
  reasonInput.type = 'text'
  reasonInput.required = true
  reasonInput.minLength = 2
  reasonInput.maxLength = maxReasonLength
  reasonLabel.append(reasonInput)
  const modalStatus = element(form, 'p', '')
  modalStatus.className = 'dir-modal-warn'
  modalStatus.setAttribute('role', 'alert')
  modalStatus.hidden = true
  const actions = element(form, 'div', '')
  actions.className = 'dir-modal-actions'
  const cancelBtn = element(actions, 'button', t.reset)
  cancelBtn.type = 'button'
  cancelBtn.className = 'soft'
  cancelBtn.onclick = () => modal.close()
  const submitBtn = element(actions, 'button', t.confirmAction)
  submitBtn.type = 'submit'
  submitBtn.className = danger ? 'dir-confirm-danger' : 'primary'
  form.onsubmit = async event => {
    event.preventDefault()
    const reason = reasonInput.value.trim()
    if (reason.length < 2 || reason.length > maxReasonLength) {
      modalStatus.textContent = t.error
      modalStatus.hidden = false
      return
    }
    let selectedPeriod = null
    if (periodSelect && periodConflict) {
      const idx = Number(periodSelect.value)
      if (periodSelect.value === '' || !Number.isInteger(idx) || !periodConflict.candidates[idx]) {
        modalStatus.textContent = t.error
        modalStatus.hidden = false
        return
      }
      selectedPeriod = periodConflict.candidates[idx]
    }
    const delta = deltaInput ? Number(deltaInput.value) : 0
    if (deltaInput && (!Number.isSafeInteger(delta) || delta === 0)) {
      modalStatus.textContent = t.error
      modalStatus.hidden = false
      return
    }
    modalStatus.hidden = true
    submitBtn.disabled = true
    cancelBtn.disabled = true
    try {
      const ok = await onConfirm({ delta, reason, requestId, selectedPeriod })
      if (ok) {
        modal.close()
      } else {
        modalStatus.textContent = t.error
        modalStatus.hidden = false
      }
    } catch {
      modalStatus.textContent = t.error
      modalStatus.hidden = false
    } finally {
      submitBtn.disabled = false
      cancelBtn.disabled = false
    }
  }
  modal.showModal()
}
async function mutate(endpoint, payload) {
  byId('status').textContent = t.loading
  try {
    const response = await fetch(`/api/owner/directory/${endpoint}`, {
      method: 'POST', cache: 'no-store', redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        ...(confirmToken ? { 'X-Owner-Confirm-Token': confirmToken } : {}),
      },
      body: JSON.stringify(payload),
    })
    if (response.status === 403) { invalidate(); return false }
    if (!response.ok) {
      byId('status').textContent = t.error
      return false
    }
    await load()
    return true
  } catch {
    byId('status').textContent = t.error
    return false
  }
}
function record(row) {
  const item = element(byId('results'), 'article', '')
  const info = element(item, 'div', '')
  if (view === 'audit') {
    element(info, 'strong', row.action + ' · ' + row.targetType + ' · ' + row.targetId)
    element(info, 'small', [fmt.format(row.created * 1000), row.actor, row.detail].filter(Boolean).join(' · '))
    return
  }
  const main = row.name || row.id || row.person
  const isSuspended = Boolean(row.bannedAt && (!row.bannedUntil || row.bannedUntil * 1000 > Date.now()))
  const tag = row.task ? t.linked : row.status ? t[row.status] : isSuspended ? t.suspended : t[row.role]
  element(info, 'strong', (main || row.provider) + ' · ' + tag)
  if (row.name) element(info, 'small', t.user + ' · ' + row.person)
  if (row.account) element(info, 'small', (row.kind ? t[row.kind] : t.user + ' ' + row.person) + ' · ' + row.account)
  if (row.task) element(info, 'small', row.task)
  if (row.created) element(info, 'small', [fmt.format(row.created * 1000), row.provider, row.sku, t[row.reason]].filter(Boolean).join(' · '))
  if (row.periodConflict && Array.isArray(row.periodConflict.candidates)) {
    for (const candidate of row.periodConflict.candidates) {
      element(info, 'small', formatPeriodRange(candidate))
    }
    const queuedNotice = formatQueuedPeriodNotice(row.periodConflict)
    if (queuedNotice) element(info, 'small', queuedNotice)
  }
  if (row.resolvedAt) element(info, 'small', t.resolved + ' · ' + fmt.format(row.resolvedAt * 1000) + (row.resolutionNote ? ' · ' + row.resolutionNote : ''))
  if (row.spent > 0) element(info, 'strong', t.usedRefund)
  const links = element(item, 'div', '')
  if (view === 'users') {
    const count = element(links, 'strong', t.balance + '  ' + row.balance.toLocaleString(lang))
    count.className = 'amount'
    const bar = element(links, 'div', '')
    bar.className = 'dir-actions'
    for (const tab of ['orders', 'tasks', 'reviews']) jump(bar, row.person, t[tab] + ' ↗', tab)
    const adjustBtn = element(bar, 'button', t.adjustCredits)
    adjustBtn.onclick = () => openActionModal({
      title: t.adjustCredits,
      summary: `${main || row.person} · ${row.account}`,
      danger: false,
      showDelta: true,
      onConfirm: ({ delta, reason, requestId }) => mutate('credits', {
        accountId: row.account, delta, reason, requestId, confirm: 'ADJUST_CREDITS',
      }),
    })
    const banBtn = element(bar, 'button', isSuspended ? t.unban : t.ban)
    if (!isSuspended) banBtn.className = 'dir-danger'
    banBtn.onclick = () => {
      const action = isSuspended ? 'unban' : 'ban'
      openActionModal({
        title: isSuspended ? t.unban : t.ban,
        summary: `${main || row.person} · ${t.confirmAction}`,
        danger: !isSuspended,
        showDelta: false,
        onConfirm: ({ reason }) => mutate('ban', { userId: row.person, action, reason, confirm: action === 'ban' ? 'BAN' : 'UNBAN' }),
      })
    }
  } else {
    if (row.amount != null && /^[A-Za-z]{3}$/.test(row.currency)) {
      const currency = new Intl.NumberFormat(lang, { style: 'currency', currency: row.currency })
      const money = element(links, 'strong', currency.format(row.amount / 10 ** currency.resolvedOptions().maximumFractionDigits))
      money.className = 'amount'
    }
    if (row.units != null) element(links, 'small', row.units.toLocaleString(lang) + ' ' + t.units)
    if (row.spent) element(links, 'small', t.spent + ' ' + row.spent.toLocaleString(lang))
    if (row.reclaimed != null) element(links, 'small', t.reclaimed + ' ' + row.reclaimed.toLocaleString(lang))
    const bar = element(links, 'div', '')
    bar.className = 'dir-actions'
    if (row.person) jump(bar, row.person, t.user + ' ↗', 'users')
    if (view === 'orders') jump(bar, row.id, t.reviews + ' ↗', 'reviews')
    if (view === 'reviews' && row.id) jump(bar, row.id, t.orders + ' ↗', 'orders')
    if (view === 'reviews' && row.reviewKind && row.ref && !row.resolvedAt) {
      const resolveBtn = element(bar, 'button', t.resolve)
      resolveBtn.className = 'dir-danger'
      resolveBtn.onclick = () => openActionModal({
        title: t.resolve,
        summary: [row.provider, row.id || row.ref].filter(Boolean).join(' · '),
        danger: true,
        showDelta: false,
        periodConflict: row.periodConflict || null,
        onConfirm: ({ reason, selectedPeriod }) => mutate('reviews/resolve', {
          kind: row.reviewKind,
          provider: row.provider,
          ref: row.ref,
          note: reason,
          confirm: 'RESOLVE_REVIEW',
          ...(selectedPeriod && row.periodConflict
            ? {
                selectedStarts: selectedPeriod.starts,
                selectedExpires: selectedPeriod.expires,
                expectedConflictEventRef: row.periodConflict.conflictEventRef,
              }
            : {}),
        }),
      })
    }
    if (row.task) jump(bar, row.task, t.tasks + ' ↗', 'tasks')
  }
}
function reset() {
  current?.abort()
  byId('results').replaceChildren()
  byId('pager').hidden = true
  byId('status').textContent = ''
}
async function load() {
  reset()
  const controller = new AbortController()
  current = controller
  byId('status').textContent = t.loading
  try {
    const response = await fetch('/api/owner/directory?view=' + view + '&page=' + page, {
      signal: controller.signal, cache: 'no-store', redirect: 'error', headers: { 'X-Directory-Search': encodeURIComponent(query) },
    })
    if (controller.signal.aborted) return
    if (response.status === 403) { invalidate(); return }
    if (!response.ok) throw new Error()
    const { items, more } = await response.json()
    if (controller.signal.aborted) return
    byId('status').textContent = items.length ? '' : t.empty
    for (const row of items) record(row)
    byId('pager').hidden = !page && !more
    byId('number').textContent = String(page + 1)
    byId('prev').disabled = !page
    byId('next').disabled = !more
  } catch {
    if (controller.signal.aborted) return
    reset()
    byId('status').textContent = t.error + ' '
    element(byId('status'), 'button', t.retry).onclick = load
  }
}
function selectTab(tab) {
  view = tab
  page = 0
  for (const button of document.querySelectorAll('[data-tab]')) {
    button.setAttribute('aria-pressed', String(button.dataset.tab === view))
    button.onclick = () => selectTab(button.dataset.tab)
  }
  load()
}
function invalidate() {
  reset()
  input.value = query = ''
  byId('status').textContent = t.changed
}
document.querySelector('form').onsubmit = event => { event.preventDefault(); query = input.value.trim(); selectTab(view) }
byId('clear').onclick = () => { input.value = query = ''; selectTab(view); input.focus() }
byId('prev').onclick = () => { page--; load() }
byId('next').onclick = () => { page++; load() }
byId('locale').onchange = event => { location.href = '/owner/directory?lang=' + event.target.value }
byId('theme').onclick = () => {
  const root = document.documentElement
  root.dataset.theme = getComputedStyle(root).colorScheme === 'dark' ? 'light' : 'dark'
}
window.addEventListener('pagehide', invalidate)
window.addEventListener('pageshow', event => { if (event.persisted) location.reload() })
window.addEventListener('starter:account-changed', invalidate)
if (typeof BroadcastChannel === 'function') new BroadcastChannel('starter:account-changed').onmessage = invalidate
selectTab(view)
