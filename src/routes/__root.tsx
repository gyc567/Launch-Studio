import { CommerceNavigation } from '../commerce/navigation.tsx'
import { HeadContent, Scripts, createRootRoute } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { initialLocale } from '../studio/locale'
import { officialDemo, siteSeo } from '../studio/site'
import styles from '../style.css?url'

const defaultTitle = officialDemo ? 'a7S Builder' : (siteSeo.title || 'Launch Studio')

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { title: defaultTitle },
    ],
    links: [
      { rel: 'stylesheet', href: styles },
    ],
  }),
  shellComponent: Document,
  notFoundComponent: () => (
    <main>
      <h1>Page not found</h1>
      <a href="/">{defaultTitle}</a>
    </main>
  ),
})

function Document({ children }: { children: ReactNode }) {
  return (
    <html lang={initialLocale()}>
      <head>
        <HeadContent />
      </head>
      <body><CommerceNavigation />
        {children}
        <Scripts />
      </body>
    </html>
  )
}
