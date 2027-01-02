# Changelog

All notable changes to this project are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Security

- The audit log now hides everything that follows a word such as token, password,
  passphrase, credential, private key, `DB_PASS` or `dbPass` in a command, unless the
  value is written in one of a few simple forms whose end is certain; then only the
  value is hidden. In JSON arguments the values beside a secret's name are hidden
  too.

### Changed

- When the masking or the length limit hides what a shell command did, its audit
  line names the action before the command, as in `cmd: [light/turn_on] TOKEN***`.

## [0.18.1] - 2026-12-31

### Security

- Typed secrets (tokens, passwords, API keys, alarm and lock codes) in a command
  or a tool's arguments are now masked in the audit log, which only the add-on's
  own user can read. A secret passed without a name that marks it is not
  recognised.

### Fixed

- A safety backup that fails no longer counts as made: the next risky change
  tries again. The hook now reports the failure and its reason to the agent; an
  add-on that wraps the hook has to pass that message on.
- Service calls made through any Home Assistant address, or with `hass-cli`, are
  now recorded in the audit log.

### Changed

- `@fontsource/jetbrains-mono` 6.0.2 (was 5.3.1;
  [package](https://www.npmjs.com/package/@fontsource/jetbrains-mono/v/6.0.2)):
  the two console font files are rebuilt upstream. They add the Vietnamese
  letters and U+0302, and no longer carry U+0102 (Ă), which the browser now
  draws from its fallback font.
- `iconv-lite` 0.7.4 (was 0.7.3;
  [release notes](https://github.com/pillarjs/iconv-lite/releases/tag/v0.7.4))
  and `get-intrinsic` 1.3.2 (was 1.3.0;
  [changelog](https://github.com/ljharb/get-intrinsic/blob/main/CHANGELOG.md)),
  both used by the web server; the latter brings in `async-function`,
  `async-generator-function` and `generator-function`.

## [0.18.0] - 2026-12-24

### Security

- `ws` 8.23.4 (was 8.23.3;
  [release notes](https://github.com/websockets/ws/releases/tag/8.23.4)) fixes
  two denial-of-service flaws a connected peer could trigger:
  [GHSA-8862-65x6-997w](https://github.com/websockets/ws/security/advisories/GHSA-8862-65x6-997w)
  (with `permessage-deflate`, decompression went on after a message had passed
  the size limit) and
  [GHSA-25qv-j4h4-x525](https://github.com/websockets/ws/security/advisories/GHSA-25qv-j4h4-x525)
  (a frame delivered in very many tiny pieces blocked the event loop). The
  console's terminal socket does not enable `permessage-deflate`, so only the
  second applies to it; it accepts connections only from the Supervisor's
  ingress gateway and from loopback. The prompt server's two WebSocket clients
  for Home Assistant offer `permessage-deflate` and set a message size limit
  (`maxPayload`), so both apply to them, with the server they connect to as the
  peer.

### Added

- `cameras` on a `read` of `POST /api/prompt`: the cameras the model may look at,
  each with its name and area. The run gets a tool, `look_at_camera`, and the
  model decides in any language whether the question needs a picture; until now
  the caller had to decide that before the run and name one camera. The relay
  refuses a camera that was not listed, gives a run at most three pictures and
  records each one. `request_fields` of `GET /api/status` lists the field.
  `image_entity` works as before.

### Changed

- `playwright-core` 1.66.1 (was 1.66.0;
  [release notes](https://github.com/microsoft/playwright/releases/tag/v1.66.1)),
  used by the dashboard screenshot helper.

### Fixed

- When `GET /api/account_limits` has nothing to report, the add-on log now says
  why: there is no limits source, reading failed, or an entry broke a rule of
  the contract. Each reason is logged once until it changes, without the values
  of an answer or a credential.
- A camera that answers with an animated picture no longer leaves its frames in
  the prompt server's work directory, and the read gets the first frame,
  downscaled like any other picture.
- The audit log no longer records hass-mcp's `render_template` as a change: the
  tool only renders a template, so it is listed with the other reads.

## [0.17.3] - 2026-12-17

### Changed

- `playwright-core` 1.66.0 (was 1.65.2;
  [release notes](https://github.com/microsoft/playwright/releases/tag/v1.66.0)),
  used by the dashboard screenshot helper. None of the release's breaking
  changes touch the calls the helper makes: it launches the system Chromium,
  sets the session in local storage before navigation and waits with a
  synchronous page predicate.
- `ws` 8.23.3 (was 8.23.2;
  [release notes](https://github.com/websockets/ws/releases/tag/8.23.3)), used
  by the console's terminal socket: protocol conformance fixes in the opening
  handshake and extension negotiation; no security advisory.

## [0.17.2] - 2026-12-10

### Security

- `ws` 8.23.2 (was 8.23.1;
  [release notes](https://github.com/websockets/ws/releases/tag/8.23.2)) fixes
  two denial-of-service flaws a connected peer could trigger:
  [GHSA-rx28-c24h-x234](https://github.com/websockets/ws/security/advisories/GHSA-rx28-c24h-x234)
  (received frames kept large buffers alive until the process ran out of
  memory) and
  [GHSA-w7p6-25gg-jppr](https://github.com/websockets/ws/security/advisories/GHSA-w7p6-25gg-jppr)
  (a malformed frame raised an uncaught exception). The console's terminal
  socket uses `ws`; it accepts connections only from the Supervisor's ingress
  gateway and from loopback, so only a client already let in through Home
  Assistant could send such frames.

### Changed

- `qs` 6.17.2 (was 6.17.1, used by `express` to parse query strings;
  [changelog](https://github.com/ljharb/qs/blob/main/CHANGELOG.md)) and
  `@fontsource/jetbrains-mono` 5.3.1 (was 5.3.0; package metadata only, the
  font files are unchanged).

### Fixed

- A later action of a confirmed write that waited until the prompt time limit
  for an earlier action's effect could be sent a moment before that limit,
  because a timer can fire just before the clock shows the time it was set
  for. The wait now ends only once the limit has passed, so such an action is
  reported as not attempted.

## [0.17.1] - 2026-12-09

### Fixed

- A confirmed write that turns one entity on or off and then acts on the same
  entity id again (for example "turn the lights on, then off") no longer sends
  the later action before the earlier one has taken effect. Home Assistant
  answers an intent tool after at most 0.2 seconds and finishes the call in the
  background, so both commands could reach the device milliseconds apart and in
  either order. The later action now waits until Home Assistant's state of the
  entity shows the state the earlier `HassTurnOn` or `HassTurnOff` sets, for at
  most 10 seconds after it was sent and never past the prompt time limit; the
  states are read from one `subscribe_entities` subscription, opened at the
  first action that is held. An effect not shown in time, or states that cannot
  be read, fail the earlier action with an `error` that begins `not observed:`
  (so the write answers `502 action_failed`), and the later action still runs.
  Any other action, and a write that acts on each entity once, are unchanged.

## [0.17.0] - 2026-12-04

### Added

- `core_certificate_check`, read from the add-on options: `warn` (the default,
  unchanged behaviour) or `enforce`. With `enforce`, a connection to Home
  Assistant over TLS is refused unless its certificate is bound to the home: the
  pinned certificate when `core_certificate_sha256` is set (the pin then is the
  only rule), otherwise a certificate found under `/ssl`, or one with a trusted
  chain naming exactly the DNS names and IP addresses a certificate under `/ssl`
  names. A refused connection sends nothing, not even the request headers; the
  refusal is logged as an error, raised as a Home Assistant notification, and the
  relay answers `502 core certificate refused`. Any other value of the option,
  text or not, is logged as an error and enforced. In either mode, a certificate
  that cannot be judged is refused and logged as an error.
- The read reason `core-certificate-refused`: a read during which the add-on
  refused Home Assistant's certificate, or whose device lookup it refused, ends
  degraded under that reason, never retried, with a notice in the request's
  language saying nothing was sent and how to trust the certificate. Whatever the
  model wrote about the failed connection is not passed through. It is
  `chat_health.last_reason` and in the audit line like `ha-token-refused`, and
  the two refusals share one path.
- A certificate file under `/ssl` may hold a single DER certificate as well as
  PEM certificates.

### Changed

- With `warn`, a certificate that `enforce` would refuse but `warn` accepts (a
  trusted chain not bound to the home, or a certificate under `/ssl` beside a pin
  naming another) is logged once, as information, with what would bind it. The warning and the notification for an unverified certificate no
  longer say a later version may refuse it: only `enforce` refuses.

## [0.16.2] - 2026-12-03

### Changed

- The console's terminal socket uses `ws` 8.23.1 (was 8.23.0;
  [release notes](https://github.com/websockets/ws/releases/tag/8.23.1)): it
  rejects malformed `Sec-WebSocket-Version` and compression window-bits header
  values, and handles an error raised while a redirect request is created.
- The dashboard screenshot helper uses `playwright-core` 1.65.2 (was 1.65.1;
  [release notes](https://github.com/microsoft/playwright/releases/tag/v1.65.2)).

## [0.16.1] - 2026-11-27

### Fixed

- The morning briefing could say all was well while an alert condition held, such
  as a water leak: it picked what to mention by its own, shorter list. It is now
  given every alert the proactive alerts would raise on the same reading and the
  same `alert_*` options, critical ones first, whether or not `proactive_alerts`
  is on, and is asked to state them before anything else. Low batteries in the
  briefing follow `alert_battery_below` (default 15) instead of a fixed 20.
  With `alert_battery_below` set to 0 the briefing no longer mentions batteries.
- A briefing whose reading of Home Assistant's states failed was written from
  empty data. No briefing is sent now, and the log says why.
- A briefing longer than 1500 characters lost its beginning; it is now cut at
  its end.

### Changed

- `ha-shot` no longer falls back to `http://homeassistant:8123`: it stops before
  starting a browser when `HA_URL` is not set. The add-on sets `HA_URL` at start,
  so screenshots taken inside it are unaffected.

## [0.16.0] - 2026-11-26

### Added

- When Home Assistant serves TLS itself, the prompt server now checks the
  certificate on every connection to it. The name is not checked, because the
  certificate is issued for the outside name. It is accepted when its chain leads
  to an authority Node trusts, when it is a certificate found under `/ssl`, or
  when its SHA-256 fingerprint is set in the new `core_certificate_sha256` option.
  Otherwise the log and a Home Assistant notification give the fingerprint; the
  notification is dismissed once every certificate it reported is trusted through
  the pin or `/ssl`. In this version the connection is still made; a later
  version may refuse it. An add-on needs `ssl` mapped read-only and has to
  declare the option. Home Assistant without TLS is not affected.

### Changed

- A device the assistant names by an alias can now be proposed. When no entity
  matches by name or id, the exposed entities with that alias are checked, and one
  is proposed only if Home Assistant, asked for it by id, returns the very device
  it matched for the alias, and no other exposed device looks the same. Otherwise
  the answer lists the matches for you to choose. When the entity registry cannot
  be read, nothing is proposed by an alias.

## [0.15.3] - 2026-11-26

### Changed

- A threshold alert that is already active now clears only once the value is back
  past its threshold by that rule's margin, so a reading that hovers at the
  threshold raises one alert instead of a new one each time it crosses. Raising
  an alert is unchanged. New options, one per rule: `alert_co2_margin` (ppm,
  default 100: with the threshold at 1400, an active CO2 alert clears at 1300),
  `alert_battery_margin` (percentage points, default 0),
  `alert_temp_margin` (the sensor's unit, default 0) and
  `alert_humidity_margin` (%RH, default 0); 0 clears an alert as soon as the
  value is no longer past the threshold. While it is held, an alert shows the
  current reading, which can be inside the threshold. For temperature and
  humidity only the side that raised the alert holds it. A margin under which an
  alert could never clear counts as 0 and is logged at start-up. An unavailable
  sensor still clears its alert.

### Fixed

- A check that gets no usable list of states (a failed or cut-off request, an
  error answer) no longer clears the active alerts, so they are not notified
  again at the next check. It leaves them as they were and logs it.
- When a device name is ambiguous, or matches a device that cannot be pinned to
  one entity, the answer now lists every exposed device that answers to it,
  including those that carry the name only as an alias. Aliases are read from
  Home Assistant's entity registry (`config/entity_registry/get_entries`) with
  the add-on's Home Assistant token, which needs no administrator rights, and
  only for entities Home Assistant exposes. A device matched by an alias is
  listed for the user to choose, never proposed by itself. When the registry
  cannot be read, the answer lists the devices found by name, as before.

## [0.15.2] - 2026-11-26

### Fixed

- A device the assistant names is only proposed when Home Assistant exposes it.
  That was read from the live-context tool, which since Home Assistant 2026.12
  answers a name that matches nothing exactly with every exposed entity whose
  name, alias or id contains the text: an entity that is not exposed, and whose
  id is part of an exposed entity's id, was taken for an exposed one, and its id
  could be proposed. Exposure is now read from Home Assistant's own list of
  exposed entities (`homeassistant/expose_entity/list`, by entity id), through
  the Supervisor's proxy to Core with the add-on's Supervisor token, so it works
  whichever user's token the add-on was given. The token is used for that one
  call only. When the list cannot be read, nothing is proposed.
- A device name that Home Assistant 2026.12 answers only because it is part of
  other names is reported as not found, as before 2026.12, instead of as an
  ambiguous or unpinned device with no candidates to choose from.

### Changed

- Updated packages in the shipped runtime: encodeurl 2.0.3, media-typer 1.1.1,
  negotiator 1.1.0, object-inspect 1.14.0, on-finished 2.4.2, qs 6.17.1 and
  router 2.3.0.

## [0.15.1] - 2026-11-19

### Fixed

- `tools/npm-ci-checked.sh` and `tools/build-allowed-packages.js` no longer
  leave build state in the installed tree or the temp root, so two installs of
  one lockfile are byte-identical. The wrapper removes its temporary directory
  on every exit. The packages with install scripts are now built in
  `/tmp/allowed-build-<digest of their lockfile entries>` instead of a random
  directory (compilers write that path into the binaries and the build files),
  and the build files nothing loads (`build/` except `Release` and `Debug`,
  object files, dependency records) are removed after the build. A second build
  of the same closure at the same time, or a leftover of a killed one, is
  refused.
- The engine session check (`server/prompt/session-check.js`) no longer gives
  each reset 2 s. The first reset is written right after the engine starts, so
  its answer includes the engine's cold start, which can exceed 2 s on a slow or
  emulated host and failed the check although the reset held. The check now has
  one overall deadline of 60 s; an engine that never answers a reset still
  fails, at that deadline.
- A warm session (`prompt_keep_warm`) now warms on a host whose engine takes
  longer than 2 s to start. Its first reset, written as soon as the process
  starts, had the same 2 s as the reset after a turn, so on such a host every
  session was ended before it was ready and every read started a new one. The
  first reset now has the per-run wall-clock ceiling of a read (120 s by
  default), the budget a fresh read already gives the same cold start;
  the reset after a turn keeps 2 s. A session still takes a read only once its
  reset has completed, and one that never completes its first reset is ended at
  that ceiling.

## [0.15.0] - 2026-11-19

### Security

- `ws` 8.23.0 (was 8.22.1;
  [release notes](https://github.com/websockets/ws/releases/tag/8.23.0)) fixes
  [GHSA-37g9-w4hg-h9qr](https://github.com/websockets/ws/security/advisories/GHSA-37g9-w4hg-h9qr):
  a peer that floods Ping frames while it stops reading made the server buffer
  automatic Pong replies until the process ran out of memory. The console's
  terminal socket uses `ws`; it accepts connections only from the Supervisor's
  ingress gateway and from loopback, so only a client already let in through
  Home Assistant could send such a flood.

### Added

- Hungarian (`hu`) for the texts the server writes itself: the degrade notice,
  the budget notice, the refused-token notice and the device-lookup notices.
  Contributed by @marcello-star (#136).
- On a touch screen, a one-finger vertical swipe over the console's terminal
  scrolls its history the way the mouse wheel does on a desktop: swiping down
  brings older lines in, and swiping back to the bottom returns to the live
  session. Until now a phone or tablet could reach the history only with the
  PgUp/PgDn keys. A tap still focuses the terminal, and a long press, a pinch
  and a sideways drag are left to the browser; the end of a swipe no longer
  copies a selection that is still on the screen.

### Changed

- The dashboard screenshot helper uses `playwright-core` 1.65.1 (was 1.65.0;
  [release notes](https://github.com/microsoft/playwright/releases/tag/v1.65.1)).

## [0.14.0] - 2026-11-12

### Added

- An adapter can give a prompt run a home of its own: `runner.launch` may return
  `home`, an existing directory that becomes the run's `HOME` (a warm session's
  too). Without it, a run's `HOME` is still the add-on's, which the console
  shares, so what the console's user installed there (skills the engine picks up
  by itself) can reach every read. A `home` that is not an existing directory
  named by an absolute path fails the run before the agent starts. The README
  documents what an engine needs from `HOME` to stay signed in. The session check
  (`session-check.js`) now holds `launch`'s result to the same rules as a read
  does, and frees what `launch` allocated when it stops early; so does a warm
  session that fails to start.
- A read refused for the engine's sign-in now says which credential was refused,
  when the adapter names it on the result (`credential`: `durable` for the one
  set in the add-on's options, `login` for the engine's stored sign-in): on the
  degraded answer and on `/api/status` as `auth.credential`. Absent means
  unknown, as before. The adapter API version does not change: both are optional.

## [0.13.1] - 2026-11-10

### Fixed

- With `prompt_keep_warm` on, a read after Home Assistant refused the token was
  answered by the warm agent with prose, and was recorded as healthy, instead of
  the notice and the degraded outcome a fresh read gives. A warm session is now
  neither served nor kept while Home Assistant does not accept the connection
  (refused or unreachable): the read runs fresh and is judged like any fresh read.
  Because a warm turn makes no request that could show a change, the server asks
  Home Assistant about the token (one request) before it offers a read to a warm
  session; a token already known to be refused is not asked about again.
- A streamed answer that a notice replaces (a device that matches more than one,
  or none) used to stop mid-word where the stream's hold-back ended, and the
  notice followed. The model's text now goes out whole before the notice.
- The hook audit lines (`cc-hook-audit`, `cc-hook-backup`) were stamped in local
  time while the prompt server's lines in the same file are UTC. The shell writers
  now take the stamp from one function, `audit_timestamp` (UTC, the prompt
  server's format), and a test discovers every writer of the file and runs each
  under a zone far from UTC.

## [0.13.0] - 2026-11-10

### Added

- The option `prompt_keep_warm` (off by default) lets a read be answered by an
  agent that is already running, so it skips the agent's start and its connection
  to Home Assistant. The engine's conversation is reset before every read and the
  read is sent only after the reset is confirmed. Between reads the agent cannot
  call a Home Assistant tool or read a camera. A session serves only reads from the
  same client with the same model, language and surface, never a camera question,
  a web read, an automation edit or a retry. At most two run at once, each costing
  the memory of one agent process. People who talk through one integration share
  its session.
- An engine adapter may declare `runner.session` to support it, and
  `server/prompt/session-check.js` checks that the bundled engine still resets a
  session.
- An engine adapter may declare `runner.userText(text)`, the engine-safe form of a
  read's text. The core applies it to every read before the engine sees it, on a
  fresh run and in a warm session alike, so a question can never be taken for one
  of the engine's own commands.

### Changed

- Every answer, including a voice command through Assist, arrives sooner: a read now
  answers as soon as the agent reports its result, instead of after the agent has
  finished shutting down, which added most of a second to each request. The answer is
  decided by the same rules as before. Anything the agent writes after its result is
  dropped: it is not streamed and its tool calls are not counted, and the add-on log
  notes it once per request, without the content.

## [0.12.1] - 2026-11-10

### Fixed

- A device whose live-context entry ends with its areas (a light that is off, a switch
  or a button in an area) was refused as matching more than one device, with itself as
  the only candidate, and no action was proposed. Its entry is now compared without the
  blank line Home Assistant ends its answer with, so it no longer depends on where the
  device sits in an answer. The same difference could also single out one of two devices
  that print the same, instead of refusing both; they are refused again.
- A streamed answer whose text the core replaces, such as a device that was not found,
  now streams the replacement whole after what already went out. The streamed part used
  to end mid-sentence, or run into the end of the replacement, and the replacement could
  be lost. The final line and the conversation keep the replacement alone.
- A secret longer than the stream's hold-back window, such as a long-lived access token,
  could stream in part before the rest of it arrived and was redacted. Text that may
  still become a secret now stays back until it is complete: a run of key characters
  that has not ended, `Bearer` or `Token` before it, and the start of a configured
  secret value. Text written without blanks still streams.

## [0.12.0] - 2026-11-05

### Added

- `GET /api/status` publishes `protect_secrets_level`, read from the
  `PROTECT_SECRETS_LEVEL` environment variable, or `null` without one.
- A run with Home Assistant tools gives its adapter `toolTimeoutSeconds`, 90. An adapter
  must set its engine's timeout for a tool of that server to it.
- The list of protected files is shipped by the core at
  `/usr/share/agent-core/protected-paths.txt`. An add-on that carries its own copy
  must drop it: the assembly refuses a path both sides claim.

### Fixed

- The audit now says how a tool ended when its agent had already left, including
  `(answered after its run ended)` and `(failed, after its run ended)` for a tool that
  outlived its run, which used to read only `(no answer)`.
- A tool answered over an event stream is also not stopped by its agent leaving, as a
  tool answered over JSON already was.
- A tool past Home Assistant's limit for one call was cut off with an empty 504, and
  all an agent could say was that its request failed. It now gets a tool error saying
  the tool was cut off and may have stopped halfway, and the audit marks it `(failed)`.
- What 0.11.5 said of a tool whose agent left was too broad. It finishes only inside
  Home Assistant's limit of 60 seconds for one call (measured on 2026.10.4 and
  2026.11.0): past that Home Assistant cancels it wherever it has got to, agent present
  or gone. The hour is not how long a tool can run, only how long the relay waits for a
  Home Assistant that never ends a request.
- Only a tool call stays open for its tool and counts towards the 64 waiting for Home
  Assistant. Anything else closes when its agent leaves and is never refused for that.
- Stopping the relay closes the requests still open to Home Assistant at once and logs
  how many, so they cannot hold up the process. Stopping the add-on does not stop a
  script started by a confirmed action or a console service call: those return at once
  or complete in Home Assistant, and the script runs on (measured on 2026.10.4).
- Answers about many devices that were each very large could run the server out of
  memory, because what a lookup remembered counted against nothing. It now has its own
  budget of 16 MiB, and an answer that does not fit is asked for again.
- A lookup refused at its deadline went on asking Home Assistant about every device it
  had left, for an answer nobody waited for. It now stops there.
- Someone asking through Assist for a device on an install past the size bound was
  told to try again, which could not help. They are now told Home Assistant's answer
  is too large, in every supported language, and the audit marks such a lookup
  `(lookup, answer too large)`.
- An event stream has the bounds a JSON answer has. An agent that does not read what
  was written to it loses the stream after 60 seconds, and Home Assistant going
  silent for 10 seconds in the middle of an event ends it. A stream with no event in
  progress may stay silent for as long as a tool takes.
- What was written to an agent and not yet taken by its socket now counts against the
  budget. It stopped counting the moment an event was complete, so several streams
  could each keep a large event in memory uncounted.
- An agent holding its answer could get a device lookup or a confirmed action refused
  as too large. The core's own answers now have a budget of their own.
- A console page whose stylesheets or scripts did not arrive stayed unusable until
  someone reloaded it, because its own script is what reconnects. It now loads again,
  up to five times over about 30 seconds, whatever answered in place of the files,
  and then says the console could not load.
- The console's menus opened partly off the screen on a narrow window. They now stay
  on it, and are never wider than the screen.
- The alert loop's shell error no longer reaches the log when its state file cannot
  be opened.
## [0.11.5] - 2026-11-05

### Fixed

- When an agent stopped while one of its Home Assistant tools was still running, for
  example a run that ended during a script with a delay, Home Assistant cancelled the
  tool wherever it had got to. A script with several steps could stop halfway and
  leave a device on. The tool now finishes; its answer is discarded. A tool still
  running an hour after its agent left is given up on. With 64 requests waiting for
  Home Assistant to answer, new ones from agents are refused with an error that says
  why, and none of those waiting is closed for it. Affected version: 0.11.4.

## [0.11.4] - 2026-11-04

### Fixed

- On a large install every confirmed action through Assist failed, because the
  states list used to look up a device passed the 1 MiB cap on what the relay
  reads. The states list is now read as it arrives, up to 64 MiB, and only entity
  ids and friendly names are kept. Affected versions: 0.7.9 to 0.11.3.
- The same cap also hit a large tool catalog, a large live context and a large
  tool answer. An agent got no answer to its call, and a confirmed action that
  Home Assistant had carried out was reported as failed.
  All other answers from Home Assistant now share one budget of 16 MiB across
  everything being read or delivered at the same time.
- An answer past its bound is refused the moment the bound is passed, and the
  connection to Home Assistant is closed. It is named as too large, with the
  bound, to the log and to the agent, instead of "answered with 200" or silence.
- An answer from Home Assistant that stops halfway now fails at once, for a lookup,
  an action and an agent reading it, instead of leaving them waiting on it.
- An agent that leaves now closes its request to Home Assistant, and an agent that
  stops reading a stream now slows it instead of filling memory.

## [0.11.3] - 2026-10-29

### Fixed

- Changing the personal skills repository option now replaces the cached clone
  with a fresh clone of the new repository; before, the old repository kept
  being pulled.

## [0.11.2] - 2026-10-27

### Changed

- The `hass-mcp` registration is reconciled with the current Home Assistant URL
  and token at every start: a changed token or URL replaces it, a removed token
  unregisters it. Needs the adapter to provide the optional
  `engine_mcp_remove NAME` hook; without it a warning is logged and the old
  registration stays. A `hass-mcp` the user added without a token is left alone.

## [0.11.1] - 2026-10-24

### Security

- Update `body-parser` to 2.4.0, which fixes a denial of service where a
  compressed request body followed by extra bytes could terminate the process.

### Fixed

- `POST /api/prompt` answers `400` with code `unreadable_body` when the request
  body cannot be decoded (for example a corrupt compressed stream), instead of
  `500`.

## [0.11.0] - 2026-10-22

### Added

- `POST /api/prompt` accepts `web: true` on a read: the run may search the web
  and, on the sites listed in the `chat_web_domains` option, open pages. Such a
  read answers with text only and holds nothing of the home: no Home Assistant
  tool or token, no conversation history, no facts, no camera, and its turn is
  not added to the conversation's history. A proposal, an automation draft or a
  memory change the model returns anyway is dropped. It is refused with
  `web_disabled` unless the `chat_web` option is on, and with `web_unsupported`
  when the engine declares no usable web tool. `web` is listed in
  `request_fields`; `/api/status` publishes what a web read would be granted as
  `web`; the audit line carries `web=1`. `chat_web_domains` limits which pages
  a web read may open, not what it may search for: a prompt templated with
  house state leaves with its search queries. A site that is not a public host
  name (`.local`, `.lan`, `.internal`, `.home.arpa` and similar, or a name that
  spells an IP address) turns the web off; a punycode name is accepted.
- The adapter contract gains an optional `runner.webCapability`
  (`{ search, fetch }`); a run's spec carries `web`, `null` except on a web
  read. The API version does not change: an adapter without web tools needs no
  release.

## [0.10.0] - 2026-10-22

### Added

- `POST /api/prompt` accepts `memory` on a read: facts the user chose to keep
  across conversations, rendered into the run's input as data before the conversation
  history. The answer carries `memory_change` (`remember`, `forget`) when the
  message in that turn asks to remember or forget something; forgetting is limited
  to the ids the request sent. `memory` is listed in `request_fields`; the
  facts' texts are held to `memory_max_bytes` (16 KiB), published in
  `/api/status`, and refused past it with `memory_too_large`. The add-on
  keeps no copy of the facts, and the audit log records only their number.
- A `write` answer lists every action as `actions`
  (`{ intent, target, ok, error? }`), and the `prompt[write]` audit line lists
  how each one ended.

### Changed

- A read during which Home Assistant refuses the add-on's token (401 or 403)
  ends as a degraded read with the reason `ha-token-refused` instead of the
  model's guess. The answer names both causes (a revoked token, or a
  non-administrator's while the Model Context Protocol Server requires an
  administrator) and both fixes, and the read is not retried. On a streamed
  read the text stops at the refusal, the turn counts as degraded in
  `chat_health` even when text had been sent, and the `done` line of any
  degraded read that had sent text carries `partial: true` so a client shows
  `text` after it.
- A confirmed `write` no longer runs an agent. The core calls the Home Assistant
  tool of each intent once per target, with the entity id as its name, in
  order, attempting every one; each action's outcome is Home Assistant's own
  answer to it. A write costs nothing and does not need the agent signed in.
- A `write` in which Home Assistant did not carry out every action answers
  `502` with the code `action_failed` and the same `actions`, instead of
  `200`.
- The engine declares `ENGINE_USER_INSTRUCTIONS`, the instructions file its CLI
  reads in every working directory; the start script refuses an engine that
  does not. The instructions are written there on every start, as a block
  between begin and end marker lines, instead of into `/data/workdir` and, once,
  `/homeassistant`. Everything outside the block, including what the console
  saves to the file itself, is kept. A file without a block gets one on top;
  a damaged block (a missing or repeated marker line) leaves the file as it is
  and the start says so. A copy an earlier version left in `/homeassistant` is
  renamed to `<name>.previous`.

### Fixed

- A changed `custom_instructions` option, and the instructions of a newer
  add-on, never reached the console after the first start: it read the copy
  made in `/homeassistant` that first time.
- A confirmed write whose action Home Assistant refused was reported as done.
- A Home Assistant tool that answered with an error no longer marks the MCP
  server unreachable in `ha_mcp_connected` when the session showed the server
  connected: the server answered.

### Removed

- The model used for writes: the add-on option that chose one is no longer
  read. The `auth_expired` error code, which only a write could answer.

## [0.9.2] - 2026-10-16

### Added

- `/api/status` publishes `ha_mcp_auth` (`ok`, `unauthorized`, `unreachable` or
  `null`): whether Home Assistant accepts the add-on's token on its MCP
  endpoint, checked at start, every five minutes and on every answer a run gets,
  so a refused token shows before the first chat. While the token is refused
  the timer does not check, because Home Assistant counts each refusal as a
  failed login and can ban the add-on's address. Home Assistant 2026.10 can
  require an administrator for its Model Context Protocol Server; a
  non-administrator's token is then refused with 401 or 403, and both read as
  `unauthorized`.

### Changed

- The add-on log line for a token Home Assistant refused also names the
  Model Context Protocol Server's administrator requirement as a cause to check.

## [0.9.1] - 2026-10-15

### Security

- Express 5.3.0 (was 5.2.1;
  [release notes](https://github.com/expressjs/express/releases/tag/v5.3.0))
  brings `qs` 6.16.0, which fixes
  [GHSA-w7fw-mjwx-w883](https://github.com/advisories/GHSA-w7fw-mjwx-w883),
  [GHSA-4mjr-xmp4-gh2g](https://github.com/advisories/GHSA-4mjr-xmp4-gh2g) and
  [GHSA-x5fp-wj9c-mxmx](https://github.com/advisories/GHSA-x5fp-wj9c-mxmx).
  The core was not exposed: it parses query strings with Express's default
  simple parser and accepts no URL-encoded bodies, so `qs` never reads a
  request.

### Changed

- The dashboard screenshot helper uses `playwright-core` 1.64.1 (was 1.64.0;
  [release notes](https://github.com/microsoft/playwright/releases/tag/v1.64.1)).
- The secret and hygiene scanners run on Python 3.15 in CI (was 3.14).

## [0.9.0] - 2026-10-09

### Added

- A sign-in the engine no longer accepts is reported as such. A run the engine
  refuses for its sign-in ends with the reason `auth-expired`, which is never
  retried; a degraded read names it in `reason`, and a write is refused with
  `503 auth_expired`. `GET /api/status` publishes `auth` (`ok`, `expired` or
  `unknown`, and since when), kept across restarts and computed without
  running the agent. The adapter reports the refusal as `authExpired` on its
  `result` event and may state when its local credential expires through the
  optional `prompt.credentialsExpiry`; an adapter that does neither works as
  before.

### Changed

- A degraded read carries `reason`, the reason the run failed.
- An engine's sign-in failure was reported as a transient model error and
  retried, and a write that met it answered `500 internal`.
- The audit line of a request that failed after a retry names how each earlier
  attempt ended (`retried=`), as a recovered one already did (`recovered=`);
  before, only the last attempt's reason was recorded.

## [0.8.2] - 2026-10-08

### Changed

- The dashboard screenshot helper uses `playwright-core` 1.64.0 (was 1.63.0;
  [release notes](https://github.com/microsoft/playwright/releases/tag/v1.64.0)).

### Fixed

- Named devices are found again on Home Assistant 2026.10. Its live-context
  tool no longer puts `success: true` beside the result, and the core read
  every answer without it as no match, so an action on a device named in the
  request was refused as an unknown device. A result is now read unless Home
  Assistant marks the call as an error or says `success: false`; answers from
  earlier versions are read as before.

### Security

- `proxy-addr` 2.0.8 (was 2.0.7), the Express dependency that resolves client
  addresses behind proxies, fixes
  [GHSA-jqcg-44mw-7w3h](https://github.com/advisories/GHSA-jqcg-44mw-7w3h)
  (IP spoofing through an IPv4-mapped IPv6 trust subnet). The core was not
  exposed: neither of its Express apps enables `trust proxy`, and nothing in it
  reads `req.ip` or `req.ips`.
- Every check that gates a release now runs `npm audit --omit=dev
  --audit-level=high` against each lock in the archive, so a runtime
  dependency with a known high or critical advisory is not released.

## [0.8.1] - 2026-10-01

### Fixed

- A killed background loop is reported when it ends, not when its last child
  does. A loop killed while it waited in `sleep` (usage-upkeep sleeps ten
  minutes between runs) left the sleep holding its log pipe, so the
  `stopped:` line reached the add-on log up to a whole interval late. Each loop
  now runs in a process group of its own, and what it started is ended with it;
  a signal to the service's whole process group ends the loop's group as
  well, so the loop does not keep running beside the next copy.
- A service restart no longer doubles the background loops. When the
  console was killed on its own and the supervisor started the service again,
  the previous run's loops kept running beside the new ones. A loop now ends
  within a few seconds after the process of the service that started it ends,
  so one running service has exactly one copy of each loop.

## [0.8.0] - 2026-10-01

### Added

- A running add-on states which core it runs. The archive now carries
  `app/server/core-version.json` with the release and the commit it was packed
  from — the core's own `package.json` never reaches an add-on's image, which
  keeps only `app/`, `ha-tools/` and `rootfs/`. `GET /api/status` publishes them
  as `core_version` and `core_commit`, and the console's listening line in the
  add-on log ends with `(core X.Y.Z, commit <12 hex>)`. A console run from a
  checkout states `""` and `core version unknown`.

### Changed

- Transcripts are deleted only when the add-on's options say so. An add-on
  without a `transcript_retention_days` option used to have its transcripts
  swept after 30 days, and a value that was not a whole number meant 30 as well;
  both now keep them, and the start log says why in one line
  (`Transcripts are kept: this add-on has no transcript_retention_days option`).
  The engine's own sweep is told the same (`engine_transcript_retention 0`).

### Fixed

- A background loop no longer ends without a word. Its output reached the log
  through a reader that tags each line; when that reader was gone, the loop died
  of SIGPIPE on its next line and nothing said so. The reader now ignores a
  closed log and keeps draining, so the loop goes on doing its job, and when
  either end of the pair stops with a non-zero status the log says which one and
  with what status (`[<loop>] stopped: the loop exited …, its log reader exited …`).
  A loop that ends with 0 because its feature is switched off is still quiet.
  Both hold under the start script's own shell options (`errexit`,
  `errtrace`, `nounset`, `pipefail`), which would otherwise end the reader on
  its first unwritable line and end the report before it read the status.

## [0.7.9] - 2026-09-24

### Fixed

- A device the user names can become a proposal again. Home Assistant's live
  context lists exposed devices by name, domain and area but no longer by entity
  id, while a proposal had to carry entity ids — so a request such as "turn off
  the desk lamp" was refused, or answered with an id the model made up. The
  model now names each device as the live context names it, and the core asks
  Home Assistant which exposed entity that is: its live-context matcher (names,
  aliases, entity ids, exposure) confirms the one entity the states list offers
  for the name. The same lookup fills every `entity_id` of an automation draft.
  A name Home Assistant does not match, or matches to more than one device, is
  not proposed: the answer says which name was not found, or lists the devices
  it could mean. What the user confirms still carries exact entity ids, and each
  lookup is recorded against its run.

## [0.7.8] - 2026-09-24

### Fixed

- An engine that declares `descriptor.closedSchemasOnly` can no longer answer a
  read in prose. It was given no schema for the read answer, so a request for a
  format ("emoji only, nothing else") was obeyed literally and the run failed as
  a model error. Such an engine is now given the closed form of the same answer,
  derived from it: every open object travels as a string holding its JSON
  encoding, under the field's name plus `_json`, and strict output admits
  nothing else. The core decodes those strings back before the answer is
  validated exactly as before; a string that is not the JSON object it stands
  for is a model error, never a dropped proposal. An engine that does not
  declare it is given byte-for-byte the schema it was given before.

## [0.7.7] - 2026-09-24

### Fixed

- A streamed answer no longer breaks a character in two. Text is cut into
  deltas at a position counted in UTF-16 code units, and a character outside
  the Basic Multilingual Plane — an emoji, and much of the world's script
  beyond it — is two of them, so a cut could land between the halves. Each
  half alone is not text: the client's strict UTF-8 decoder rejected the line,
  and with it the answer. A cut now steps back off half a character and the
  next delta carries it whole. The same rule is applied wherever a length cap
  trims text that leaves the process: the stored conversation history and the
  agent's error output, which is now also decoded across chunk boundaries.
  Reported against the companion integration as LayerTM/claude-ha#73, where an
  answer containing an emoji failed for hours at a time.
- Permission to build install code that does not match the reviewed record is
  given to `tools/build-allowed-packages.js` by an argument instead of an
  inherited environment variable, and the continuous-integration workflow
  declares that permission on the install step alone. Set for a whole job, it
  reached every other program the job ran, so a build started for any other
  reason — a test of the refusal itself — was silently permitted too.

## [0.7.6] - 2026-09-18

### Fixed

- The start-up questions wait for Home Assistant Core to be up. The add-on and
  Core start together and nothing orders the two, so the check that asks whether
  the token is accepted, and the question of where Core listens, could both be
  asked before Core answered anything — reporting "HA Token could not be checked"
  and falling back to the default port as if those were Home Assistant's answers.
  Both now ask through one waiting rule, which repeats the question for a few
  seconds while nothing answers and stops the moment something does. A refusal is
  an answer: a rejected token is still reported as rejected, on the first attempt.
  Start-up is not blocked in any case: each of the two questions has its own
  budget of eight seconds, so an add-on started while nothing answers at all
  spends at most sixteen seconds on the pair and then carries on with what it
  knew before.

### Security

- The token a call carries no longer travels on a command line. Every HTTP call
  the add-on's shell layer makes passed its bearer as `-H "Authorization:
  Bearer ..."`, which is the curl process's command line and therefore readable
  by any process in the container for as long as the call runs — measured on the
  live process. The header is now handed to curl on standard input as a config,
  in one place that every one of those calls asks; each call keeps its own
  timeouts, method and output format, and the answers are unchanged.

## [0.7.5] - 2026-09-18

### Fixed

- The relay says when Home Assistant refused. A non-2xx answer from Home
  Assistant travelled back to the agent untouched and unmentioned, so an add-on
  whose Home Assistant token is not accepted produced exactly one visible symptom:
  the agent saying its tool was unavailable. The cause — a 401 from Home Assistant
  — was written nowhere. It is now logged, worded as Home Assistant's answer
  rather than this relay's own refusal, and a 401 or 403 names the add-on's Home
  Assistant token as the thing to fix. No token is logged.
- The add-on asks Home Assistant whether the token is accepted, once, at start-up,
  instead of calling a non-empty option "configured". A token Home Assistant
  refuses used to be announced as "HA Token configured (dashboard screenshots + HA
  tools enabled)", and the only later symptom was an agent saying its tools were
  unavailable. Three answers now read differently: accepted, refused (with what
  stops working and what to do about it), and "could not be checked" when Home
  Assistant did not answer at all — a check that could not run is never reported
  as a verdict. Start-up is not blocked in any of the three, and no token is
  logged.
- The relay says when it was dialled. Every line it wrote came from the request
  handler, which runs only once a whole HTTP request has been parsed, so a caller
  that opened a socket and never finished a request left exactly the same silence
  as a caller that never came — and those are not the same problem. Each accepted
  connection is now logged once, with the local and remote port and how many
  connections this relay has accepted since it started. A connection carries no
  credential, and none is logged.
- The background loops speak in the add-on's log. Each of the four (usage
  upkeep, the proactive monitor, the morning digest, the alerts loop) was started
  with its output redirected into a file inside the container, which the Log tab
  does not show and no code ever read, so none of their lines could reach the
  person running the add-on. They are now started through one helper that says
  once where a loop's output goes, and each line carries the loop's name.
- Because of that, what 0.7.3 said about the alerts loop announcing an empty
  offline watch-list was not true for a user: the message was written, and then
  swallowed by the redirect. It is visible from this version on.

## [0.7.4] - 2026-09-18

### Changed

- The relay says when it refuses a request. A bearer it does not know was refused
  with 401 in silence: the run still answered normally, and the audit records only
  successful tool calls, so a rejected credential looked exactly like an engine
  that chose to call nothing. Every such refusal is now logged with what can be
  said without saying the credential — whether an `authorization` header arrived,
  whether it had the `Bearer ` form, how many characters were presented and how
  many runs the relay knows. No byte of the value is logged. Who is admitted is
  unchanged; only what is visible afterwards.

## [0.7.3] - 2026-09-18

### Added

- Adapter API 5 gains a leaf module, `app/server/prompt/ha-tool-names.js`: how
  Home Assistant names a published tool — the part after the LAST `__`, because
  one server publishes several prefixes at once — is now stated once and may be
  required by an adapter, which could not load the relay that held it. The rule
  itself is unchanged, and the relay answers from the leaf.
- An engine may declare `descriptor.closedSchemasOnly`, for a structured output
  that cannot describe an OPEN object — one whose keys belong to the caller, like
  an intent's `data` or a Home Assistant automation block. The core then gives
  that engine no schema for an answer that needs one, and the answer's shape is
  carried by the system prompt; what the answer must BE is unchanged, and it is
  validated exactly as before. An engine that does not declare it is given
  byte-for-byte the schema it was given before, and the write answer — which has
  no open object — keeps its schema for every engine.
- The proactive-alerts loop says so when it is watching nothing. With the offline
  alert switched on and the watch list empty the loop is correct and permanently
  silent, which from outside is indistinguishable from "watching, and all clear";
  it now logs `[cc-alerts] offline watch: no entities configured` once at
  start-up, on the same channel the digest and monitor loops log to. Only that
  combination logs it, and the behaviour of an empty list is unchanged.

## [0.7.2] - 2026-09-18

### Changed

- The offline watch-list starts empty. Up to and including 0.7.1 the image carried
  a fixed entity id as the built-in value of that list, so a home without that
  exact id got an alert about a device it does not have while the devices it does
  have went unwatched. That id is gone. Leaving `alert_offline_entities` unset now
  means exactly what setting it to `[]` means: nothing is watched, and watching
  begins when the user names an entity. The
  opposite polarity of `alert_temp_entities` (empty means every temperature
  sensor) is deliberate and now stated where the value is read: that check knows
  what to look at from the device class, this one has nothing to widen to.

## [0.7.1] - 2026-09-18

### Added

- A repeated heading inside one version section of this file fails the build.
  The headings were consolidated by hand once and grew apart again in the very
  next pair of merges, which is what a check is for: two branches that each add
  a correct section produce the duplicate only once both are on `main`, where a
  review of either branch cannot see it. The rule is read from the file — no
  version heading repeats, and no heading repeats within one version — and it
  knows none of the section names.

### Fixed

- The relay records the calls still in the air when it shuts down. Ending a run
  settled them and closing the server did not, so an add-on stopped mid-call
  erased what a revoke would have written, and the reader of the log saw silence
  where Home Assistant had simply not answered yet. The settling is one function
  both endings call, rather than three lines copied into the second, so a third
  way of ending cannot forget it. It is reachable: shutdown kills the run's child
  processes and closes the relay, while the per-run revoke lives in the request's
  own `finally` and is not guaranteed to run by then.

- The audit hook records a call that FAILED, marked `(failed)`. A failed tool is
  routed to the engine's failure event rather than to `PostToolUse`, and that
  event carries `error` in place of `tool_response`, so the hook was never
  invoked for one: an attempted-and-refused Home Assistant action left no line at
  all and the log's silence read as "nothing was done". The marker is the word
  the prompt server's relay already writes for the same outcome, so one log keeps
  one vocabulary; a preview still wins over it, a successful line is byte-identical
  to before, and the read/write split is unchanged — a read that failed still
  changed nothing. `npm run test:audit` holds the border and now runs in CI, which
  it did not before: the script was carried here without its test. Which events
  the hook is registered for belongs to the consuming add-on, so the marker is
  necessary and not sufficient on its own.

## [0.7.0] - 2026-09-18

### Added

- `verify-core.js check-assembly` now resolves what a shipped `package.json`'s
  scripts name, against both halves of the assembled tree. Of the ten scripts
  `app/package.json` ships, only `start` names a file the core carries, so the
  archive could never answer for the other nine and `haAgentCore.unshippedScripts`
  was kept by hand from what consumers were measured to run — a list whose being
  out of date was invisible until a consumer's CI went red at a core bump. The
  list keeps its job, which is to say what to strip and to record a decision
  about every shipped manifest; it is no longer the only thing that knows whether
  a script resolves. The word rule and its two deliberate limits (a script that
  names no path, such as `eslint .`, and a manifest outside the assembly roots)
  are documented and held by tests.

- Adapter API 5 gains an optional `runner.endRun(spec)`: the core tells the
  adapter that one run is over, once, on every ending — an answer, a model
  error, a timeout, an abort, a kill, and a failure to spawn, where the run
  never started but `launch` had already allocated. Until now nothing in the
  core said so, so an adapter that allocated per run (a scratch directory, an
  entry in a live set) could only free it from a terminal event of the engine's
  own, and a run that ended any other way left it behind for the life of the
  process. The member is optional and the API version does not change: an
  adapter that allocates nothing per run needs no release.

### Changed

- A run's relay token is now what that run may do. The per-call enforcement of
  "this run may use these Home Assistant tools and no others" had exactly one
  enforcer and it was the engine adapter, by contract: the relay extracted every
  `tools/call`'s tool name for the audit record and forwarded it unjudged, and the
  camera door opened for any valid bearer — a bearer the run's own MCP
  configuration hands to an agent with a shell. The token is now minted carrying
  the tool basenames the request implies and the camera entity it named; the relay
  refuses a call for anything else with `-32602`, and a camera path that is not
  the run's own with `404`. A token given nothing may call no tool and read no
  camera; `tools/list`, `initialize` and `ping` are not narrowed and still reach
  Home Assistant on it, because listing is not acting and the run's rename
  detector needs the published catalogue. Tool names are matched by Home Assistant's own
  basename rule — the part after the last `__` — which is the shape `tools/call`
  actually carries, measured against the engine rather than assumed.

- The archive no longer ships six script names only one engine can run.
  `test:alerts`, `test:config`, `test:monitor`, `test:digest`, `test:audit` and
  `test:statusline` join `haAgentCore.unshippedScripts`: their `.sh` files are the
  core's own and are not packed, so an add-on that assembled the manifest was
  handed six names whose files it did not have. The scripts stay in
  `app/package.json` and the core keeps running them; what ships is `start`,
  `test`, `lint` and `typecheck`, the four that resolve in any add-on's tree. The
  assembly-time check added in the same cycle is what made the stale names
  visible, in the released 0.6.0 manifest rather than in a consumer's CI.

- The audit guarantee is now stated as what the code does. A failed append to
  `/data/claude-audit.log` used to arrive in an empty callback, so a full or
  read-only `/data` produced a Home Assistant action nobody could point to
  afterwards, indistinguishable from a recorded one — while the documentation
  said every such action reaches the log. A line is written when Home Assistant
  answers, so a failed write cannot be un-failed; what can be done is to say so
  and stop the next action. The failure now names its errno on stderr, once per
  cause; `/api/status` publishes `audit_recording` and `audit_error`; a `write`
  request is refused while the record is not being kept, with the new code
  `audit_unavailable` and the errno beside it, and a `read` is not refused,
  because it does not act on the home. The writes already in flight when the log
  fails are the ones that are lost: the state is read when a request is admitted
  and not again for the life of its run, and two runs can be in flight at once,
  each making several calls. The refusal stops the next request from acting, not
  the run that is acting now. The log is probed once at start, so an
  unwritable `/data` is a fact of the boot rather than something a user finds
  out through a chat request; the probe writes no byte into the log.

## [0.6.0]

### Changed

- The prompt API no longer requires the engine's settings to carry an audit
  hook, and no longer starts or refuses on the engine's answer about itself.
  Every Home Assistant action a chat request takes passes the core's loopback
  relay, and the relay records it to `/data/claude-audit.log` — one line per
  tool call and one per camera read, naming the run, in the shape the audit
  hook writes for a console run, so `ha-audit` shows both and `ha-usage` reads
  neither as chat spend. A prompt run's Home Assistant actions are therefore
  recorded for every engine, including one whose runs cannot run hooks.
- Adapter API 5: the relay token is issued per run instead of per boot, and the
  MCP configuration is written per run, into a directory of that run's own.
  `prompt.writeMcpConfig` is called once per run and must be idempotent.

- The release archive no longer carries `test:usage` and `test:image` in
  `app/package.json`: their test files are not shipped, so running either in an
  assembled tree named a file that is not there. Every other script is carried
  as before.

### Removed

- `prompt.hasAuditHook` is no longer part of the adapter contract; nothing asks
  it. An adapter may keep the method — it is ignored — or drop it.

## [0.5.0]

### Added

- `transcript_retention_days` (default 30, 0 = keep) and the engine hook
  `engine_transcript_retention`, which the start script requires: the engine
  either sweeps its transcripts itself or leaves it to the core.
- `usage-upkeep`, started by the start script: once a day, `ha-usage
  --maintain` counts what is new, moves an audit log above 16 MB to
  `claude-audit.log.1` and, when the engine leaves it to the core, deletes
  transcripts not written to for that many days. Their usage stays counted.
- The console pages (`app/templates/`): the terminal page, the startup page,
  its script, style sheet and web app manifest, with the engine's names and
  colours as placeholders. An add-on no longer ships them.
- The terminal font, JetBrains Mono 5.3.0 (OFL-1.1), as an installed package
  served under `fonts/`; an add-on no longer downloads it.

### Changed

- The start lines of the console, the startup placeholder and the prompt
  server name the address as well as the port: `listening on <address>:<port>`,
  with an IPv6 address in brackets (`listening on [::]:8099`). Before, they read
  `listening on :<port>`. `CLAUDE_CONSOLE_HOST` and `CLAUDE_PROMPT_HOST` choose
  the address; without them the servers listen where they did before.
- Adapter API 5: `agent-usage` names the engine's transcript files
  (`--files`) and parses their lines (`--parse`, with a state per file), and
  no longer prints all usage at once. `ha-usage` and `/api/usage` read only what
  was appended since the last call, from the transcripts and from the audit
  log. The totals are kept in `/data/usage-cache.json`, so the usage of a
  deleted transcript stays counted, and so does the usage of one that is no
  longer listed but still there. When the cache is lost, the report says so
  with `history_reset` and `history_since`, from then on.
- Adapter API 5: the console pages move to `app/templates/` and carry the
  engine's names and colours as placeholders, filled in once when the console
  starts; only the rendered pages are served. `app/public/` may no longer hold
  a page, and a path under `icons/` other than the five icons is a 404.
  `branding.json` adds `cliName` and `tabGlyph`. The optional
  `app/adapter/theme.json` holds the colours; without it the console uses a
  neutral palette of its own. The icons
  come from `app/adapter/icons/`, and the console does not start without them.
  A page that uses an unknown placeholder stops the start. The startup
  placeholder renders its page the same way, and serves a plain page in the
  theme's colours when it cannot.

## [0.4.0]

### Added

- `rootfs/usr/local/bin/addon-run`, the add-on's start script. The engine
  provides its names in `app/adapter/branding.json` and its paths and start-up
  steps in `/usr/local/lib/engine-hooks.sh`; the script checks that every one is
  defined before it starts anything.
  An empty `engine_prompt_settings` is valid. The console runs from
  `/opt/agent-console`.
- `cc-monitor` and `cc-digest`, the health check and the morning briefing,
  which ask the engine's `/usr/local/bin/agent-ask` with the prompt on stdin.
  The start script requires `agent-ask` to be executable.
- `provision-extras`, which installs the skill pack, the `skills_git` skills,
  the engine's plugins and the MCP servers. The engine provides
  `ENGINE_STATE_DIR`, `ENGINE_SKILLS_DIR`, `engine_provision_plugins`,
  `engine_mcp_has` and `engine_mcp_add`, which the start script requires.
- `ha-usage` and `/api/usage` take the agent's console usage from the engine's
  `/usr/local/bin/agent-usage`, which the start script requires, and prompt API
  runs from the audit log as before. The report adds `available`, false when
  the engine does not report usage or its reader fails, and `error`, which says
  why it failed.

### Changed

- Adapter API 4: the adapter slot also holds `app/adapter/branding.json` with
  `productName`, `consoleName` and `agentName`, checked when the adapter is
  loaded. The daily budget notice, the console's listening line, the error for
  closing the agent's tab and the fallback startup page use these names instead
  of a fixed engine name. Without a page file and without the names, the startup
  page is titled "Starting…".
- The notification titles of `ha-notify`, the agent's attention hook, the
  safety backup hook and the home alerts loop come from `branding.json`
  (`rootfs/usr/local/lib/addon-branding.sh`), and are `Agent` when it cannot be
  read. Stored names (the `claude-auto-` backups, the backup marker, the
  notification id prefix) are unchanged.
- The loopback relay to Home Assistant's MCP server lets only `initialize`,
  `ping`, `notifications/*`, `tools/list` and `tools/call` through from the
  agent, answering every other method itself, and drops requests the server
  makes of the agent. Only `POST /api/mcp` carries a body to Home Assistant; a
  `GET` or `DELETE` that comes with one is refused.

### Fixed

- Every command under `rootfs/usr/local/bin` is executable in the release
  archive; most were packed with mode 644.

## [0.3.0]

### Added

- Every error answer of the prompt API carries a stable `code` next to its
  `error` message, and `field` or `limit_bytes` where they apply.
  `GET /api/status` publishes `prompt_max_bytes` and `body_max_bytes`.
- `tools/npm-ci-checked.sh` accepts `--omit=dev`, `--omit=optional` and
  `--omit=peer` for its `npm ci` step, and no other argument.
- `tools/check-install-scripts.js` and `app/install-scripts.json`: the packages
  whose install scripts npm may run, together with everything they depend on,
  are pinned by registry tarball and integrity and checked from the lockfile
  before anything is unpacked.
- `tools/npm-ci-checked.sh`, `tools/build-allowed-packages.js` and
  `tools/smoke-allowed-packages.js`, shipped in the release archive: the check,
  `npm ci --ignore-scripts`, a build of the allowed packages in a staging
  directory that holds only their reviewed closures, and a load and terminal
  smoke test.

### Changed

- Adapter API 3: the core runs prompt requests itself (`server/prompt/run.js`):
  prompts, the answer schema, the tool plan, the child environment, time and
  output limits, and answer validation. The adapter provides the executable,
  the command line (`runner.launch`), the output decoder
  (`runner.createDecoder`) and the naming of Home Assistant tools
  (`runner.toolName`, `runner.toolBasename`). `runner.run`, `runner.shutdown`,
  `runner.safeLangTag` and `runner.TIMEOUT_MS` are no longer adapter members.
- Every property of the read answer schema is required, and the optional ones
  are nullable; a `null` for an optional property is the same as leaving it out.
- Account limits come from `prompt.limitsSource`, which replaces
  `prompt.limitsCredential`, `prompt.fetchLimits` and `prompt.limitEntry`; the
  core validates every entry. The redactor applies every credential format it
  knows for every engine, now including OpenAI keys; the optional
  `prompt.secretPatterns` adds more. With the optional `descriptor.reportsCost` unset, no budget is
  published or enforced, audit lines say `cost=unknown`, and a non-zero daily
  USD budget keeps the prompt API from starting.
- `app/package.json` allows `node-pty`'s install scripts by name, which npm 12
  needs to build the terminal's native module. node-gyp takes the local Node.js
  headers through its own `npm_package_config_node_gyp_*` settings.
- On a Dependabot pull request, every event turns auto-merge off first. It is
  enabled again only for Dependabot's own minor or patch update whose lockfiles
  pass the check, and only at the head commit that was checked. An update with
  changed install code is labelled `needs review`.

## [0.2.0]

### Added

- `GET /api/status` publishes `engine`, `engine_version` and `request_fields`;
  `request_fields` is the same list `POST /api/prompt` validates body fields
  against. Existing fields keep their meaning.

### Changed

- Adapter API 2: the adapter declares `descriptor.engine` and
  `descriptor.parseVersion`, and may declare `descriptor.versionAlias` to keep
  an engine-named version key on `/api/status`. An adapter without a descriptor
  is refused at startup. The console shows the version the adapter parses.

## [0.1.0]

### Added

- `tools/pack.js` builds the release archive `ha-agent-core-X.Y.Z.tar` from a
  single commit, byte-for-byte reproducibly on any platform, together with its
  SHA-256 and a consumer lock.
- `tools/verify-core.js`, the dependency-free consumer verifier: checks the lock,
  the pinned digest, the archive structure and its manifest before writing a
  single file, and never overlays an existing installation.
- Release workflow that publishes a tagged version once, after every CI gate.
- The add-on core: web console, prompt API server, shared scripts and the
  screenshot helper, with the engine-specific parts behind one adapter module
  (`app/adapter/index.js`) that the core validates when it loads it.
- Engine-neutral contract tests for the prompt API and the adapter boundary.
- `tools/check-adapter-graph.js` and `verify-core.js check-assembly`, the checks
  an add-on runs on its assembled image tree.
