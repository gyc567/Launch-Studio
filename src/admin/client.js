// Served only by the standalone, nonce-protected analytics page.
const { copy: t, languages, lang, mode } = options
const previewOnly = mode === 'preview'
const app = document.getElementById('app')
const $ = id => document.getElementById(id)
const num = n => Number.isFinite(n) ? n.toLocaleString(lang, { maximumFractionDigits: 2 }) : '—'
const shortDate = date => new Date(date).toLocaleDateString(lang, { month: 'short', day: 'numeric', timeZone: 'UTC' })
const dateLabel = day => new Date(day).toLocaleDateString(lang, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' })
const range = dates => (dates.from.slice(0,4) === dates.to.slice(0,4) ? shortDate(dates.from) : dateLabel(dates.from)) +
  ' – ' + dateLabel(dates.to)
const escapeHtml = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const icons = {
  menu: 'M3 4h18v16H3z M9 4v16', overview: 'M3 19V5m0 14h18M6 14l5-6 4 4 6-8',
  audience: 'M8 11a4 4 0 1 0 0-8 4 4 0 1 0 0 8M1 21v-2a7 5 0 0 1 14 0v2m0-17a4 4 0 0 1 0 7m3 4q5 1 5 6',
  actions: 'M5 6l2 2 4-4m2 3h7M5 13l2 2 4-4m2 3h7M5 21h15',
  insight: 'M12 2l2.6 7.4L22 12l-7.4 2.6L12 22l-2.6-7.4L2 12l7.4-2.6z',
  connect: 'M8 10l6-6a5 5 0 0 1 7 7l-4 4m-1-1-6 6a5 5 0 0 1-7-7l4-4m1 7 8-8',
  theme: 'M21 14A9 9 0 0 1 10 3a9 9 0 1 0 11 11',
  back: 'M20 12H4m7-7-7 7 7 7', refresh: 'M21 5v6h-6m6 0a9 9 0 1 0-2 7',
  copy: 'M8 8h12v13H8z M4 16V3h12', close: 'M5 5l14 14M19 5 5 19',
  site: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M3 12h18M12 3q-8 9 0 18 8-9 0-18',
  example: 'M3 5h18v14H3zM8 9v6l6-3z', quality: 'M12 22a10 10 0 1 0 0-20 10 10 0 1 0 0 20M12 11v6m0-10v.5',
}
const icon = name => `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${icons[name]}"/></svg>`
const control = name => `<button data-do="${name}" aria-label="${t[name]}" title="${t[name]}">${icon(name)}</button>`
const returnLink = `<a href="/?lang=${lang}#studio">${icon('back')}${t.back}</a>`
const ownerLink = previewOnly && !options.adminSignIn ? '' : `<a href="/admin?lang=${lang}" class="soft">${t.owner} ↗</a>`
let days = 7, demo = previewOnly, report, generation = 0, retryUntil = 0
let metric = 'visitors', dimension = 'channel', sort = 'visitors', ascending = false
let selected = '', task = '', countdown, retryReason = 'limited'
const nav = ['overview', 'audience', 'actions', 'insight']
app.innerHTML = `<header>${control('menu')}<strong>A7s.ai</strong><span class="trail">/</span>
  <b id="identity"></b><span class="flex"></span>
  <select id="locale" aria-label="${t.language}">${Object.entries(languages).map(([key, label]) =>
    `<option value="${key}" ${key === lang ? 'selected' : ''}>${label}</option>`).join('')}</select>
  ${control('theme')}<button data-do="connect" aria-label="${t.connect}" class="soft">${icon('connect')}<span>${t.connect}</span></button></header>
  <nav aria-label="${t.menu}"><div id="buttons">${nav.map((name, i) =>
    `<a href="#${name}" ${i === 0 ? 'aria-current="location"' : ''}>${icon(name)}${t[name]}</a>`).join('')}</div>
  ${!previewOnly && options.directory ? `<a href="/owner/directory?lang=${lang}">${icon('audience')}${t.directory}</a>` : ''}
  <div class="flex"></div><div id="source"></div>${returnLink}</nav>
  <button class="scrim" data-do="menu" tabindex="-1" aria-label="${t.close}"></button>
  <main id="workspace"><section id="overview">
    <div class="headline"><h1>${t.title}</h1><div class="tools"><div class="period">${[7,14,30].map(n =>
      `<button data-days="${n}">${t.days.replace('{n}', n)}</button>`).join('')}</div>${control('refresh')}</div></div>
    <div id="dates"></div><div role="status" id="status"></div><div id="body"></div>
  </section><aside id="insight"></aside></main>
  <dialog id="setup" aria-labelledby="setupTitle"></dialog>`
$('locale').onchange = event => { location.href = location.pathname + '?lang=' + event.target.value }
const compact = matchMedia('(max-width: 900px)')
function setMenu(open) {
  app.classList.toggle('open', open)
  document.querySelector('[data-do="menu"]').setAttribute('aria-expanded', String(open))
  $('workspace').inert = compact.matches && open
}
setMenu(!compact.matches)
compact.onchange = () => setMenu(!compact.matches)
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && compact.matches && !$('setup').open) {
    setMenu(false)
    document.querySelector('header button').focus()
  }
})

