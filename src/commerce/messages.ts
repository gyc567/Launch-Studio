export const locales = ['en', 'zh', 'ja', 'ko', 'de', 'fr', 'es', 'pt'] as const
type Locale = typeof locales[number]

export function locale(value: unknown): Locale {
  const candidate = typeof value === 'string' ? value.toLowerCase().split('-')[0] : 'en'
  return locales.find(language => language === candidate) ?? 'en'
}

type Copy = {
  title: string; email: string; send: string; sent: string; open: string; signOut: string
  personal: string; team: string; create: string; leave: string; invite: string; accept: string; remove: string
  credits: string; entitlements: string; orders: string; checkout: string; manage: string
  disabled: string; unavailable: string; changed: string; invalid: string; pending: string; error: string
  navigation: string; back: string; language: string; topUp: string; subscriptions: string; teamAccess: string
  emptyOrders: string; noProducts: string; local: string; localSignIn: string; localPayments: string; setup: string
  setupLocal: string; setupMail: string; setupPayment: string; pack: string; recurring: string; monthly: string
  oneTime: string; packName: string; proName: string; featureName: string; featureDetail: string
  loginHeading: string; oneTimeCredits: string; cycleCredits: string; portalUnavailable: string; checking: string
  agent: string; revoke: string; emailSubject: string; emailBody: string
}

