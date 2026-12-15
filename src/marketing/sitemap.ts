import type { SitemapEntry } from '../seo'
import { loadBlogPosts } from './content'

export function marketingSitemapEntries(): SitemapEntry[] {
  const staticEntries: SitemapEntry[] = [
    { path: '/landing', changefreq: 'weekly', priority: '0.9' },
    { path: '/pricing', changefreq: 'weekly', priority: '0.8' },
    { path: '/blog', changefreq: 'weekly', priority: '0.7' },
    { path: '/changelog', changefreq: 'weekly', priority: '0.6' },
    { path: '/waitlist', changefreq: 'monthly', priority: '0.6' },
  ]
  const blogEntries: SitemapEntry[] = loadBlogPosts().map(post => ({
    path: `/blog/${post.slug}`,
    lastmod: post.date,
    changefreq: 'monthly',
    priority: '0.6',
  }))
  return [...staticEntries, ...blogEntries]
}