function validHost(value) {
  return value.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value) &&
    !/\.(localhost|local|internal|lan|test|invalid|example|onion)$/.test(value)
}

function setupTask() {
  const input = $('setupHost')
  const host = input.value.trim().toLowerCase()
  input.setCustomValidity(validHost(host) ? '' : t.domain + ' · example.com')
  if (!input.reportValidity()) return ''
  return [
    t.prepare.replace('{host}', host),
    'site.config.json · analytics.domain = ' + host,
    'analyticsAdmin · enabled, auth (account / access), team + aud (access), siteId, read',
    'Worker Secrets · A7S_OWNER_EMAIL, A7S_STATS_API_KEY',
    '/admin · /api/admin/analytics · /api/config (canAdmin)',
    'pnpm typecheck · pnpm exec playwright test tests/admin.spec.ts',
  ].join('\n')
}

function setup() {
  $('setup').innerHTML = `<div class="row"><h2 id="setupTitle">${t.setup}</h2>${control('close')}</div>
    <ol><li>${t.step1}<code>site.config.json · analytics.domain</code></li>
    <li>${t.step2}<code>analyticsAdmin.enabled = true<br>auth = "account" / "access" (team, aud)<br>A7S_OWNER_EMAIL</code></li>
    <li>${t.step3}<code>analyticsAdmin.read = true<br>analyticsAdmin.siteId<br>A7S_STATS_API_KEY</code></li></ol>
    <label for="setupHost">${t.domain}</label>
    <div class="setupTask"><input id="setupHost" required maxlength="253" placeholder="example.com"
      autocomplete="off" autocapitalize="off" spellcheck="false">
      <button class="primary" data-do="prepare">${icon('copy')}${t.setupCopy}</button></div>
    <p role="status" id="setupNotice" class="muted">${t.quota}</p>
    <div class="tools"><a class="soft" href="https://a7s.ai/docs/api.md" rel="noreferrer" target="_blank">${t.guide} ↗</a>${ownerLink}
    <button class="soft" data-do="close">${t.skip}</button></div>`
  const host = $('setupHost')
  if (!previewOnly && validHost(location.hostname)) host.value = location.hostname
  host.oninput = () => {
    host.setCustomValidity('')
    $('setupNotice').textContent = t.quota
  }
  $('setup').showModal()
}

