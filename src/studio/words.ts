import type { Locale } from '../i18n'

const fields = [
  'menu', 'close', 'recent', 'empty', 'newTask', 'retry', 'loading', 'attach', 'invalid', 'admin',
  'live', 'tryDemo', 'backToLive', 'noCost', 'loginHint', 'return',
] as const
function row(...values: Fields) {
  return Object.fromEntries(fields.map((key, index) => [key, values[index]])) as Record<typeof fields[number], string>
}
type Strings<T extends readonly string[]> = { [K in keyof T]: string }
type Fields = Strings<typeof fields>

export const words = {
  en: row('Menu', 'Close', 'Recent previews', 'Your previews will appear here until you leave.', 'New task', 'Retry', 'Loading…',
    'Import a .txt or .md brief', 'Choose a short, plain text or Markdown file that fits the field.', 'Admin',
    'Live generation', 'Try the sample', 'Return to live generation', 'No credits used', 'Sign in to preview the sample.', 'Back to ideas'),
  zh: row('菜单', '关闭', '最近预览', '本次打开的预览会暂存在这里。', '新建任务', '重试', '正在加载…',
    '导入 .txt 或 .md 文本', '请选择未超过输入长度的纯文本或 Markdown 文件。', '管理后台',
    '真实生成', '体验预制样例', '返回真实生成', '不扣积分', '登录后即可预览样例。', '返回许愿'),
  ja: row('メニュー', '閉じる', '最近のプレビュー', 'このページを閉じるまでプレビューを表示します。', '新しいタスク', '再試行', '読み込み中…',
    '説明を .txt または .md から読み込む', '入力欄に収まるテキストまたは Markdown ファイルを選んでください。', '管理',
    '本番生成', 'サンプルを試す', '本番生成に戻る', 'クレジット消費なし', 'ログインするとサンプルを表示できます。', 'アイデアに戻る'),
  ko: row('메뉴', '닫기', '최근 미리보기', '페이지를 떠나기 전까지 여기에 표시됩니다.', '새 작업', '다시 시도', '불러오는 중…',
    '.txt 또는 .md에서 설명 가져오기', '입력란에 맞는 짧은 텍스트 또는 Markdown 파일을 선택하세요.', '관리',
    '실제 생성', '샘플 사용', '실제 생성으로 돌아가기', '크레딧 차감 없음', '로그인하면 샘플을 볼 수 있어요.', '아이디어로 돌아가기'),
  de: row('Menü', 'Schließen', 'Letzte Vorschauen', 'Vorschauen bleiben hier, bis du die Seite verlässt.', 'Neue Aufgabe', 'Erneut versuchen', 'Laden…',
    'Beschreibung aus .txt oder .md laden', 'Wähle eine kurze Text- oder Markdown-Datei, die in das Feld passt.', 'Verwaltung',
    'Live-Erstellung', 'Beispiel testen', 'Zur Live-Erstellung', 'Keine Credits nötig', 'Melde dich für die Vorschau an.', 'Zurück zur Idee'),
  fr: row('Menu', 'Fermer', 'Aperçus récents', 'Vos aperçus restent ici tant que cette page est ouverte.', 'Nouvelle tâche', 'Réessayer', 'Chargement…',
    'Importer une description .txt ou .md', 'Choisissez un fichier texte ou Markdown assez court pour ce champ.', 'Administration',
    'Création en direct', 'Essayer l’exemple', 'Revenir à la création', 'Aucun crédit débité', 'Connectez-vous pour voir l’exemple.', 'Retour aux idées'),
  es: row('Menú', 'Cerrar', 'Vistas recientes', 'Verás tus vistas previas aquí hasta que salgas.', 'Nueva tarea', 'Reintentar', 'Cargando…',
    'Importar un texto .txt o .md', 'Elige un archivo de texto o Markdown que quepa en el campo.', 'Administración',
    'Creación en vivo', 'Probar ejemplo', 'Volver a la creación', 'Sin gastar créditos', 'Inicia sesión para ver el ejemplo.', 'Volver a la idea'),
  pt: row('Menu', 'Fechar', 'Pré-visualizações recentes', 'As prévias aparecem aqui até você sair.', 'Nova tarefa', 'Tentar novamente', 'Carregando…',
    'Importar descrição .txt ou .md', 'Escolha um arquivo de texto ou Markdown que caiba no campo.', 'Administração',
    'Geração ao vivo', 'Testar exemplo', 'Voltar à geração', 'Sem gastar créditos', 'Entre para ver o exemplo.', 'Voltar à ideia'),
} satisfies Record<Locale, unknown>

export const growth: Record<Locale, string> = {
  en: 'Behavior analytics sample', zh: '行为分析示例', ja: '行動分析の例', ko: '행동 분석 예시',
  de: 'Analysebeispiel', fr: 'Exemple d’analyse', es: 'Ejemplo de análisis', pt: 'Exemplo de análise',
}

export const ownerLogin: Record<Locale, string> = {
  en: 'Owner sign-in', zh: '站主登录', ja: '管理者ログイン', ko: '소유자 로그인',
  de: 'Admin-Anmeldung', fr: 'Accès propriétaire', es: 'Acceso del titular', pt: 'Acesso do titular',
}
