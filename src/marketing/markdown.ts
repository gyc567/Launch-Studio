export interface MarkdownDocument {
  frontmatter: Record<string, string>
  body: string
  html: string
}

function escapeHtml(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function safeHref(raw: string): { href: string; external: boolean } {
  const trimmed = raw.trim()
  if (/^(https?:\/\/|\/|#|mailto:)/i.test(trimmed)) {
    return {
      href: escapeHtml(trimmed),
      external: /^https?:\/\//i.test(trimmed),
    }
  }
  return { href: '#', external: false }
}

function findClosingDelimiter(input: string, delimiter: string, from: number): number {
  let cursor = from
  while (cursor < input.length) {
    if (input[cursor] === '`') {
      const endCode = input.indexOf('`', cursor + 1)
      if (endCode > cursor) {
        cursor = endCode + 1
        continue
      }
    }
    if (input.startsWith(delimiter, cursor)) {
      if (delimiter === '*' && input[cursor + 1] === '*') {
        cursor += 2
        continue
      }
      return cursor
    }
    cursor++
  }
  return -1
}

function parseLink(input: string, start: number): { label: string; href: string; end: number } | null {
  let depth = 0
  let closeBracket = -1
  for (let i = start; i < input.length; i++) {
    if (input[i] === '`') {
      const endCode = input.indexOf('`', i + 1)
      if (endCode > i) {
        i = endCode
        continue
      }
    }
    if (input[i] === '[') depth++
    else if (input[i] === ']') {
      depth--
      if (depth === 0) {
        closeBracket = i
        break
      }
    }
  }
  if (closeBracket < 0 || input[closeBracket + 1] !== '(') return null

  let parenDepth = 0
  let closeParen = -1
  for (let i = closeBracket + 1; i < input.length; i++) {
    const ch = input[i]
    if (ch === '(') parenDepth++
    else if (ch === ')') {
      parenDepth--
      if (parenDepth === 0) {
        closeParen = i
        break
      }
    }
  }
  if (closeParen < 0) return null

  const label = input.slice(start + 1, closeBracket)
  const href = input.slice(closeBracket + 2, closeParen)
  if (!label || !href) return null
  return { label, href, end: closeParen + 1 }
}

function renderInline(line: string): string {
  const parts: string[] = []
  let plainStart = 0
  let cursor = 0

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      parts.push(escapeHtml(line.slice(plainStart, end)))
    }
  }

  while (cursor < line.length) {
    const ch = line[cursor]

    if (ch === '`') {
      const close = line.indexOf('`', cursor + 1)
      if (close > cursor + 1) {
        flushPlain(cursor)
        parts.push(`<code>${escapeHtml(line.slice(cursor + 1, close))}</code>`)
        cursor = close + 1
        plainStart = cursor
        continue
      }
    }

    if (ch === '[') {
      const link = parseLink(line, cursor)
      if (link) {
        flushPlain(cursor)
        const { href, external } = safeHref(link.href)
        const target = external ? ' target="_blank" rel="noopener noreferrer"' : ''
        parts.push(`<a href="${href}"${target}>${renderInline(link.label)}</a>`)
        cursor = link.end
        plainStart = cursor
        continue
      }
    }

    if (ch === '*' && line[cursor + 1] === '*') {
      const close = findClosingDelimiter(line, '**', cursor + 2)
      if (close > cursor + 2) {
        flushPlain(cursor)
        parts.push(`<strong>${renderInline(line.slice(cursor + 2, close))}</strong>`)
        cursor = close + 2
        plainStart = cursor
        continue
      }
    }

    if (ch === '*' && line[cursor + 1] !== '*') {
      const close = findClosingDelimiter(line, '*', cursor + 1)
      if (close > cursor + 1) {
        flushPlain(cursor)
        parts.push(`<em>${renderInline(line.slice(cursor + 1, close))}</em>`)
        cursor = close + 1
        plainStart = cursor
        continue
      }
    }

    cursor++
  }

  flushPlain(line.length)
  return parts.join('')
}

export function parseFrontmatter(raw: string): { frontmatter: Record<string, string>; body: string } {
  const normalized = raw.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) {
    return { frontmatter: {}, body: normalized.trim() }
  }
  const end = normalized.indexOf('\n---\n', 4)
  if (end < 0) {
    return { frontmatter: {}, body: normalized.trim() }
  }
  const header = normalized.slice(4, end)
  const body = normalized.slice(end + 5).trim()
  const frontmatter: Record<string, string> = {}
  for (const line of header.split('\n')) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim()
    const value = line.slice(colon + 1).trim().replace(/^['"]|['"]$/g, '')
    if (key) frontmatter[key] = value
  }
  return { frontmatter, body }
}

export function renderMarkdown(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const blocks: string[] = []
  let inCode = false
  let codeLines: string[] = []
  let listItems: string[] = []
  let paragraph: string[] = []

  const flushParagraph = () => {
    if (!paragraph.length) return
    blocks.push(`<p>${renderInline(paragraph.join(' '))}</p>`)
    paragraph = []
  }

  const flushList = () => {
    if (!listItems.length) return
    blocks.push(`<ul>${listItems.map(item => `<li>${renderInline(item)}</li>`).join('')}</ul>`)
    listItems = []
  }

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      flushParagraph()
      flushList()
      if (inCode) {
        blocks.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`)
        codeLines = []
        inCode = false
      } else {
        inCode = true
      }
      continue
    }

    if (inCode) {
      codeLines.push(line)
      continue
    }

    const trimmed = line.trim()
    if (!trimmed) {
      flushParagraph()
      flushList()
      continue
    }

    const heading = /^(#{1,4})\s+(.+)$/.exec(trimmed)
    if (heading) {
      flushParagraph()
      flushList()
      const level = heading[1]!.length
      blocks.push(`<h${level}>${renderInline(heading[2]!)}</h${level}>`)
      continue
    }

    if (trimmed.startsWith('> ')) {
      flushParagraph()
      flushList()
      blocks.push(`<blockquote><p>${renderInline(trimmed.slice(2))}</p></blockquote>`)
      continue
    }

    if (/^[-*]\s+/.test(trimmed)) {
      flushParagraph()
      listItems.push(trimmed.replace(/^[-*]\s+/, ''))
      continue
    }

    flushList()
    paragraph.push(trimmed)
  }

  if (inCode && codeLines.length) {
    blocks.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`)
  }
  flushParagraph()
  flushList()
  return blocks.join('\n')
}

export function parseMarkdownDocument(raw: string): MarkdownDocument {
  const { frontmatter, body } = parseFrontmatter(raw)
  return { frontmatter, body, html: renderMarkdown(body) }
}
