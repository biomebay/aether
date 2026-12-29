# Privacy and terms updates for auth security data

The public privacy/terms pages are PDFs stored in object storage
(`info_privacy_page.pdf`, `info_terms_page.pdf`) and served from `/misc/privacy`
and `/misc/terms`; their source is not in this repository. On 2026-12-27 the
security clauses below were appended as dated addendum pages to both PDFs and
uploaded to RustFS (the original document pages are preserved).

## Privacy policy additions

- **Security logs**: we store authentication and account-security events
  (nickname, account id, event type, result, IP address, user-agent and small
  metadata such as client type/new-device flag) for **90 days** to protect
  accounts, prevent abuse and investigate incidents.
- **Login history and devices**: successful login history (`auth_login_events`)
  is retained for 90 days, like security events, and shown to the account owner
  (IP, browser/OS/platform, client, new-device flag). Trusted-device records are
  kept to support optional 30-day trusted devices; revoked devices remain in the
  audit record until revoked-device retention/account deletion.
- **Password safety check**: on registration and password changes we send only
  the first five characters of a SHA-1 hash of the password to the Have I Been
  Pwned range API (k-anonymity). The password itself is never sent. If the
  service is unavailable, the local blocklist is still enforced.
- **Alerts**: security alerts (new device or IP, lockout, password reset/change,
  2FA disabled) are delivered to the operator's private Gotify channel; there is
  currently no direct end-user email/Telegram notification channel. The account
  owner sees successful login history/new-device badges in security settings.
- **Retention and rights**: auth security events are deleted on a 90-day
  rotation; admin activity logs are retained for 180 days. Account deletion
  removes account/device data; audit events may retain a non-identifying or
  pseudonymous record where required for fraud/security, or are anonymized via
  the account link being set to null.

## Terms/security section additions

- You are responsible for keeping your password, recovery phrase and
  authenticator secure. Sharing them may result in account loss; staff will
  never ask for your password, recovery phrase or 2FA codes.
- Repeated failed logins may temporarily lock your IP/account with exponential
  backoff; this is an anti-abuse measure and not a guarantee of availability.
- If you suspect account compromise, change your password, rotate your recovery
  phrase, revoke sessions/trusted devices and contact support. Recovery phrase
  use disables 2FA and revokes sessions as a last-resort recovery mechanism.
- Accounts using automation, credential stuffing or abuse of auth endpoints may
  be throttled, suspended or removed; security events may be retained for
  90 days to investigate abuse.