// Synthetic counts are built entirely in the browser. The preview document's
// CSP also forbids fetch. No network failure can silently select this dataset.
function example(n) {
  const people = [96,122,117,148,131,168,152,163,154,192,176,153,198,217,192,154,143,174,212,220,203,182,237,223,209,251,218,264,252,289].slice(-n)
  const views = people.map((v,i) => v + Math.floor(v * (0.37 + (i % 3) * 0.14)))
  const ai = people.map((v,i) => Math.round(v * (0.15 + (i % 4) * 0.08)))
  const sum = list => list.reduce((a,b) => a+b, 0)
  const total = { visitors: Math.round(sum(people) * 0.84), pageviews: sum(views), aiVisits: sum(ai), referred: 9 * n }
  const day = offset => new Date(Date.UTC(2026, 5, 30 + offset)).toISOString().slice(0, 10)
  const period = k => ({ from: day(1 - (k + 1) * n), to: day(-k * n) })
  const points = list => list.map((human,i) => ({ date: day(i+1-n), value: { human, ai: ai[i] } }))
  const table = (keys, weights) => ({ items: keys.map((key, i) => ({
    key, visitors: Math.floor(total.visitors * weights[i]), pageviews: Math.floor(total.pageviews * weights[i]),
  })) })
  const event = human => ({ human, ai: 0 })
  return { status: 'ok', period: period(0), previous: period(1), timezone: 'UTC', current: total, issues: [],
    sections: {
      previous: { visitors: Math.round(total.visitors * .86), pageviews: Math.round(total.pageviews * .82),
        aiVisits: Math.round(total.aiVisits * 1.07), referred: 7 * n },
      visitors: points(people), pageviews: points(views), bots: 16*n,
      channel: table(['search','direct','social','ai'], [.46,.32,.17,.05]),
      page: table(['/','/media','/docs','/pricing'], [.51,.25,.14,.1]),
      country: table(['US','DE','JP','FR','BR'], [.33,.21,.14,.1,.09]),
      device: table(['mobile','desktop','tablet'], [.54,.41,.05]),
      samples: event(49*n), downloads: event(13*n), recipients: 10*n,
      downloads_search: event(3*n), downloads_direct: event(7*n), downloads_social: event(2*n),
      entry_search: { key: '/', visitors: 43*n }, entry_direct: { key: '/media', visitors: 32*n },
      entry_social: { key: '/', visitors: 25*n },
    } }
}

function identity() {
  $('identity').textContent = demo ? t.example : location.hostname
  $('source').innerHTML = `<div class="tag">${demo ? t.only : t.site}</div>` + (previewOnly ? ownerLink :
    `<button data-do="toggle">${icon(demo ? 'site' : 'example')}${demo ? t.site : t.preview}</button>`)
  $('buttons').hidden = !report
  for (const b of document.querySelectorAll('[data-days]')) b.setAttribute('aria-pressed', String(Number(b.dataset.days) === days))
  document.querySelector('[data-do="refresh"]').hidden = demo
}

function showIssue(data) {
  clearInterval(countdown)
  const reasons = data.status === 'ok' ? data.issues : [data.status]
  const node = $('status')
  if (!reasons.length) { node.replaceChildren(); return }
  if (data.retry) {
    retryUntil = Date.now() + 1000 * data.retry
    retryReason = reasons.includes('limited') ? 'limited' : 'unavailable'
  }
  const message = (report ? t.partial + ' · ' : '') + reasons.map(key => t[key] || t.invalid).join(' ')
  function update() {
    const seconds = Math.ceil((retryUntil - Date.now()) / 1000)
    node.textContent = message + (seconds > 0 ? ' ' + t.retry.replace('{n}',seconds) : '')
    if (seconds <= 0) clearInterval(countdown)
  }
  update()
  if (retryUntil > Date.now()) countdown = setInterval(update, 1000)
}

