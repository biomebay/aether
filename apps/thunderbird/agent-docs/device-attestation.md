# Device attestation

Status: implemented and enforced (phase 4). The public launcher is
Windows-only; macOS builds are not published.

## Goal

Only the official launcher and its attested client may join game servers. This
replaces the password/session door and the compat resource pack. It is a
provenance gate, not DRM: a modified client launched by the official launcher
can still use the signer, and a determined user can copy launcher state. Grim and
server-side checks remain the anti-cheat layer.

## Trust model

- One Ed25519 keypair per launcher installation.
- The private key never leaves the launcher and is stored in the Windows
  Credential Manager through the `keyring` crate. The mod never receives it.
- The launcher enrolls the public key as a device of the account. Only the very
  first device of an account is active immediately (no rows in `device_keys`);
  every later device, including one enrolled after a revocation, stays `pending`
  until approved in the panel.
- A ticket request is signed by the launcher with the device key. The API only
  issues tickets for an active, account-owned device.
- The ticket carries the device id and public key. The proxy sends a random
  nonce in a Velocity login plugin message; the mod asks the launcher to sign
  it; the proxy verifies the signature with the ticket key before allowing the
  login.
- There is no reconnect pass. The launcher mints a fresh ticket for every game
  join, including the in-game title-screen Play button.

## Flow

1. Launcher first run: generate keypair, store the private key in Credential
   Manager, call `POST /launcher/devices/enroll` with the account's launcher
   session.
2. API: device `active` only when the account has no device rows at all,
   otherwise `pending`. Pending devices cannot request tickets, and a revoked
   account never re-opens the automatic door.
3. Launcher Play: sign `ticket-request|<account>|<deviceId>|<unix-ms>|<nonce>`
   and call `POST /launcher/session/ticket` with `deviceId`, timestamp, nonce
   and signature. The API verifies the device is active and the signature is
   valid and fresh, then stores a ticket record with `deviceId` and
   `publicKey`.
4. Client connects to `<server>.<ticket>.play.fasberry.fun`.
5. Gate `PreLoginEvent`: parse the virtual host, call
   `POST /launcher/session/verify`; receive `nickname`, `server`, `deviceId`,
   `publicKey`. Cast `InboundConnection` to `LoginPhaseConnection` and send a
   login plugin message on `biomebay:attest` with a random 32-byte nonce. The
   handler does not wait for the answer: Velocity queues login plugin messages
   sent before the pre-login event finishes and flushes them afterwards, so a
   blocking wait would only time out.
6. Mod receives the login query, reads the per-launch signer endpoint and token
   from the environment, calls the launcher, gets the Ed25519 signature over
   `biomebay-attest-v1|<nonce>|<nickname>|<server>|<deviceId>`, and returns it.
7. Velocity holds the login until the login plugin response is read; the gate
   stores the verdict in the ticket handoff and `LoginEvent` denies the player
   when attestation failed (or never happened). A client that never answers is
   disconnected by Velocity's `read-timeout` (30 s by default).
8. The launcher stops the signer when the game process exits. The title-screen
   Play button asks the launcher for a fresh ticket through the same local
   endpoint, then connects to the returned ticket host.
9. The client mod also reconnects automatically after a kick or a proxy/backend
   restart: on the disconnect screen it asks the signer for a fresh ticket on a
   background thread and connects again (three attempts, with backoff). A
   revoked session or an unapproved device is terminal: the mod shows a reason,
   opens the launcher, and the gate reports `DEVICE_*`/session errors with a
   dedicated message.

## Launcher

- Windows keychain: the `keyring` entry lives under service `janus`, account
  `device-key`; the secret is the Ed25519 seed. Only the Windows backend is
  implemented.
- New `deviceId` (UUID) stored with non-secret launcher settings.
- Signer: `TcpListener` on `127.0.0.1:0`, started before the game process,
  stopped when it exits. A random token is passed to the game environment
  (`BIOMEBAY_ATTEST_URL`, `BIOMEBAY_ATTEST_TOKEN`). The signer only signs the
  attestation payload prefix, never arbitrary bytes.
- Ticket endpoint for the mod: same local server, returns a fresh ticket host
  for the current account/server after requesting it from the API.
- The launcher signs the ticket request directly (it already holds the key).
- Device UI: active/pending/revoked, approve link to the panel, re-enroll when
  the key is lost or revoked.

## API

New table `device_keys`: `id`, `account_id`, `device_id`, `public_key`,
`algorithm`, `name`, `status`, `created_at`, `last_seen_at`, `last_ip`,
`launcher_version`, `revoked_at`.

Endpoints:

- `POST /launcher/devices/enroll` (launcher session): body `deviceId`,
  `publicKey`, `name`, `os`, `launcherVersion`. Only the first device of a
  brand-new account is active.
- `GET /launcher/devices` (launcher session): status of the current account's
  devices.
