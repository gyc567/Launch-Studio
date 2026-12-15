import type { locale } from './messages.ts'

export interface AccountSlotProps {
  section: 'files' | 'keys'
  scope: string
  session?: string
  language: ReturnType<typeof locale>
  role: 'owner' | 'member'
  kind: 'personal' | 'team'
  onScopeChanged: () => void
}

export { AccountSlot, hasFiles, hasKeys } from './resource-slot.tsx'