async function load() {
  const id = ++generation
  report = null
  task = ''
  selected = ''
  clearInterval(countdown)
  identity()
  for (const k of ['body','insight','dates','status']) $(k).replaceChildren()
  if (demo) { report = example(days); display(); return }
  if (previewOnly) return
  $('status').textContent = t.loading
  $('body').innerHTML = '<div class="skeleton"></div>'
  let data
  try {
    if (retryUntil > Date.now()) data = { status: retryReason }
    else {
      const response = await fetch('/api/admin/analytics?days=' + days, {
        credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(24_000),
      })
      data = await response.json()
    }
  } catch { data = { status: 'unavailable' } }
  if (id !== generation) return
  if (data.status === 'ok') { report = data; display(); return }
  const setupNeeded = data.status === 'setup'
  $('status').replaceChildren()
  if (!setupNeeded) showIssue(data)
  $('body').innerHTML = `<div class="intro"><h2>${setupNeeded ? t.setup : t.missing}</h2>
    <p>${setupNeeded ? t.step1 : t.measure}</p>
    <div class="tools"><button class="primary" data-do="toggle">${t.preview}</button>
    <button class="soft" data-do="connect">${t.connect}</button>
    <a href="/?lang=${lang}#studio">${t.skip}</a></div></div>`
}

function delta(value, previous) {
  if (!(previous > 0)) return previous === 0 ? (value === 0 ? '0%' : '+' + num(value)) : '—'
  const percent = (value / previous - 1) * 100
  return (percent > 0 ? '+' : '') + num(Math.round(percent * 10) / 10) + '%'
}

function display() {
  identity()
  showIssue(report)
  const { period, timezone, current, sections: s } = report
  const prior = s.previous
  $('dates').textContent = [demo ? t.only : '', range(period), timezone,
    prior ? t.prior + ' ' + range(report.previous) : ''].filter(Boolean).join('  ·  ')
  $('body').innerHTML = `<div class="metrics">${['visitors','pageviews','aiVisits','recipients'].map(key => {
    const value = key === 'recipients' ? s.recipients : current[key]
    const change = key === 'recipients' ? t.files + ' ' + num(s.downloads?.human) : delta(value, prior?.[key])
    return `<div><span>${t[key]}</span><strong>${num(value)}</strong><small>${change}</small></div>`
  }).join('')}</div>
  ${!current.visitors && !current.pageviews && !current.aiVisits && !s.bots ? `<p>${t.empty}</p>` : ''}
  <div id="trend"></div><div class="minor">
  <span>${t.referred} <b>${num(current.referred)}</b></span>
  <span>${t.bots} <b>${num(s.bots)}</b></span>
  ${current.usd == null ? '' : `<span>${t.usd} <b>${num(current.usd)}</b></span>`}</div>
  <section id="audience"></section>
  <section id="actions"><h2>${t.actions}</h2>
  <table><thead><tr><th>${t.actions}</th><th>${t.human}</th><th>${t.ai}</th></tr></thead>
  <tbody>${['samples','downloads',...(report.live ? ['completed'] : [])].map(key =>
    `<tr><th>${t[key]}</th><td>${num(s[key]?.human)}</td><td>${num(s[key]?.ai)}</td></tr>`).join('')}
  </tbody></table><p class="muted">${t.counts}</p></section>`
  chart()
  table()
  insight()
}

function tabs(group, keys, value) {
  return `<div class="tabs">${keys.map(k => `<button data-${group}="${k}" aria-pressed="${k === value}">${t[k]}</button>`).join('')}</div>`
}

