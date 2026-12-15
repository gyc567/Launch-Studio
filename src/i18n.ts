export const languageNames = {
  en: 'English', zh: '简体中文', ja: '日本語', ko: '한국어',
  de: 'Deutsch', fr: 'Français', es: 'Español', pt: 'Português',
} as const

export type Locale = keyof typeof languageNames

const keys = [
  'workspace', 'examples', 'tag', 'title', 'accent', 'subtitle', 'brief', 'placeholder', 'useExample', 'samplePrompt',
  'generate', 'generating', 'sampleNotice', 'sample', 'preview', 'sampleTitle', 'empty', 'ready', 'download',
  'bundle', 'copy', 'image', 'voice', 'captions', 'film', 'clean', 'agent', 'login', 'code', 'signOut',
  'badCode', 'unavailable', 'error', 'downloadError', 'downloaded', 'language', 'analytics', 'connect',
  'analyticsHint', 'skip', 'videoLabel', 'agentDocs', 'agentResult', 'blankTitle', 'blankHint', 'optional', 'clear', 'video', 'copyGuide', 'copied', 'unlock', 'downloading', 'cancelDownload', 'downloadCanceled',
] as const

type TextKey = typeof keys[number]
type Copy = { readonly [K in TextKey]: string }
type StringTuple<T extends readonly unknown[]> = { readonly [K in keyof T]: string }
type Rows = StringTuple<typeof keys>

function labels(...values: Rows): Copy {
  return Object.fromEntries(keys.map((key, index) => [key, values[index]])) as Copy
}

