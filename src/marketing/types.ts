export interface MarketingFaqItem {
  q: string
  a: string
}

export interface MarketingFeatureItem {
  title: string
  description: string
}

export interface MarketingStepItem {
  step: string
  title: string
  description: string
}

export interface MarketingCopy {
  nav: {
    landing: string
    pricing: string
    blog: string
    changelog: string
    waitlist: string
    studio: string
    account: string
  }
  hero: {
    eyebrow: string
    title: string
    subtitle: string
    primaryCta: string
    secondaryCta: string
  }
  featuresTitle: string
  featuresSubtitle: string
  features: MarketingFeatureItem[]
  workflowTitle: string
  workflowSubtitle: string
  workflow: MarketingStepItem[]
  faqTitle: string
  faq: MarketingFaqItem[]
  ctaBanner: {
    title: string
    subtitle: string
    primary: string
    secondary: string
  }
  pricing: {
    title: string
    subtitle: string
    subtitleVariants: {
      subscriptionAndCredits: string
      subscriptionAndFeature: string
      creditsAndFeature: string
      subscriptionOnly: string
      creditsOnly: string
      featureOnly: string
      empty: string
    }
    sampleBadge: string
    sampleNotice: string
    monthly: string
    yearly: string
    saveBadge: string
    perMonth: string
    billedYearly: string
    oneTime: string
    creditsLabel: string
    commerceReadyNote: string
    commercePendingNote: string
    subscriptionName: string
    subscriptionTag: string
    subscriptionDesc: string
    subscriptionFeatures: string[]
    subscriptionCta: string
    creditsName: string
    creditsTag: string
    creditsDesc: string
    creditsFeatures: string[]
    creditsCta: string
    featureName: string
    featureTag: string
    featureDesc: string
    featureFeatures: string[]
    featureCta: string
    sampleWaitlistCta: string
  }
  blog: {
    title: string
    subtitle: string
    readMore: string
    backToList: string
    notFound: string
    languageLabel: string
    sampleLanguageHint: string
  }
  changelog: {
    title: string
    subtitle: string
  }
  waitlist: {
    title: string
    subtitle: string
    emailLabel: string
    emailPlaceholder: string
    submit: string
    submitting: string
    success: string
    memoryPreviewNotice: string
    duplicate: string
    invalidEmail: string
    rateLimited: string
    storageUnconfigured: string
    storageUnavailable: string
    genericError: string
    privacyLead: string
    privacyLink: string
  }
  footer: {
    tagline: string
    privacy: string
    terms: string
    refund: string
  }
}