function chart() {
  const data = report.sections[metric === 'aiVisits' ? 'pageviews' : metric]
  const values = data?.map(p => p.value?.[metric === 'aiVisits' ? 'ai' : 'human'])
  const head = `<div class="row"><h2>${t.trend}</h2>${tabs('metric', ['visitors','pageviews','aiVisits'], metric)}</div>`
  if (!values?.some(Number.isFinite)) {
    $('trend').innerHTML = head + `<p>${t.missing}</p>`
    return
  }
  const max = Math.max(2, Math.ceil(Math.max(...values.filter(Number.isFinite)) * .55) * 2)
  const x = i => 800 * i / (days - 1)
  const y = value => 168 - value / max * 158
  const paths = []
  let line = ''
  for (const [i, value] of values.entries()) {
    if (Number.isFinite(value)) line += (line ? ' L' : 'M') + x(i) + ' ' + y(value)
    if (!Number.isFinite(value) || i === days - 1) {
      if (line) paths.push(line)
      line = ''
    }
  }
  const fill = paths.length === 1 && values.every(Number.isFinite)
  const labels = [0, Math.floor((days - 1)/3), Math.floor(2*(days-1)/3), days-1]
  $('trend').innerHTML = head + `<div class="plot">
    <div class="axis">${[max,max/2,0].map(n => `<small>${num(n)}</small>`).join('')}</div>
    <div class="graph"><svg aria-hidden="true" viewBox="0 0 800 180" preserveAspectRatio="none">
      <defs><linearGradient id="wash" x2="0" y2="1"><stop stop-color="currentColor" stop-opacity=".13"/>
      <stop offset="100%" stop-color="currentColor" stop-opacity=".01"/></linearGradient></defs>
      <path d="M0 10H800M0 89H800M0 168H800" stroke="var(--a7s-hairline)" fill="none" stroke-dasharray="4 4"/>
      ${fill ? `<path d="${paths[0]} L800 168H0Z" fill="url(#wash)"/>` : ''}
      ${paths.map(path => `<path d="${path}" vector-effect="non-scaling-stroke" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>`).join('')}
      <line id="guide" y1="5" y2="168" stroke="var(--a7s-ink-muted)" stroke-dasharray="3 3"/>
      <ellipse id="dot" rx="5" ry="5" stroke="var(--a7s-paper)" stroke-width="2" fill="var(--a7s-seal)"/>
    </svg><input id="cursor" type="range" min="0" max="${days-1}" value="${days-1}" aria-label="${t.trend}">
    <div class="row">${labels.map(i => `<small>${shortDate(data[i].date)}</small>`).join('')}</div>
    </div></div><output id="reading" for="cursor"></output>`
  function read(index) {
    const value = values[index]
    $('cursor').value = index
    $('guide').setAttribute('x1', x(index))
    $('guide').setAttribute('x2', x(index))
    $('dot').setAttribute('cx', x(index))
    $('dot').setAttribute('cy', y(value ?? 0))
    $('dot').setAttribute('visibility', value == null ? 'hidden' : 'visible')
    $('dot').setAttribute('rx', 4000 / Math.max(100, $('cursor').clientWidth))
    const reading = shortDate(data[index].date) + ' · ' + t[metric] + '  ' + num(value)
    $('reading').textContent = reading
    $('cursor').setAttribute('aria-valuetext', reading)
  }
  $('cursor').oninput = e => read(+e.target.value)
  $('cursor').onpointermove = e => {
    if (e.pointerType === 'mouse') read(Math.min(days-1, Math.max(0, Math.round(e.offsetX / e.target.clientWidth * (days-1)))))
  }
  read(days-1)
}

