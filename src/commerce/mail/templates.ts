import { locale, messages } from '../messages.ts'

export type MailTemplateKind = 'login' | 'password_reset' | 'email_verify' | 'team_invite'
type Locale = ReturnType<typeof locale>

export interface RenderedMail {
  subject: string
  text: string
  html: string
}

interface TemplateCopy {
  subject: string
  heading: string
  intro: string
  cta: string
  fallback: string
  footer: string
  codeLabel?: string
}

const copyTable: Record<MailTemplateKind, Record<Locale, TemplateCopy>> = {
  login: {
    en: {
      subject: messages.en.emailSubject,
      heading: 'Confirm your sign-in',
      intro: messages.en.emailBody,
      cta: 'Confirm sign-in',
      fallback: 'If the button does not work, copy and open this link:',
      footer: 'Sent by A7s AI account security. Never forward sign-in links.',
    },
    zh: {
      subject: messages.zh.emailSubject,
      heading: '确认登录账户',
      intro: messages.zh.emailBody,
      cta: '确认登录',
      fallback: '如果按钮无法点击，请复制以下链接并在浏览器打开：',
      footer: '由 A7s AI 账户安全服务发送，请勿向他人转发登录链接。',
    },
    ja: {
      subject: messages.ja.emailSubject,
      heading: 'ログインを確認してください',
      intro: messages.ja.emailBody,
      cta: 'ログインを確認',
      fallback: 'ボタンが開かない場合は、以下のリンクをブラウザに貼り付けてください：',
      footer: 'A7s AI アカウントセキュリティより送信。リンクは他者に共有しないでください。',
    },
    ko: {
      subject: messages.ko.emailSubject,
      heading: '로그인을 확인해 주세요',
      intro: messages.ko.emailBody,
      cta: '로그인 확인',
      fallback: '버튼이 작동하지 않으면 아래 링크를 복사해 열어 주세요:',
      footer: 'A7s AI 계정 보안 서비스에서 발송되었습니다. 링크를 공유하지 마세요.',
    },
    de: {
      subject: messages.de.emailSubject,
      heading: 'Anmeldung bestätigen',
      intro: messages.de.emailBody,
      cta: 'Anmeldung bestätigen',
      fallback: 'Falls die Schaltfläche nicht funktioniert, kopiere diesen Link:',
      footer: 'Gesendet vom A7s AI Kontoschutz. Teile diesen Link nicht mit anderen.',
    },
    fr: {
      subject: messages.fr.emailSubject,
      heading: 'Confirmez votre connexion',
      intro: messages.fr.emailBody,
      cta: 'Confirmer la connexion',
      fallback: 'Si le bouton ne fonctionne pas, copiez et ouvrez ce lien :',
      footer: 'Envoyé par la sécurité de compte A7s AI. Ne transférez jamais ce lien.',
    },
    es: {
      subject: messages.es.emailSubject,
      heading: 'Confirma tu acceso',
      intro: messages.es.emailBody,
      cta: 'Confirmar acceso',
      fallback: 'Si el botón no funciona, copia y abre este enlace:',
      footer: 'Enviado por la seguridad de cuenta de A7s AI. No compartas este enlace.',
    },
    pt: {
      subject: messages.pt.emailSubject,
      heading: 'Confirme seu acesso',
      intro: messages.pt.emailBody,
      cta: 'Confirmar acesso',
      fallback: 'Se o botão não funcionar, copie e abra este link:',
      footer: 'Enviado pela segurança de conta A7s AI. Nunca encaminhe este link.',
    },
  },
  password_reset: {
    en: {
      subject: 'Reset your password',
      heading: 'Reset your password',
      intro: 'Open this link within 15 minutes to choose a new password. If you did not request a reset, you can safely ignore this email.',
      cta: 'Reset password',
      fallback: 'Or copy and open this link:',
      footer: 'A7s AI · All previous sessions are signed out after a password reset.',
    },
    zh: {
      subject: '重置你的密码',
      heading: '重置登录密码',
      intro: '请在 15 分钟内打开此链接设置新密码。如非本人操作，请直接忽略此邮件。',
      cta: '重置密码',
      fallback: '或复制以下链接并在浏览器打开：',
      footer: 'A7s AI · 密码重置成功后，原有全部登录会话将自动失效。',
    },
    ja: {
      subject: 'パスワードを再設定',
      heading: 'パスワードの再設定',
      intro: '15分以内にこのリンクを開いて新しいパスワードを設定してください。心当たりがない場合は無視してください。',
      cta: 'パスワードを再設定',
      fallback: 'または以下のリンクをコピーして開いてください：',
      footer: 'A7s AI · 再設定後、既存のセッションはすべて終了します。',
    },
    ko: {
      subject: '비밀번호 재설정',
      heading: '비밀번호 재설정',
      intro: '15분 이내에 이 링크를 열어 새 비밀번호를 설정하세요. 본인이 요청하지 않았다면 이 메일을 무시하세요.',
      cta: '비밀번호 재설정',
      fallback: '또는 아래 링크를 복사해 열어 주세요:',
      footer: 'A7s AI · 비밀번호 재설정 후 기존 세션은 모두 로그아웃됩니다.',
    },
    de: {
      subject: 'Passwort zurücksetzen',
      heading: 'Passwort zurücksetzen',
      intro: 'Öffne diesen Link innerhalb von 15 Minuten, um ein neues Passwort zu wählen. Falls du dies nicht angefordert hast, ignoriere diese E-Mail.',
      cta: 'Passwort zurücksetzen',
      fallback: 'Oder kopiere diesen Link:',
      footer: 'A7s AI · Nach dem Zurücksetzen werden alle bestehenden Sitzungen beendet.',
    },
    fr: {
      subject: 'Réinitialisez votre mot de passe',
      heading: 'Réinitialisation du mot de passe',
      intro: 'Ouvrez ce lien dans les 15 minutes pour définir un nouveau mot de passe. Si vous n’êtes pas à l’origine de cette demande, ignorez cet e-mail.',
      cta: 'Réinitialiser le mot de passe',
      fallback: 'Ou copiez et ouvrez ce lien :',
      footer: 'A7s AI · Toutes les sessions existantes seront déconnectées.',
    },
    es: {
      subject: 'Restablece tu contraseña',
      heading: 'Restablecer contraseña',
      intro: 'Abre este enlace en los próximos 15 minutos para elegir una nueva contraseña. Si no lo solicitaste, ignora este correo.',
      cta: 'Restablecer contraseña',
      fallback: 'O copia y abre este enlace:',
      footer: 'A7s AI · Todas las sesiones anteriores se cerrarán tras el restablecimiento.',
    },
    pt: {
      subject: 'Redefina sua senha',
      heading: 'Redefinir senha',
      intro: 'Abra este link em até 15 minutos para definir uma nova senha. Se você não solicitou, ignore este e-mail.',
      cta: 'Redefinir senha',
      fallback: 'Ou copie e abra este link:',
      footer: 'A7s AI · Todas as sessões anteriores serão encerradas após a redefinição.',
    },
  },
  email_verify: {
    en: {
      subject: 'Verify your email address',
      heading: 'Verify email ownership',
      intro: 'Confirm this email address within 15 minutes to complete account verification and identity linking.',
      cta: 'Verify email',
      fallback: 'Or copy and open this link:',
      footer: 'A7s AI · We never merge accounts without verified email ownership.',
    },
    zh: {
      subject: '验证你的电子邮箱',
      heading: '验证邮箱所有权',
      intro: '请在 15 分钟内确认该邮箱地址，以完成账户验证或关联登录方式。',
      cta: '确认验证邮箱',
      fallback: '或复制以下链接并在浏览器打开：',
      footer: 'A7s AI · 未经验证的邮箱绝不会自动合并账户。',
    },
    ja: {
      subject: 'メールアドレスを確認',
      heading: 'メールアドレスの所有確認',
      intro: '15分以内にこのメールアドレスを確認し、アカウント認証または連携を完了してください。',
      cta: 'メールアドレスを確認',
      fallback: 'または以下のリンクをコピーして開いてください：',
      footer: 'A7s AI · 未確認のメールでアカウントを自動統合することはありません。',
    },
    ko: {
      subject: '이메일 주소 확인',
      heading: '이메일 소유권 확인',
      intro: '계정 인증 및 로그인 연결을 완료하려면 15분 이내에 이메일 주소를 확인하세요.',
      cta: '이메일 확인',
      fallback: '또는 아래 링크를 복사해 열어 주세요:',
      footer: 'A7s AI · 확인되지 않은 이메일은 자동으로 병합되지 않습니다.',
    },
    de: {
      subject: 'E-Mail-Adresse bestätigen',
      heading: 'E-Mail-Inhaberschaft bestätigen',
      intro: 'Bestätige diese E-Mail-Adresse innerhalb von 15 Minuten, um die Verifizierung oder Kontoverknüpfung abzuschließen.',
      cta: 'E-Mail bestätigen',
      fallback: 'Oder kopiere diesen Link:',
      footer: 'A7s AI · Konten werden niemals ohne bestätigte E-Mail automatisch zusammengeführt.',
    },
    fr: {
      subject: 'Vérifiez votre adresse e-mail',
      heading: 'Vérifier la propriété de l’e-mail',
      intro: 'Confirmez cette adresse e-mail dans les 15 minutes pour finaliser la vérification ou l’association du compte.',
      cta: 'Vérifier l’e-mail',
      fallback: 'Ou copiez et ouvrez ce lien :',
      footer: 'A7s AI · Aucune fusion de compte n’est effectuée sans vérification.',
    },
    es: {
      subject: 'Verifica tu correo electrónico',
      heading: 'Verificar propiedad del correo',
      intro: 'Confirma este correo en los próximos 15 minutos para completar la verificación o vinculación de cuenta.',
      cta: 'Verificar correo',
      fallback: 'O copia y abre este enlace:',
      footer: 'A7s AI · Nunca combinamos cuentas sin correo verificado.',
    },
    pt: {
      subject: 'Verifique seu endereço de e-mail',
      heading: 'Verificar titularidade do e-mail',
      intro: 'Confirme este e-mail em até 15 minutos para concluir a verificação ou vinculação de conta.',
      cta: 'Verificar e-mail',
      fallback: 'Ou copie e abra este link:',
      footer: 'A7s AI · Nunca mesclamos contas sem verificação do e-mail.',
    },
  },
  team_invite: {
    en: {
      subject: 'You are invited to join a team',
      heading: 'Team workspace invitation',
      intro: 'You have been invited to join a shared team workspace. Sign in with this email address and accept the invitation within 24 hours.',
      cta: 'Accept invitation',
      fallback: 'Or open the account page and paste the invitation code:',
      codeLabel: 'Invitation code',
      footer: 'A7s AI · If you do not recognize this team invitation, you can ignore this email.',
    },
    zh: {
      subject: '你收到了一份团队邀请',
      heading: '受邀加入团队空间',
      intro: '你受邀加入一个共享团队工作空间。请在 24 小时内使用本邮箱登录并接受邀请。',
      cta: '接受团队邀请',
      fallback: '也可以打开账户页手动粘贴邀请码：',
      codeLabel: '备用邀请码',
      footer: 'A7s AI · 若你不认识邀请方，请忽略此邮件。',
    },
    ja: {
      subject: 'チームへの招待が届きました',
      heading: 'チームワークスペースへの招待',
      intro: '共有チームワークスペースに招待されました。24時間以内にこのメールアドレスでログインして招待を承認してください。',
      cta: '招待を承認',
      fallback: 'またはアカウントページで招待コードを入力してください：',
      codeLabel: '招待コード',
      footer: 'A7s AI · 心当たりがない場合はこのメールを無視してください。',
    },
    ko: {
      subject: '팀 초대가 도착했습니다',
      heading: '팀 워크스페이스 초대',
      intro: '공유 팀 워크스페이스에 초대되었습니다. 24시간 이내에 이 이메일로 로그인하여 초대를 수락하세요.',
      cta: '초대 수락',
      fallback: '또는 계정 페이지에서 초대 코드를 입력할 수 있습니다:',
      codeLabel: '초대 코드',
      footer: 'A7s AI · 예상치 못한 초대라면 이 메일을 무시하세요.',
    },
    de: {
      subject: 'Einladung zu einem Team-Arbeitsbereich',
      heading: 'Team-Einladung',
      intro: 'Du wurdest zu einem gemeinsamen Team-Arbeitsbereich eingeladen. Melde dich innerhalb von 24 Stunden mit dieser E-Mail an und nimm die Einladung an.',
      cta: 'Einladung annehmen',
      fallback: 'Oder füge diesen Einladungscode auf der Kontoseite ein:',
      codeLabel: 'Einladungscode',
      footer: 'A7s AI · Falls du diese Einladung nicht erwartest, ignoriere sie einfach.',
    },
    fr: {
      subject: 'Invitation à rejoindre une équipe',
      heading: 'Invitation d’espace d’équipe',
      intro: 'Vous avez été invité à rejoindre un espace d’équipe partagé. Connectez-vous avec cette adresse e-mail et acceptez l’invitation sous 24 heures.',
      cta: 'Accepter l’invitation',
      fallback: 'Ou collez le code d’invitation sur votre page de compte :',
      codeLabel: 'Code d’invitation',
      footer: 'A7s AI · Si vous ne reconnaissez pas cette invitation, ignorez cet e-mail.',
    },
    es: {
      subject: 'Te invitaron a unirte a un equipo',
      heading: 'Invitación a espacio de equipo',
      intro: 'Has sido invitado a un espacio de equipo compartido. Inicia sesión con este correo y acepta la invitación en las próximas 24 horas.',
      cta: 'Aceptar invitación',
      fallback: 'O pega el código de invitación en tu página de cuenta:',
      codeLabel: 'Código de invitación',
      footer: 'A7s AI · Si no reconoces esta invitación, ignora este correo.',
    },
    pt: {
      subject: 'Você recebeu um convite para uma equipe',
      heading: 'Convite para espaço de equipe',
      intro: 'Você foi convidado para um espaço de equipe compartilhado. Entre com este e-mail e aceite o convite em até 24 horas.',
      cta: 'Aceitar convite',
      fallback: 'Ou cole o código de convite na sua página de conta:',
      codeLabel: 'Código de convite',
      footer: 'A7s AI · Se você não reconhece este convite, ignore este e-mail.',
    },
  },
}

