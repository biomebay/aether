# Device attestation

Status: design (phase 0). Windows first; macOS has no code yet.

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
- The launcher enrolls the public key as a device of the account. The first
  device of an account is active immediately; later devices stay `pending`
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
2. API: device `active` when the account has no active device, otherwise
   `pending`. Pending devices cannot request tickets.
3. Launcher Play: sign `ticket-request|<account>|<deviceId>|<unix-ms>|<nonce>`
   and call `POST /launcher/session/ticket` with `deviceId`, timestamp, nonce
   and signature. The API verifies the device is active and the signature is
   valid and fresh, then stores a ticket record with `deviceId` and
   `publicKey`.
4. Client connects to `<server>.<ticket>.play.fasberry.fun`.
5. Gate `PreLoginEvent`: parse the virtual host, call
   `POST /launcher/session/verify`; receive `nickname`, `server`, `deviceId`,
   `publicKey`. Cast `InboundConnection` to `LoginPhaseConnection` and send a
   login plugin message on `biomebay:attest` with a random 32-byte nonce.
6. Mod receives the login query, reads the per-launch signer endpoint and token
   from the environment, calls the launcher, gets the Ed25519 signature over
   `biomebay-attest-v1|<nonce>|<nickname>|<server>|<deviceId>`, and returns it.
7. Gate verifies the signature with the ticket public key. On success the normal
   Velocity login continues. On timeout, missing response, wrong device or bad
   signature the login is denied before authentication finishes.
8. The launcher stops the signer when the game process exits. The title-screen
   Play button asks the launcher for a fresh ticket through the same local
   endpoint, then connects to the returned ticket host.

## Launcher

- New Windows keychain module: `keyring` entry service `fun.fasberry.launcher`,
  user `device:<deviceId>`; secret is the Ed25519 seed. Linux/macOS backends are
  not implemented or tested now.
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
  `publicKey`, `name`, `os`, `launcherVersion`. First device active.
- `GET /launcher/devices` (launcher session): status of the current account's
  devices.
- `POST /launcher/session/ticket`: add `deviceId`, `timestamp`, `nonce`,
  `signature`; reject missing/inactive devices and stale timestamps.
- `POST /launcher/session/verify`: response adds `deviceId`, `publicKey`,
  `server`.
- Panel: list devices, approve pending, revoke; permission
  `account.devices.manage` or an existing account permission.

Removed: `POST /launcher/session/check`, `POST /launcher/session/limbo`,
`join:pass`, `join:launcher`, compat mode publishing, the 24h game session.

## Velocity gate

- Keep the current ticket verification but move it to `PreLoginEvent`; it runs
  before authentication and has the `InboundConnection`.
- `InboundConnection` is cast to `LoginPhaseConnection`; use
  `sendLoginPluginMessage(MinecraftChannelIdentifier.from("biomebay:attest"),
  nonce, consumer)`.
- The event handler must be async and must not block Velocity's netty loop. Use
  a future/latch completed by the consumer, with a short timeout (for example
  2 seconds).
- Ed25519 verification uses `java.security` (`EdDSA`/`Ed25519`) with the public
  key from the verify response. No new dependency.
- `LoginEvent` keeps only the version gate and forced-host routing. It no
  longer verifies the ticket separately.
- Limbo is the last fallback. Remove `auth-server` and the password path;
  keep `try = ["Lobby", "Bisquite", "Limbo"]`, the `Lobby` server and its
  forced host. The gate routes unavailable targets to the fallback chain
  instead of rejecting them.
- The `prod-app-lobby` container is currently absent while the compose service
  and data directory exist. That is a deployment issue to fix separately, not a
  reason to delete Lobby from the topology.
- Remove `allow-session`, `allow-reconnect`; keep `lobby-server=Lobby` for the
  version-check fallback.

## Client mod

- `biomebay-client` handles the login query through Fabric API
  `ClientLoginNetworking.registerGlobalReceiver(Identifier,
  LoginQueryRequestHandler)`; the handler signature in Fabric API 0.92.1 for
  1.20.1 is
  `receive(MinecraftClient, PacketSender, PacketByteBuf, Consumer<PacketByteBuf>) -> CompletableFuture<PacketByteBuf>`.
  The mod has no compile dependency today, so use the same reflection/stub
  approach as `FabricEvents` and add the needed stubs.
- The handler calls the launcher signer from `BIOMEBAY_ATTEST_URL` with the
  token and returns the signature. It never stores the key.
- The title-screen Play button asks the launcher ticket endpoint for a fresh
  host and connects there instead of `play.fasberry.fun`.
- Builds must support 1.20.1 and 1.20.4 runtimes used by the launcher. Verify
  the Fabric API version and the intermediary names per version.
- No new Gradle; keep `build.sh` and stubs. If the login query cannot be done
  without a Fabric API compile dependency, decide between a stub/reflection
  implementation and adding Fabric API to the launcher's base bundle (the
  launcher already ships `fabric-api-0.92.1`).

## Removals

- `CompatPackBridge`, `compat-pack.yml`, `general.player.compat`,
  `publishAuthMode`, `join:launcher`, the pack prompt path.
- Session door, auth limbo password, 24h game session, reconnect pass.
- `paper/limbo-auth`; Limbo becomes a plain fallback world. Lobby stays the hub.

## Phases

0. This design; verify Windows Credential Manager, Velocity
   `PreLoginEvent`/`LoginPhaseConnection`, and the Fabric login-query API.
1. `device_keys` + panel + launcher keychain/enroll (auto-first); ticket
   request signature; feature flag.
2. Launcher signer + mod login query relay + ticket endpoint for Play; test on
   the Windows host.
3. Gate `PreLoginEvent` challenge in log-only mode; collect failures.
4. Enforce; remove session/compat; Limbo fallback and Lobby stay; end-to-end tests.
5. Native Windows build on `n0` and publish only after phase 4 passes.

## Limits

- Credential Manager is per user, not per application. A same-user process can
  read the credential or the signer token if it can inspect processes.
- A modified client launched by the official launcher can ask the signer for a
  signature. Attestation proves launcher provenance, not client integrity.
- Key loss, reinstall and revocation need a re-enroll/approve flow.