const regions = new Intl.DisplayNames([lang], { type: 'region' })
const label = key => t[key] ?? (/^[A-Z]{2}$/.test(key) ? regions.of(key) : key)
const pct = (value, base) => base > 0 && value != null ? num(value / base * 100) : '—'
function table() {
  const s = report.sections, group = s[dimension]
  const head = `<div class="row"><h2>${t.audience}</h2>${tabs('dim',['channel','page','country','device'], dimension)}</div>`
  const fields = ['visitors','pageviews']
  const items = group?.items.slice().sort((a,b) => (a[sort]-b[sort]) * (ascending ? 1 : -1)) ?? []
  const max = Math.max(1,...items.map(item => item[sort]))
  const channels = dimension === 'channel'
  const rows = items.map(item => {
    const open = item.key === selected
    const downloads = s['downloads_' + item.key]?.human
    const landing = s['entry_' + item.key]
    const detail = [t.share + ' ' + (report.current.pageviews ? pct(item.pageviews, report.current.pageviews) + '%' : '—')]
    if (channels) {
      detail.push(t.density + '  ' + pct(downloads, item.pageviews))
      if (landing) detail.push(t.entry + '  ' + landing.key + ' · ' + t.visitors + ' ' + num(landing.visitors))
    }
    return `<tr data-item="${item.key}"><th><button aria-expanded="${open}" data-item="${item.key}">
      <span aria-hidden="true">${open ? '⌄' : '›'}</span>${escapeHtml(label(item.key))}</button>
      <progress aria-hidden="true" value="${item[sort]}" max="${max}"></progress></th>
      ${fields.map(k => `<td>${num(item[k])}</td>`).join('')}
      ${channels ? `<td>${num(downloads)}</td>` : ''}</tr>
      ${open ? `<tr class="details"><td colspan="${channels ? 4 : 3}">${detail.join(' · ')}</td></tr>` : ''}`
  }).join('')
  $('audience').innerHTML = head + (rows ? `<table><thead><tr><th>${t[dimension]}</th>
    ${fields.map(k => `<th aria-sort="${sort === k ? (ascending ? 'ascending' : 'descending') : 'none'}">
    <button data-sort="${k}">${t[k]} ${sort === k ? ascending ? '↑' : '↓' : ''}</button></th>`).join('')}
    ${channels ? `<th>${t.files}</th>` : ''}</tr></thead><tbody>${rows}</tbody></table>` : `<p>${t.missing}</p>`) +
    `<p class="muted">${channels ? t.topThree : ''} ${group?.limited ? t.limitedRows : ''}</p>`
}

function insight() {
  const { current, sections: s, timezone, period, issues } = report
  const eligible = (s.channel?.items ?? []).slice(0,3)
    .map(item => ({ ...item, downloads: s['downloads_' + item.key]?.human, entry: s['entry_' + item.key] }))
    .filter(item => item.pageviews >= 100 && item.downloads > 0)
    .sort((a,b) => a.downloads / a.pageviews - b.downloads / b.pageviews)
  const low = eligible[0], high = eligible.at(-1)
  const missingPreview = !issues.length && s.downloads?.human > 0 && s.samples?.human === 0
  const gap = !missingPreview && !issues.length && eligible.length >= 2 && low.downloads / low.pageviews < high.downloads / high.pageviews * .8
  let advice = report.daily || issues.length || !s.downloads?.human ? t.measure : t.check
  if (missingPreview) advice = t.checkSample
  if (gap) {
    const a = 100 * low.downloads / low.pageviews
    const b = 100 * high.downloads / high.pageviews
    const entry = low.entry?.key === '/' ? t.home : low.entry?.key ?? t.entry
    const values = { lo: label(low.key), hi: label(high.key), a: num(a), b: num(b), diff: num(Math.round(100 * (1 - a/b))), entry }
    advice = t.gap.replace(/\{(\w+)\}/g, (_, key) => values[key])
  }
  const evidence = gap ? [low,high].map(item =>
    [label(item.key), t.pageviews + ' ' + num(item.pageviews), t.downloads + ' ' + num(item.downloads),
      t.density + ' ' + pct(item.downloads, item.pageviews),
      ...(item.entry ? [t.entry + ' ' + item.entry.key + ' · ' + t.visitors + ' ' + num(item.entry.visitors)] : [])]) :
    [[t.pageviews, num(current.pageviews)], [t.samples, num(s.samples?.human)], [t.downloads, num(s.downloads?.human)]]
  const quality = [demo ? t.only : report.daily ? t.daily : t.raw,
    issues.length ? t.partial : ''].filter(Boolean).join(' · ')
  task = [demo ? t.example : t.site, period.from + ' – ' + period.to + ' · ' + timezone,
    quality, ...evidence.map(parts => parts.join(' · ')), t.topThree, t.counts, t.save, advice, t.draft].join('\n')
  $('insight').innerHTML = `<article><h2>${icon('insight')}${t.insight}</h2>
    ${gap ? `<p class="muted">${t.density}</p>` : ''}
    ${evidence.map(parts => `<div class="evidence"><div class="row"><b>${parts[0]}</b>
      <strong>${gap ? parts[3].split(' ').at(-1) : parts[1]}</strong></div>
      ${gap ? `<small>${parts[1]} · ${parts[2]}${parts[4] ? '<br>'+parts[4] : ''}</small>` : ''}</div>`).join('')}
    <p>${escapeHtml(advice)}</p><button class="primary" data-do="copy">${icon('copy')}${t.copy}</button>
    <p class="muted" id="notice" role="status">${t.local}</p></article>
    <article><h2>${icon('quality')}${t.quality}</h2><p>${quality}</p><p class="muted">${t.save}</p>
    ${demo ? '' : `<small>${report.cached ? t.cached : t.cache} · ${new Date(report.asOf).toLocaleTimeString(lang, {timeZone:timezone})}</small><p class="muted">${t.quota}</p>`}
    <button data-do="connect">${icon('connect')}${t.connect}</button></article>`
}