export const messages: Record<Locale, Copy> = {
  en: {
    navigation: "Account & credits", back: "Back to product", language: "Language",
    topUp: "Add credits and unlock features", subscriptions: "Active subscriptions", teamAccess: "Team access",
    emptyOrders: "No orders yet.", noProducts: "No products are offered yet.", local: "Local preview",
    localSignIn: "Use a local test account", localPayments: "Checkout is disabled locally. No payment will be made.", setup: "Setup instructions",
    setupLocal: "Run the local setup command in your project and reopen this page.", setupMail: "Ask the site owner to configure email sign-in or use the local test account.", setupPayment: "Ask the site owner to configure the catalog and a test payment channel.",
    pack: "Credit top-up", recurring: "Subscription", monthly: "Monthly subscription",
    oneTime: "One-time purchase", packName: "100-credit pack", proName: "Pro monthly",
    featureName: "Watermark removal", featureDetail: "Export without a watermark", loginHeading: "Sign in to your account",
    oneTimeCredits: "{units} credits added once", cycleCredits: "{units} credits per billing period", portalUnavailable: "Billing portal unavailable for this order.",
    checking: "Loading account…",
    title: 'Account', email: 'Email', send: 'Send sign-in link', sent: 'Check your email for a sign-in link.', open: 'Confirm sign-in', signOut: 'Sign out',
    personal: 'Personal', team: 'Team', create: 'Create team', leave: 'Leave team', invite: 'Create invitation', accept: 'Accept invitation', remove: 'Remove member',
    credits: 'Available credits', entitlements: 'Current access', orders: 'Orders', checkout: 'Checkout', manage: 'Manage billing',
    disabled: 'Checkout unavailable', unavailable: 'Account service unavailable', changed: 'Your active account changed. Try again.',
    invalid: 'This link has expired or was already used.', pending: 'Payment confirmation may take a moment.', error: 'Could not complete that action.',
    agent: 'Create agent token', revoke: 'Revoke agent tokens', emailSubject: 'Your sign-in link',
    emailBody: 'Open this link and confirm sign-in within 15 minutes. If you did not request it, you can ignore this email.',
  },
  zh: {
    navigation: "账户与积分", back: "返回产品", language: "语言",
    topUp: "充值与购买权益", subscriptions: "生效中的订阅", teamAccess: "团队权限",
    emptyOrders: "暂无订单。", noProducts: "站主尚未发布商品。", local: "本地预览",
    localSignIn: "使用本地测试账户", localPayments: "本地已关闭结账，不会发起付款。", setup: "设置说明",
    setupLocal: "在项目目录运行本地设置命令，然后重新打开本页。", setupMail: "请让站主配置邮件登录，或使用本地测试账户。", setupPayment: "请让站主配置商品目录和测试支付渠道。",
    pack: "补充积分", recurring: "订阅", monthly: "按月订阅",
    oneTime: "一次性买断", packName: "100 积分包", proName: "专业版月付",
    featureName: "去水印", featureDetail: "导出不含水印的作品", loginHeading: "登录账户",
    oneTimeCredits: "一次性到账 {units} 积分", cycleCredits: "每个账期到账 {units} 积分", portalUnavailable: "该订单暂无法打开账单门户。",
    checking: "正在加载账户…",
    title: '账户', email: '电子邮箱', send: '发送登录链接', sent: '请查收登录邮件。', open: '确认登录', signOut: '退出登录',
    personal: '个人', team: '团队', create: '创建团队', leave: '退出团队', invite: '创建邀请', accept: '接受邀请', remove: '移除成员',
    credits: '可用积分', entitlements: '当前权益', orders: '订单', checkout: '结账', manage: '管理账单',
    disabled: '该商品暂无法结账', unavailable: '账户服务暂不可用', changed: '当前账户已切换，请重试。',
    invalid: '链接已过期或已使用。', pending: '付款结果确认可能需要一点时间。', error: '暂时无法完成此操作。',
    agent: '创建 Agent 令牌', revoke: '撤销 Agent 令牌', emailSubject: '你的登录链接',
    emailBody: '请在 15 分钟内打开此链接并确认登录。若并非你本人发起，可忽略此邮件。',
  },
  ja: {
    navigation: "アカウントとクレジット", back: "製品ページに戻る", language: "言語",
    topUp: "クレジット追加と機能購入", subscriptions: "有効なサブスクリプション", teamAccess: "チームのアクセス",
    emptyOrders: "注文はまだありません。", noProducts: "販売中の商品はありません。", local: "ローカルプレビュー",
    localSignIn: "ローカルテスト用アカウントを使う", localPayments: "ローカルでは決済できません。料金は発生しません。", setup: "設定手順",
    setupLocal: "プロジェクトでローカル設定コマンドを実行し、このページを開き直してください。", setupMail: "サイト管理者にメールログインの設定を依頼するか、テスト用アカウントを使ってください。", setupPayment: "サイト管理者に商品とテスト決済の設定を依頼してください。",
    pack: "クレジット追加", recurring: "サブスクリプション", monthly: "月額サブスクリプション",
    oneTime: "買い切り", packName: "100クレジットパック", proName: "Pro 月額プラン",
    featureName: "透かしの削除", featureDetail: "透かしなしで書き出し", loginHeading: "アカウントにログイン",
    oneTimeCredits: "{units}クレジットを一括追加", cycleCredits: "請求期間ごとに{units}クレジット", portalUnavailable: "この注文の請求ポータルは利用できません。",
    checking: "読み込み中…",
    title: 'アカウント', email: 'メールアドレス', send: 'ログインリンクを送信', sent: 'ログインリンクをメールでご確認ください。', open: 'ログインを確認', signOut: 'ログアウト',
    personal: '個人', team: 'チーム', create: 'チームを作成', leave: 'チームを退出', invite: '招待を作成', accept: '招待を承認', remove: 'メンバーを削除',
    credits: '利用可能なクレジット', entitlements: '現在利用できる機能', orders: '注文', checkout: '決済へ進む', manage: '請求を管理',
    disabled: '決済を利用できません', unavailable: 'アカウントサービスを利用できません', changed: 'アカウントが切り替わりました。もう一度お試しください。',
    invalid: 'リンクは期限切れか使用済みです。', pending: '決済の確認に時間がかかる場合があります。', error: '操作を完了できませんでした。',
    agent: 'エージェントトークンを作成', revoke: 'エージェントトークンを無効化', emailSubject: 'ログインリンク',
    emailBody: '15分以内にこのリンクを開いてログインを確認してください。心当たりがない場合は、このメールを無視してください。',
  },
  ko: {
    navigation: "계정 및 크레딧", back: "제품으로 돌아가기", language: "언어",
    topUp: "크레딧 충전 및 기능 구매", subscriptions: "이용 중인 구독", teamAccess: "팀 액세스",
    emptyOrders: "아직 주문이 없습니다.", noProducts: "판매 중인 상품이 없습니다.", local: "로컬 미리 보기",
    localSignIn: "로컬 테스트 계정 사용", localPayments: "로컬에서는 결제할 수 없으며 요금이 청구되지 않습니다.", setup: "설정 안내",
    setupLocal: "프로젝트에서 로컬 설정 명령을 실행하고 이 페이지를 다시 여세요.", setupMail: "사이트 관리자에게 이메일 로그인을 설정해 달라고 요청하거나 로컬 테스트 계정을 사용하세요.", setupPayment: "사이트 관리자에게 상품과 테스트 결제를 설정해 달라고 요청하세요.",
    pack: "크레딧 충전", recurring: "구독", monthly: "월간 구독",
    oneTime: "일회성 구매", packName: "100 크레딧 팩", proName: "프로 월간 요금제",
    featureName: "워터마크 제거", featureDetail: "워터마크 없이 내보내기", loginHeading: "계정 로그인",
    oneTimeCredits: "크레딧 {units}개 한 번 충전", cycleCredits: "결제 주기마다 크레딧 {units}개", portalUnavailable: "이 주문의 결제 포털을 열 수 없습니다.",
    checking: "계정 불러오는 중…",
    title: '계정', email: '이메일', send: '로그인 링크 보내기', sent: '이메일에서 로그인 링크를 확인하세요.', open: '로그인 확인', signOut: '로그아웃',
    personal: '개인', team: '팀', create: '팀 만들기', leave: '팀 나가기', invite: '초대 만들기', accept: '초대 수락', remove: '멤버 삭제',
    credits: '사용 가능한 크레딧', entitlements: '이용 중인 기능', orders: '주문', checkout: '결제', manage: '청구 관리',
    disabled: '결제할 수 없습니다', unavailable: '계정 서비스를 이용할 수 없습니다', changed: '활성 계정이 바뀌었습니다. 다시 시도하세요.',
    invalid: '만료되었거나 이미 사용한 링크입니다.', pending: '결제 확인에 시간이 걸릴 수 있습니다.', error: '작업을 완료할 수 없습니다.',
    agent: '에이전트 토큰 만들기', revoke: '에이전트 토큰 취소', emailSubject: '로그인 링크',
    emailBody: '15분 이내에 링크를 열고 로그인을 확인하세요. 직접 요청하지 않았다면 이 메일을 무시하세요.',
  },
  de: {
    navigation: "Konto und Credits", back: "Zurück zum Produkt", language: "Sprache",
    topUp: "Credits und Funktionen kaufen", subscriptions: "Aktive Abos", teamAccess: "Teamzugriff",
    emptyOrders: "Noch keine Bestellungen.", noProducts: "Es werden noch keine Produkte angeboten.", local: "Lokale Vorschau",
    localSignIn: "Lokales Testkonto verwenden", localPayments: "Lokal ist die Kasse deaktiviert. Es wird nichts berechnet.", setup: "Einrichtung",
    setupLocal: "Führe den lokalen Einrichtungsbefehl im Projekt aus und öffne diese Seite erneut.", setupMail: "Bitte den Betreiber um die E-Mail-Anmeldung oder nutze das lokale Testkonto.", setupPayment: "Bitte den Betreiber, Produkte und eine Test-Zahlungsmethode einzurichten.",
    pack: "Credits aufladen", recurring: "Abo", monthly: "Monatsabo",
    oneTime: "Einmalkauf", packName: "100-Credit-Paket", proName: "Pro im Monatsabo",
    featureName: "Wasserzeichen entfernen", featureDetail: "Ohne Wasserzeichen exportieren", loginHeading: "Beim Konto anmelden",
    oneTimeCredits: "Einmalig {units} Credits", cycleCredits: "{units} Credits pro Abrechnungszeitraum", portalUnavailable: "Für diese Bestellung ist kein Abrechnungsportal verfügbar.",
    checking: "Konto wird geladen…",
    title: 'Konto', email: 'E-Mail-Adresse', send: 'Anmeldelink senden', sent: 'Prüfe deine E-Mails auf den Anmeldelink.', open: 'Anmeldung bestätigen', signOut: 'Abmelden',
    personal: 'Privat', team: 'Team', create: 'Team erstellen', leave: 'Team verlassen', invite: 'Einladung erstellen', accept: 'Einladung annehmen', remove: 'Mitglied entfernen',
    credits: 'Verfügbare Credits', entitlements: 'Aktueller Zugriff', orders: 'Bestellungen', checkout: 'Zur Kasse', manage: 'Abrechnung verwalten',
    disabled: 'Kasse nicht verfügbar', unavailable: 'Kontodienst nicht verfügbar', changed: 'Das aktive Konto wurde gewechselt. Versuche es erneut.',
    invalid: 'Dieser Link ist abgelaufen oder wurde bereits benutzt.', pending: 'Die Zahlungsbestätigung kann etwas dauern.', error: 'Die Aktion konnte nicht abgeschlossen werden.',
    agent: 'Agent-Token erstellen', revoke: 'Agent-Token widerrufen', emailSubject: 'Dein Anmeldelink',
    emailBody: 'Öffne diesen Link innerhalb von 15 Minuten und bestätige die Anmeldung. Falls du den Link nicht angefordert hast, kannst du die E-Mail ignorieren.',
  },
  fr: {
    navigation: "Compte et crédits", back: "Retour au produit", language: "Langue",
    topUp: "Acheter des crédits et des options", subscriptions: "Abonnements actifs", teamAccess: "Accès de l’équipe",
    emptyOrders: "Aucune commande pour le moment.", noProducts: "Aucun produit n’est proposé pour le moment.", local: "Aperçu local",
    localSignIn: "Utiliser un compte de test local", localPayments: "Le paiement est désactivé en local. Aucun montant ne sera débité.", setup: "Guide de configuration",
    setupLocal: "Exécutez la commande de configuration locale dans le projet, puis rouvrez cette page.", setupMail: "Demandez au responsable de configurer la connexion par e-mail ou utilisez le compte de test local.", setupPayment: "Demandez au responsable de configurer le catalogue et le paiement de test.",
    pack: "Recharge de crédits", recurring: "Abonnement", monthly: "Abonnement mensuel",
    oneTime: "Achat unique", packName: "Pack de 100 crédits", proName: "Pro mensuel",
    featureName: "Suppression du filigrane", featureDetail: "Exporter sans filigrane", loginHeading: "Se connecter",
    oneTimeCredits: "{units} crédits ajoutés une fois", cycleCredits: "{units} crédits par période de facturation", portalUnavailable: "Le portail de facturation est indisponible pour cette commande.",
    checking: "Chargement du compte…",
    title: 'Compte', email: 'Adresse e-mail', send: 'Envoyer le lien de connexion', sent: 'Consultez vos e-mails pour ouvrir le lien de connexion.', open: 'Confirmer la connexion', signOut: 'Se déconnecter',
    personal: 'Personnel', team: 'Équipe', create: 'Créer une équipe', leave: 'Quitter l’équipe', invite: 'Créer une invitation', accept: 'Accepter l’invitation', remove: 'Retirer un membre',
    credits: 'Crédits disponibles', entitlements: 'Accès actuel', orders: 'Commandes', checkout: 'Passer au paiement', manage: 'Gérer la facturation',
    disabled: 'Paiement indisponible', unavailable: 'Service de compte indisponible', changed: 'Le compte actif a changé. Réessayez.',
    invalid: 'Ce lien a expiré ou a déjà été utilisé.', pending: 'La confirmation du paiement peut prendre un instant.', error: 'Impossible de terminer cette action.',
    agent: 'Créer un jeton d’agent', revoke: 'Révoquer les jetons d’agent', emailSubject: 'Votre lien de connexion',
    emailBody: 'Ouvrez ce lien et confirmez la connexion dans les 15 minutes. Si vous ne l’avez pas demandé, ignorez cet e-mail.',
  },
  es: {
    navigation: "Cuenta y créditos", back: "Volver al producto", language: "Idioma",
    topUp: "Comprar créditos y funciones", subscriptions: "Suscripciones activas", teamAccess: "Acceso del equipo",
    emptyOrders: "Aún no hay pedidos.", noProducts: "Aún no se ofrecen productos.", local: "Vista previa local",
    localSignIn: "Usar una cuenta de prueba local", localPayments: "El pago está desactivado en local. No se realizará ningún cargo.", setup: "Guía de configuración",
    setupLocal: "Ejecuta el comando de configuración local en el proyecto y vuelve a abrir esta página.", setupMail: "Pide al responsable que configure el acceso por correo o usa la cuenta de prueba local.", setupPayment: "Pide al responsable que configure los productos y un método de pago de prueba.",
    pack: "Recarga de créditos", recurring: "Suscripción", monthly: "Suscripción mensual",
    oneTime: "Compra única", packName: "Paquete de 100 créditos", proName: "Pro mensual",
    featureName: "Eliminar marca de agua", featureDetail: "Exportar sin marca de agua", loginHeading: "Acceder a tu cuenta",
    oneTimeCredits: "{units} créditos en una sola recarga", cycleCredits: "{units} créditos por ciclo de facturación", portalUnavailable: "El portal de facturación no está disponible para este pedido.",
    checking: "Cargando la cuenta…",
    title: 'Cuenta', email: 'Correo electrónico', send: 'Enviar enlace de acceso', sent: 'Revisa tu correo para abrir el enlace de acceso.', open: 'Confirmar el acceso', signOut: 'Cerrar sesión',
    personal: 'Personal', team: 'Equipo', create: 'Crear equipo', leave: 'Salir del equipo', invite: 'Crear invitación', accept: 'Aceptar invitación', remove: 'Eliminar miembro',
    credits: 'Créditos disponibles', entitlements: 'Acceso actual', orders: 'Pedidos', checkout: 'Pagar', manage: 'Gestionar facturación',
    disabled: 'Pago no disponible', unavailable: 'Servicio de cuentas no disponible', changed: 'Cambió la cuenta activa. Inténtalo de nuevo.',
    invalid: 'Este enlace ha caducado o ya se utilizó.', pending: 'La confirmación del pago puede tardar un momento.', error: 'No se pudo completar la acción.',
    agent: 'Crear token de agente', revoke: 'Revocar tokens de agente', emailSubject: 'Tu enlace de acceso',
    emailBody: 'Abre el enlace y confirma el acceso en los próximos 15 minutos. Si no lo solicitaste, puedes ignorar este mensaje.',
  },
  pt: {
    navigation: "Conta e créditos", back: "Voltar ao produto", language: "Idioma",
    topUp: "Comprar créditos e recursos", subscriptions: "Assinaturas ativas", teamAccess: "Acesso da equipe",
    emptyOrders: "Ainda não há pedidos.", noProducts: "Ainda não há produtos disponíveis.", local: "Prévia local",
    localSignIn: "Usar uma conta de teste local", localPayments: "O pagamento está desativado localmente. Nenhum valor será cobrado.", setup: "Guia de configuração",
    setupLocal: "Execute o comando de configuração local no projeto e reabra esta página.", setupMail: "Peça ao responsável para configurar o acesso por e-mail ou use a conta de teste local.", setupPayment: "Peça ao responsável para configurar os produtos e um meio de pagamento de teste.",
    pack: "Recarga de créditos", recurring: "Assinatura", monthly: "Assinatura mensal",
    oneTime: "Compra única", packName: "Pacote de 100 créditos", proName: "Pro mensal",
    featureName: "Remoção de marca-d’água", featureDetail: "Exportar sem marca-d’água", loginHeading: "Entrar na sua conta",
    oneTimeCredits: "{units} créditos em uma única recarga", cycleCredits: "{units} créditos por ciclo de cobrança", portalUnavailable: "O portal de cobrança está indisponível para este pedido.",
    checking: "Carregando a conta…",
    title: 'Conta', email: 'E-mail', send: 'Enviar link de acesso', sent: 'Confira seu e-mail para abrir o link de acesso.', open: 'Confirmar o acesso', signOut: 'Sair',
    personal: 'Pessoal', team: 'Equipe', create: 'Criar equipe', leave: 'Sair da equipe', invite: 'Criar convite', accept: 'Aceitar convite', remove: 'Remover membro',
    credits: 'Créditos disponíveis', entitlements: 'Acesso atual', orders: 'Pedidos', checkout: 'Pagar', manage: 'Gerenciar cobrança',
    disabled: 'Pagamento indisponível', unavailable: 'Serviço de conta indisponível', changed: 'A conta ativa mudou. Tente novamente.',
    invalid: 'Este link expirou ou já foi usado.', pending: 'A confirmação do pagamento pode demorar alguns instantes.', error: 'Não foi possível concluir a ação.',
    agent: 'Criar token de agente', revoke: 'Revogar tokens do agente', emailSubject: 'Seu link de acesso',
    emailBody: 'Abra este link e confirme o acesso em até 15 minutos. Se você não solicitou, ignore este e-mail.',
  },
}

