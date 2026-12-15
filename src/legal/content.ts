import type { Locale } from '../i18n'

export type LegalDocumentKind = 'privacy' | 'terms' | 'refund'

export interface LegalSection {
  heading: string
  paragraphs: string[]
}

export interface LegalDocumentCopy {
  title: string
  subtitle: string
  templateNotice: string
  effectiveLabel: string
  sections: LegalSection[]
}

export interface LegalUiCopy {
  home: string
  privacy: string
  terms: string
  refund: string
  badge: string
  footerHint: string
}

export const legalUi: Record<Locale, LegalUiCopy> = {
  en: {
    home: 'Back to home',
    privacy: 'Privacy Policy',
    terms: 'Terms of Service',
    refund: 'Refund Policy',
    badge: 'Customizable Legal Template',
    footerHint: 'Replace bracketed placeholders before production launch.',
  },
  zh: {
    home: '返回首页',
    privacy: '隐私政策',
    terms: '服务条款',
    refund: '退款政策',
    badge: '可自定义法律页模板',
    footerHint: '正式上线前，请将方括号内的占位信息替换为你的实际主体与联系方式。',
  },
  ja: {
    home: 'ホームに戻る',
    privacy: 'プライバシーポリシー',
    terms: '利用規約',
    refund: '返金ポリシー',
    badge: 'カスタマイズ可能な法務テンプレート',
    footerHint: '公開前に括弧内のプレースホルダーを自社情報へ置き換えてください。',
  },
  ko: {
    home: '홈으로 돌아가기',
    privacy: '개인정보 처리방침',
    terms: '서비스 이용약관',
    refund: '환불 정책',
    badge: '사용자 지정 법률 템플릿',
    footerHint: '정식 출시 전에 대괄호로 표시된 자리표시자를 실제 정보로 교체하세요.',
  },
  de: {
    home: 'Zur Startseite',
    privacy: 'Datenschutzerklärung',
    terms: 'Nutzungsbedingungen',
    refund: 'Rückerstattungsrichtlinie',
    badge: 'Anpassbare Rechtsvorlage',
    footerHint: 'Ersetze vor dem Livegang alle Platzhalter in eckigen Klammern.',
  },
  fr: {
    home: 'Retour à l’accueil',
    privacy: 'Politique de confidentialité',
    terms: 'Conditions d’utilisation',
    refund: 'Politique de remboursement',
    badge: 'Modèle juridique personnalisable',
    footerHint: 'Remplacez tous les champs entre crochets avant la mise en production.',
  },
  es: {
    home: 'Volver al inicio',
    privacy: 'Política de privacidad',
    terms: 'Términos del servicio',
    refund: 'Política de reembolsos',
    badge: 'Plantilla legal personalizable',
    footerHint: 'Sustituye los marcadores entre corchetes antes del lanzamiento.',
  },
  pt: {
    home: 'Voltar ao início',
    privacy: 'Política de Privacidade',
    terms: 'Termos de Serviço',
    refund: 'Política de Reembolso',
    badge: 'Modelo jurídico personalizável',
    footerHint: 'Substitua os espaços reservados entre colchetes antes do lançamento.',
  },
}