app.addEventListener('click', async e => {
  const target = e.target.closest('button, tr[data-item], a')
  if (!target) return
  const data = target.dataset
  if (target.hash && nav.includes(target.hash.slice(1))) {
    for (const a of $('buttons').children) a.removeAttribute('aria-current')
    target.setAttribute('aria-current', 'location')
    if (compact.matches) setMenu(false)
  }
  if (data.days && Number(data.days) !== days) { days = +data.days; load() }
  if (data.metric) {
    metric = data.metric
    chart()
    document.querySelector('[data-metric="' + metric + '"]').focus({preventScroll:true})
  }
  if (data.dim || data.item || data.sort) {
    if (data.dim) { dimension = data.dim; selected = '' }
    if (data.item) selected = selected === data.item ? '' : data.item
    if (data.sort) { ascending = sort === data.sort && !ascending; sort = data.sort }
    table()
    const name = data.dim ? 'dim' : data.item ? 'item' : 'sort'
    document.querySelector('button[data-' + name + '="' + data[name] + '"]').focus({preventScroll:true})
  }
  switch (data.do) {
    case 'menu': setMenu(!app.classList.contains('open')); break
    case 'theme': {
      const root = document.documentElement
      root.dataset.theme = getComputedStyle(root).colorScheme === 'dark' ? 'light' : 'dark'
      break
    }
    case 'connect': setup(); break
    case 'close': $('setup').close(); break
    case 'refresh': load(); break
    case 'toggle':
      if (!previewOnly) {
        demo = !demo
        if (compact.matches) setMenu(false)
        load()
        document.querySelector('[data-days][aria-pressed="true"]').focus()
      }
      break
    case 'prepare':
    case 'copy': {
      const prepare = data.do === 'prepare'
      const value = prepare ? setupTask() : task
      if (!value) return
      const notice = $(prepare ? 'setupNotice' : 'notice')
      try {
        await navigator.clipboard.writeText(value)
        notice.textContent = t.copied
      } catch {
        const box = document.createElement('textarea')
        box.readOnly = true
        box.setAttribute('aria-label', prepare ? t.setupCopy : t.copy)
        box.value = value
        notice.replaceChildren(box)
        box.select()
      }
      break
    }
  }
})

if (!previewOnly) {
  window.addEventListener('pagehide', () => { ++generation; report = null; task = ''; app.replaceChildren() })
  window.addEventListener('pageshow', e => { if (e.persisted) location.reload() })
}
load()