export const translations = {
  en: labels(
    'Short-drama studio', 'Try an example', 'Demo mode', 'What short drama are you', 'making?', 'One sentence of premise in. Storyboard, keyframes, voiceover and a 15-second cut out.',
    'Story premise', 'What is the story?', 'Use an example', 'A delivery rider brakes hard at a rainy intersection, then realises he has lost one second of memory.',
    'Preview sample', 'Creating…', 'Try your own premise. This demo returns a pre-made sample.', 'Pre-made sample', 'Cut preview', 'Five Seconds Reversed', 'Create a preview to unlock the downloadable files.', 'Your sample is ready.', 'Download',
    'Cut kit (.zip)', 'Storyboard & copy', 'Keyframe poster', 'Voiceover', 'Captions', 'Film with music', 'Film without music', 'Agent API', 'Sign in', 'Demo access code', 'Sign out',
    'That access code is invalid.', 'Demo access is unavailable on this deployment.', 'Something went wrong. Please try again.', 'The file could not be downloaded. Please try again.', 'Download started.', 'Language', 'Connect A7s.ai', 'Read the setup guide',
    'After you connect your site, see how real users try your product and what they download.', 'Skip for now', 'Play the 15-second sample film', 'Agent API instructions', 'Sample response', 'Your project is ready', 'Add a module to try a product workflow.', 'Optional', 'Clear preview', 'Video', 'Copy instructions', 'Instructions copied.', 'Sign in with your demo access code to unlock the preview and downloads.', 'Downloading…', 'Cancel download', 'Download canceled.',
  ),
  zh: labels(
    '短剧工作台', '试试示例', '演示模式', '想拍什么短剧？', '说清设定就够了', '一句话创意进去，分镜、首帧、配音、15 秒成片出来。',
    '剧情设定', '你想讲什么故事？', '填入示例', '一个送餐员在雨夜路口急停，回头看信号灯时，发现自己丢了一秒记忆。',
    '预览样例', '制作中…', '可以输入自己的设定。本演示返回预制样例。', '预制样例', '成片预览', '倒转五秒', '制作预览后即可下载素材。', '样例已就绪。', '下载',
    '成片素材包 (.zip)', '分镜与文案', '首帧海报', '配音', '字幕', '有配乐短片', '无配乐短片', 'Agent API', '登录', '演示访问码', '退出登录',
    '访问码无效。', '此部署暂未开放演示。', '发生错误，请重试。', '文件下载失败，请重试。', '下载已启动。', '语言', '接入 A7s.ai', '查看接入指南',
    '站主授权接入后，就能看到真实用户怎么用、下载了哪些素材。', '暂时跳过', '播放 15 秒示例短片', 'Agent API 调用说明', '示例响应', '项目已就绪', '添加模块后即可体验产品流程。', '可选', '清除预览', '视频', '复制说明', '已复制说明。', '使用演示访问码登录后，即可预览样例并下载素材。', '正在下载…', '取消下载', '下载已取消。',
  ),
  ja: labels(
    'ローンチアシスタント', 'サンプルを試す', 'デモモード', 'どんな製品を公開しますか？', '', '製品を一文で紹介すると、ポスター、15 秒のナレーション動画、素材一式をプレビューできます。',
    '製品の説明', 'どんな製品ですか？', '例を入力', 'Focal Arc は深い集中のための静かなフォーカスタイマーです。',
    'サンプルを表示', '作成中…', '自由に入力できます。このデモでは用意されたサンプルを表示します。', '用意されたサンプル', 'キャンペーンのプレビュー', 'Focal Arc', 'プレビューを作成すると素材をダウンロードできます。', 'サンプルができました。', 'ダウンロード',
    '素材一式 (.zip)', '紹介文', 'ポスター', 'ナレーション', '字幕', '音楽ありの動画', '音楽なしの動画', 'Agent API', 'ログイン', 'デモアクセスコード', 'ログアウト',
    'アクセスコードが正しくありません。', 'この環境ではデモを利用できません。', 'エラーが発生しました。もう一度お試しください。', 'ファイルをダウンロードできませんでした。', 'ダウンロードが始まりました。', '言語', 'A7s.ai に接続', '設定ガイドを読む',
    'サイト管理者の許可後に、正常なダウンロードを計測できます。', '今はスキップ', '15 秒のサンプル動画を再生', 'Agent API の使い方', 'レスポンス例', 'プロジェクトの準備ができました', 'モジュールを追加して操作を試す。', '任意', 'プレビューを消去', '動画', '手順をコピー', '手順をコピーしました。', 'デモアクセスコードでログインすると、プレビューとダウンロードが使えます。', 'ダウンロード中…', 'ダウンロードを中止', 'ダウンロードを中止しました。',
  ),
  ko: labels(
    '출시 도우미', '예제 체험', '데모 모드', '어떤 제품을', '출시하시나요?', '제품을 한 문장으로 소개하고 포스터, 15초 내레이션 영상, 출시 자료를 미리 보세요.',
    '제품 소개', '어떤 제품인가요?', '예제 입력', 'Focal Arc는 깊이 집중할 시간을 마련해 주는 조용한 타이머입니다.',
    '샘플 미리보기', '만드는 중…', '자유롭게 입력하세요. 이 데모는 미리 준비된 예제를 제공합니다.', '준비된 예제', '캠페인 미리보기', 'Focal Arc', '미리보기를 만들면 파일을 다운로드할 수 있습니다.', '예제가 준비되었습니다.', '다운로드',
    '출시 자료 (.zip)', '소개 문구', '포스터', '내레이션', '자막', '음악이 있는 영상', '음악이 없는 영상', 'Agent API', '로그인', '데모 접속 코드', '로그아웃',
    '접속 코드가 올바르지 않습니다.', '이 배포에서는 데모를 이용할 수 없습니다.', '오류가 발생했습니다. 다시 시도하세요.', '파일을 다운로드하지 못했습니다.', '다운로드가 시작되었습니다.', '언어', 'A7s.ai 연결', '설정 안내 읽기',
    '사이트 소유자가 허용하면 성공한 다운로드를 측정할 수 있습니다.', '지금은 건너뛰기', '15초 예제 영상 재생', 'Agent API 사용 방법', '응답 예제', '프로젝트가 준비되었습니다', '모듈을 추가해 작동 방식을 체험하세요.', '선택 사항', '미리보기 지우기', '영상', '사용 방법 복사', '사용 방법을 복사했습니다.', '데모 접속 코드로 로그인하면 미리보기와 다운로드를 이용할 수 있습니다.', '다운로드 중…', '다운로드 취소', '다운로드가 취소되었습니다.',
  ),
  de: labels(
    'Launch-Assistent', 'Beispiel ausprobieren', 'Demomodus', 'Welches Produkt', 'stellst du vor?', 'Aus einem Satz werden ein Poster, ein vertonter 15-Sekunden-Film und ein Launch-Paket.',
    'Produktbeschreibung', 'Was macht dein Produkt?', 'Beispiel einsetzen', 'Focal Arc ist ein ruhiger Timer für konzentriertes Arbeiten.',
    'Beispiel ansehen', 'Wird erstellt…', 'Gib eine eigene Beschreibung ein. Die Demo liefert ein vorbereitetes Beispiel.', 'Vorbereitetes Beispiel', 'Kampagnenvorschau', 'Focal Arc', 'Erstelle eine Vorschau, um die Dateien herunterzuladen.', 'Dein Beispiel ist fertig.', 'Herunterladen',
    'Launch-Paket (.zip)', 'Launch-Text', 'Poster', 'Sprecherstimme', 'Untertitel', 'Film mit Musik', 'Film ohne Musik', 'Agent API', 'Anmelden', 'Demo-Zugangscode', 'Abmelden',
    'Der Zugangscode ist ungültig.', 'Der Demo-Zugang ist hier nicht verfügbar.', 'Etwas ist schiefgelaufen. Versuche es erneut.', 'Die Datei konnte nicht heruntergeladen werden.', 'Download gestartet.', 'Sprache', 'A7s.ai verbinden', 'Einrichtungsanleitung lesen',
    'Erfasse erfolgreiche Downloads, nachdem du die Datenerfassung für deine Website freigegeben hast.', 'Jetzt überspringen', '15-Sekunden-Beispielfilm abspielen', 'Anleitung zur Agent API', 'Beispielantwort', 'Dein Projekt ist bereit', 'Füge ein Modul hinzu, um einen Ablauf zu testen.', 'Optional', 'Vorschau löschen', 'Video', 'Anleitung kopieren', 'Anleitung kopiert.', 'Melde dich mit deinem Demo-Zugangscode an, um die Vorschau und Downloads freizuschalten.', 'Download läuft…', 'Download abbrechen', 'Download abgebrochen.',
  ),
  fr: labels(
    'Assistant de lancement', 'Essayer un exemple', 'Mode démo', 'Quel produit', 'lancez-vous ?', 'Une phrase suffit pour obtenir une affiche, un film narré de 15 secondes et un kit de lancement.',
    'Description du produit', 'Que fait votre produit ?', 'Utiliser un exemple', 'Focal Arc est un minuteur discret pour mieux se concentrer.',
    'Voir l’exemple', 'Création…', 'Essayez votre propre texte. La démo fournit un exemple préparé.', 'Exemple préparé', 'Aperçu de la campagne', 'Focal Arc', 'Créez un aperçu pour télécharger les fichiers.', 'Votre exemple est prêt.', 'Télécharger',
    'Kit de lancement (.zip)', 'Texte de lancement', 'Affiche', 'Voix off', 'Sous-titres', 'Film avec musique', 'Film sans musique', 'Agent API', 'Se connecter', 'Code d’accès à la démo', 'Se déconnecter',
    'Ce code d’accès est invalide.', 'La démo est indisponible sur ce déploiement.', 'Une erreur est survenue. Réessayez.', 'Le fichier n’a pas pu être téléchargé.', 'Téléchargement lancé.', 'Langue', 'Connecter A7s.ai', 'Lire le guide',
    'Mesurez les téléchargements réussis après avoir autorisé la collecte sur votre site.', 'Passer pour le moment', 'Lire le film de démonstration de 15 secondes', 'Instructions de l’Agent API', 'Exemple de réponse', 'Votre projet est prêt', 'Ajoutez un module pour essayer un parcours.', 'Facultatif', 'Effacer l’aperçu', 'Vidéo', 'Copier les instructions', 'Instructions copiées.', 'Connectez-vous avec votre code d’accès à la démo pour ouvrir l’aperçu et les téléchargements.', 'Téléchargement en cours…', 'Annuler le téléchargement', 'Téléchargement annulé.',
  ),
  es: labels(
    'Asistente de lanzamiento', 'Probar un ejemplo', 'Modo de demostración', '¿Qué producto', 'vas a lanzar?', 'Una frase se convierte en un cartel, un vídeo narrado de 15 segundos y un kit de lanzamiento.',
    'Descripción del producto', '¿Qué hace tu producto?', 'Usar un ejemplo', 'Focal Arc es un temporizador discreto para concentrarte en lo importante.',
    'Ver ejemplo', 'Creando…', 'Prueba tu propia descripción. La demo devuelve un ejemplo preparado.', 'Ejemplo preparado', 'Vista previa de la campaña', 'Focal Arc', 'Crea una vista previa para descargar los archivos.', 'Tu ejemplo está listo.', 'Descargar',
    'Kit de lanzamiento (.zip)', 'Texto de lanzamiento', 'Cartel', 'Locución', 'Subtítulos', 'Vídeo con música', 'Vídeo sin música', 'Agent API', 'Iniciar sesión', 'Código de acceso a la demo', 'Cerrar sesión',
    'El código de acceso no es válido.', 'La demo no está disponible en este despliegue.', 'Algo salió mal. Inténtalo de nuevo.', 'No se pudo descargar el archivo.', 'Descarga iniciada.', 'Idioma', 'Conectar A7s.ai', 'Leer la guía',
    'Mide las descargas completadas tras autorizar la recopilación en tu sitio.', 'Omitir por ahora', 'Reproducir el vídeo de 15 segundos', 'Instrucciones de Agent API', 'Respuesta de ejemplo', 'Tu proyecto está listo', 'Añade un módulo para probar un flujo.', 'Opcional', 'Borrar la vista previa', 'Vídeo', 'Copiar las instrucciones', 'Instrucciones copiadas.', 'Inicia sesión con tu código de acceso para ver la vista previa y descargar los archivos.', 'Descargando…', 'Cancelar descarga', 'Descarga cancelada.',
  ),
  pt: labels(
    'Assistente de lançamento', 'Experimentar um exemplo', 'Modo de demonstração', 'Que produto', 'vai lançar?', 'Uma frase transforma-se num cartaz, num vídeo narrado de 15 segundos e num kit de lançamento.',
    'Descrição do produto', 'O que faz o seu produto?', 'Usar um exemplo', 'Focal Arc é um temporizador discreto que ajuda a manter o foco.',
    'Ver exemplo', 'A criar…', 'Experimente a sua descrição. A demonstração devolve um exemplo preparado.', 'Exemplo preparado', 'Pré-visualização da campanha', 'Focal Arc', 'Crie uma pré-visualização para descarregar os ficheiros.', 'O seu exemplo está pronto.', 'Descarregar',
    'Kit de lançamento (.zip)', 'Texto de lançamento', 'Cartaz', 'Narração', 'Legendas', 'Vídeo com música', 'Vídeo sem música', 'Agent API', 'Iniciar sessão', 'Código de acesso à demonstração', 'Terminar sessão',
    'O código de acesso não é válido.', 'A demonstração está indisponível nesta implementação.', 'Ocorreu um erro. Tente novamente.', 'Não foi possível descarregar o ficheiro.', 'Descarga iniciada.', 'Idioma', 'Ligar A7s.ai', 'Ler o guia',
    'Meça as descargas concluídas após autorizar a recolha no seu site.', 'Ignorar por agora', 'Reproduzir vídeo de exemplo de 15 segundos', 'Instruções da Agent API', 'Resposta de exemplo', 'O seu projeto está pronto', 'Adicione um módulo para experimentar um fluxo.', 'Opcional', 'Limpar a pré-visualização', 'Vídeo', 'Copiar instruções', 'Instruções copiadas.', 'Inicie sessão com o código de acesso para abrir a pré-visualização e descarregar os ficheiros.', 'A descarregar…', 'Cancelar descarga', 'Descarga cancelada.',
  ),
} satisfies Record<Locale, Copy>

export type Messages = Copy