export function escapeHtml(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function safeActionUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl)
  const local = parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname)
  if (parsed.protocol !== 'https:' && !local) {
    throw new Error('unsafe_mail_url')
  }
  return parsed.href
}

export function renderMailTemplate(
  kind: MailTemplateKind,
  language: unknown,
  params: { actionUrl: string; code?: string; actorLabel?: string },
): RenderedMail {
  const lang = locale(language)
  const t = copyTable[kind][lang]
  const href = safeActionUrl(params.actionUrl)
  const escapedHref = escapeHtml(href)
  const safeCode = params.code ? escapeHtml(params.code) : undefined
  const safeActor = params.actorLabel ? escapeHtml(params.actorLabel.trim().slice(0, 80)) : undefined

  // Keep paragraph 2 of login text as the exact URL for backward compatibility with parsers/tests.
  const textParts = [t.intro, href]
  if (params.code && t.codeLabel) {
    textParts.push(`${t.codeLabel}: ${params.code}`)
  }
  if (params.actorLabel?.trim()) {
    textParts.push(`— ${params.actorLabel.trim().slice(0, 80)}`)
  }
  const text = textParts.join('\n\n')

  const codeBlock = safeCode && t.codeLabel
    ? `<div style="margin:20px 0 0;padding:14px 16px;border-radius:12px;background:#f5f5f3;border:1px solid #e5e5e1;">
        <div style="font-size:12px;color:#656562;margin-bottom:6px;">${escapeHtml(t.codeLabel)}</div>
        <code style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;word-break:break-all;color:#1a1a1a;">${safeCode}</code>
      </div>`
    : ''

  const actorLine = safeActor
    ? `<p style="margin:0 0 12px;font-size:14px;line-height:1.6;color:#656562;">${safeActor}</p>`
    : ''

  const html = `<!doctype html>
<html lang="${lang}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(t.subject)}</title></head>
<body style="margin:0;padding:32px 16px;background:#f8f8f7;color:#1a1a1a;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','Segoe UI',Roboto,sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e5e5e1;border-radius:18px;overflow:hidden;">
    <tr>
      <td style="padding:32px 32px 24px;">
        <div style="font-size:13px;font-weight:600;letter-spacing:0.04em;color:#656562;margin-bottom:14px;">A7s AI</div>
        <h1 style="margin:0 0 14px;font-size:22px;line-height:1.3;font-weight:600;color:#1a1a1a;">${escapeHtml(t.heading)}</h1>
        ${actorLine}
        <p style="margin:0 0 24px;font-size:15px;line-height:1.65;color:#3a3a38;">${escapeHtml(t.intro)}</p>
        <p style="margin:0 0 24px;">
          <a href="${escapedHref}" style="display:inline-block;padding:12px 22px;border-radius:10px;background:#1a1a19;color:#ffffff;text-decoration:none;font-size:15px;font-weight:500;">${escapeHtml(t.cta)}</a>
        </p>
        <p style="margin:0 0 8px;font-size:13px;line-height:1.5;color:#656562;">${escapeHtml(t.fallback)}</p>
        <p style="margin:0;font-size:12px;line-height:1.5;word-break:break-all;color:#656562;"><a href="${escapedHref}" style="color:#1a1a1a;">${escapedHref}</a></p>
        ${codeBlock}
      </td>
    </tr>
    <tr>
      <td style="padding:18px 32px 24px;border-top:1px solid #efefec;font-size:12px;line-height:1.6;color:#7a7a76;">
        ${escapeHtml(t.footer)}
      </td>
    </tr>
  </table>
</body>
</html>`

  return { subject: t.subject, text, html }
}
