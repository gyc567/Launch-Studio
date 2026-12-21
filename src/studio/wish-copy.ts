/**
 * 许愿页（Wish）的文案与指令构造 —— 纯数据 + 纯函数，不含 React。
 * 单独成模块是为了能在 node 侧直接测「A7s 引导隐藏后指令里不含 A7s 地址」。
 */
import type { Locale } from '../i18n'

function language(title: string, hint: string, label: string, example: string, prefix: string, start: string,
  end: string, copy: string, copied: string, manual: string, tryIt: string, alternative: string, second: string,
  hintPlain: string, prefixPlain: string) {
  return {
    title, hint, label, example, prefix, start, end, copy, copied, manual, tryIt, alternative, second,
    // A7s 引导隐藏时用：无指南版说明句 + 无指南版指令前缀（位置参数一律追加在末尾）
    hintPlain, prefixPlain,
  }
}

/** 单一语言的文案结构 */
export type WishCopy = ReturnType<typeof language>

export const wishes = {
  en: language('From a wish to a production-ready product', 'Give your coding agent your wish and {guide} to get a preview.',
    'Your idea', 'Create a poster and a narrated, captioned 15-second video from one product description',
    'Please read ', ' first, then turn “', '” into a production-ready product. Show me a preview first.',
    'Copy for agent', 'Copied. Paste into your coding agent.', 'Select and copy the instruction below.', 'Try the studio',
    'Turn a book title and a quote into a shareable reading poster', 'Turn my notes into a short audio briefing with a transcript',
    'Give your coding agent your wish to get a preview.', 'Please turn \u201c'),
  zh: language('许愿式编程，把想法做成生产级产品', '把你的愿望和 {guide} 一起交给编程 Agent，先看产品预览。', '你的愿望',
    '输入一句剧情设定，生成一张首帧海报和一条带配音字幕的 15 秒短剧',
    '请先读 ', ' ，帮我把「', '」做成生产级产品，先给我看预览。', '复制给 Agent', '已复制，粘贴给编程 Agent 即可。',
    '请选中并复制下方完整指令。', '体验短剧工作台', '输入书名和一句摘录，生成适合分享的读书海报', '把笔记变成一段带文字稿的语音简报',
    '把你的愿望交给编程 Agent，先看产品预览。', '请帮我把「'),
  ja: language('願いをコードに、公開できる製品に', 'アイデアと {guide} をコーディングエージェントに渡してプレビューを確認。', 'アイデア',
    '一文の製品紹介からポスターとナレーション・字幕付きの15秒動画を作る',
    'まず ', ' を読んで、「', '」を本番向けの製品にしてください。最初にプレビューを見せてください。',
    '指示をコピー', 'コピーしました。エージェントに貼り付けてください。', '次の指示を選択してコピーしてください。', 'ローンチアシスタントを試す',
    '書名と引用から読書ポスターを作る', 'メモを文字起こし付きの音声にまとめる',
    'アイデアをコーディングエージェントに渡してプレビューを確認。', '「'),
  ko: language('소원을 코드로, 출시할 제품으로', '아이디어와 {guide}를 코딩 에이전트에 전달해 미리보기를 확인하세요.', '아이디어',
    '제품 설명 한 문장으로 포스터와 자막 및 내레이션이 있는 15초 영상 만들기',
    '먼저 ', ' 문서를 읽고 “', '” 아이디어를 출시 가능한 제품으로 만들어 주세요. 미리보기를 먼저 보여 주세요.',
    '지시문 복사', '복사했어요. 코딩 에이전트에 붙여넣으세요.', '아래 지시문을 선택해 복사하세요.', '출시 도우미 체험',
    '책 제목과 인용문으로 독서 포스터 만들기', '메모를 대본이 있는 오디오 브리핑으로 바꾸기',
    '아이디어를 코딩 에이전트에 전달해 미리보기를 확인하세요.', '\u201c'),
  de: language('Vom Wunsch zum produktionsreifen Produkt', 'Gib deinem Coding-Agenten deine Idee und {guide} für eine Vorschau.', 'Deine Idee',
    'Aus einem Satz zum Produkt ein Poster und ein 15-Sekunden-Video mit Stimme und Untertiteln erstellen',
    'Lies zuerst ', ' und mache aus „', '“ ein produktionsreifes Produkt. Zeige mir zuerst eine Vorschau.',
    'Auftrag kopieren', 'Kopiert. In den Coding-Agenten einfügen.', 'Markiere und kopiere den Auftrag unten.', 'Launch-Assistent testen',
    'Aus Buchtitel und Zitat ein Poster erstellen', 'Aus Notizen ein kurzes Audio mit Transkript erstellen',
    'Gib deinem Coding-Agenten deine Idee f\u00fcr eine Vorschau.', 'Mache aus \u201e'),
  fr: language('Du souhait au produit prêt à lancer', 'Donnez votre idée et {guide} à votre agent de programmation pour obtenir un aperçu.', 'Votre idée',
    'Créer une affiche et une vidéo de 15 secondes avec voix et sous-titres à partir d’une phrase',
    'Lis d’abord ', ' puis transforme « ', ' » en produit prêt pour la production. Montre-moi d’abord un aperçu.',
    'Copier la consigne', 'Copié. Collez la consigne dans votre agent.', 'Sélectionnez et copiez la consigne ci-dessous.', 'Essayer l’assistant de lancement',
    'Créer une affiche avec le titre d’un livre et une citation', 'Transformer mes notes en résumé audio avec transcription',
    'Donnez votre id\u00e9e \u00e0 votre agent de programmation pour obtenir un aper\u00e7u.', 'Transforme \u00ab '),
  es: language('De un deseo a un producto listo para lanzar', 'Dale tu idea y {guide} a tu agente de programación para ver una vista previa.', 'Tu idea',
    'Crear un cartel y un vídeo narrado de 15 segundos con subtítulos a partir de una frase',
    'Lee primero ', ' y convierte «', '» en un producto listo para producción. Enséñame primero una vista previa.',
    'Copiar instrucción', 'Copiado. Pega la instrucción en tu agente.', 'Selecciona y copia la instrucción de abajo.', 'Probar el asistente de lanzamiento',
    'Crear un cartel con el título de un libro y una cita', 'Convertir notas en un resumen de audio con transcripción',
    'Dale tu idea a tu agente de programaci\u00f3n para ver una vista previa.', 'Convierte \u00ab'),
  pt: language('De um desejo a um produto pronto para lançar', 'Passe a ideia e {guide} ao agente de programação para ver uma prévia.', 'Sua ideia',
    'Criar um cartaz e um vídeo de 15 segundos com voz e legendas a partir de uma frase',
    'Leia primeiro ', ' e transforme “', '” em um produto pronto para produção. Mostre primeiro uma prévia.',
    'Copiar instrução', 'Copiado. Cole a instrução no seu agente.', 'Selecione e copie a instrução abaixo.', 'Testar o assistente de lançamento',
    'Criar um cartaz com o título de um livro e uma citação', 'Transformar notas em um resumo em áudio com transcrição',
    'Passe a ideia ao seu agente de programa\u00e7\u00e3o para ver uma pr\u00e9via.', 'Transforme \u201c'),
} satisfies Record<Locale, unknown>

