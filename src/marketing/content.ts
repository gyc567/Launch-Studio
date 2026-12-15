import { parseMarkdownDocument } from './markdown'
import changelogSource from './content/changelog.md?raw'

export interface BlogPost {
  slug: string
  title: string
  date: string
  lang: string
  summary: string
  readingTime: string
  tags: string[]
  html: string
}

export interface ChangelogDocument {
  title: string
  subtitle: string
  html: string
}

const rawBlogFiles = import.meta.glob('./content/blog/*.md', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>

export function loadBlogPosts(): BlogPost[] {
  const posts: BlogPost[] = []
  for (const [path, raw] of Object.entries(rawBlogFiles)) {
    const parsed = parseMarkdownDocument(raw)
    const fallbackSlug = path.split('/').at(-1)?.replace(/\.md$/i, '') ?? 'post'
    const slug = parsed.frontmatter.slug || fallbackSlug
    posts.push({
      slug,
      title: parsed.frontmatter.title || slug,
      date: parsed.frontmatter.date || '2026-01-01',
      lang: (parsed.frontmatter.lang || 'en').toLowerCase(),
      summary: parsed.frontmatter.summary || '',
      readingTime: parsed.frontmatter.readingTime || '3 min read',
      tags: (parsed.frontmatter.tags || '')
        .split(',')
        .map(tag => tag.trim())
        .filter(Boolean),
      html: parsed.html,
    })
  }
  return posts.sort((a, b) => b.date.localeCompare(a.date))
}

export function findBlogPost(slug: string): BlogPost | undefined {
  return loadBlogPosts().find(post => post.slug === slug)
}

export function loadChangelog(): ChangelogDocument {
  const parsed = parseMarkdownDocument(changelogSource)
  return {
    title: parsed.frontmatter.title || 'Changelog',
    subtitle: parsed.frontmatter.subtitle || '',
    html: parsed.html,
  }
}