- Launcher account management: `POST /auth/client/reauth` verifies the account
  password plus 2FA when enabled and returns a 5-minute step-up token bound to
  the acting launcher session. Launcher mutations (`POST
  /auth/devices/:id/approve`, `DELETE /auth/devices/:id`, `DELETE
  /auth/client/sessions/:id`, `DELETE /auth/client/sessions/all`) require that
  token in `x-biomebay-reauth`; a bare launcher session cannot approve or revoke
  itself. `GET /auth/client/sessions` lists sessions with the current id.
- `POST /launcher/session/ticket`: add `deviceId`, `timestamp`, `nonce`,
  `signature`; reject missing/inactive devices and stale timestamps.
- `POST /launcher/session/verify`: response adds `deviceId`, `publicKey`,
  `server`.
- Panel: list devices, approve pending, revoke; permission
  `account.devices.manage` or an existing account permission.

## Velocity gate

- The ticket is verified in `PreLoginEvent`; it runs before authentication and
  has the `InboundConnection`.
- `InboundConnection` is cast to `LoginPhaseConnection`; the challenge uses
  `sendLoginPluginMessage(MinecraftChannelIdentifier.from("biomebay:attest"),
  nonce, consumer)`.
- The handler must not block: Velocity queues messages sent before the
  pre-login event completes (`LoginInboundConnection.loginEventFired`), so the
  answer can only arrive after the handler returns. The consumer writes the
  verdict into the per-ticket handoff.
- Ed25519 verification uses `java.security` (`EdDSA`/`Ed25519`) with the public
  key from the verify response. No new dependency.
- `LoginEvent` reuses the verified ticket (or verifies it once when the handoff
  is missing), enforces the attestation verdict, runs the version gate and
  routes forced hosts.
- Mode `attestation=enforce` is the default for new installs; the gate also
  refuses a ticket whose device was revoked between issue and use.
- Limbo is the last fallback: keep `try = ["Lobby", "Bisquite", "Limbo"]`, the
  `Lobby` server and its forced host. A version mismatch is routed through
  `lobby-server` and `fallback-server`.
- The `prod-app-lobby` container is currently absent while the compose service
  and data directory exist. That is a deployment issue to fix separately, not a
  reason to delete Lobby from the topology.

## Client mod

- `biomebay-client` answers the login query through Fabric API
  `ClientLoginNetworking.registerGlobalReceiver(Identifier,
  LoginQueryRequestHandler)`. In 1.20.4 the handler signature is
  `receive(MinecraftClient, ClientLoginNetworkHandler, PacketByteBuf, Consumer<PacketByteBuf>) -> CompletableFuture<PacketByteBuf>`;
  the build compiles against stubs, the runtime comes from the launcher bundle.
- The mod declares `fabric-api` in `fabric.mod.json`; the launcher base bundle
  ships 0.92.12 for 1.20.1 and 0.97.3 for 1.20.4.
- The handler calls the launcher signer from `BIOMEBAY_ATTEST_URL` with the
  token and returns the signature. It never stores the key.
- The title-screen Play button asks the launcher ticket endpoint for a fresh
  host and connects there instead of `play.fasberry.fun`.
- Builds must support 1.20.1 and 1.20.4 runtimes used by the launcher. Verify
  the Fabric API version and the intermediary names per version.
- No Gradle: `build.sh` and the compile-time stubs stay, the runtime dependency
  is provided by the launcher base bundle.

## Phases

0. This design; verify Windows Credential Manager, Velocity
   `PreLoginEvent`/`LoginPhaseConnection`, and the Fabric login-query API.
1. `device_keys` + panel + launcher keychain/enroll (auto-first); ticket
   request signature; feature flag.
2. Launcher signer + mod login query relay + ticket endpoint for Play; test on
   the Windows host.
3. Gate `PreLoginEvent` challenge in log-only mode; collect failures.
4. Done: enforced, session/compat removed, Limbo fallback and Lobby kept.
5. Done: public builds are Windows-only (`n0` is no longer the build host; CI
   runs on `windows-latest`).

## Deployment env

Host-only, not in the repo:

- `/opt/main/env/prod/thunderbird.env`: `GATE_SECRET` (must match the proxy
  plugin) and `ATTESTATION_REQUIRED=true` (refuse tickets without a device).
  Without the flag the API still issues device-less tickets, and the gate then
  rejects them under `attestation=enforce`.
- `/opt/main/data/proxy/plugins/biomebay-gate/biomebay-gate.properties`
  (mode 600): `attestation=enforce`; `gate-secret` is the same value when the
  proxy has no `GATE_SECRET` in its environment (`environment:` in the proxy
  compose has no env file today).
- A missing `GATE_SECRET` on the API side disables
  `/launcher/session/verify` (503), so the gate rejects every ticket.

## Limits

- Credential Manager is per user, not per application. A same-user process can
  read the credential or the signer token if it can inspect processes.
- A modified client launched by the official launcher can ask the signer for a
  signature. Attestation proves launcher provenance, not client integrity.
- Key loss: the launcher re-enrolls with a new device id when the stored key no
  longer matches the API; the replacement stays `pending` until approved.
- Revocation invalidates new tickets immediately and in-flight tickets at verify
  time; the launcher's device UI links to the panel for approval.
