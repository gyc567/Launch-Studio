export const sections = ['profile', 'sessions', 'credits', 'orders', 'teams', 'files', 'keys'] as const

// Never forward arbitrary URLs, fragments, query strings or draft contents through sign-in.
export function destination(value: unknown) {
  return value === '/' || sections.some(section => value === '/account#' + section)
    ? String(value) : '/account'
}
