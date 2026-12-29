# Auth and sessions

Modules: `src/modules/auth` (login, registration, sessions, QR login),
`src/modules/account` (password change, account removal),
`src/modules/launcher` (launcher join).

## Accounts

- Canonical tables: `accounts` + `account_credentials`. The legacy `AUTH` table
  was dropped (`0002_drop_auth.sql`) and nothing references it.
- Registration is nickname + password + findout only. The seed phrase/mnemonic
  was removed from the client and the API (`registerSchema` has no `hash`); do
  not reintroduce `hash` or restore the old routes. Recovery is the web recovery
  phrase below plus support; email is not used.

## Recovery phrase

- Web-only settings: `GET/POST /account/recovery` (cookie session). Creating or
  rotating a phrase needs the current password and a 2FA code when 2FA is on.
  The phrase is 12 BIP39 words (128 bits, English wordlist); only its Argon2id
  hash is stored in `account_recovery`, the words are returned once.
- `POST /auth/recover` (public, rate-limited by IP and nickname) takes nickname,
  phrase and a new password: verifies the phrase, burns it (`used_at`), changes
  the password, clears `account_totp` and `account_backup_codes`, and revokes
  every session and game token. Unknown nickname, missing/used/wrong phrase all
  answer `RECOVERY_INVALID`; the new password goes through the async password
  policy (local unsafe list + HIBP k-anonymity). Recovery is also protected by
  CAP when `botCheckEnabled` is on and by progressive IP/account throttling.
- The phrase is the last-resort factor: a successful recovery disables 2FA (a
  user who lost the authenticator can get back in) and the user re-enrolls 2FA
  afterwards. Retiring the phrase requires generating a new one from the
  settings.

## Sessions

- Web sessions live in Redis under `session:{token}` with a sliding TTL: a
  request refreshes the token and the per-user session list when the remaining
  TTL drops below the refresh threshold, and the absolute age is capped at 90
  days.
- The token is stored in the `SESSION_KEY` cookie; the launcher has no cookie jar
  and sends `Authorization: Bearer <token>` instead.
- The global derive in `src/app.ts` reads the payload and TTL in one Redis
  round-trip and caches `token -> nickname` for the rest of the request, so route
  guards do not read the session again.
- Session list and revocation: `session.route.ts`; logout/invalidation:
  `invalidate.route.ts`. Deleting one other session or all other sessions
  requires the acting session to be at least 3 days old
  (`INSUFFICIENT_PERMISSION_BY_TIME`).

## API keys

- `api_keys` stores the SHA-256 of the key plus an optional duration; a null
  duration is a legacy key without expiry.
- `handleByBearer` caches the result for 30 s (5 s for rejected keys), so a burst
  of requests with the same key does not hash and query every time.

## QR login

- QR sessions are published on the `auth:qr:` Redis channel. When
  `notify-keyspace-events` is unset the service falls back to WebSocket timers
  and logs a warning; this is expected, not an outage.

 ## Login events

 - Successful logins publish `EVENTS.AUTHORIZATION.LOGIN` on NATS. Publishing is
   best-effort: a NATS hiccup must not fail the login.

## Security notifications

- Owner-only endpoints: `GET /account/security/notifications/` returns the
  authenticated user's last 100 notifications from the last 90 days, and
  `POST /account/security/notifications/read` marks either explicit IDs
  (`{ ids: ["security:123", "login:45"] }`) or everything (`{ all: true }`) as
  read. Both are guarded by the normal session cookie; callers cannot address
  another account.
- The feed merges successful audit events (`auth_security_events`) with
  new-device login history (`auth_login_events`). Failed ordinary attempts stay
  out of the feed; lockouts are included. Notification IDs are prefixed
  `security:` / `login:` and raw event metadata is never returned.
- `read_at` on both tables is added by migration `0063`. Unread counts are
  computed from the same filtered feed, so old or non-notification events do
  not keep the badge lit.
- Minotaur shows an unread banner on the home page and the timeline under
  Settings → Security; marking one or all notifications read updates the API and
  local state immediately.

## Abuse protection and audit

- Password policy: `auth.validatePassword` checks the local unsafe-password
  list then HIBP range API (`shared/services/breached-password.ts`; only the
  5-char SHA-1 prefix is sent, never the password). HIBP outages fail open; local list applies.
- Progressive throttling (`shared/services/auth-throttle.ts`): web/launcher
  login, launcher reauth and recovery use IP + account failure counters and
  exponential block windows. Successful auth clears counters; crossing a
  threshold widens an audit `lockout` event and a Gotify alert through
  `shared/services/auth-alert.ts` (`ALERT_URL`/`ALERT_KEY`, optional).
- `auth_security_events` (migration `0062`) stores structured events
  (`register`, `login_failed`, `login_success`, `login_challenge`, `lockout`,
  `two_factor_enabled`, `two_factor_disabled`, `password_changed`,
  `password_reset`, `recovery_phrase_created`, `recovery_failed`,
  `reauth_failed`, `two_factor_login_failed`, `session_revoked`,
  `sessions_revoked`, `invite_accepted`, `referral_accepted`) with account id,
  nickname, result, IP, UA and small metadata; both auth events and successful
  login history (`auth_login_events`) are cleaned after 90 days by cron.
  Writes are best effort and never fail an auth flow.
- Admin account-security view: `GET /privated/user/:nickname/security`
  (`players.read`) returns 2FA/recovery state, active sessions, trusted devices,
  login history and recent audit events; Minotaur renders it on the user page.
 - Alerts: new device, lockout, password changed/reset and 2FA disabled go to
   the operator Gotify channel via Glaux `/internal/alerts`. User-facing email
   and Telegram auth remain intentionally out of scope. In-app notifications are
   available through the owner security feed above.

## Bot protection

- CAP tokens are single-use: a stale token makes the CAP server answer 4xx.
- CAP gates registration, web login and recovery; the recovery page obtains its
  token through the same `authState.token` + Cap widget flow as login.
- Never throw `status()` inside a `try/catch` in `botValidator`:
  `ElysiaCustomStatusResponse` inherits `Error`, and the catch turns a 400 into a
  500.
