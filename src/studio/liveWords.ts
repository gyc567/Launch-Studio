import { translations, type Locale } from '../i18n'
import { words } from './words'

function live(locale: Locale, current: string, services: string, generate: string, credits: string,
  reserved: string, settled: string, available: string, music: string, runError: string, login: string, closed: string,
  configured: string, off: string, account: string, cancel: string, unknown: string, empty: string,
  states: { reserving: string; queued: string; processing: string; needs_review: string; settling: string; releasing: string;
    succeeded: string; failed: string; canceled: string }) {
  const { brief, agentDocs, copyGuide, copied } = translations[locale]
  return { ...words[locale], heading: words[locale].live, current, services, generate, credits, reserved, settled,
    available, music, runError, login, closed, configured, off, account, guide: agentDocs, copy: copyGuide,
    copied, cancel, unknown, empty, states, brief }
}

export const labels = {
  en: live('en', 'Recent tasks', 'Services', 'Confirm and generate', 'credits', 'Reserved', 'Used', 'Available',
    'Add background music', 'The request could not complete.', 'Sign in to your product account to continue.',
    'Live generation is unavailable for this feature. Check the configured services and credit cost.',
    'Configured', 'Unavailable', 'Account settings', 'Cancel',
    'Submission status is unknown. Check the task list before submitting again.', 'No tasks yet.',
    { reserving: 'Reserving credits', queued: 'Queued', processing: 'Generating', needs_review: 'Waiting for reconciliation',
      settling: 'Settling credits', releasing: 'Releasing credits', succeeded: 'Ready', failed: 'Failed', canceled: 'Canceled' }),
  zh: live('zh', '最近任务', '服务配置', '确认积分并生成', '积分', '已冻结', '已使用', '可用',
    '添加背景音乐', '请求未完成。', '登录账户后即可继续。', '此功能的真实生成暂不可用。请检查服务配置和积分价格。',
    '已配置', '不可用', '账户设置', '取消', '提交状态未知。请先查看任务列表，再决定是否提交。', '暂无任务。',
    { reserving: '冻结积分中', queued: '排队中', processing: '生成中', needs_review: '等待查单',
      settling: '结算积分中', releasing: '解冻积分中', succeeded: '可下载', failed: '失败', canceled: '已取消' }),
  ja: live('ja', '最近のタスク', 'サービス', '確認して生成', 'クレジット', '保留中', '使用済み', '利用可能',
    'BGM を追加', 'リクエストを完了できませんでした。', 'ログインして続行してください。', 'この機能は現在利用できません。サービスと料金の設定を確認してください。',
    '設定済み', '利用不可', 'アカウント設定', 'キャンセル', '送信状況が不明です。再送信の前にタスク一覧をご確認ください。', 'タスクはありません。',
    { reserving: 'クレジット確保中', queued: '待機中', processing: '生成中', needs_review: '確認待ち',
      settling: '精算中', releasing: '返却中', succeeded: '完了', failed: '失敗', canceled: 'キャンセル済み' }),
  ko: live('ko', '최근 작업', '서비스', '확인 후 생성', '크레딧', '예약됨', '사용됨', '사용 가능',
    '배경 음악 추가', '요청을 완료하지 못했습니다.', '계속하려면 로그인하세요.', '이 기능을 사용할 수 없습니다. 서비스와 가격 설정을 확인하세요.',
    '설정됨', '사용 불가', '계정 설정', '취소', '제출 상태가 불분명합니다. 다시 제출하기 전에 작업 목록을 확인하세요.', '아직 작업이 없습니다.',
    { reserving: '크레딧 예약 중', queued: '대기 중', processing: '생성 중', needs_review: '확인 대기 중',
      settling: '정산 중', releasing: '반환 중', succeeded: '완료', failed: '실패', canceled: '취소됨' }),
  de: live('de', 'Letzte Aufgaben', 'Dienste', 'Bestätigen und erstellen', 'Credits', 'Reserviert', 'Verwendet', 'Verfügbar',
    'Hintergrundmusik hinzufügen', 'Anfrage fehlgeschlagen.', 'Bitte melde dich an.', 'Nicht verfügbar. Prüfe die Dienste und die Kosten.',
    'Konfiguriert', 'Nicht verfügbar', 'Konto', 'Abbrechen', 'Übertragung unklar. Prüfe vor einem neuen Versuch die Aufgabenliste.', 'Noch keine Aufgaben.',
    { reserving: 'Credits werden reserviert', queued: 'In Warteschlange', processing: 'In Arbeit', needs_review: 'Wartet auf Prüfung',
      settling: 'Abrechnung', releasing: 'Freigabe', succeeded: 'Fertig', failed: 'Fehlgeschlagen', canceled: 'Abgebrochen' }),
  fr: live('fr', 'Tâches récentes', 'Services', 'Confirmer et créer', 'crédits', 'Réservés', 'Utilisés', 'Disponibles',
    'Ajouter une musique de fond', 'Échec de la demande.', 'Connectez-vous pour continuer.', 'Fonction indisponible. Vérifiez les services et le tarif.',
    'Configuré', 'Indisponible', 'Compte', 'Annuler', 'Envoi incertain. Vérifiez la liste des tâches avant de réessayer.', 'Aucune tâche.',
    { reserving: 'Réservation', queued: 'En attente', processing: 'Création', needs_review: 'À vérifier',
      settling: 'Débit en cours', releasing: 'Libération des crédits', succeeded: 'Prêt', failed: 'Échec', canceled: 'Annulé' }),
  es: live('es', 'Tareas recientes', 'Servicios', 'Confirmar y crear', 'créditos', 'Reservados', 'Usados', 'Disponibles',
    'Añadir música de fondo', 'Error en la solicitud.', 'Inicia sesión para continuar.', 'Función no disponible. Revisa los servicios y los precios.',
    'Configurado', 'No disponible', 'Cuenta', 'Cancelar', 'Estado desconocido. Consulta las tareas antes de volver a enviar.', 'Todavía no hay tareas.',
    { reserving: 'Reservando', queued: 'En cola', processing: 'Creando', needs_review: 'Pendiente de revisión',
      settling: 'Cobrando', releasing: 'Liberando créditos', succeeded: 'Listo', failed: 'Error', canceled: 'Cancelado' }),
  pt: live('pt', 'Tarefas recentes', 'Serviços', 'Confirmar e gerar', 'créditos', 'Reservados', 'Usados', 'Disponíveis',
    'Adicionar música de fundo', 'Falha na solicitação.', 'Entre para continuar.', 'Recurso indisponível. Confira os serviços e o preço.',
    'Configurado', 'Indisponível', 'Conta', 'Cancelar', 'Envio incerto. Confira as tarefas antes de enviar novamente.', 'Ainda não há tarefas.',
    { reserving: 'Reservando', queued: 'Na fila', processing: 'Gerando', needs_review: 'Aguardando revisão',
      settling: 'Cobrando', releasing: 'Liberando créditos', succeeded: 'Pronto', failed: 'Falha', canceled: 'Cancelado' }),
} satisfies Record<Locale, ReturnType<typeof live>>
