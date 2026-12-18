import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { translations, type Locale } from '../i18n'
import { officialLaunchLink } from './site'
import { Dialog, Icon, ImportBrief } from './ui'

function language(title: string, hint: string, label: string, example: string, prefix: string, start: string,
  end: string, copy: string, copied: string, manual: string, tryIt: string, alternative: string, second: string) {
  return { title, hint, label, example, prefix, start, end, copy, copied, manual, tryIt, alternative, second }
}

const wishes = {
  en: language('From a wish to a production-ready product', 'Give your coding agent your wish and {guide} to get a preview.',
    'Your idea', 'Create a poster and a narrated, captioned 15-second video from one product description',
    'Please read ', ' first, then turn “', '” into a production-ready product. Show me a preview first.',
    'Copy for agent', 'Copied. Paste into your coding agent.', 'Select and copy the instruction below.', 'Try the studio',
    'Turn a book title and a quote into a shareable reading poster', 'Turn my notes into a short audio briefing with a transcript'),
  zh: language('许愿式编程，把想法做成生产级产品', '把你的愿望和 {guide} 一起交给编程 Agent，先看产品预览。', '你的愿望',
    '输入一句剧情设定，生成一张首帧海报和一条带配音字幕的 15 秒短剧',
    '请先读 ', ' ，帮我把「', '」做成生产级产品，先给我看预览。', '复制给 Agent', '已复制，粘贴给编程 Agent 即可。',
    '请选中并复制下方完整指令。', '体验短剧工作台', '输入书名和一句摘录，生成适合分享的读书海报', '把笔记变成一段带文字稿的语音简报'),
  ja: language('願いをコードに、公開できる製品に', 'アイデアと {guide} をコーディングエージェントに渡してプレビューを確認。', 'アイデア',
    '一文の製品紹介からポスターとナレーション・字幕付きの15秒動画を作る',
    'まず ', ' を読んで、「', '」を本番向けの製品にしてください。最初にプレビューを見せてください。',
    '指示をコピー', 'コピーしました。エージェントに貼り付けてください。', '次の指示を選択してコピーしてください。', 'ローンチアシスタントを試す',
    '書名と引用から読書ポスターを作る', 'メモを文字起こし付きの音声にまとめる'),
  ko: language('소원을 코드로, 출시할 제품으로', '아이디어와 {guide}를 코딩 에이전트에 전달해 미리보기를 확인하세요.', '아이디어',
    '제품 설명 한 문장으로 포스터와 자막 및 내레이션이 있는 15초 영상 만들기',
    '먼저 ', ' 문서를 읽고 “', '” 아이디어를 출시 가능한 제품으로 만들어 주세요. 미리보기를 먼저 보여 주세요.',
    '지시문 복사', '복사했어요. 코딩 에이전트에 붙여넣으세요.', '아래 지시문을 선택해 복사하세요.', '출시 도우미 체험',
    '책 제목과 인용문으로 독서 포스터 만들기', '메모를 대본이 있는 오디오 브리핑으로 바꾸기'),
  de: language('Vom Wunsch zum produktionsreifen Produkt', 'Gib deinem Coding-Agenten deine Idee und {guide} für eine Vorschau.', 'Deine Idee',
    'Aus einem Satz zum Produkt ein Poster und ein 15-Sekunden-Video mit Stimme und Untertiteln erstellen',
    'Lies zuerst ', ' und mache aus „', '“ ein produktionsreifes Produkt. Zeige mir zuerst eine Vorschau.',
    'Auftrag kopieren', 'Kopiert. In den Coding-Agenten einfügen.', 'Markiere und kopiere den Auftrag unten.', 'Launch-Assistent testen',
    'Aus Buchtitel und Zitat ein Poster erstellen', 'Aus Notizen ein kurzes Audio mit Transkript erstellen'),
  fr: language('Du souhait au produit prêt à lancer', 'Donnez votre idée et {guide} à votre agent de programmation pour obtenir un aperçu.', 'Votre idée',
    'Créer une affiche et une vidéo de 15 secondes avec voix et sous-titres à partir d’une phrase',
    'Lis d’abord ', ' puis transforme « ', ' » en produit prêt pour la production. Montre-moi d’abord un aperçu.',
    'Copier la consigne', 'Copié. Collez la consigne dans votre agent.', 'Sélectionnez et copiez la consigne ci-dessous.', 'Essayer l’assistant de lancement',
    'Créer une affiche avec le titre d’un livre et une citation', 'Transformer mes notes en résumé audio avec transcription'),
  es: language('De un deseo a un producto listo para lanzar', 'Dale tu idea y {guide} a tu agente de programación para ver una vista previa.', 'Tu idea',
    'Crear un cartel y un vídeo narrado de 15 segundos con subtítulos a partir de una frase',
    'Lee primero ', ' y convierte «', '» en un producto listo para producción. Enséñame primero una vista previa.',
    'Copiar instrucción', 'Copiado. Pega la instrucción en tu agente.', 'Selecciona y copia la instrucción de abajo.', 'Probar el asistente de lanzamiento',
    'Crear un cartel con el título de un libro y una cita', 'Convertir notas en un resumen de audio con transcripción'),
  pt: language('De um desejo a um produto pronto para lançar', 'Passe a ideia e {guide} ao agente de programação para ver uma prévia.', 'Sua ideia',
    'Criar um cartaz e um vídeo de 15 segundos com voz e legendas a partir de uma frase',
    'Leia primeiro ', ' e transforme “', '” em um produto pronto para produção. Mostre primeiro uma prévia.',
    'Copiar instrução', 'Copiado. Cole a instrução no seu agente.', 'Selecione e copie a instrução abaixo.', 'Testar o assistente de lançamento',
    'Criar um cartaz com o título de um livro e uma citação', 'Transformar notas em um resumo em áudio com transcrição'),
} satisfies Record<Locale, unknown>

