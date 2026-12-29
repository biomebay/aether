# Compromised account runbook

Use this when a player or staff account is suspected compromised (unexpected
login/device, leaked session, lost authenticator, suspicious economy actions,
or an alert such as `New login device`, `Password reset`, `2FA disabled`,
`Password changed` or `Auth lockout`).

## Triage (first 5 minutes)

1. **Identify the account** - nickname/UUID from the alert. Open the panel user
   page (`/private/users/<nickname>`) and the security section, or call
   `GET /privated/user/<nickname>/security` with a `players.read` API key.
2. **Check current exposure**:
   - active sessions: last seen, IP, browser/OS/platform;
   - trusted devices: active/revoked, expiry, IP/UA;
   - 2FA status and remaining backup codes;
   - recent `auth_security_events` (`login_failed`, `lockout`, `password_reset`,
     `two_factor_disabled`, `password_changed`, `register`).
3. **Confirm with the owner** if possible. Never disclose one user's IP,
   device or event data to another player or in public chat.

## Immediate containment

- **Owner present and account accessible**: ask them to change the password and
  rotate the recovery phrase, then turn 2FA off/on (new authenticator) and
  revoke all other sessions. Password change and recovery revoke sessions, game
  tokens and trusted devices automatically.
- **Owner locked out**: use the recovery phrase flow (`POST /auth/recover`) with
  the owner. It burns the phrase, clears 2FA/backup codes/trusted devices and
  revokes every session/token. If the phrase is also missing, use the staff
  recovery path (support/admin) and record the action in the admin log.
- **Staff/admin account**: assume panel compromise. Revoke the account's
  sessions immediately (admin can unregister/re-register or force a session
  wipe per the panel procedure), rotate API keys, rotate the account password
  and re-enroll 2FA. Check `admin_activity_log` for actions in the incident
  window.
- **Active game session**: changing password/recovery or revoking the game
  session kicks the player; confirm the game session is gone before closing.
- **Leaked API key**: delete/rotate the key in Glaux, check alert fan-out and
  any admin routes called in the window.

## Notifications and evidence

- Alerts are sent to Gotify (`from: thunderbird/auth`). Do not include secrets in
  follow-up alerts.
- Preserve relevant `auth_security_events` rows, `admin_activity_log` entries
  and Thunderbird/Glaux logs. Retention is 90 days for auth events and 180 days
  for admin activity; export before the retention job runs if an investigation
  is ongoing.
- Report to the account owner through the existing support channel and record
  the incident outcome in the admin log (no passwords/recovery words in notes).

## Post-incident checks

- Verify no new trusted devices or sessions appeared after containment.
- For staff accounts, review panel permissions and any recent permission changes.
- Rotate shared secrets only if exposure is indicated (bridge secret, alert key,
  DB/Redis credentials).
- If the vector was credential stuffing or reuse, remind the owner to use a
  unique password (HIBP check already blocks known-breached passwords at
  registration/change).
- If the vector is unknown, tighten affected throttles/limits via env overrides
  and open a threat-model follow-up.
