# Auth threat model

Scope: Biomebay account authentication in Thunderbird/Minotaur - registration,
password login, launcher login, QR login, 2FA, recovery phrases, sessions,
trusted devices and staff access. The launcher is the only game client; the
game proxy delegates auth to the API (`authlib-injector` + gate ticket).

## Assets

- Account credentials (`account_credentials`), session tokens (Redis cookies /
  bearer tokens), launcher game tokens, device keys.
- 2FA secrets (`account_totp`), backup codes, trusted-device tokens, recovery
  phrase hashes (`account_recovery`).
- Staff sessions and panel permissions; economy/wallet balances.
- Audit trail (`auth_security_events`, `auth_login_events`, admin activity log).

## Trust boundaries

| Boundary | Threat |
| --- | --- |
| Internet -> `/auth/*` | Credential stuffing, password spraying, CAPTCHA bypass, user enumeration, lockout abuse |
| Launcher -> `/auth/client/*` | Brute force without CAPTCHA, token theft, replay of QR/reauth tokens |
| Browser -> panel | Session theft/XSS, stale pre-2FA sessions, CSRF on auth actions |
| Game server -> `/server/2fa/*` | Bridge credential misuse; secrets must never traverse NATS/chat |
| Thunderbird -> Glaux -> Gotify | Forged alerts, alert flooding, leaking secrets in alert text |
| DB/Redis storage | Rainbow tables, token reuse, long-lived orphaned sessions |
| Modified game client -> Velocity gate | Spoofed mod list, extra or modified mod jars, replayed attestation |

## Controls and mitigations

- **Password policy**: local unsafe-password list plus HIBP k-anonymity check
  (`breached-password.ts`); only the 5-char SHA-1 prefix leaves the process.
  HIBP outage fails open so signup is not blocked; the local list still applies.
- **Brute force / stuffing**: fixed-window Redis limits plus progressive
  exponential lockout per IP and account for web login, launcher login, reauth
  and recovery (`auth-throttle.ts`). Successful auth clears both counters.
  TOTP verification routes have an additional 10 attempts / 5 min per-IP limit
  on top of the 5-attempt challenge budget. Lockout alerts go through the
  existing Glaux/Gotify channel and structured audit events.
- **Bot checks**: CAP tokens required on registration, web login and recovery
  when `botCheckEnabled` is on. Launcher login relies on tight throttle windows
  because it has no browser CAP widget.
- **Session/credential rotation**: password change, recovery and 2FA enrollment
  revoke sessions/game tokens/trusted devices. Enrolling 2FA keeps only the
  enrolling web session. Disabling 2FA and setting a new password raise alerts.
  Recovery re-verifies and burns the phrase inside a row-locked transaction, so
  a replayed or concurrent request cannot reset the password twice.
- **Device/IP history**: successful logins are marked as new when either the
  device family or source IP has not been seen before; login history is kept
  90 days. Admin-created accounts go through the same async password policy
  (local list + HIBP) and bcrypt hashing as self-registration.
- **2FA**: TOTP with replay guard (`last_used_step`), one-time backup codes,
  optional 30-day trusted device. In-game enrollment uses the server bridge
  contract; QR map secrets are blanked when maps are dropped/copied.
- **Audit**: `auth_security_events` stores account, nickname, event, result, IP,
  UA and small metadata for 90 days; admins can inspect an account's active
  sessions, trusted devices, login history and events.
- **Client attestation and mod-list policy**: launcher tickets are bound to an
  enrolled Ed25519 device key. The login plugin signs a v2 payload covering the
  nonce, account, server, device id, runtime loader and SHA-256 digest of the
  path-loaded mod jars; Velocity verifies the signature and can check the
  reported loader/mods against an allowlist (`off`, `flag` or `kick`). The
  client mod jar is versioned in the base content bundles and its hashes are
  part of the allowlist. Staff `modlist-bypass` skips only the allowlist, never
  the device challenge.
- **Privacy/terms**: account data includes IP addresses and user agents for
  security logs (90 days), and device/trusted-device records until revocation or
  expiry. See `privacy-terms-auth-updates.md` for clauses to publish.

## Residual risks and decisions

- A distributed attacker can still trigger a temporary account/IP lockout
  (DoS). Backoff is capped at 15 minutes for login and 30 minutes for recovery;
  recovery phrase remains available once the IP lockout expires. This is
  accepted versus allowing unlimited online guessing.
- HIBP availability is not guaranteed; fail-open is intentional because local
  policy still blocks common passwords and bcrypt cost limits online guesses.
- API-key routes with `withExternal` intentionally bypass staff 2FA: keys are
  service credentials, not human sessions. Rotate/revoke them like secrets.
- QR login approves a new launcher session from an already authenticated web
  session; the approving session must be valid and revocable. This is a trusted
  grant, not a separate factor.
- Lockout/new-device/reset alerts go to the operator Gotify channel, not to
  end-user email/Telegram (removed by product decision). The affected user sees
  security history/events in the panel once logged in.
- TOTP challenge attempt counters live in Redis; the 5-attempt limit is not
  transactional, leaving a tiny parallel-request race (bounded by challenge TTL
  and per-IP/account throttling).
- `auth_security_events` writes are best effort: DB outage logs a warning and
  never blocks login/recovery.
- Device attestation proves launcher provenance, not client integrity. The mod
  list and jar hashes are computed by the client mod; a patched client can
  report an allowlisted list while running extra or modified code. The
  mod-list check is policy for moderation and is not DRM; GrimAC remains the
  server-side anti-cheat layer. The gate's `flag` mode exists for soaking the
  allowlist before enabling `kick`.

## Review checklist for future auth changes

- Rate-limit and progressive-throttle every new password/TOTP/recovery entry
  point per IP and per account.
- Record success/failure/lockout and pass IP/UA; never put passwords, TOTP
  secrets, backup codes, session tokens or recovery words into metadata or
  alerts.
- Revoke other sessions/trusted devices when a security factor changes.
- Keep responses indistinguishable for unknown accounts and wrong passwords.