const repo = 'https://github.com/A7s-AI/a7s-builder'
const startGuideUrl = 'https://builder.a7s.ai/start.md'

/**
 * 是否显示底部的 A7s 引导入口（发布到 A7s / 行为分析示例）。
 * 本项目已接入 A7s.ai，页面不该再引导用户去 A7s 发布或看演示 —— 默认关掉。
 */
const SHOW_A7S_LINKS = false
const help = {
  en: ['How to start', 'MIT Open Source', 'Edit the example or import a short text file.', 'Copy the instruction into your coding agent along with the public start guide.', 'Review the preview before you approve deployment.'],
  zh: ['如何开始', 'MIT 开源', '改写示例，或用加号导入一段文本。', '把完整指令复制给你的编程 Agent，直接读取公开上手指南。', '先看预览，满意后再确认部署。'],
  ja: ['始め方', 'MIT オープンソース', '例を編集するかテキストを読み込みます。', '公開スタートガイド付きの指示をコーディングエージェントに貼り付けます。', 'プレビューを確認してから公開を承認します。'],
  ko: ['시작 방법', 'MIT 오픈소스', '예시를 수정하거나 텍스트를 가져오세요.', '공개 시작 가이드가 포함된 지시문을 코딩 에이전트에 붙여넣으세요.', '미리보기를 확인하고 배포를 승인하세요.'],
  de: ['Erste Schritte', 'MIT Open Source', 'Passe das Beispiel an oder importiere Text.', 'Kopiere den Auftrag samt öffentlicher Startanleitung in deinen Coding-Agenten.', 'Prüfe die Vorschau vor der Freigabe.'],
  fr: ['Bien démarrer', 'Open Source MIT', 'Modifiez l’exemple ou importez un texte.', 'Collez la consigne et le guide de démarrage public dans votre agent.', 'Vérifiez l’aperçu avant d’autoriser la publication.'],
  es: ['Cómo empezar', 'Código abierto MIT', 'Edita el ejemplo o importa un texto.', 'Pega la instrucción junto con la guía de inicio pública en tu agente.', 'Revisa la vista previa antes de autorizar la publicación.'],
  pt: ['Como começar', 'Código aberto MIT', 'Edite o exemplo ou importe um texto.', 'Cole a instrução com o guia de início público no seu agente.', 'Confira a prévia antes de autorizar a publicação.'],
} satisfies Record<Locale, string[]>