export const repo = 'https://github.com/A7s-AI/a7s-builder'
export const startGuideUrl = 'https://builder.a7s.ai/start.md'

/**
 * 是否显示底部的 A7s 引导入口（发布到 A7s / 行为分析示例）。
 * 本项目已接入 A7s.ai，页面不该再引导用户去 A7s 发布或看演示 —— 默认关掉。
 */
export const SHOW_A7S_LINKS = false

export const help = {
  en: ['How to start', 'MIT Open Source', 'Edit the example or import a short text file.', 'Copy the instruction into your coding agent along with the public start guide.', 'Review the preview before you approve deployment.'],
  zh: ['如何开始', 'MIT 开源', '改写示例，或用加号导入一段文本。', '把完整指令复制给你的编程 Agent，直接读取公开上手指南。', '先看预览，满意后再确认部署。'],
  ja: ['始め方', 'MIT オープンソース', '例を編集するかテキストを読み込みます。', '公開スタートガイド付きの指示をコーディングエージェントに貼り付けます。', 'プレビューを確認してから公開を承認します。'],
  ko: ['시작 방법', 'MIT 오픈소스', '예시를 수정하거나 텍스트를 가져오세요.', '공개 시작 가이드가 포함된 지시문을 코딩 에이전트에 붙여넣으세요.', '미리보기를 확인하고 배포를 승인하세요.'],
  de: ['Erste Schritte', 'MIT Open Source', 'Passe das Beispiel an oder importiere Text.', 'Kopiere den Auftrag samt öffentlicher Startanleitung in deinen Coding-Agenten.', 'Prüfe die Vorschau vor der Freigabe.'],
  fr: ['Bien démarrer', 'Open Source MIT', 'Modifiez l’exemple ou importez un texte.', 'Collez la consigne et le guide de démarrage public dans votre agent.', 'Vérifiez l’aperçu avant d’autoriser la publication.'],
  es: ['Cómo empezar', 'Código abierto MIT', 'Edita el ejemplo o importa un texto.', 'Pega la instrucción junto con la guía de inicio pública en tu agente.', 'Revisa la vista previa antes de autorizar la publicación.'],
  pt: ['Como começar', 'Código aberto MIT', 'Edite o exemplo ou importe um texto.', 'Cole a instrução com o guia de início público no seu agente.', 'Confira a prévia antes de autorizar a publicação.'],
} satisfies Record<Locale, string[]>


/**
 * 拼出给编程 Agent 的完整指令。
 * A7s 引导隐藏时（SHOW_A7S_LINKS=false）不能出现 A7s 的公开指南地址，
 * 改用无指南版前缀（prefixPlain），句子仍然完整可执行。
 */
export function buildWishCommand(copy: WishCopy, idea: string, showA7s = SHOW_A7S_LINKS): string {
  if (!idea.trim()) return ''
  return showA7s
    ? copy.prefix + startGuideUrl + copy.start + idea + copy.end
    : copy.prefixPlain + idea + copy.end
}

/** 页面说明句：A7s 引导隐藏时不含任何 A7s 痕迹 */
export function buildWishHint(copy: WishCopy, showA7s = SHOW_A7S_LINKS): string {
  if (!showA7s) return copy.hintPlain
  const [before, after] = copy.hint.split('{guide}')
  return `${before}${startGuideUrl}${after}`
}
