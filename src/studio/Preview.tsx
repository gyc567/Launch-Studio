import { useState } from 'react'
import { agentGuide } from '../agent-docs'
import type { StudioMode } from '../catalog'
import type { Messages } from '../i18n'

const waveformBars = Array.from({ length: 31 }, (_, index) => ({
  id: `wave-${index}`,
  height: `${12 + (index * 19 + index ** 2) % 42}px`,
}))

export function Preview({ kind, text, guidePublic }: { kind: StudioMode; text: Messages; guidePublic: boolean }) {
  if (kind === 'tts') {
    return <div className="audio-preview">
      <div className="waveform" aria-hidden="true">{waveformBars.map(bar =>
        <span key={bar.id} style={{ height: bar.height }} />)}</div>
      <audio controls preload="none" src="/sample/voiceover.mp3" aria-label={text.voice}>
        <track kind="captions" src="/sample/captions.vtt" srcLang="en" label={text.captions} />
      </audio>
    </div>
  }
  if (kind === 'agent-api') {
    return <div className="api-preview">
      <div>{text.agentResult}</div>
      <pre>{JSON.stringify({ mode: 'demo', assets: ['copy'] }, null, 2)}</pre>
      <AgentInstructions text={text} guidePublic={guidePublic} />
    </div>
  }
  if (kind === 'video' || kind === 'launch-assistant') {
    return <video controls playsInline preload="metadata" aria-label={text.videoLabel}
      poster={kind === 'launch-assistant' ? '/sample/poster.jpg' : undefined} src="/sample/launch-film.mp4">
      <track kind="captions" src="/sample/captions.vtt" srcLang="en" label={text.captions} />
    </video>
  }
  return <img src="/sample/poster.jpg" alt={`${text.sampleTitle} · ${text.image}`} width="1280" height="720" />
}

function AgentInstructions({ text, guidePublic }: { text: Messages; guidePublic: boolean }) {
  const [status, setStatus] = useState<'copied' | 'error' | null>(null)

  async function copyGuide() {
    try {
      await navigator.clipboard.writeText(agentGuide)
      setStatus('copied')
    } catch { setStatus('error') }
  }

  return <details className="agent-instructions">
    <summary>{text.agentDocs}</summary>
    <pre>{agentGuide}</pre>
    <div>
      <button type="button" onClick={copyGuide}>{text.copyGuide}</button>
      {guidePublic && <a href="/agent.md">/agent.md ↗</a>}
    </div>
    <span role="status">{status && text[status]}</span>
  </details>
}
