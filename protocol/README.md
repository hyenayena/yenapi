# yena link protocol v1 (draft)

The contract between the **ui** (the yena app on the user's machine) and the **api** (the yenapi host itself, not a module) for everything the ui does: running console lines, the chat, terminal programs, the command catalogue and the modules' ui bundles.
This file is normative. `vectors.json` holds byte-exact test vectors both sides check: the two Noise protocols (from cacophony), a pairing code and a fingerprint. `yena` keeps a copy of this folder; neither side changes it alone.

Status: draft, not implemented.

## Roles and trust
- The api is the server: it runs commands, holds the data and every credential. The ui shows, asks and types; it never holds a credential except its own device key.
- A paired ui has the user's full power over the api (it can run any console line the user can). Pairing therefore happens only by a code made on the server itself (`./yenapi pair`), and every device can be revoked there at once.
- Static keys: X25519. The api has one server key, kept by the host (private, never shown). Each ui device has its own key, kept in the platform's secure store (Keychain, Credential Manager, Secret Service; without one, a file encrypted with a passphrase).
- The proxy in front of the api (Caddy, nginx, a Cloudflare Tunnel) is not trusted: everything after the clear hello is Noise-encrypted end to end, whatever TLS the proxy adds or removes.

## Transport
- WebSocket (RFC 6455) on the host's web server port (the server modules such as `web`, `doer` and `pin` build on), path `/ui`; binary messages only; one WebSocket message is one protocol unit.
- The ui sends no `Origin` header. The api refuses an upgrade with `Origin` (browsers: 403), a text frame (close 1003), fragmented or compressed frames (no extensions are negotiated) and any frame over 65 535 bytes (close 1009).

## Hello (clear, first binary message from the ui, within 5 s)
- Bytes `59 4C 4B 31` (`YLK1`), then the lowest and the highest protocol version the ui speaks (one byte each), then the mode: `0x01` (pair) followed by the 8-byte pairing id, or `0x02` (connect).
- The api picks the highest version both speak and answers with one clear byte, that version; none: close 4002 (`unsupported version`). The ui then starts the handshake.
- Prologue of the Noise handshake: ASCII `yena-link/1\n` followed by the hello bytes and the chosen version byte, so the hello and the version cannot be changed on the way (no downgrade).

## Handshakes
- The cipher is AESGCM, not ChaChaPoly as in the doer protocol: the ui runs on Bun, whose `node:crypto` has no ChaCha20-Poly1305.
- Pair: `Noise_XXpsk3_25519_AESGCM_SHA256`, the ui is the initiator, the PSK comes from the pairing code. After message 2 the ui checks that the api's static key equals the key in the code and aborts otherwise. The api looks the pairing id up among pending codes; an unknown or used id closes with 4001 and counts as a failure.
- Connect: `Noise_IK_25519_AESGCM_SHA256`, the ui is the initiator and knows the api's pinned static key; the api takes the ui's static from message 1 and accepts only the key of a paired, not revoked device.
- Handshake payloads are empty; each handshake message is at most 1024 bytes; the handshake completes within 10 s of the upgrade. Every failure closes with 4001 and no detail.
- Each connection gets fresh ephemeral keys (forward secrecy): a recorded connection stays unreadable even if a static key leaks later.

## Pairing code
- Made only by `./yenapi pair [name]` on the server (never by a console command a model can run); single use; valid 10 minutes.
- Payload: `0x01` (version) | api static public (32) | PSK (32) | pairing id (8) | expiry, unix seconds, u32 big-endian (4) | URL length (1) | URL (UTF-8, 1..200 bytes, normalized as in the doer protocol, default path `/ui`).
- Checksum: the first 4 bytes of SHA-256(`"yena link code v1\0"` || payload).
- Code: `YL1-` + Crockford base32 of payload || checksum in groups of 8 joined by `-` (encoding and parsing as in the doer protocol).
- Fingerprint: SHA-256(`"yena link fingerprint v1\0"` || api static public || ui static public), the first 6 bytes, each an index into `words.txt` (the doer protocol's list), joined by spaces. After pairing both sides show the six words; different words: `./yenapi forget <name>` and pair again.

## Transport messages
- Every later WebSocket message is one Noise transport message (at most 65 535 bytes, so at most 65 519 bytes of plaintext); the plaintext is one UTF-8 JSON object. A decryption failure closes the connection.
- Rekey as in the doer protocol: `{"t":"rekey"}` as the last message under the current send key, then `Rekey()`; each side rekeys its send direction every 4096 messages or 10 minutes.

## Session, acknowledgements and resume
- After the handshake the ui sends `{"t":"hello","ui":"<semver>","platform":"macos|linux|windows","arch":"aarch64|x86_64","session":"<id>"?,"acked":n?}` within 5 s (`session` and `acked` when it resumes). The device's name is the one given to `./yenapi pair`. The api answers `{"t":"welcome","api":"<semver>","session":"<id>","resumed":bool,"acked":n}`.
- Every other application message except `ack`, `rekey` and the `nb` ones carries `"seq":n`, counted per direction from 1 within a session. Each side sends `{"t":"ack","seq":n}` for what it received, at least every 64 messages or 1 s.
- A sender keeps what the other side has not acknowledged: the api up to 5 minutes or 4 MiB per session, the ui up to 5 minutes or 8 MiB (a chat message with pictures is up to 4 MiB). On resume each side sends again everything after the other's `acked`.
- When the api no longer holds everything the ui missed (`resumed:false`), the session starts fresh: the ui drops its channel state; runs still going on the api go on and the ui gets `run.lost` for each (their output from now on), the chat sends a snapshot, a terminal sends `term.lost`.
- Either side may send WebSocket pings, and the other answers at once. The ui (yena 0.1.9) asks when it has heard nothing for 20 s, and at once when it finds that its computer slept; with no answer (8 s, 3 s after a sleep) it drops the connection and resumes over a new one. A sleep often leaves a connection that looks open and carries nothing.
- Messages marked `"nb":true` carry no `seq`, are not acknowledged and are never kept for resending (secrets, terminal input). If the connection drops while one is on the way, it is lost: a lost secret `reply` ends its run with an error that says to run it again.

- Close codes: 4001 authentication failed, 4002 no shared version, 4003 protocol error (a bad hello, a `seq` out of order, an unknown `t`), 4004 replaced by a newer connection of the same device, 4005 the device was forgotten.

## Channels
Unknown keys or `t`, wrong types or a `seq` out of order are protocol errors: the receiver closes the connection. Ids are `[A-Za-z0-9-]{1,32}`, chosen by the side that opens the run, question or transfer.

### run (console lines)
- ui → api: `{"t":"run","id","line"}` (one console line as the user would type it; the api parses it with the console's own rules), `{"t":"cancel","id"}`. At most 16 runs at once per device; one more ends at once with `done` and error kind `limit`.
- The line runs in the api's service as the user (no `caller`), marked as coming from the ui: what only the server's own terminal may do (`link pair|devices|forget`) refuses it.
- `print` text and `styled` blocks over 48 KiB come in several messages.
- api → ui: `{"t":"print","id","text"}`, `{"t":"styled","id","blocks":[…]}` (core's styled blocks), `{"t":"done","id","error"?:{"message","kind"?}}`, `{"t":"run.lost","id"}`.
- Questions (api → ui, the run waits): `{"t":"ask","id","q","question"}` (yes or no) and `{"t":"prompt","id","q","kind":"text|secret|typed|choice","label","initial"?,"choices"?:[…],"expect"?}` (`typed`: the user types `expect` to confirm, e.g. `reset`).
- Answers (ui → api): `{"t":"answer","id","q","yes":bool}`, `{"t":"reply","id","q","value"?,"cancel"?:true}`; a `reply` to a `secret` prompt is `"nb":true`.
- `{"t":"edit","id","q","name","text","more"?:true}` (api → ui): the ui opens the user's editor on that text (a temporary file named `name`, mode 0600, removed afterwards) and answers `{"t":"edited","id","q","text"?,"more"?:true,"cancel"?:true}`. Text at most 1 MiB in pieces of at most 48 KiB; `more` says another piece follows.
- `{"t":"view","id","q","kind":"chat"|"module","data","more"?:true}` (api → ui, yenapi with core 0.23.35): the ui shows one of its views until the user leaves it, then answers `{"t":"viewed","id","q","error"?}` (`error`: it could not show it, at most 2000 characters). `data` is a JSON object in text, at most 1 MiB in pieces of at most 48 KiB. `chat` (chat 0.7.44): chat's view on the chat in the service; `data` is `{provider, req}` as the chat host's `open` frame takes them; what opens a chat in the service from a ui's run (`chat`, `chat new`, `chat continue`, `chat resume`, `chat fork`, `chat rewind`, module profiles) asks this; their pickers are `choice` prompts. `module`: a view from a module's ui bundle (see modules); `data` is `{module, view, props?}`, `props` plain JSON the view gets (task 0.10.6: `task new`/`task edit` show `form`; account 0.9.6: `account new` shows `wizard`, the account's secrets then asked as `secret` prompts; dev 0.8.4: `dev test`/`dev check` show `tests`, which asks the run's state (`state`) while it runs, closes itself at its end, and stops it (`stop`) on Esc).
- At most 4 questions wait per run; a `prompt` label is at most 200 characters, a `choice` has at most 50 choices, a reply at most 16 KiB; a `secret` prompt never carries `initial`. A `typed` reply that is not `expect` counts as cancel; a `choice` reply outside `choices` is a protocol error.
- A fresh session asks the run's open questions again (after `run.lost`). When the ui reconnects while a `secret` prompt waits, that run ends (`failed`, run it again): the reply may have been lost on the way, and secrets are never resent.
- A command in the ui sees these as `ctx.dialog` (`ask`, `prompt`, `edit`); `account secret`, `account vault reset`, `claude auth add` and `rules edit` use it.
- `{"t":"clipboard","id","text"}` (api → ui): the ui puts the text on the user's clipboard.

### term (programs that take over the terminal)
- A command run from the ui asks for a terminal (`ctx.terminal`, e.g. the `terminal` command, a shell on the server); the api runs the program in a pseudo-terminal. One terminal per device at a time.
- api → ui `{"t":"term","id","op":"open","run"?}` (`run`: the id of the run that asked, so the ui gives that run's view the terminal); the ui puts its terminal in raw mode and answers `{"t":"term.size","id","cols","rows"}` (1..1000) within 10 s, again on every resize.
- ui → api `{"t":"term.in","id","b64"}` (`"nb":true`, at most 64 KiB of bytes); api → ui `{"t":"term.out","id","b64"}` (at most 32 KiB of bytes each); ui → api `{"t":"term.close","id"}` ends the program (SIGHUP).
- api → ui `{"t":"term.exit","id","code"?,"signal"?}` gives the terminal back. `{"t":"term.lost","id"}` after a fresh session: the ui redraws by sending `term.size`.

### chat
- A tunnel to the chat host (`chat.sock` in the service; the chat module's `src/host/wire.ts` protocol, NDJSON frames). The api carries the frames unchanged; the chat host and the ui check them with the chat's own validators.
- ui → api `{"t":"chat.open"}` opens the tunnel (a second one replaces the first); the ui then sends the chat's own `hello`. `{"t":"chat.close"}` ends it.
- Both ways `{"t":"chat","line","more"?:true}`: one frame without its newline, in pieces of at most 48 KiB, `more` on every piece but the last. A frame is at most 4 MiB.
- api → ui `{"t":"chat.closed","reason"?}`: the chat host closed the connection, or a fresh link session ended the tunnel (also when the api started again and knows of none: an app that was connected before is told); the ui opens it again and gets the chat's snapshot.
- The ui opens with an empty `provider`: the chat host takes the open chat's provider, else the one in the Chat settings (chat 0.7.40). A `chat` frame that arrives after its tunnel closed is answered with `chat.closed`, not a protocol error (a resume may send it again).
- What the monolith's window read on its own machine the ui asks the chat host for (chat 0.7.42): rpc `detail` (the open chat's transcript, its last 2 MiB), `branch` (the git branch of its project folder) and `files` (the project's files for @ mentions, at most 512 KiB of names), besides `history`.
- `!` lines and live parts (chat 0.7.43). The ui sends `{"t":"shell.run","id","command"}` (at most 2 at a time; `shell.stop` ends one); the host runs it in the chat's project folder and answers `shell.out` (`stream`, `text`) pieces and one `shell.done` with the run, redacted like the chat. A provider that reads live parts where the chat runs (claude: the Bash panel and the account pin) announces them in `opened.info.feeds`; the host then sends `{"t":"shell","snap"}` (at most every 100 ms) and `{"t":"pin","name"?}` on each change, and once on joining.
- Module chats (chat 0.7.45): the `open` frame's `req` may carry a `profile` (checked as chat checks a module's; the user's origin only, a provider with profiles). The host binds the chat's session to it in the service; the window sends `{"t":"record","record"}` for what its view showed of the agents (a line, a direction or a silence, `n` counting the user's messages), and rpc `lines` gives them back for the view to show again.
- The ui sends the chat host no `bridge`: the assistant's console tools run in the service, as the assistant (its policies; `confirm` commands ask through a `Command` permission request the ui shows). A `run` frame that still reaches the ui is answered `off`.
- After `opened` the ui asks the host for the chat's last messages (`rpc` op `history`, chat 0.7.41: at most 100, each cut to 16 KiB, redacted), since it has no transcript files.

### catalog
- ui → api `{"t":"catalog","id"}`; api → ui `{"t":"catalog.list","id","commands":[…],"more"?:true}`, in parts of at most 48 KiB, `more` on every part but the last. A command is core's catalogue entry as JSON: `name`, `description`, `usage`?, `agent`, `subs`, `args`, `options`, `notes`, `autostart`?; never handlers. `autostart: true` marks a command the console runs when it starts (a window's, not a service command's): the app runs it with no arguments, as the monolith's window did (the chat opens: it joins a chat that is working, else a new one opens). Dynamic completion (a command's own `complete`) is not carried yet.

### modules (ui bundles)
- ui → api `{"t":"modules","id"}`; api → ui `{"t":"modules.list","id","modules":[{"name","version","ui":{"sha256","size"}?,"uiError"?}]}`: only modules whose manifest names a `ui` entry carry `ui`; `uiError` when it does not build. The api keeps a built bundle while every file that went into it is as it was (size and change times) and the module's folder, `ui` file and version are the same, else builds it again, so a module changed on disk (without a new version) gets a new hash; modules build side by side.
- ui → api `{"t":"bundle","id","name","sha256"}`; api → ui `data` chunks then `{"t":"bundle.done","id","size","sha256"}`; the ui checks the hash before it loads anything. At most 8 MiB per bundle. `{"t":"error","id","code":"not_found"|"failed","message"}` when the module or that hash is gone.
- A bundle is CommonJS built by the api (esbuild): it may `require` only `react`, `react/jsx-runtime`, `react/jsx-dev-runtime`, `ink`, `yena:kit` (core's ui kit, `core/src/kit/ui`) and `yena:text` (core's text kit, `core/src/kit/text`), which the ui gives; node builtins and files outside the module are refused when it is built. Its default export is `{views: {<name>: ({props, call, control}) => element}}`.
- The ui keeps bundles by hash (`bundles/<sha256>.js` in its directory) and fetches one only when the list names a hash it does not have; it checks the hash again before running a kept one, and drops those no module names any more. When its console starts (and after a fresh session or a `mod` line) it lists the modules and fetches the bundles it lacks in the background, so a view opens without a download.
- ui → api `{"t":"call","id","module","op","arg"?}`; api → ui `{"t":"call.result","id","ok":bool,"value"?,"error"?}`: a view asks its module (the ops a module registers with `host.registerUi`; only its own ops). `value` at most 48 KiB as JSON; at most 16 calls wait per device. A module keeps what an open view may change under a one-use token in its `props`; a call without a live token is refused.
- core's settings (core 0.23.36): module `core`, ops `tabs` (every tab but Appearance, which is the app's own: `[{title, settings:[{key,label,description?,options,inline?,readOnly?,value?,error?}], actions:[{key,label,description?,line?,text?:{label,hint?,maxLength?,initial}}]}]`), `set` `{tab,key,value}` (one of the setting's options) and `text` `{tab,key,value}` (an action's text, e.g. the time zone). An action with `line` is that console line (e.g. `account new`); one with neither only opens in a console on the server.

### notices
- api → ui `{"t":"notice","text","detail"?,"needs"?:true,"alert"?:true}`: what the monolith's console showed on its own. `alert`: sent when the ui starts (a session it asked for without `session`): the updates the api's last check offered, and what waits for the user. Without `alert`: a notice while the ui runs (the background update check found updates). `needs`: work waits for the user; the ui shows it on the desktop too. `text` and `detail` at most 300 characters each; the ui shows them in its console. A ui that does not know `notice` ignores it.

### data (large payloads)
- `{"t":"data","id","n":k,"b64","last":bool}`: chunks of at most 32 KiB raw for `edit`, `edited` and bundles; `n` counts from 0.

### errors
- `{"t":"error","id"?,"code","message"}` with code `invalid`, `not_found`, `denied`, `busy`, `too_large`, `blocked`, `cancelled`, `failed`, `protocol`.

## Secrets
- A secret the user types reaches the api only as the `reply` to a `secret` prompt. The api hands the value to the waiting command and nothing else: it is not logged, not echoed, not kept for resending; the ui keeps it in no history and clears its input.
- Both sides scan every other application message in both directions, before sending and after receiving: its JSON text, and the streamed `text` and `line` fields with a 512-byte carry-over per run (or per tunnel), so a secret split between two pieces is still seen. Patterns and ids are the doer protocol's (`vectors.json` `scanner`: hits and misses both sides check). Not scanned: `ack`, `rekey`, `term.in`, `term.out`, and the `nb` `reply` to a `secret` prompt.
- On a hit the message is not sent (or dropped when received). A run it belonged to (its line, output, question or answer) ends at once with `done` and error kind `blocked` naming the pattern id, never the text; later output of that run goes nowhere. A chat frame closes the tunnel (`chat.closed`, the ui opens it again). The api logs a metadata event (device, direction, `t`, pattern id).
- `term.in` and `term.out` are not scanned: they carry only what the user runs in that terminal, and a raw stream cut in the middle would break the program.

## Limits and hardening
- As the doer endpoint: 32 unauthenticated sockets (2 per IP), 30 upgrades per IP per minute, 5 failed handshakes per IP in 10 minutes block it for 15; hello 5 s, handshake 10 s; pings every 30 s, closed after 90 s of silence.
- 16 open runs per session; one session per device (a new connection with the same device key replaces the old one, which closes with 4000).
- `./yenapi devices` lists the paired devices (name, platform, last seen, fingerprint); `./yenapi forget <name>` revokes one and closes its connection at once.
- Logs hold metadata only: device names, message types, sizes, outcomes; an IP only for a refused or failed handshake. Never content, keys, codes or secrets.

## Known limits and risks (security review, 2026-12-10)
- A paired device has the user's full power: any console line and a shell (`terminal`). A stolen device can plant something before it is forgotten (a scheduled task, a module, a doer pairing); `./yenapi forget` ends its connection and sessions at once but does not undo what it did. `link devices` shows when each device was last seen.
- A device cannot pair or unpair devices: `link pair|devices|forget` refuse runs from the ui, so pairing needs the server's own terminal.
- The api's static key has no rotation command yet; a leaked server key means pairing every device again after replacing `server-key.json`.
- Unauthenticated connections share 8 slots (2 per IP, IPv6 counted by /64); IPs where a device said hello lately keep their own. A flood from many addresses can delay a new device's pairing, not a known device's connection.
- Before a session reads them, at most 16 messages or 256 KiB wait per connection; a session keeps at most 4 MiB for 5 minutes per device; a terminal whose app stays away 5 minutes is ended.
- The pairing code is shown once in the server's terminal; it works once, for 10 minutes, and only together with the server's key it carries.