export function StartLinks({ locale }: { locale: Locale }) {
  const [open, setOpen] = useState(false)
  const [title, licenseLabel, ...steps] = help[locale]
  return <>
    <nav className="start-links" aria-label={title}>
      <button type="button" className="text-button" onClick={() => setOpen(true)}>{title}</button>
      <a href={repo} target="_blank" rel="noreferrer" className="text-button">GitHub · {licenseLabel}</a>
    </nav>
    {open && <Dialog title={title} locale={locale} close={() => setOpen(false)}>
      <section className="start-help">
        <h2>{title}</h2>
        <ol>{steps.map(step => <li key={step}>{step}</li>)}</ol>
        <a href={repo} target="_blank" rel="noreferrer">GitHub · {licenseLabel} ↗</a>
      </section>
    </Dialog>}
  </>
}

const landscapeRidges = Array.from({ length: 32 }, (_, n) => ({
  id: `ridge-${n}`,
  strokeWidth: 0.65 + n / 40,
  d: `M-2 ${33 + n * 3.2} C50 ${32 + n * 1.9} 84 ${92 + n * 1.7} 143 ${72 + n * 2} S214 ${29 + n * 3} 244 ${42 + n * 2.7}`,
}))

// Linework for the public entry point is independent of the protected campaign.
function Landscape() {
  return <svg viewBox="0 0 240 116" width="240" height="116" aria-hidden="true">
    <rect width="240" height="116" fill="#ebe8de" />
    <circle cx="157" cy="42" r="23" fill="#df744e" />
    {landscapeRidges.map(ridge =>
      <path key={ridge.id} fill="none" stroke="#303633" strokeWidth={ridge.strokeWidth} d={ridge.d} />)}
    <path d="M43 39 117 14 84 54 71 40Z" fill="#fff" stroke="#292c29" strokeLinejoin="round" />
    <path d="m71 40 46-26-54 19 3 15Z" fill="#292c29" />
  </svg>
}

const examples: Record<Locale, [string, string]> = {
  en: ['Try the studio', 'Explore behavior analytics sample'],
  zh: ['体验短剧工作台', '查看行为分析示例'],
  ja: ['ローンチアシスタントを試す', '行動分析の例を見る'],
  ko: ['출시 도우미 체험', '행동 분석 예시 보기'],
  de: ['Launch-Assistent testen', 'Beispielanalyse ansehen'],
  fr: ['Essayer l’assistant de lancement', 'Voir un exemple d’analyse'],
  es: ['Probar el asistente de lanzamiento', 'Ver ejemplo de análisis'],
  pt: ['Testar o assistente de lançamento', 'Ver exemplo de análise'],
}