const englishDocs: Record<LegalDocumentKind, LegalDocumentCopy> = {
  privacy: {
    title: 'Privacy Policy',
    subtitle: 'How [Your Product Name] collects, uses, and protects personal data.',
    templateNotice:
      'Placeholder template: review with qualified legal counsel and replace [Your Legal Entity], [Your Product Name], [Effective Date], and [support@your-domain.com] before going live.',
    effectiveLabel: 'Effective Date: [Effective Date]',
    sections: [
      {
        heading: '1. Information We Collect',
        paragraphs: [
          '[Your Legal Entity] ("we", "us") collects only the minimum information required to operate [Your Product Name], such as account contact details, billing identifiers processed through our payment partners, and user-submitted inputs required to deliver the requested output.',
          'Optional product analytics remain disabled unless explicitly configured by the site owner. We do not sell personal data.',
        ],
      },
      {
        heading: '2. How We Use Information',
        paragraphs: [
          'We process data strictly to provide and secure [Your Product Name], prevent abuse and unauthorized access, handle customer support inquiries, and meet legal or accounting obligations.',
        ],
      },
      {
        heading: '3. Data Retention & Third-Party Processors',
        paragraphs: [
          'Generated outputs and account records are retained only for the period described in your workspace settings or as required by applicable law. List your active infrastructure, AI model, email, and payment sub-processors here.',
        ],
      },
      {
        heading: '4. Your Rights & Contact',
        paragraphs: [
          'Depending on your jurisdiction, you may request access, correction, export, or deletion of your personal data by emailing [support@your-domain.com].',
        ],
      },
    ],
  },
  terms: {
    title: 'Terms of Service',
    subtitle: 'Conditions governing your access to and use of [Your Product Name].',
    templateNotice:
      'Placeholder template: update [Your Legal Entity], [Your Governing Jurisdiction], [Effective Date], and [support@your-domain.com] to match your business terms.',
    effectiveLabel: 'Effective Date: [Effective Date]',
    sections: [
      {
        heading: '1. Acceptance of Terms',
        paragraphs: [
          'By accessing or using [Your Product Name], operated by [Your Legal Entity], you agree to these Terms of Service and our Privacy Policy.',
        ],
      },
      {
        heading: '2. Accounts & Acceptable Use',
        paragraphs: [
          'You are responsible for keeping your credentials secure and ensuring that content you submit complies with applicable law and third-party intellectual property rights. Automated abuse, scraping beyond published rate limits, or attempts to bypass security controls are prohibited.',
        ],
      },
      {
        heading: '3. Billing, Credits & Subscriptions',
        paragraphs: [
          'Paid plans, credit packs, or one-time licenses are billed according to the pricing displayed at checkout. Taxes may apply based on your billing address. See our Refund Policy for cancellation and refund eligibility.',
        ],
      },
      {
        heading: '4. Disclaimers & Liability',
        paragraphs: [
          '[Your Product Name] is provided on an "as is" and "as available" basis to the maximum extent permitted under [Your Governing Jurisdiction] law. Contact [support@your-domain.com] for questions about these terms.',
        ],
      },
    ],
  },
  refund: {
    title: 'Refund Policy',
    subtitle: 'Clear guidelines for subscriptions, credit packs, and one-time purchases on [Your Product Name].',
    templateNotice:
      'Placeholder template: customize the refund window ([14 days]), usage thresholds, and [support@your-domain.com] to match your payment processor rules and local consumer protection laws.',
    effectiveLabel: 'Effective Date: [Effective Date]',
    sections: [
      {
        heading: '1. Eligibility Window',
        paragraphs: [
          'Requests submitted within [14 days] of the initial purchase date are eligible for review when the purchased subscription, credit pack, or one-time product has not been substantially consumed.',
        ],
      },
      {
        heading: '2. Failed Tasks & Billing Errors',
        paragraphs: [
          'If a confirmed technical failure prevents delivery of a paid output and reserved credits are not automatically released, contact [support@your-domain.com] with your order or task reference for prompt credit restoration or refund.',
        ],
      },
      {
        heading: '3. Subscription Cancellation',
        paragraphs: [
          'You may cancel recurring subscriptions at any time from your account settings. Access continues through the end of the current paid billing period unless a prorated refund is required by local law.',
        ],
      },
      {
        heading: '4. How to Request a Refund',
        paragraphs: [
          'Email [support@your-domain.com] from your account email address with your order ID and purchase date. Approved refunds are returned to the original payment method within [5–10 business days].',
        ],
      },
    ],
  },
}

