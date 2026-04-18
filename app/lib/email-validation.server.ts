/**
 * Validate email format using regex.
 *
 * @param email - Email address to validate
 * @returns true if the email format is valid
 */
export function isValidEmail(email: string): boolean {
  // RFC 5322に準拠した簡易バリデーション
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(email) && email.length <= 254;
}

/**
 * Normalize email address to prevent duplicate applications via aliases.
 *
 * Gmail/Googlemail 固有の正規化:
 * - プラスエイリアスを除去 (user+xxx@gmail.com -> user@gmail.com)
 * - ローカル部のドットを除去 (j.smith@gmail.com -> jsmith@gmail.com)
 * - googlemail.com -> gmail.com に正規化
 *
 * その他のドメイン: 小文字化のみ
 *
 * NOTE: `isValidEmail()` 通過後の入力のみを想定する。
 * "a@b@c" のように @ が2つ以上含まれる形式は正規化せず、
 * 小文字化+トリムした文字列をそのまま返す。
 *
 * @param email - Email address to normalize
 * @returns Normalized email address
 */
export function normalizeEmail(email: string): string {
  const trimmed = email.trim().toLowerCase();
  const parts = trimmed.split("@");
  if (parts.length !== 2) return trimmed;
  const [local, domain] = parts as [string, string];

  if (domain === "gmail.com" || domain === "googlemail.com") {
    const noAlias = local.split("+")[0] ?? "";
    const noDots = noAlias.replace(/\./g, "");
    return `${noDots}@gmail.com`;
  }

  return trimmed;
}

// 使い捨てメールドメインのハードコードリスト (上位約100ドメイン)
// npm依存を避けるためにハードコードで管理
const DISPOSABLE_DOMAINS: ReadonlySet<string> = new Set([
  "mailinator.com",
  "guerrillamail.com",
  "guerrillamailblock.com",
  "tempmail.com",
  "throwaway.email",
  "yopmail.com",
  "sharklasers.com",
  "grr.la",
  "dispostable.com",
  "trashmail.com",
  "temp-mail.org",
  "fakeinbox.com",
  "mailnesia.com",
  "maildrop.cc",
  "discard.email",
  "mailcatch.com",
  "tempr.email",
  "temp-mail.io",
  "mohmal.com",
  "getnada.com",
  "emailondeck.com",
  "tempail.com",
  "burnermail.io",
  "guerrillamail.info",
  "guerrillamail.net",
  "guerrillamail.org",
  "guerrillamail.de",
  "spam4.me",
  "trashmail.me",
  "trashmail.net",
  "harakirimail.com",
  "mailexpire.com",
  "throwam.com",
  "crazymailing.com",
  "mytemp.email",
  "tempmailaddress.com",
  "tempinbox.com",
  "jetable.org",
  "incognitomail.org",
  "mailforspam.com",
  "10minutemail.com",
  "10minutemail.net",
  "binkmail.com",
  "bobmail.info",
  "chammy.info",
  "devnullmail.com",
  "emailigo.de",
  "emailsensei.com",
  "emailtemporario.com.br",
  "ephemail.net",
  "filzmail.com",
  "getairmail.com",
  "guerrillamail.biz",
  "haltospam.com",
  "instantemailaddress.com",
  "jetable.com",
  "kasmail.com",
  "koszmail.pl",
  "kurzepost.de",
  "lookugly.com",
  "mailbidon.com",
  "mailblocks.com",
  "mailnull.com",
  "mailshell.com",
  "mailsiphon.com",
  "mailtemp.info",
  "mailzilla.com",
  "nomail.xl.cx",
  "nospam.ze.tc",
  "owlpic.com",
  "proxymail.eu",
  "rcpt.at",
  "reallymymail.com",
  "recode.me",
  "regbypass.com",
  "safetymail.info",
  "spamavert.com",
  "spambox.us",
  "spamcero.com",
  "spamex.com",
  "spamfree24.org",
  "spamgourmet.com",
  "spamhole.com",
  "spamify.com",
  "spaminator.de",
  "spaml.com",
  "spammotel.com",
  "spamobox.com",
  "temporaryemail.net",
  "temporaryforwarding.com",
  "temporaryinbox.com",
  "thanksnospam.info",
  "trashemail.de",
  "trashymail.com",
  "trashymail.net",
  "turual.com",
  "twinmail.de",
  "wegwerfmail.de",
  "wegwerfmail.net",
  "wetrainbayarea.com",
  "yopmail.fr",
  "yopmail.net",
]);

/**
 * Check if the email domain is a known disposable/temporary email provider.
 *
 * @param email - Email address to check
 * @returns true if the domain is a disposable email provider
 */
export function isDisposableEmail(email: string): boolean {
  const parts = email.split("@");
  if (parts.length !== 2) return false;
  const domain = parts[1]!.toLowerCase();
  return DISPOSABLE_DOMAINS.has(domain);
}