export function Wish({ locale, enter, interactive, openGrowth }: {
  locale: Locale; interactive: boolean; enter: () => void; openGrowth?: () => void
}) {
  // undefined until the browser hands off the field, null for an untouched
  // preset, and a string (including an intentional empty string) for edits.
  const [draft, setDraft] = useState<string | null>()
  const [preset, setPreset] = useState<'example' | 'alternative' | 'second'>('example')
  const [feedback, setFeedback] = useState<{ command: string; copied: boolean }>()
  const field = useRef<HTMLTextAreaElement>(null)
  const text = translations[locale]
  const copy = wishes[locale]
  const idea = draft ?? copy[preset]
  const file = 'start.md'
  const url = startGuideUrl
  const [before, after] = copy.hint.split('{guide}')

  useLayoutEffect(() => {
    const input = field.current!
    if (draft === undefined) {
      // SSR shows the example as a placeholder. Do not assign to .value on
      // handoff: doing so can end an IME composition or move the caret.
      if (input.value || document.activeElement === input) {
        setDraft(input.value)
      } else {
        // The browser only applies this default to a pristine textarea.
        input.defaultValue = idea
        setDraft(input.value === idea ? null : input.value)
      }
    } else if (draft === null && input.value !== idea) {
      input.value = idea
    }
  }, [draft, idea])

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure textarea height whenever idea text changes
  useEffect(() => {
    const element = field.current!
    function resize() {
      element.style.height = 'auto'
      element.style.height = `${element.scrollHeight}px`
    }
    resize()
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [idea])
  const command = copy.prefix + url + copy.start + idea + copy.end
  const status = feedback?.command === command ? feedback : undefined

  async function copyWish() {
    try {
      await navigator.clipboard.writeText(command)
      setFeedback({ command, copied: true })
    } catch { setFeedback({ command, copied: false }) }
  }

  return <main className="wish-home">
    <button type="button" className="try-tool" disabled={!interactive} aria-label={officialLaunchLink ? text.preview : copy.tryIt} onClick={enter}>
      <Landscape />{!officialLaunchLink && <span>{copy.tryIt} <Icon name="open" /></span>}
    </button>
    <h1>{locale === 'zh'
      ? <>{copy.title.split('，')[0]}<span>，</span><br />{copy.title.split('，')[1]}</>
      : copy.title}</h1>
    <p>{before}<a href={url} title={help[locale][1]} target="_blank" rel="noreferrer">{file}</a>{after}</p>
    <div className="composer wish">
      <textarea aria-label={copy.label} rows={2} ref={field} maxLength={2000} defaultValue={draft === null ? idea : ''} placeholder={copy[preset]}
        onInput={event => { setDraft(event.currentTarget.value); setFeedback(undefined) }} />
      <div className="tools">
        <ImportBrief locale={locale} limit={2000} disabled={!interactive} change={value => {
          if (!field.current) return
          field.current.value = value
          setDraft(value)
          setFeedback(undefined)
          field.current.focus()
        }} />
        <span className="file-types" aria-hidden="true">.txt / .md</span>
        <button type="button" className="primary" onClick={copyWish} disabled={!interactive || !idea.trim()}>
          <Icon name={status?.copied ? 'tick' : 'copy'} />{copy.copy}
        </button>
      </div>
    </div>
    <div role="status" className="copy-state">{status && (status.copied ? copy.copied : copy.manual)}</div>
    {status && !status.copied && <textarea className="manual" aria-label={copy.manual} readOnly value={command}
      onFocus={event => event.target.select()} rows={5} />}
    <nav className="mode-nav" aria-label={text.examples}>
      {(['example', 'alternative', 'second'] as const).map((key, index) =>
        <button type="button" key={key} disabled={!interactive} aria-pressed={draft == null && preset === key}
          onClick={() => { setDraft(null); setFeedback(undefined); setPreset(key); field.current?.focus() }}>
          <Icon name={(['launch-assistant', 'image', 'tts'] as const)[index]} />
          {[text.workspace, text.image, text.voice][index]}
        </button>)}
    </nav>
    {/* A7s 引导入口已隐藏：本项目已接入 A7s.ai，页面不该再引导用户去 A7s 发布或看演示。 */}
    {/* 恢复时把 SHOW_A7S_LINKS 改回 true，并取下面这段注释即可。 */}
    {/* <div className="wish-links">
      <a className="text-button" href="https://launch.a7s.ai/" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
        <Icon name="video" />{examples[locale][0]}<Icon name="open" />
      </a>
      {openGrowth && <button type="button" className="text-button" disabled={!interactive} onClick={openGrowth}>
        <Icon name="chart" />{examples[locale][1]}<Icon name="open" />
      </button>}
    </div> */}
  </main>
}