const chineseDocs: Record<LegalDocumentKind, LegalDocumentCopy> = {
  privacy: {
    title: '隐私政策',
    subtitle: '说明 [你的产品名称] 如何收集、使用与保护你的个人数据。',
    templateNotice:
      '可自定义模板提示：正式上线前，请结合业务合规要求，将文中的 [你的公司或主体名称]、[你的产品名称]、[生效日期] 与 [support@your-domain.com] 替换为真实信息。',
    effectiveLabel: '生效日期：[生效日期]',
    sections: [
      {
        heading: '1. 我们收集的信息',
        paragraphs: [
          '[你的公司或主体名称]（下称“我们”）仅收集运行 [你的产品名称] 所必需的最少信息，例如账户联系方式、通过支付渠道产生的订单标识，以及你为生成目标产物主动提交的输入内容。',
          '可选的产品使用分析功能默认关闭，仅在站主明确授权并配置后启用。我们不出售用户的个人数据。',
        ],
      },
      {
        heading: '2. 信息的使用方式',
        paragraphs: [
          '我们仅将上述信息用于提供与保障 [你的产品名称] 的核心功能、防范滥用与未授权访问、响应客户支持请求以及履行法定义务与财务对账。',
        ],
      },
      {
        heading: '3. 数据留存与第三方处理方',
        paragraphs: [
          '账户记录与生成产物仅在工作区策略或法律法规要求的期限内留存。请在此处如实列明你实际启用的云基础设施、AI 模型、邮件与支付服务处理方。',
        ],
      },
      {
        heading: '4. 你的权利与联系方式',
        paragraphs: [
          '根据适用法律，你有权请求查阅、更正、导出或删除你的个人数据。如需行使上述权利，请发送邮件至 [support@your-domain.com]。',
        ],
      },
    ],
  },
  terms: {
    title: '服务条款',
    subtitle: '使用 [你的产品名称] 服务时需遵守的规则与双方权责说明。',
    templateNotice:
      '可自定义模板提示：正式上线前，请将 [你的公司或主体名称]、[适用司法管辖区]、[生效日期] 与 [support@your-domain.com] 替换为你的实际条款信息。',
    effectiveLabel: '生效日期：[生效日期]',
    sections: [
      {
        heading: '1. 条款接受',
        paragraphs: [
          '访问或使用由 [你的公司或主体名称] 运营的 [你的产品名称]，即表示你同意遵守本服务条款及我们的隐私政策。',
        ],
      },
      {
        heading: '2. 账户安全与合规使用',
        paragraphs: [
          '你需妥善保管自己的登录凭证与访问令牌，并确保所提交的内容合法且不侵犯第三方知识产权。禁止超出速率限制的自动化滥用或任何绕过安全限制的行为。',
        ],
      },
      {
        heading: '3. 计费、积分与订阅',
        paragraphs: [
          '订阅套餐、积分包或一次性买断产品均按结账页展示的价格计费，税费将依账单地区适用规则计算。取消与退款细则请参阅我们的退款政策。',
        ],
      },
      {
        heading: '4. 免责声明与适用法律',
        paragraphs: [
          '在 [适用司法管辖区] 法律允许的最大范围内，[你的产品名称] 按“现状”与“可用”基础提供服务。如对本条款有任何疑问，请联系 [support@your-domain.com]。',
        ],
      },
    ],
  },
  refund: {
    title: '退款政策',
    subtitle: '关于 [你的产品名称] 订阅、积分包与一次性购买的退款规则说明。',
    templateNotice:
      '可自定义模板提示：请根据你的支付通道规则和当地消费者保护法规，替换文中的退款期限（如 [14 天]）、处理周期与 [support@your-domain.com]。',
    effectiveLabel: '生效日期：[生效日期]',
    sections: [
      {
        heading: '1. 退款申请期限',
        paragraphs: [
          '在首次购买后的 [14 天] 内，如所购订阅、积分包或一次性产品尚未被实质性消耗，可提交退款审核申请。',
        ],
      },
      {
        heading: '2. 任务失败与重复扣费处理',
        paragraphs: [
          '如因系统确认的技术故障导致付费任务未能交付且预占积分未自动退还，请携带订单号或任务编号联系 [support@your-domain.com]，我们将尽快补发积分或办理退款。',
        ],
      },
      {
        heading: '3. 订阅取消说明',
        paragraphs: [
          '你可随时在账户设置中取消自动续费。取消后，当前已付费周期的服务权限将继续保留至周期结束；如当地法律另有规定，按适用法律执行。',
        ],
      },
      {
        heading: '4. 如何发起退款',
        paragraphs: [
          '请使用下单账户对应的邮箱发送邮件至 [support@your-domain.com]，并附上订单编号与购买日期。审核通过后，款项将在 [5–10 个工作日] 内原路退回。',
        ],
      },
    ],
  },
}

function localizedFallback(
  locale: Exclude<Locale, 'en' | 'zh'>,
  kind: LegalDocumentKind,
): LegalDocumentCopy {
  const ui = legalUi[locale]
  const base = englishDocs[kind]
  const titles: Record<LegalDocumentKind, string> = {
    privacy: ui.privacy,
    terms: ui.terms,
    refund: ui.refund,
  }
  return {
    ...base,
    title: titles[kind],
    templateNotice: `${ui.footerHint} (${base.templateNotice})`,
  }
}

export function getLegalDocument(locale: Locale, kind: LegalDocumentKind): LegalDocumentCopy {
  if (locale === 'zh') return chineseDocs[kind]
  if (locale === 'en') return englishDocs[kind]
  return localizedFallback(locale, kind)
}