const orderStatus = {
  en: ['Open', 'Paid', 'Payment failed', 'Refunded'], zh: ['待付款', '已付款', '付款失败', '已退款'],
  ja: ['未払い', '支払い済み', '支払い失敗', '返金済み'], ko: ['결제 대기', '결제 완료', '결제 실패', '환불 완료'],
  de: ['Offen', 'Bezahlt', 'Zahlung fehlgeschlagen', 'Erstattet'], fr: ['En attente', 'Payée', 'Paiement échoué', 'Remboursée'],
  es: ['Pendiente', 'Pagado', 'Pago fallido', 'Reembolsado'], pt: ['Pendente', 'Pago', 'Falha no pagamento', 'Reembolsado'],
}
export function statusLabel(language: Locale, status: string) {
  return orderStatus[language][['open', 'paid', 'failed', 'refunded'].indexOf(status)] ?? messages[language].error
}

const intervals = {
  en: ['Weekly subscription', 'Quarterly subscription', 'Annual subscription'],
  zh: ['按周订阅', '按季度订阅', '按年订阅'],
  ja: ['週額サブスクリプション', '四半期サブスクリプション', '年額サブスクリプション'],
  ko: ['주간 구독', '분기 구독', '연간 구독'],
  de: ['Wochenabo', 'Quartalsabo', 'Jahresabo'],
  fr: ['Abonnement hebdomadaire', 'Abonnement trimestriel', 'Abonnement annuel'],
  es: ['Suscripción semanal', 'Suscripción trimestral', 'Suscripción anual'],
  pt: ['Assinatura semanal', 'Assinatura trimestral', 'Assinatura anual'],
}

export function intervalLabel(language: Locale, interval?: string) {
  return interval === 'monthly' ? messages[language].monthly
    : intervals[language][['weekly', 'quarterly', 'yearly'].indexOf(interval ?? '')] ?? messages[language].recurring
}
