# Deploy

A numbered runbook from a machine that meets [requirements.md](requirements.md) to a room that
hears and answers. Run it top to bottom. Every step ends with the command that proves it, and a step
that does not prove itself is not finished.

Two hosting facts shape the order. The channel runs beside the duoduo daemon, because it reads the
daemon's runtime directory from the local filesystem. The cerebellum runs beside the GPU models,
because that turns three cross-network round trips per utterance into loopback calls. This runbook
assumes one machine carrying both, which is the co-hosted shape this tree supports.

Paths below use `/opt/ambient/<service>`, which is a convention of this document and nothing else.
The reference implementations for the ears, voiceprint service and cerebellum each take their
install root from one variable — `MOSS_TD_ROOT`, `SPK_ROOT` and `CEREBELLUM_ROOT` — so moving one
means setting it. The understander has no single root: it mounts the weights from
`UNDERSTANDER_MODEL_HOST` and the optional drafter from `UNDERSTANDER_DRAFT_HOST`.

No step inherits the previous step's working directory. Every `cd` below is written from the
repository checkout, shown as `<checkout>`; substitute its absolute path.

## 0. Size the machine, then choose a profile

Two of the four model legs have two implementations, so that the same room runs on a host with
cards to spare and on a single card that already has other tenants. Decide here, before installing
anything: the choice changes steps 3a, 3b and 3c, and nothing else. Steps 1, 2, 4, 5 and 6 - the
daemon, the channel, the cerebellum, the page and acceptance - are identical either way.

Cards are named by compute capability rather than by product. `sm_89` is the 24 GB consumer-class
card the constrained figures were taken on; `sm_90` is the 96 GB data-centre card the ample figures
were taken on.

### 0a. Read the machine

```bash
nvidia-smi --query-gpu=index,compute_cap,memory.total,memory.free --format=csv
nvidia-smi --query-gpu=driver_version --format=csv,noheader
command -v docker python3 node pnpm cmake nvcc
python3 -V; node -v; pnpm -v
df -h /opt
for p in 30076 30077 30080 30180 30181 38090; do
  printf '%s ' "$p"; (ss -ltn "sport = :$p" | tail -n +2 | grep -q . && echo busy) || echo free
done
```

Read `memory.free`, not `memory.total`. A card with other tenants on it offers what is left, and
nothing in this tree evicts anybody: every service pins one card by index and sizes itself against
whatever is already resident.

Run the port check from the machine the cerebellum will run on, and check each service the same way
after starting it. `ss` sees only its own network namespace, so a service started inside a container
looks absent from the host and, if it bound `127.0.0.1` in there, is unreachable from the host as
well. Every service in this tree defaults to loopback for good reason; inside a container that
default needs an explicit bind address instead.

Two facts from that output decide more than the totals do:

- **Driver version.** `moss-td` installs CUDA 12.9 wheels because they run on a 12.8 driver (570.x),
  while every PyPI vLLM that registers the model pulls a CUDA 13 torch needing 580 or newer. The
  understander's image is CUDA 13 based. The two were verified together on one driver version and
  nothing else is vouched for here.
- **Whether `docker` exists.** Only the ample profile's judge runs in a container. The constrained
  profile needs no docker at all.

### 0b. Choose

Work down this list and stop at the first line that matches.

| the machine                                                                                                                   | profile                                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| no card with ~6 GB free                                                                                                       | nothing here fits yet. Free memory first, or move the judge off the machine - see the last row                                                                   |
| one card, roughly 6 GB or more free, no card able to hold a 29 GB weight shard                                                | **constrained**: `moss-cpp` ears, `SPK_DEVICE=cpu` voiceprint, a GGUF judge under `llama.cpp`. About 4.5 GB of VRAM with a 2 B judge, ~9 GB with the ternary 27B |
| enough free VRAM for the reference judge - 29 GB of weights plus the static pool you give it, on one card or split across two | **ample**: `moss-td` ears, the voiceprint service on CUDA, `services/understander` on the cards you name                                                         |
| the judge is somewhere else - a hosted API or another host on the network                                                     | the rest of the stack is ~2.2 GB of VRAM (`moss-cpp` and the diarizer) or ~2.9 GB with the voiceprint service on CUDA. This is the floor of this tree            |
| no NVIDIA card at all                                                                                                         | out of scope. The ears' CPU fallback exists in the upstream library but is not measured here, and `MTD_DEVICE=cuda` refuses it deliberately                      |

**What each profile actually costs, and what is a floor versus a choice:**

|                      | constrained                                                           | ample                                                                   |
| -------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| ears (step 3a)       | `moss-cpp`, 1.5 GB                                                    | `moss-td`, 5.7 GB                                                       |
| diarizer (step 3d)   | `diarizer`, 0.65 GB                                                   | `diarizer`, 0.65 GB                                                     |
| voiceprint (step 3b) | `SPK_DEVICE=cpu`, no GPU                                              | CUDA provider, 0.7 GB                                                   |
| judge (step 3c)      | a GGUF under `llama.cpp`, 2.3 to 17 GB by choice                      | `understander`, 29 GB of weights plus a static pool you size            |
| VRAM                 | **~4.5 GB, one card** with the 2 B judge - measured, and a real floor | **not minimised.** Measured at 51 GB per card on 96 GB cards; see below |
| free disk            | ~10 GB                                                                | ~100 GB                                                                 |
| docker               | not needed                                                            | required, with the NVIDIA container runtime                             |

The ample column's 51 GB per card is **what a large card allowed, not what the model needs.**
`--mem-fraction-static 0.62` hands the server 62% of whatever card it finds, and on a 96 GB card
that resolved to 51 GB resident. The part that is not a choice is the weights: 29 GB, which is
14.5 GB per card at tensor parallel 2, and everything above that line is the static pool. Smaller
cards ought to work at a lower fraction by that arithmetic; nobody here has run it, so treat
anything between "two 96 GB cards" and "the weights fit" as untested.

The per-leg reasoning behind the split is
[services/README.md](../services/README.md#two-profiles).

### 0c. What no amount of reading the repository can supply

These come from whoever owns the machine and the room. Collect them before step 1, because four of
them block the cerebellum at boot and one leaves the room silent with no error:

| what                                  | why it cannot be inferred                                                                               |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| a speech-synthesis credential         | the mouth is the one leg with no self-hosted option. Without it the room hears and judges, mutely       |
| `CEREBELLUM_HOST`                     | which of this machine's addresses the channel will dial. Wildcards are refused; there is no default     |
| `CEREBELLUM_TOKEN`                    | generate it (`openssl rand -hex 32`), but it must be recorded, and the channel must get the same one    |
| a TLS certificate and key             | or an explicit decision to run plaintext `ws://` on loopback, which is debugging only                   |
| the room id and its workspace         | the daemon creates rooms; this repository never invents one                                             |
| which card index each leg uses        | and which tenants already on that card must not be disturbed                                            |
| whether the model hosts are reachable | ModelScope and HuggingFace are not equally reachable everywhere; both installers take a mirror base URL |

### 0d. Five things that must not be done on a shared machine

The scripts here are careful about this and it is worth being careful by hand too:

- **Never stop a service by port.** Every control script matches its own absolute path, because
  ports get reused and a GPU host normally carries unrelated work. Act on the recorded pid.
- **Never `pkill -f`.** The patterns that look specific enough are not.
- **Never `docker system prune`, and never restart the docker daemon**, on a host whose other
  containers are not yours.
- **Never flip `SPK_DEVICE` on a voiceprint service already in use.** The two execution providers
  are two embedding spaces on this encoder; the change archives the room's stored voices.
- **Never widen `VAD_MAX_SEGMENT_MS` without moving the ears' `--max-model-len` with it.** They are
  one contract written in two places.

## 1. The daemon

The channel cannot create a room, a session, or a workspace. It reads all three from a daemon that
is already running, and refuses to start when it finds none.

```bash
npm install -g @openduo/duoduo
duoduo onboard
duoduo daemon start
duoduo daemon status
```

The daemon owns two directories the channel reads:

| directory       | what the channel takes from it                                                                                                               |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| its kernel dir  | `config/ambient.md`, the kind config. Transport parameters and wake words come from its YAML frontmatter.                                    |
| its runtime dir | `var/channels/ambient-<room_id>/`, one directory per room. Its existence declares the room; `descriptor.md` inside it is the instance layer. |

The channel learns both paths from the daemon's `system.runtime.info` reply and lets the environment
override them: `ALADUO_KERNEL_DIR` and `ALADUO_RUNTIME_DIR` win over the reply when they are set.
A daemon whose reply carries no `channel_defaults.new_session_workspace` is old enough that every
room's workspace falls back to `work_dir`; the channel reports that under `config_issues` rather
than failing, but the room's session key contains the workspace hash, so a later change to the
daemon's default moves the room to a fresh session and its history disappears from view.

The channel reaches the daemon over one of two transports, resolved in this order:

1. `ALADUO_DAEMON_SOCKET`, when it is an absolute path.
2. `ALADUO_DAEMON_URL`, with `ALADUO_DAEMON_TOKEN` as its Bearer token. A loopback URL pointing at
   the daemon's read-only TCP port is downgraded to the Unix socket when a real socket exists there.
3. Otherwise `$HOME/.aladuo/run/daemon.sock`.

Note that `ALADUO_HOME` participates in deriving that default path but is **not** on the channel's
environment allowlist, so it does not survive into a channel process the duoduo CLI starts. When the runtime
directory is not `$HOME/.aladuo`, set `ALADUO_DAEMON_SOCKET` explicitly.

## 2. Build and install the channel

Confirm the workspace is sound, then build a tarball and hand it to the daemon:

```bash
pnpm install
pnpm run lint:types
pnpm test
pnpm --filter @openduo/channel-ambient pack
duoduo channel install --from-path <path-to-the-tgz>
```

`pack` runs the package's `prepack` script, which is the plugin build, so the tarball already
carries `dist/plugin.js`. Its `files` list ships `dist/`, `web/` and `config/` together, and that
grouping is load-bearing: `dist/plugin.js` resolves the capture page's static assets at `../web`
relative to itself, so a tarball with one and not the other gives a process that starts and a page
that 404s.

`duoduo channel install` unpacks the plugin into `plugins/channels/ambient/` under the runtime
directory. That directory is the installed plugin: its log lives there, and
`duoduo channel ambient logs` is how to read the log without going looking for it. Its environment
does not: see 2c.

To iterate on the channel without reinstalling, run the built bundle straight from the package
directory with the environment supplied by your shell. This is the development path, not the
deployed one:

```bash
pnpm --filter @openduo/channel-ambient run build:plugin
cd <checkout>/packages/channel-ambient
AMBIENT_HTTP_PORT=<port> \
AMBIENT_CEREBELLUM_URL=wss://<cerebellum-host>:30077 \
AMBIENT_CEREBELLUM_TOKEN=<the same token> \
node dist/plugin.js
```

### 2a. The kind config

The channel reads its kind config from `<kernel_dir>/config/ambient.md`. The shipped default is
`packages/channel-ambient/config/ambient.md`: YAML frontmatter plus a prompt body.

`duoduo channel install` copies that file into the daemon's kernel config directory, and only when
no file of that name is already there, so an upgrade never overwrites an edited copy. Running the
built bundle straight from a checkout installs nothing, so put the file at
`<kernel_dir>/config/ambient.md` yourself.

An install from before this version keeps its old `config/ambient.md`. Copy three things from the
shipped file into it:

- where the input and `<ambient-reminder>` sit: the sentence that opens the block list, and the
  paragraph that starts "The input of this turn";
- the `<ambient-room-context>` item, which now says what `raw` is;
- the `<ambient-camera>` item.

Until then the camera block explains itself. The channel looks for `<ambient-camera>` in the kind
config and in each room descriptor once, at start: restart it after editing either. Deploy the
cerebellum before the channel. To roll the cerebellum back, roll the channel back first: a new
channel with an old cerebellum leaves "What follows this block is the request" as the last text of
the turn.

Face numbers shared by a tenant's rooms (9b) change the doctrine too. An installed kind config is
never overwritten, so copy these sentences from the shipped file into it, in place of the old ones
where there are old ones:

- in the speaker-label rules, the item that replaces "Who is who lives only in the room notes":

  ```text
  - Who a voice number is lives only in the room notes (the section below says what they are, where,
    and how to write them): voice numbers belong to this room alone. When you recognise someone, write
    one line saying who a number is. Voiceprints only assign numbers; recognising people is your job,
    and the code never merges two numbers by itself.
  ```

- in the face-label rules, the item that replaces "When you recognise who a face number is, write
  one line in the room notes":

  ```text
  - Face numbers are shared by every room of the tenant: `f2` here is `f2` in each of them. When you
    recognise who a face number is, write one line in the tenant notes, not the room notes.
    Recognising people is your job; the code never merges or names numbers.
  ```

- in the block list, after the `<ambient-room-notes>` item:

  ```text
  - `<ambient-tenant-notes>`: which file holds the tenant notes, shared by every room of the tenant;
    the `path` attribute is the absolute path. It comes with `<ambient-room-notes>`, so remember it
    too.
  ```

- in the room notes section, the item that replaces "Belongs there: who a number is":

  ```text
  - Belongs there: who a voice number `V<n>` is, words this room often mishears, standing requests
    people in the room have made of you. Who a face number is goes in the tenant notes.
  ```

- after the room notes section:

  ```text
  The tenant notes are who people are, for every room of the tenant: one Markdown file that only you
  write.

  - Belongs there: who a face number `f<n>` is. The room's own state stays in the room notes, and so
    does who a voice number is: voice numbers are room-local.
  - Write it as you write the room notes: one line at a time, fix a wrong line where it is, and create
    the file when it does not exist.
  - Keep it short: the whole file is sent every time, so each extra line costs money and dilutes the
    real knowledge.
  ```

Until then the brain is given the tenant notes path in its block, but the old doctrine still sends
who a face number is to the room notes, where the tenant's other rooms never see it.

Playback reports change the doctrine as well. Copy this item from the shipped file into the block
list, in place of the old `<tts_skipped/>` / `<tts_interrupted/>` item:

```text
- `<ambient-playback>`: your speech stopped before the room heard all of it; `reason` says why:
  `hush` (someone told you to stop), `barge_in` (someone spoke over you), `newer_answer` (your own
  newer answer took its place), `speech_failed` (speech synthesis failed; do not try to speak it
  again), `device_lost` (the device playing you went away) or `cerebellum_lost` (the link to
  speech dropped). Inside, `<tts_interrupted/>` is an answer cut while it played and
  `<tts_skipped/>` an answer that was never played; `partial="true"` marks an answer still being
  written when it stopped, so its text ends there. It is a playback report, not a request. It
  may come with no input after it: then nobody asked anything new, and you may call Skip. When it
  lists answers that were not played, judge from the context whether they should still be said:
  say what still matters now, or let them go. Never repeat what was heard.
  On `hush` with no new words from the person, call Skip as your first action and say nothing;
  keep what was left unsaid until they speak to you again.
  On `barge_in` with no input after it, call Skip: words meant for you come as the next input, and
  the person may still be talking. When the input with the report is for you, answer it. When it is
  room talk not meant for you, do not answer the talk, but say the unheard part once, worded to be
  understood after the pause, so the room hears your whole answer. Do not call Skip in that turn: a
  Skip takes back what the turn wrote. The reminder's "end the turn with Skip and say nothing" is
  about the talk, not about your stopped answer. Do this once: when the stopped answer was itself
  such a resumption, or the unheard part adds nothing the room needs, call Skip as your first action.
```

Copy also, from the shipped file: the two paragraphs that start "Everything you write is your
reply" and "Answer when the room needs to hear something from you", right after the line on the
reply language; the `<ambient-reminder>` item's sentence "Text written before a Skip is taken
back …" in place of "Any text written before it is read aloud."; and the sentence on
`unspoken: true` rows at the end of the paragraph that starts "The input of this turn".

As long as neither the kind prompt nor the room's descriptor body names `<ambient-playback>`, each
report carries this explanation inside the block, so an old install still reads it correctly. The
`thinking_timeout_ms` key of the `bridge:` block is no longer read; an installed file may keep it.

This version raises the wire major to 4, for two changes. The cerebellum no longer sends
`supersede` on an ingress action, and an older channel rejects an action without it. And every
binary frame from the channel to the cerebellum now starts with a kind byte: `0x01` before one Opus
packet, `0x02` before a part of a camera frame. An older peer would feed those bytes to its Opus
decoder without any error, so equal majors are the only guard. A cerebellum serves only its own
major, so both ends must be upgraded together; until both are, the room halts with the protocol
mismatch described in section 9. Follow the order there: the cerebellum, then the channel at once,
then the apps. Deploy this version only at its last commit: its commits change the cerebellum, the
channel and the room page one at a time, so a build from between them pairs ends that do not agree.

What the playback reports rely on, and what they do not guard:

- The channel needs a daemon that sends `stream_end` with the anchor of the turn it ended. Without
  the anchor, the channel cannot tell which question a turn answered.
- Only a hush cancels the brain's live turn with `/cancel`; a barge-in reaches the brain as input.
  An input the daemon has admitted but not yet started can miss that cancel, and its answer then
  plays. The channel does not detect this case.
- A speech failure is reported once. Further failures are not reported until a speech plays to its
  end, so a speech service that keeps failing cannot start one turn after another.
- A flapping device or cerebellum link produces one report after another. No code limits them:
  the doctrine tells the brain to read each report as a report, not a request.
- Every judge ingress cuts the playing speech, as a barge-in: a brain answer or the cerebellum's
  own speech (a filler, a reply, a line) alike, except the filler of that same input. The judge's
  filler for that input is dropped while a speech plays, so the input reaches the brain with no
  filler spoken.
- When the playing device goes away and another device takes over, only the playing answer is cut
  and reported (`device_lost`); the answers waiting behind it still play on the new device. This is
  the one interruption that leaves the queue: a room usually has one device, and one that does take
  over is still listening.

Known gaps, recorded and not handled:

- A report resent after a failed call can be deduplicated by the daemon after the turn it started
  has ended. The room then shows thinking until the next turn.
- A barge-in report rides its input only when that utterance is at the head of the delivery queue;
  otherwise the report and the input reach the brain as two calls.
- When `/cancel` ends a turn whose drain already finished some records, those records can still
  play.
- A `/cancel` call that times out after the daemon wrote its receipt leaves the receipt unclaimed:
  the call's reply, which names the receipt, never arrives, so the receipt is spoken, shown and
  recorded in the room like an answer.
- The channel keeps the id of each `/cancel` receipt a reply named until the receipt arrives. A
  receipt that never reaches the process leaves its id behind, one per such receipt. A receipt is
  lost only when the daemon pushes it into a dying socket or it runs out of delivery attempts;
  otherwise it is replayed after a reconnect, which is why link events do not clear the ids.
- While a report waits for a cancel receipt, a queued stream's row can be written before the cut
  answer's row, for one receipt round trip.
- A hush folds a report still waiting to be sent into its own. When that report's earlier call did
  reach the daemon, its lines reach the brain a second time, under the hush report's key.
- With sight on, `/cancel` takes its place in the hand-off line that keeps inputs in order while
  their pictures arrive, so a hush's `/cancel` can wait behind an ingress whose picture is still
  arriving.

A missing kind config is recorded under `config_issues` and then refuses startup, because the
`bridge:` block below has no defaults to fall back to.

The frontmatter has one block, `bridge:`. Room behaviour is not configured on the channel: the
terminal's name is fixed in the cerebellum, and what the room knows is the room's `notes.md`.

- `bridge:` carries transport parameters, and **every key in it is required**. The channel refuses
  to start with one missing rather than invent a value, because these numbers decide how late audio
  reaches the cerebellum and how fast an interruption can land. The required keys are
  `turn_thinking_interval_ms`, `heartbeat_ms`, `backoff_initial_ms`, `backoff_max_ms`, `backoff_factor`,
  `uplink_max_inflight_bytes`, `uplink_max_queued_packets`, `downlink_max_queued_packets`,
  `downlink_max_inflight_ms`, `seat_starve_ms` and `seat_check_ms`. The page's upload ceiling,
  `upload_max_bytes`, is read from the same block. The shipped file records the basis for each
  value; copy it rather than inventing one.

Keep `heartbeat_ms` equal to the cerebellum's `CEREBELLUM_HEARTBEAT_MS`. They are one convention
declared twice, and a half-open TCP connection is undetectable without it.

Addresses and credentials never go in this file. They travel only through the environment, and the
channel logs an `env-knob-ignored` issue for any `AMBIENT_*` variable outside its allowlist.

### 2b. Create a room

A room is a directory named `ambient-<room_id>` under `<runtime_dir>/var/channels/`. Create it with
the channel's `room` verb, once per room:

```bash
duoduo channel ambient room add <room_id> --workspace <absolute path> --runtime <runtime> \
  [--name <display name>] [--pocket]
duoduo channel ambient room list
```

`room add` requires all three of the room id, `--workspace` and `--runtime`; there are no defaults.
It checks the room id and the workspace path locally, refuses a room whose directory already exists
rather than overwrite it, and then asks the daemon to create the room. The daemon creates the
directory and writes the `descriptor.md` inside it, through the `channel.spawn` JSON-RPC method:

```json
{
  "channel_kind": "ambient",
  "channel_id": "ambient-<room_id>",
  "cwd_abs": "<absolute workspace path for this room>",
  "runtime": "<runtime>"
}
```

`--name` adds `display_name` to that call. `--pocket` then writes `templates/pocket-room.md` from
the installed package as the descriptor's Markdown body, keeping the frontmatter the daemon wrote.
The verb prints the room id, the descriptor path, the workspace and the runtime. `room list` prints
every room the channel would open, with its display name and workspace.

`channel.spawn` is refused on the daemon's read-only TCP port, so `room add` needs the Unix socket
transport; the verb says so when it reached the read-only port instead. The running channel never
calls `channel.spawn`: at startup it lists `<runtime_dir>/var/channels/`, takes every `ambient-`
directory it finds as a room, and refuses to start when there are none. It does not look again
while it runs, so restart it (`duoduo channel ambient stop`, then `start`) after adding a room.

The parameter shape above comes from `@openduo/protocol`, which declares `cwd_abs` and `runtime`
optional at the validator level for re-spawn but required on a first spawn. The daemon decides which
runtimes it accepts; the verb passes `--runtime` through and prints the daemon's refusal as it is.

The room id must satisfy `[A-Za-z0-9_-]+`, and the `ambient-` prefix counts toward the daemon's
128-character channel id limit. A room whose directory name breaks that rule starts up crippled, so
the channel refuses it at startup instead.

Per-room settings go in `descriptor.md` inside that directory, as frontmatter: `display_name` for
the page's room name, `new_session_workspace` for the room's workspace, `cerebellum` for the
room's cerebellum, and `tenant` for the tenant the room belongs to. `cerebellum: alt` puts the room on the alternate cerebellum
(`AMBIENT_CEREBELLUM_ALT_URL` and `_TOKEN`), for example a separate deployment or a staged rollout;
when the alternate is not configured, or its URL and token are not set together, the room falls
back to the default cerebellum with a warning, and then needs `AMBIENT_CEREBELLUM_URL` like any
other room: without it the channel refuses to start. `cerebellum: none` gives the room no cerebellum: it
takes text only. Typed messages go to the brain and answers come back as text; the page shows
"text only" and opens no microphone; a voice message is refused with `perception_unavailable`
unless `AMBIENT_TRANSCRIBE_URL` transcribes it. Other rooms of the same channel keep their
cerebellum. The room's long-term
knowledge file, `notes.md`, lives in the
same directory; the agent writes it, code only reads it, and it is re-read on every turn so an edit
applies without a restart.

`tenant: <name>` puts the room in a tenant: rooms of one tenant share face numbers (the
cerebellum keeps one face library per tenant) and one tenant notes file,
`<runtime_dir>/var/channels/ambient/tenants/<tenant>/people.md`, where the agent writes who a face
number is. Like `notes.md` it is re-read on every turn, and the cerebellum's judge receives it
ahead of the room notes, which follow under `### This room only`. The name follows the room id rule (`[A-Za-z0-9_-]+`), since it names that directory; any
other value refuses startup. A room without `tenant` is its own tenant: its face library is the one
it had, and its tenant notes are `tenants/<room_id>/people.md`. Voice numbers stay per room either
way. Rooms of one tenant must be served by one cerebellum process: the library is shared inside a
process, and two processes would each write the same tenant file. The channel sends the tenant to
the cerebellum on `open`, and a cerebellum keeps the tenant a room first opened with until it
restarts. A running channel redials a stopped cerebellum at once, so set or change a tenant with
both stopped: stop the channel and the cerebellum, edit the descriptors, start the cerebellum, then
the channel. The cerebellum's `room sight ready` line names the tenant in effect for each room (the
room's own name when it has none); `connection opened` only shows what the channel sent. Moving
rooms that already have face numbers into one tenant needs their libraries merged first (9b).
Two tenants that differ only in case, or a tenant spelled like the id of a room without `tenant`,
would share one file on a case-insensitive disk: the channel refuses to start and names the rooms.

The Markdown body of `descriptor.md` is the daemon's instance prompt for that room: the brain reads
it after the kind prompt (`config/ambient.md`'s body). It is the place for a room whose replies are
mostly read. A room served to the pocket app (a phone client plus its accessory) has no speaker
edge most of the time; its answers are read on the phone and, the latest one, on a 240×320 screen.
They are also spoken on the phone whenever its audio is on, with ambient mode on or off. No
setting is needed for either case. In every room, an answer that arrives while no surface has its
audio on is not synthesized: it is broadcast as `answer_final` as always and recorded in the room
log as an `unspoken` 多多 row, so `/api/imlog` and a cursor replay return it, and the brain is not
told it went unheard. When a surface turns its audio on, answers are spoken again. Every
多多 `answer` row, spoken, unspoken or carrying files, has the `message_ids` of the messages its turn
answered, so a client catching up can pair it with its question. The
room's descriptor body is a short note in the kind prompt's language. The note for a pocket room
ships as `packages/channel-ambient/templates/pocket-room.md`; `room add --pocket` writes it.

That app reaches the room through three channel surfaces: the page at `/?room=<room_id>&embed=app`
(`embed=app` hides the room menu, so the page cannot switch rooms), `POST /api/messages?room=<room_id>`
for messages, and the room's `/live` event stream and `/api/imlog` for replies and catch-up.

`POST /api/messages` takes one message the sender finished and addressed to the brain. Its
`Content-Type` picks the body: `application/json` with `{"text": "...", "attachments": [...]}` for a
typed message, or `application/vnd.ambient.opus-packets` (Opus packets framed as
`[u16 little-endian length][packet]`) plus `X-Voice-Source: passport | phone | device` for a voice
message; `device` is a standalone terminal paired to the room itself.
Either kind may add `X-Ambient-Display: phone_awake | phone | passport | later` and
`X-Ambient-Spoken: 0 | 1` together: where the sender will show the reply and whether it will play
it aloud; the channel tells the brain, so the reply fits the screen it lands on. Instead of a name,
`X-Ambient-Display` may describe the screen as compact JSON,
`{"width_px":466,"height_px":466,"format":"plain","scroll":true}`: positive integer pixel
sizes, `format` `plain` or `markdown`, `scroll` a boolean; unknown keys are ignored. One without the
other, or any other value, is refused with `bad_body`. A message, typed or voice, without them is answered for
the phone app's screen, unspoken (`display="phone"`, `spoken="false"`), when no surface has its
mouth on, and always in a `cerebellum: none` room; otherwise the reply is written for speech. A
`/live` connection reports the same, a name or a screen object as `display`, with a
`{"type":"surface","display","spoken"}` frame whenever
it changes, and the capture owner's latest value applies to room speech.
Either kind may also add `X-Ambient-Place`, the place the sender's phone says the user arrived at
and stayed: percent-encoded UTF-8 JSON
`{"name", "area", "arrived", "previous": {"name", "area"}}`, where `arrived` is an ISO-8601
timestamp with its offset and `previous` is optional. The app sends it only with the first message
after the place changed; the channel puts it in that turn's prompt, so the brain can answer
questions that depend on where the user is. A value that does not decode to that shape is refused
with `bad_body`; unknown keys are ignored. The same header on the `/live` upgrade request is kept
for that connection until one turn carries it: the first room speech handed to the brain while it
holds the capture seat, or the first message from the same paired device, whichever comes first.
A malformed value there closes the connection with 1008. Older apps omit the header, and older
channels ignore it.
Both need `Idempotency-Key: <uuid>`; the key becomes the message id, and a known key is answered
with the first receipt without the body being read. The answer is `202 {"message_id", "at"}`; what
happens next arrives on `/live`: `message` events (`cleaned` with the transcript for a voice
message, or `failed` with a reason), `turn` events whose `message_ids` name the message, and
`row` events as the record grows. A voice message is transcribed by the cerebellum with the room's
ear, or, when `AMBIENT_TRANSCRIBE_URL` and `AMBIENT_TRANSCRIBE_MODEL` are set (the variable table in
section 2), always by that OpenAI-compatible endpoint instead; whoever sets up the deployment
chooses. The endpoint receives the clip as one Ogg Opus file (`audio.ogg`, `audio/ogg`) with only
`model`, `file` and `response_format=json`, so it must accept Ogg Opus. The channel sets no timeout
of its own on that request; Node's fetch gives up after undici's default `headersTimeout` (300 s in
the undici bundled with Node 26), so an endpoint that never answers fails that message as
`asr_failed` and later messages in the room proceed. Without the endpoint, a
voice message is refused with 503 while the cerebellum link is down. The brain receives the
transcript as recognised, and it interrupts an answer in progress as a typed message does. Its body counts against
`bridge.upload_max_bytes`. The old `POST /api/inject` and `POST /api/voice` answer
`410 {"error":"update_required","replacement":"/api/messages"}`.

Whether a surface plays speech is its own switch, `audio`, on the `/live` URL:
`/live?room=<room_id>&audio=1` or `audio=0`, fixed for the connection's life (changing it is a
reconnect with `since`). A connection that sends `hello` (it captures) plays unless it sent
`audio=0`; one that does not plays only with `audio=1`. While the room has a capture owner, realtime
speech goes only to that owner, because echo cancellation needs the playing device to be the
capturing one; the owner's `played` reports pace it, and other surfaces show text. While it has
none, every surface with audio on receives the same stream, one synthesis per answer, and an answer
counts as finished when its synthesis completes: no surface reports playback, so a playback report
to the brain carries each cut answer's text but nothing about what was heard. The room page passes its own `?audio=` value through to `/live`.

Whether a surface can send its camera is a second switch on the same URL, `media=<N>`: the highest
camera framing version the surface speaks (this version knows 2). The value must be a positive
integer; anything else closes the connection with 1008 `media must be a positive integer`. The
channel answers on the connection's first `meta` with `media`, the version both ends use (the lower
of the offer and its own highest, so an offer of 3 is answered 2 and an offer of 1 stays 1; a
surface sends the version it was answered), and from then on every binary frame the surface sends
starts with a kind byte (`0x01` audio, `0x02` camera). A surface that omits `media`, or a channel
that does not answer it, keeps the older wire: one Opus packet per binary frame and no camera. Like
`audio`, it is fixed for the connection's life. The room page offers it until a channel answers
with an invalid value; then it closes and stops offering it until it is reloaded. The channel sends
`camera` to the capture owner only while the cerebellum asks for the room's camera, and
`/api/state` carries `vision_off` when that ask cannot be met (section 8).

The two versions differ in how a camera frame travels. Version 1 sends each frame (one H.264 access
unit) as one binary message, so on a slow link a large frame holds every audio message behind it.
Version 2 sends a frame as several messages, parts, with audio free to travel between them. Each
part is a message of the form the channel uses toward the cerebellum: kind byte `0x02`, flags, `seq`
and `at`, then a part number, with the flags repeated on every part, the decoder and rate configs
on part 0 only, and the last part marked; a frame that fits one message is part 0, marked last. The
surface chooses the part size. `max_frame_bytes` in the `camera` request is the bound of one binary
message (a whole frame on version 1, one part on version 2), which the connection enforces by
closing with 1009; on version 2 it also bounds the payload of a whole frame, and the channel drops a
frame that exceeds it and a frame with a part missing or out of order. A dropped frame is logged as
`edge sent bad binary frame` with its rule, the first time and then every 500th, and the
cerebellum asks for a key frame at the gap. The room page speaks version 1 and offers `media=1`.

The room page sends its camera from Chrome, Edge and Safari 18 or later. Firefox has no way to hand
camera frames to a worker, so a Firefox page captures audio only and declines the camera with
`no_track_processor`.

`POST /api/speech?room=<room_id>` reads a text aloud on request, from any surface and whatever the
room's capture state: `Content-Type: application/json` with `{"text": "..."}`, the text the surface
shows. The channel removes markdown syntax (code blocks, tables, images and URLs are left out), has
the room's cerebellum synthesize it, and streams the Opus packets back as
`application/vnd.ambient.opus-packets` in the framing above. Nothing is stored. A read reaches the
cerebellum's HTTP server at the host of `AMBIENT_CEREBELLUM_URL` (`https` for `wss`), with the same
token. Errors are JSON `{"error": ...}`: `422 nothing_to_speak` when nothing speakable is left,
`502 synthesis_failed` when the cerebellum could not synthesize it (also when it has no speech
credential), `503 cerebellum_unavailable` when the cerebellum's HTTP server cannot be reached or does
not serve reads aloud, and the `/api/messages` codes for room, origin, body and type errors. A read
that fails after audio started is cut with a connection reset. A read is metered in the room's usage file like the room's realtime speech.

Every record row carries a cursor, `seq`. A surface that stores the last `seq` it saw reconnects
with `/live?since=<seq>` and gets every row written since, then a `ready` event with the new cursor,
the open turn and the messages still in progress; `GET /api/imlog?since=<seq>` returns the same rows
without a socket. Without a cursor, `ready` gives one and history is loaded by day through
`GET /api/imlog?date=YYYY-MM-DD`.

File attachments go through `POST /api/upload?room=<room_id>&name=<file name>` with the raw bytes as
the body and the file's type as `Content-Type`. Clients learn the bound before sending from
`/api/state`, which carries `limits: { "upload_max_bytes": <bytes> }`, the same
`bridge.upload_max_bytes` that uploads and voice messages enforce; it is `null` when the key is
unset, and both then answer 503. A body over the bound is refused before it is stored or forwarded:

| endpoint        | status | JSON body                                                     |
| --------------- | ------ | ------------------------------------------------------------- |
| `/api/upload`   | 413    | `{"error":"body too large"}`                                  |
| `/api/messages` | 413    | `{"message_id":"<Idempotency-Key>","error":"body_too_large"}` |

The check runs on `Content-Length` first and again while the body streams, with the same reply.
The server closes the connection after a 413, so a client may see a reset instead of the reply.

### 2c. The channel's environment

These go in `~/.config/duoduo/.env`. The duoduo CLI loads that file when it starts the plugin or
runs one of its verbs, filling only keys that are unset or empty in its own environment, so a variable
exported in the shell that runs `duoduo` wins over the file. The CLI strips anything not on the
package manifest's allowlist before starting the plugin, so a variable spelled right but missing
from that list simply never arrives:

| variable                       | required                | meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------ | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AMBIENT_HTTP_PORT`            | yes                     | the capture page's port. No default, deliberately: a default lets two instances collide silently.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `AMBIENT_CEREBELLUM_URL`       | for a room that uses it | the cerebellum's WebSocket URL. Must be `wss://`, or `ws://` to a loopback host for local debugging. Not needed when every room says `cerebellum: none`; a room that uses the default cerebellum without it refuses the start.                                                                                                                                                                                                                                                                                                                                                                                                  |
| `AMBIENT_CEREBELLUM_TOKEN`     | with the URL            | the Bearer token the cerebellum expects. Must equal its `CEREBELLUM_TOKEN`. Set together with the URL or not at all.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `AMBIENT_CEREBELLUM_ALT_URL`   | no                      | a second cerebellum's WebSocket URL, for the rooms whose descriptor says `cerebellum: alt`. The same scheme rule as `AMBIENT_CEREBELLUM_URL`; a URL that breaks it turns the alternate off with a warning.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `AMBIENT_CEREBELLUM_ALT_TOKEN` | with the alternate URL  | the Bearer token that cerebellum expects. Set together with its URL or not at all; one without the other turns the alternate off with a warning.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `AMBIENT_HTTP_HOSTS`           | no                      | comma-separated extra hostnames admitted in the `Host` header. Needed for a reverse proxy; see 5a.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `AMBIENT_HTTP_ORIGINS`         | no                      | comma-separated extra browser origins. Needed for the same proxy; see 5a.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `AMBIENT_TRANSCRIBE_URL`       | no                      | full URL of an OpenAI-compatible transcription endpoint (e.g. `https://host/v1/audio/transcriptions`) that transcribes every voice message instead of the cerebellum. Set with `AMBIENT_TRANSCRIBE_MODEL`. Must be `https://`, or `http://` to a loopback host, because it carries room audio and the token.                                                                                                                                                                                                                                                                                                                    |
| `AMBIENT_TRANSCRIBE_MODEL`     | with the URL            | the `model` field sent to that endpoint.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `AMBIENT_TRANSCRIBE_TOKEN`     | no                      | Bearer token for that endpoint, when it needs one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `AMBIENT_SIGHT_FFMPEG`         | no                      | path to an ffmpeg on this host. A room whose cerebellum asks for H.264 video names, with each ingress picture, the raw frame decoded from the room's video with it; unset, such a turn names no raw frame, and the brain gets the cerebellum's labelled picture only. Checked at start: an ffmpeg that cannot decode H.264 to PNG is treated as unset, with one warning, `AMBIENT_SIGHT_FFMPEG failed its start check: the brain gets no raw pictures`, and the ffmpeg's error. Camera asks, the video relay and the labelled picture go on as with none set. To get the raw frames, repair the ffmpeg and restart the channel. |

`ALADUO_LOG_LEVEL` accepts `debug`, `info`, `warn` or `error`.

Do not start the channel yet. It dials the cerebellum on startup, and the cerebellum needs the three
model services first.

### 2d. Using a cerebellum someone else runs

The channel needs nothing from the cerebellum's host except its WebSocket URL and a token. When the
cerebellum is run for you, skip sections 3 and 4: set `AMBIENT_CEREBELLUM_URL` to the URL you were
given (it must be `wss://`) and `AMBIENT_CEREBELLUM_TOKEN` to the token, then go to section 5.

What changes when the cerebellum is not yours:

- Room audio leaves your machine for theirs, and the cerebellum keeps its speaker numbers and usage
  records there (see the state table in section 7).
- Room video leaves too whenever that cerebellum asks for the room's camera: the room page turns
  the camera on at the request, with no switch in the channel or the descriptor. To refuse it, deny
  the page camera permission in the browser; the room then shows vision off (`camera_denied`) and
  keeps its audio.
- The cerebellum may run a newer or older wire version. The channel declares its own in `open`; a
  cerebellum that cannot serve it refuses the link, and the channel stops redialing (section 8).
- Run one channel per room. A second connection for the same room takes the room over, and the
  first channel stops redialing instead of taking it back.

## 3. The model services

The commands below bring up the repository's reference implementations. A replacement service is
valid when it implements the endpoint and data contracts documented in its service README; update the
corresponding environment URL, model identity and health check before starting the cerebellum.

`services/README.md` carries the full reasoning for each; this is the order and the proof. Steps
3a to 3d are independent of each other and can run in parallel. The cerebellum in step 4 depends on
all four, and it will start happily while a leg is down: a missing ear, diarizer or voiceprint service fails
silently downstream rather than loudly at boot. That is exactly why each one is verified here.

### 3a. Ears

**Ample profile:**

```bash
cd <checkout>/services/moss-td
MOSS_TD_ROOT=/opt/ambient/moss-td ./install.sh
MOSS_TD_ROOT=/opt/ambient/moss-td ./service_ctl.sh start
MOSS_TD_ROOT=/opt/ambient/moss-td ./service_ctl.sh verify
./smoke.sh path/to/16k-mono.wav
```

**Constrained profile**, the same model through a ggml runtime, ~1.5 GB of VRAM and no Python
inference stack:

```bash
cd <checkout>/services/moss-cpp
MOSS_CPP_ROOT=/opt/ambient/moss-cpp ./install.sh
MOSS_CPP_ROOT=/opt/ambient/moss-cpp ./service_ctl.sh start
MOSS_CPP_ROOT=/opt/ambient/moss-cpp ./service_ctl.sh verify
./smoke.sh path/to/16k-mono.wav
```

It installs by building the upstream library from a pinned commit against the card's own
architecture, so it needs cmake and a C++17 compiler; `install.sh` finishes by transcribing the
upstream fixture and asserting the decode ran on the GPU. It answers the same route on port 30181,
and it is 4-9x slower per request than the vLLM deployment - `services/moss-cpp/README.md` carries
the stage breakdown. Only one of the two is ever the value of `AMBIENT_MOSS_URL`.

`install.sh` is idempotent: each step is skipped when its result is already on disk, so a re-run
after a partial failure resumes. It is the slowest step in this runbook, a 13 GB virtualenv against
a pinned wheel index. `start` blocks until `/health` returns 200, about 90 seconds cold. `verify`
is a `GET /v1/models`. The smoke script needs a 16 kHz mono s16le WAV, because the service does not
resample, and it prints the raw row string the cerebellum's parser consumes.

Set `MOSS_TD_GPU` to pin the card. Never kill this service by port.

### 3b. Voiceprint

```bash
cd <checkout>/services/speaker-embed
SPK_ROOT=/opt/ambient/speaker-embed ./install.sh
SPK_ROOT=/opt/ambient/speaker-embed ./service_ctl.sh start
./smoke.sh
```

`start` blocks until `/healthz` answers 200. With no argument, `smoke.sh` synthesises a one-second
tone: the vector it gets back means nothing acoustically, and that is not the point. It proves the
route, the WAV contract, the model load and the normalisation. Pass a real 16 kHz mono WAV to
exercise speech.

On the constrained profile, prefix both commands with `SPK_DEVICE=cpu`. The service then needs no
CUDA runtime and no VRAM at all, at a cost documented in the next paragraph.

`/healthz` names the embedding space in its `model` field. The cerebellum stores voiceprints under
that name, so changing the model invalidates every stored voiceprint: a cosine threshold and a stored
centroid are both properties of one encoder's coordinate system. **`SPK_DEVICE` is part of that
name.** Measured on this encoder, the two execution providers produce vectors at cosine 0.9727 -
deterministic, not noise - so the CPU provider serves `campplus_cn_common-cpu` and flipping the knob
on a service already in use archives the room's stored voices and restarts its numbering. Decide it
once, at install time.

### 3c. Understander

**Constrained profile:** skip everything in this step. Two cards of 96 GB are what it assumes.
Serve a GGUF under `llama.cpp` instead and continue at step 4 with `AMBIENT_UNDERSTAND_URL` and
`AMBIENT_UNDERSTAND_MODEL` pointing at it. The flags, the model-id trap and three measured
checkpoints - a 2 B at 2.3 GB and 526 ms, the reference base ternary-quantised at 6.8 GB and ~2.0 s
on a cached replay (3.45 s p50 on live traffic), that same base at 4-bit in ~17 GB and 3.7 s - are in
[services/understander/README.md](../services/understander/README.md#a-single-card-alternative).
Any other OpenAI-shaped chat-completions endpoint, hosted or remote, works the same way; what it
must accept is in [service-contracts.md](service-contracts.md).
On an `sm_89` or `sm_86` card, the ternary 27B can also be served by
[ambient-engine](ambient-engine.md), an optional `llama-server` you build from source; that page
covers the build, the weights, the launch and the three `cere.env` lines.

**Ample profile**, from here on. Fetch the weights into a real directory, not a HuggingFace cache
snapshot. The container mounts the
path, and a snapshot is a farm of symlinks into `../../blobs` that all dangle inside the container.

This step installs no tooling of its own, and `modelscope` is not on the PATH by default. Step 3a's
install left one at `$MOSS_TD_ROOT/venv/bin/modelscope`; call it by that path, or install the
package into a virtualenv of your own first.

```bash
modelscope download --model Qwen/Qwen3.8-27B-FP8 \
  --local_dir /opt/ambient/understander/models/Qwen3.8-27B-FP8
cd <checkout>/services/understander
./service_ctl.sh start
./service_ctl.sh status
```

`start` polls `/health` and prints `ready after <n>s`, or `NOT ready` after its patience runs out.
Boot is about seven minutes of kernel warmup, during which `/v1/models` returns nothing. `status`
prints the container state, the restart count and `/v1/models`; read the restart count, because the
container runs under `--restart unless-stopped`, so a bad launch crash-loops instead of staying
down and "running" alone is not evidence that it booted. `./service_ctl.sh args` prints the exact
launch arguments, and `./service_ctl.sh logs 200` the tail.

Leave `UNDERSTANDER_SPECULATIVE` at its default. The faster arm needs a container image that cannot
be rebuilt from this repository.

### 3d. Diarizer

The same on both profiles:

```bash
cd <checkout>/services/diarizer
DIARIZER_ROOT=/opt/ambient/diarizer ./install.sh
DIARIZER_ROOT=/opt/ambient/diarizer DIARIZER_GPU=<card> ./service_ctl.sh start
DIARIZER_ROOT=/opt/ambient/diarizer ./service_ctl.sh verify
./smoke.sh path/to/16k-mono.wav
```

`install.sh` builds parakeet.cpp from a pinned commit for the card's own architecture, so it needs
cmake, a C++17 compiler and `nvcc`, and fetches a 201 MB GGUF from ModelScope with a sha256 check.
`start` blocks until `/healthz` answers; it refuses to start if the library would fall back to the
CPU. The smoke script streams the file in 20 ms messages, as the cerebellum does, and prints the
tracks that came back. One process carries about twenty rooms in real time; see
[services/diarizer/README.md](../services/diarizer/README.md).

The route the cerebellum reads is `AMBIENT_DIARIZER_URL=ws://127.0.0.1:30182/v1/diarize/stream`.
Without it every row is `V?`: transcripts and judgment are unaffected, but no one is numbered.

## 4. The cerebellum

The GPU machine gets a checkout of this repository, then one install at the workspace root.

```bash
git clone <this-repository> /opt/ambient/cerebellum
cd /opt/ambient/cerebellum
pnpm install
cp services/cerebellum/cere.env.example cere.env
chmod 600 cere.env
$EDITOR cere.env
```

**Alternative, for a working copy you do not want to push first**: rsync the tree instead of cloning
it, then continue from `cd` unchanged.

```bash
# from the repository root on the machine that holds the working copy
rsync -a --exclude node_modules --exclude dist ./ <gpu-machine>:/opt/ambient/cerebellum/
```

Install at the workspace root, never inside `packages/cerebellum`. Two workspace packages are in
play: the cerebellum imports `@openduo/ambient-protocol` through the workspace link that the root
`pnpm-workspace.yaml` declares. A partial copy, or an install run inside the package directory, has
nothing to resolve that link against and the service dies at import rather than at install time.

The install deliberately does not run `onnxruntime-node`'s build script. The root
`pnpm-workspace.yaml` keeps it off `onlyBuiltDependencies` because its postinstall fetches a CUDA
build manifest that does not resolve here, and the ONNX runtime the cerebellum loads is the one
shipped inside the package. Leave that alone; a rebuild is not a fix for anything here.

The cerebellum runs from TypeScript source through `tsx`; there is no build step. Its control script
expects the package at `$CEREBELLUM_ROOT/packages/cerebellum`, which is where a root install puts
it, and can be pointed elsewhere with `CEREBELLUM_PKG`.

The process refuses to start when a required key is missing, and the error names what to set. The
required set is every key in the Listener, Voice presence and Upstream sections except the TLS
pair, plus `TTS_REALTIME_URL`, `TTS_MODEL` and `TTS_VOICE` from the Mouth section. None of them has
a default. `CEREBELLUM_TLS_CERT` and `CEREBELLUM_TLS_KEY` are optional as a pair, covered in 4a.
`DASHSCOPE_API_KEY` is not on the required list because it may equally come from the duoduo dotenv
file or the workspace config. `CEREBELLUM_ASR_PROMPT_HINT` must be present but may be empty;
`CEREBELLUM_ASR_PROMPT_BASE` is required only when the hint is not empty. Fill in, at minimum:

- `CEREBELLUM_HOST`: one concrete address. Wildcard spellings are refused, because this socket
  carries continuous room audio.
- `CEREBELLUM_TOKEN`: a long random string, for example from `openssl rand -hex 32`. It must equal
  the channel's `AMBIENT_CEREBELLUM_TOKEN`.
- `CEREBELLUM_SILERO_MODEL`: the absolute path to `packages/cerebellum/artifacts/silero-vad.onnx`,
  which this repository ships. Its SHA-256 is verified on every load and a mismatch is fatal.
  Nothing is downloaded at runtime.
- The four upstream addresses, each a **full route**, not a base URL: `AMBIENT_MOSS_URL`,
  `AMBIENT_DIARIZER_URL` (a `ws://` route), `AMBIENT_SPEAKER_URL`, `AMBIENT_UNDERSTAND_URL`, plus `AMBIENT_UNDERSTAND_MODEL` spelled exactly
  as the understander serves it, and `AMBIENT_UNDERSTAND_TIMEOUT_MS`, the judge deadline derived
  from that model's worst completed call (`cere.env.example` shows the derivation). `AMBIENT_UNDERSTAND_API_KEY` is optional and goes out as a Bearer
  header; it is what points the judge at a hosted OpenAI-compatible API instead of the reference
  container. What each upstream must accept and return is in
  [service-contracts.md](service-contracts.md).
- `CEREBELLUM_ASR_PROMPT_HINT` and `CEREBELLUM_ASR_PROMPT_BASE`: text appended to the ear's
  instruction, and that instruction itself. The server replaces its default instruction with any
  prompt, so the base must be the server's default, byte for byte; `cere.env.example` says where
  it comes from. An empty hint sends no prompt. An existing `cere.env` needs the hint line before
  the upgraded cerebellum starts.
- `CEREBELLUM_DATA_DIR`: without it every restart re-assigns "whoever speaks first is number one",
  and that new number blind-overwrites the stored identity.
- `TTS_REALTIME_URL`, `TTS_MODEL`, `TTS_VOICE` and `DASHSCOPE_API_KEY`. The first three are one
  bound triple; swapping the endpoint alone leaves the room silent with no error, because another
  vendor tier accepts a different voice family and rejects this voice name.

The env template ships the cloud mouth: Alibaba Cloud Model Studio's `qwen-audio-3.1-tts-flash`
with `longanlingxin_v3.1`, whose task endpoint the bundled client supports (see
[TTS model selection](tts-model-selection.md)). drama-3 or Audio8 behind `services/tts-gateway` are
the self-hosted choices; `services/README.md` ("Choosing the mouth") lists what each needs. Replace
the endpoint, model and voice together, then verify actual Opus synthesis.

### 4a. TLS

The two TLS paths are optional **as a pair**. Both present starts `wss://`; both absent starts
plaintext `ws://`, for loopback debugging only; exactly one present is refused at boot with an
error naming the missing key.

Mint a certificate however your network does it. Any CA works. It must be valid for the hostname the
channel dials, and the channel validates the chain normally, with no pinning and no disabled
verification. Point `CEREBELLUM_TLS_CERT` and `CEREBELLUM_TLS_KEY` at the files and `chmod 600` the
key.

Certificates expire. The symptom is that the channel can no longer connect and logs TLS errors.
After renewing the files on disk, send `SIGHUP` to swap them without dropping connections; the
process logs `tls certificate reloaded` with the new `not_after`, which is the only evidence that
the swap took effect. A failed reload keeps the previous certificate and logs one error.

### 4b. Start

```bash
CEREBELLUM_ROOT=/opt/ambient/cerebellum services/cerebellum/service_ctl.sh start
tail -f /opt/ambient/cerebellum/cere.log
```

Boot is healthy when both lines appear and `tls` is `true`:

```
[cerebellum] opus decoder ready {"sampleRate":16000}
[cerebellum] cerebellum listening {"host":"...","port":30077,"tls":true}
```

The entry point is `src/main.ts` and never `src/server.ts`. `server.ts` only exports a factory and
has no self-execution guard, so a runner pointed at it loads the module, does nothing, and exits 0,
which looks exactly like a healthy start.

Act only on the pid in `cere.pid`. A GPU machine normally runs several unrelated node processes, and
a pattern kill here is a machine-wide hazard.

## 5. Start the channel and open the page

```bash
duoduo channel ambient start
duoduo channel ambient status
duoduo channel ambient logs
```

`duoduo channel ambient doctor` checks the installed plugin when `status` is not enough. The
development path from step 2, `node dist/plugin.js` in the package directory, starts the same
process with the environment coming from your shell instead of `~/.config/duoduo/.env`.

Open `http://127.0.0.1:<port>/` in a browser on the machine and pair it (5b); every data route
needs a paired device, the page on this machine included. From any other device, see 5a. A paired
device is bound to one room, so `?room=` is not needed. With `auth: off` (5b), more than one room
configured needs `?room=<room_id>`; without it the state endpoint answers 400 and lists the rooms. An e-ink display appends `?display=ink`, which turns animation off; the
choice is remembered by that browser until `?display=lcd` is opened once.

The microphone needs a secure context. On a plain `http://` address that is not loopback the browser
withholds `navigator.mediaDevices` entirely and the page says so; watching and typing still work.

### 5a. Reaching the page from another device

The channel listens on `127.0.0.1` only, answers only paired devices (5b), and refuses any `Host`
header that is not a private address unless it is listed in `AMBIENT_HTTP_HOSTS`. Those three facts decide how a remote
device gets in: something on the channel's machine, or a tunnel that ends there, has to carry the
connection to loopback, and the browser has to see either `127.0.0.1` or HTTPS so it will open the
microphone. Three recipes, one per situation. None of them puts the page on the public internet;
there is nothing on it that could refuse a stranger.

**A developer on another machine, microphone included: an SSH tunnel.** Nothing to configure.

```bash
ssh -N -L 38090:127.0.0.1:38090 <channel-host>
# then, on the machine running ssh:
open 'http://127.0.0.1:38090/?room=<room_id>'
```

The browser sees `127.0.0.1`, which is a secure context, so `getUserMedia` is available and the
`Host` header passes the gate without any `AMBIENT_HTTP_HOSTS` entry. The tunnel serves the one
machine that runs it; it does not help a tablet.

**Devices on a Tailscale tailnet, such as an e-ink tablet: `tailscale serve`.** On the channel's
machine:

```bash
tailscale serve --bg --https=443 http://127.0.0.1:38090
tailscale serve status        # prints the https://<node>.<tailnet>.ts.net address it now answers on
```

`serve` terminates TLS with a certificate for the node's MagicDNS name and forwards to loopback, so
every tailnet device gets HTTPS without a certificate of its own. Then name that address in the
channel's environment and restart it:

```
AMBIENT_HTTP_HOSTS=<node>.<tailnet>.ts.net
AMBIENT_HTTP_ORIGINS=https://<node>.<tailnet>.ts.net
```

Open `https://<node>.<tailnet>.ts.net/?room=<room_id>` on the device, with `&display=ink` on an
e-ink display. The device must resolve MagicDNS names, which on Android is the Tailscale app's
"Use Tailscale DNS" switch; a page that will not open at all on one device while `curl` from another
tailnet node returns 200 is that switch. Do not use `tailscale funnel`: it publishes the page to the
internet, where pairing codes and tokens would be the only thing between a stranger and the room.

**Anything else on a private network: a TLS reverse proxy on the channel's machine.** Any proxy
that terminates TLS, forwards WebSocket upgrades, and sends the original `Host` header works. With
Caddy and a certificate for `room.example.internal`:

```
room.example.internal {
  reverse_proxy 127.0.0.1:38090
}
```

Then `AMBIENT_HTTP_HOSTS=room.example.internal` and `AMBIENT_HTTP_ORIGINS=https://room.example.internal`,
restart the channel, and open `https://room.example.internal/?room=<room_id>`. Every device that
opens the page must trust the certificate, which for a private CA means installing it on the tablet
first.

What a wrong setup looks like: a `403` with `{"error":"host not allowed"}` means the hostname the
browser used is not in `AMBIENT_HTTP_HOSTS`; `{"error":"origin not allowed"}` on the WebSocket means
the origin is not in `AMBIENT_HTTP_ORIGINS`; a page that loads but says the microphone is unavailable
means the address is neither `127.0.0.1` nor HTTPS. Opening the page by raw IP through a TCP forward
hits the first of these, by design: an IP is not a name the gate can distinguish from a rebinding
attempt, and a plain-`http` IP address could not open the microphone anyway.

## 6. Acceptance

Four signals, in the order they become true.

**1. The channel is up and knows its rooms.** Its log prints one `listening` line and one `ready`
line naming every room with its `cwd_abs` and `session_key`, and:

```bash
curl -s http://127.0.0.1:<port>/healthz
```

answers `{"ok":true,"rooms":<n>}`.

**2. The channel reached the cerebellum.** The bridge logs `cerebellum connected`. In the state
endpoint, `cerebellum_ok` is `true`. A room whose descriptor says `cerebellum: none` has no link
to check: its state reads `cerebellum_ok: false` with `text_only: true`, and the page shows "text
only" instead of a cerebellum that is down. The endpoint answers `401` without a paired device's token
(section 5b), so read it in a paired browser at `/api/state`, or present a device token:

```bash
curl -s -H "Authorization: Bearer <device token>" "http://127.0.0.1:<port>/api/state"
```

**3. A browser holds the capture seat.** In that same reply, `capture.owner` is non-null and
`ws_clients` is at least 1. Both come from the state handler in the channel's HTTP server;
`capture.owner` is the bridge's own capture-seat state and `ws_clients` counts the sockets attached
to that room. A page that is connected but not capturing shows `ws_clients` above zero with
`capture.owner` still null, and the face says the room has no device listening. The bridge also logs
`capture master` when a seat is taken, which fires only after an edge says `hello`.

Read `config_issues` in the same reply. It is where a mistyped config key, a missing descriptor or a
workspace fallback surfaces, and none of those stops the process.

**4. Restarting the cerebellum flashes the deaf state.** The page's mark turns unavailable and its
status reads `暂时听不见` whenever the channel's connection to the cerebellum is down or the
microphone is revoked. Restart the cerebellum and watch the page: if the mark does not change, the
page you are looking at is not the one this channel is serving, or the assets it loaded are stale.
Hard-refresh and try again.

Then speak the wake word into the room and watch the page's timeline.

## 7. Stop, restart, roll back

| component    | stop                                         | restart           | note                                                                                                                                 |
| ------------ | -------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| ears         | `services/moss-td/service_ctl.sh stop`       | `... restart`     | attribution is by this install's own `vllm` binary path                                                                              |
| diarizer     | `services/diarizer/service_ctl.sh stop`      | `... restart`     | ends every stream; the cerebellum opens new ones at the next segment, and each voice is `V?` again until its track has 30 s of audio |
| voiceprint   | `services/speaker-embed/service_ctl.sh stop` | `... restart`     | stateless; restartable at any moment                                                                                                 |
| understander | `services/understander/service_ctl.sh stop`  | `... restart`     | removes and recreates the container; expect the seven-minute warmup again                                                            |
| cerebellum   | `services/cerebellum/service_ctl.sh stop`    | `... restart`     | compute-stateless; it recovers equivalent behaviour from what the channel sends on open                                              |
| channel      | `duoduo channel ambient stop`                | `... start` again | on a signal it closes rooms, then the page server, then the daemon transports                                                        |

Restarting the channel severs every edge. Verify the capture seat again afterwards; `cerebellum
connected` proves nothing about the browsers.

Rolling back a source change is a redeploy of the previous tree plus a restart of that one service.
Only a dependency change needs `pnpm install` again; a source-only update does not, because the
cerebellum runs from source.

The room's durable state is small and worth knowing before you move anything:

| state                            | where                                                                                                             | losing it costs                                                      |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| anonymous speaker numbers        | `$CEREBELLUM_DATA_DIR/speaker-voices/`                                                                            | every voice is renumbered from scratch on the next restart           |
| usage records                    | `$CEREBELLUM_DATA_DIR/usage/<room hash>/<date>.jsonl`                                                             | the record of what each room cost upstream; nothing else             |
| the room's transcript and IM log | `<runtime_dir>/var/channels/ambient-<room_id>/`, one JSONL file per day                                           | the page's history, and the judge's cold-start context               |
| the room's long-term knowledge   | `notes.md` in that same directory                                                                                 | everything the agent learned about who is who in this room           |
| anonymous face numbers           | `$CEREBELLUM_DATA_DIR/face-library/<sha256(tenant)[:16]>.json`, the room standing for the tenant when it has none | every face is renumbered, and the tenant notes name the wrong people |
| who a face number is             | `<runtime_dir>/var/channels/ambient/tenants/<tenant>/people.md`                                                   | everything the agent learned about whose face is which               |

## 8. Troubleshooting

Failure strings this code actually emits, quoted from source.

**`cerebellum_ok` is false and `/api/state` shows a `cerebellum_halt`**

```
cerebellum link halted; not redialing until restart
```

The cerebellum ended the link in a way that redialing would repeat, so the channel stopped. The
halt clears when the channel restarts.

| `cerebellum_halt`                         | meaning                                                                                                                     | fix                                                           |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `superseded`                              | another connection opened this room after this one                                                                          | find the second channel serving the same room and stop one    |
| `unauthorized`                            | the cerebellum answered the upgrade with HTTP 401                                                                           | `AMBIENT_CEREBELLUM_TOKEN` is wrong, or the token was revoked |
| `{"reason":"protocol","channel":<major>}` | the cerebellum does not serve this channel's wire major version; `cerebellum` carries the major it serves when it names one | upgrade both ends together; see [Upgrading](#9-upgrading)     |

A refusal with any other HTTP status is logged as `cerebellum refused the connection` with its
`status`, and the channel keeps redialing.

**`/api/state` shows `vision_off`, and the room page shows a "vision off" row**

`vision_off` is `{"reason": "<reason>"}` while the cerebellum asks for the room's camera and the
device holding the capture seat sends none; otherwise it is `null`. The cerebellum is not told. The
channel logs each case: `camera not asked: capture master has no media framing`,
`edge declined the camera` with the reason, or `camera declined for the edge: nonconforming` with
the failed check; `camera resumed` when video comes back.

| `reason`                                                      | meaning                                                                                                                                     | fix                                                                                                                                               |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unframed`                                                    | the device holding the seat did not offer `media` on `/live`                                                                                | reload the page; update the app                                                                                                                   |
| `nonconforming`                                               | the device sent video that breaks the request (size, view, rate, bitrate, or a key frame not in Annex B), so the channel stopped its camera | the channel asks again when the request changes, the seat changes hands or the cerebellum link reopens; a device that keeps doing it needs fixing |
| `no_track_processor`                                          | the browser cannot hand camera frames to a worker (Firefox)                                                                                 | use Chrome, Edge or Safari 18 or later                                                                                                            |
| `no_track_transfer`                                           | the browser cannot transfer the camera track or its frame stream to the worker                                                              | update the browser                                                                                                                                |
| `no_h264`                                                     | no H.264 encoder accepts the asked codec and size in either orientation                                                                     | use another device or browser                                                                                                                     |
| `no_camera`                                                   | the device has no camera of the needed kind                                                                                                 | attach or enable a camera                                                                                                                         |
| `no_format`                                                   | the camera has no format at the asked size and rate                                                                                         | use a camera that offers the asked size and rate                                                                                                  |
| `camera_denied`                                               | camera permission refused, or the camera is blocked by policy or context                                                                    | grant camera access to the page or app                                                                                                            |
| `camera_taken`                                                | another app or a call holds the camera, the system ended it, or the camera failed to open                                                   | free the camera; the page retries when its microphone starts again, an app when the camera is free                                                |
| `encoder_failed`                                              | the encoder or the capture worker failed                                                                                                    | the page retries when its microphone starts again                                                                                                 |
| `user_off`, `background`, `posture`, `thermal`, `below_floor` | an app turned the camera off, is in the background, stands so the camera cannot see, is too hot, or cannot keep the asked minimum rate      | clears on the device                                                                                                                              |

Any other reason is shown as the device sent it. A link slower than the camera's bitrate is not
vision off: the channel drops queued camera frames, logs `video backlog full`, and the cerebellum
gets key frames only.

**The page or its WebSocket answers 403**

```
{"error":"host not allowed"}
```

```
{"error":"origin not allowed"}
```

The browser reached the channel through a hostname or origin that is not `127.0.0.1`, a private
address, or an entry in `AMBIENT_HTTP_HOSTS` / `AMBIENT_HTTP_ORIGINS`. See 5a.

**The channel refuses to start**

```
AMBIENT_HTTP_PORT must be a port number; the capture page listens on it.
```

```
room <room_id> uses a cerebellum, and AMBIENT_CEREBELLUM_URL is not set. Hearing, transcription,
voiceprints, understanding and speech all live in the cerebellum; without it the room can neither
hear nor speak. This process refuses to start a deaf room. A room meant to take text only says
`cerebellum: none` in its descriptor.
```

```
AMBIENT_CEREBELLUM_TOKEN is not set; the cerebellum connection must carry a Bearer token.
```

```
AMBIENT_CEREBELLUM_TOKEN is set without AMBIENT_CEREBELLUM_URL; they go together.
```

```
cerebellum url must be wss:// (loopback ws:// allowed for local debugging), got <protocol>//<host>
```

Set the URL to `wss://`, or use a loopback hostname while debugging locally.

```
ambient: there is not a single room. The instance directory <runtime_dir>/var/channels contains no
ambient-<room_id>/ — rooms are created by the daemon (channel.spawn plus a descriptor), and this
process will not invent one.
```

Go back to step 2b.

```
ambient bridge: the bridge: block of the kind config config/ambient.md is missing these keys — ...
```

The kind config was not found, or its `bridge:` block is incomplete. The message lists exactly which
keys are missing. Copy the values from the shipped `config/ambient.md`.

```
daemon unreachable: ... (rpc system.runtime.info over <transport>). Check the daemon is running
(duoduo daemon status) and that this transport matches it.
```

The message names the transport it chose, which is usually the fastest way to see that the socket
path or URL is wrong.

**The cerebellum refuses to start**

```
cerebellum is missing required configuration — none of these has a default:
```

followed by one line per missing key and what it does. Nothing is defaulted on purpose.

```
CEREBELLUM_HOST does not accept the wildcard address <host> — it binds every interface, and a
deployment host usually has a public one. Name one concrete address instead, such as the host's
private-network address.
```

```
TLS is half-configured: CEREBELLUM_TLS_CERT is set, CEREBELLUM_TLS_KEY is not. ...
=> Either set both (starts wss://) or set neither (plaintext ws://, for local loopback debugging
only).
```

```
voice detector: CEREBELLUM_SILERO_MODEL is not set; refusing to start
```

```
voice detector: Silero artifact digest mismatch at <path> (CEREBELLUM_SILERO_MODEL); expected
1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3, got <digest>
```

The file is not the artifact this code was written against. Restore the committed one; do not
substitute another Silero export, because the digest is the identity, not the filename.

```
no env file at <path> - copy cere.env.example and fill it in
```

From the control script, before it starts anything.

**Runtime failures, in the log**

| line                                                                                        | what it means                                                                                                        |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `MOSS transcription failed — HTTP <code>: ...`                                              | the ears answered badly, or not at all. Check `service_ctl.sh status` and `verify` on the ears.                      |
| `MOSS transcription failed — ... aborted`                                                   | the ears exceeded the caller's hard deadline. A looping decode looks like this; check the ears' own log.             |
| ``moss 200 without a string `text` field: ...``                                             | the ears answered 200 in a shape the parser cannot read. Usually a `response_format` other than `json`.              |
| `no DashScope credential — this machine has no mouth`                                       | no key in the environment, the duoduo dotenv file, or the workspace config. The room still hears and judges.         |
| `realtime handshake failed <n> times: ...`                                                  | every attempt to open the speech socket failed. Wrong key, wrong endpoint, or no outbound network.                   |
| `realtime open timed out (no open event in <n>ms)`                                          | the endpoint accepted the TCP connection and then said nothing.                                                      |
| `realtime socket closed before session.finished`                                            | the speech session died mid-utterance; this round's audio is incomplete.                                             |
| `HTTP/1.1 401 Unauthorized` from the cerebellum, and `cerebellum_halt` shows `unauthorized` | the channel's `AMBIENT_CEREBELLUM_TOKEN` does not equal the cerebellum's `CEREBELLUM_TOKEN`.                         |
| a judge turn marked `degraded`                                                              | the judge call failed or ran past the caller's deadline, so the interval settled without it. Check the understander. |
| `packets dropped before decoder ready`                                                      | audio arrived before the room's Opus decoder finished loading. One burst at startup is benign.                       |
| `decoder never became ready — this room cannot hear`                                        | the decoder failed to load. The room is deaf until the process restarts.                                             |

**Symptoms with no error at all**

These are the expensive ones. Each is recorded where it is configured.

| symptom                                                                                        | cause                                                                                                                        |
| ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| every voice in the room arrives as `V?`, so the record never attributes an utterance to anyone | the voiceprint service is down or unreachable. Segments simply arrive unattributed and nothing errors. Probe its `/healthz`. |
| every restart renumbers the room's voices                                                      | `CEREBELLUM_DATA_DIR` points somewhere new, or its contents were lost.                                                       |
| no audio at all, everything else normal                                                        | endpoint, model and voice are not the matched triple. A missing `TTS_VOICE` is rejected at startup instead.                  |
| the whole evening passes with no reaction                                                      | `AMBIENT_UNDERSTAND_MODEL` does not match the name the understander serves.                                                  |

### 5b. Pairing devices

Each phone or browser is paired once and gets its own token. A device is bound to one room, which
it may read and write; with the `sessions` scope it may also open the session viewer, a read-only
view of the daemon's other chat and job sessions (what the daemon dashboard shows, with no history
beyond the daemon's latest event window).

The `notify` scope includes everything `sessions` allows and adds one write: from the viewer, the
device may send a notification into a chat session, or into a keepalive job (a job that stays
dormant after its first run until a notification wakes it). Other jobs, and the device's own room,
do not accept one. The daemon handles the notification in that session as a delivery from
`<room name> · <device name>`; the text is not stored by the channel, and the channel log records
only the device, the target session and the outcome. Give this scope only to devices whose holder
may start work in those sessions.

```bash
duoduo channel ambient device add <name> --room <room_id> [--scope room|sessions|notify] [--url https://<node>.<tailnet>.ts.net]
duoduo channel ambient device list
duoduo channel ambient device revoke <device id or name>
duoduo channel ambient device cancel [<name>]
```

`device add` prints an app link (`duoduopocket://pair?...`), a browser link (`https://.../#pair=...`),
the same two as Markdown links for a chat message (Feishu/Lark do not make a bare `duoduopocket://`
address tappable), and the path of a QR image of the app link. `--url` defaults to the first `AMBIENT_HTTP_ORIGINS`
entry. The code works once and expires after `pairing.code_ttl_ms` (kind config, ten minutes as
shipped). Open the browser link in the browser that should be paired, not in a chat app's built-in
browser: the token is kept as a cookie in whichever browser presses 配对. The cookie is `Secure`,
which browsers accept on `https://` and on `http://127.0.0.1`, not on a plain-`http` LAN address.
`revoke` takes effect at once and closes the device's open connections.

The verbs reach the running channel through a unix socket beside its device file
(`<runtime dir>/var/channels/ambient/`, directory mode 0700), so the channel must be running and
the verbs must run as its user. The device file holds SHA-256 digests of codes and tokens; a phone
registered for push also leaves its push key there (see below), since the channel seals with it.

**Push.** A paired pocket app registers for push when it runs. When 多多 answers and that phone
has no open connection to the channel, the channel seals the answer with the phone's own key and
sends it through the push relay (`push.relay` in the kind config, the openduo relay as shipped),
which holds the app's Apple push key. The relay sees the phone's push address, the time, a fixed
per-room thread id and a sealed message of one fixed size; it cannot read the text, the room or the
message ids. Revoking
the device removes its registration. `push.relay: ""` turns push off; the app then notifies only
while it runs.

The daemon's agent can run these verbs too, so asking it in a chat ("pair my phone") is a
supported way to get a link. That is also the threat model: anyone who can make the agent run a
shell command on this host can issue a code, and no approval step on the host could stop an agent
that has a shell. What remains between a stranger and the room is reaching the channel's address
(the tailnet, or whatever 5a put in front of it) and the agent's own judgement. Check
`device list` now and then, and revoke what you do not recognise.

`auth: off` in the kind config turns all of this off: every client that reaches the port is
trusted with its room, as before devices existed, and the channel logs a warning at startup. The
session viewer and notifications stay unavailable with `auth: off`; they need a paired device. The
pocket app cannot connect at all, since it joins a room only by pairing. Use it only for browsers,
and only when nothing but the channel's own machine can reach the port.

## 9. Upgrading

What each release changes for an operator is in [release-notes.md](release-notes.md).

Three parties speak versioned interfaces: the cerebellum and the channel share a wire major, and the
channel serves a client-API major to the apps and the room page. Upgrade in this order:

1. the cerebellum;
2. the channel, immediately after it; the room page comes with it, since the channel serves it;
3. the apps; keep their automatic updates on.

Between steps 1 and 2 the room cannot hear when the wire majors differ. Between steps 2 and 3 an
app that does not offer `media` keeps its audio but sends no camera (`vision_off` `unframed`).
Keep both gaps short. With sight, the sight env edit belongs to step 1 (9a).

Upgrading from a channel without device tokens (client API 1) also locks every client out until it
is paired, because an installed kind config has no `auth` key and a missing key means on. Right
after step 2, pair each phone and each browser (5b); the channel's startup log says so while no
device is paired. App 0.2.0 shows the room as unreachable and asks to be updated when it sends a
message; TestFlight installs update on their own, and the updated app asks to be paired. An updated
app facing a channel that has not been upgraded yet says the channel needs upgrading.

What each mismatch looks like:

| pairing                              | what you see                                                                                                                                                                                                  | fix                                      |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| cerebellum and channel majors differ | the room page says 小脑与 channel 版本不一致，需要两端同时升级; `/api/state` shows `cerebellum_halt` `{"reason":"protocol","channel":<major>}`; the channel logs `cerebellum link halted` naming this section | upgrade both, cerebellum first           |
| an app older than the channel        | the app's requests to retired endpoints answer `410 {"error":"update_required",…}`, and the app asks to be updated                                                                                            | update the app                           |
| an app older than device tokens      | every request answers `401 {"error":"unauthorized"}` and `/live` closes with 4401; an old app shows the room as unreachable                                                                                   | update the app, then pair it (5b)        |
| a channel older than the app         | the `ready` event on `/live` carries a lower `api` than the app needs, or none, or `POST /api/messages` answers 404; the app says the home ambient needs upgrading                                            | upgrade the channel (and the cerebellum) |

`api` on `ready` is a major: it changes only with an incompatible client-API change. There is no
minimum-build table and no server-side version policy.

A stop (`stop_audio`) cuts every speech, the cerebellum's own speech included, and the channel
tells the cerebellum `cancel` for each one it cuts. An edge built before this rule ignores a stop
for a cerebellum speech (`s…`): it plays the audio it already holds, at most the downlink in-flight
window (`downlink_max_inflight_ms`), and then goes silent, because the channel drops the rest of
that speech at the stop. Nothing waits on it: the cerebellum stops counting that speech as playing
when it receives the `cancel`, so for those few seconds the room may hear it while the cerebellum
reads the mouth as idle. Update such an edge so that the stop also silences it.

After any restart of a cerebellum with sight, including a host reboot, check its log for
`sight off`: a vision part that failed its start check (an ffmpeg without the H.264 decoder, say)
turns sight off until the next start, so restart the cerebellum once that part is repaired. The
face service is not checked at start: while it is down, sight stays on, each picture turn waits at
most `CEREBELLUM_SIGHT_FACE_TIMEOUT_MS` and is judged without face numbers, and the numbers return
by themselves when the service answers again.

### 9a. Sight in the wire major 4 upgrade

Section 2 says why the wire major is 4 and that only a release's last commit is deployable, which
holds for this branch's tip too; section 9 gives the order. Sight adds two things to its steps.

1. **Step 1, the cerebellum: edit its sight env file and restart it on the new code at once**, as
   one step. Put the new code in place first, then edit the file, then restart. The old cerebellum
   requires the keys this edit removes: if it restarts between the edit and the new code, it
   refuses to start.
   - The edit (`services/cerebellum/sight.env.example` lists every key): delete
     `CEREBELLUM_SIGHT_FPS` and `CEREBELLUM_SIGHT_JPEG_QUALITY`, and set every
     `CEREBELLUM_SIGHT_VIDEO_*` key; `CEREBELLUM_SIGHT_VIDEO_MIN_FPS` may stay empty, which means 2.
     A removed key left in the file, even empty, costs vision, not the service: the new
     cerebellum starts with sight off for every room and one `sight off` warning naming the key
     and what replaced it, and judges audio-only until the key is deleted and it restarts. A
     missing video key, or a `CEREBELLUM_SIGHT_FRESH_MS` below
     `1000 / CEREBELLUM_SIGHT_VIDEO_MIN_FPS` (500 ms at the default), is a configuration mistake
     and still refuses the start.
   - The start checks its ffmpeg: one without the IVF demuxer, the H.264 decoder, the `showinfo`
     and `scale` filters (with the BT.601 full-range colour conversion) or the mjpeg encoder fails
     the check. A failed check turns sight off for every room with one `sight off` warning naming
     the part; the cerebellum still starts and judges audio-only.
2. **Step 2, the channel:** set `AMBIENT_SIGHT_FFMPEG` (2c) for the brain's raw frames. Reload every
   open capture page, so it runs the new script.

Then check each room, on its reloaded capture page and on the cerebellum host:

- Under "Show debug information", the page's frame log has the camera line `▲ camera`
  `on: <size>, H.264 <codec>, …`, and the state rows show no "vision off" row. If one shows, its
  reason is in the `vision_off` table (section 8).
- The channel's start log has `sight frame decoder`. If it has the warning
  `AMBIENT_SIGHT_FFMPEG failed its start check` instead, the brain gets no raw pictures until that
  ffmpeg is repaired and the channel restarted (2c).
- The room's sight event log (`events.jsonl` in the store) has a `first_video` event.

Rollback, in reverse: roll back the channel and the cerebellum together (a single one halts the
room). Restore the two still-picture keys in the sight env file together with the old cerebellum
code, as one step with its restart: the old cerebellum refuses to start without them, and the new
one turns sight off with them. `AMBIENT_SIGHT_FFMPEG` stays as it is: the old channel reads the
same variable. The iOS app needs no rollback: a new app offers `media=1`, gets no `media` echo from
the rolled-back channel, runs unframed, declines its camera ask with `unframed_channel`, and keeps
its audio.

### 9b. Moving rooms into one tenant

Rooms that already have face numbers keep them in libraries of their own, and the same person may
hold different numbers in each. Merge them once, offline, before the rooms share a tenant. The
script `services/cerebellum/merge-face-libraries.ts` keeps one room's numbers (`--keep`) and folds
the other room's library (`--other`) into a new tenant library: each face of the other room binds to
the kept number whose centroid clears `CEREBELLUM_SIGHT_FACE_MATCH_FLOOR` and leads the runner-up by
`CEREBELLUM_SIGHT_FACE_MATCH_MARGIN`, else it gets the next new number. `--merge <file>` first merges
numbers inside the kept library, a JSON object from a source id to a target id
(`{"f12":"f15","f11":"f15"}`); a missing id or a target that is itself a source is refused. Numbers
are never reused. `--drop <id,...>` first removes faces and their samples from the kept library,
for a number that mixes people the model cannot tell apart; a dropped number is never reused, its
id may not also be in `--merge`, and its notes lines are left for the brain to fix (the notes run
prints how many tokens they hold). `--merge-other <file>` merges numbers inside the other room's
library by the same rules, before the binding, so a merged face binds or gets a new number as one
face; the other room's notes map each merged-away id where its target went. The tenant's name must
differ from both rooms' names, so the merge always writes
a new file and never rewrites a room's library.

The libraries are on the cerebellum host and the notes on the channel host, so the script runs
twice: a library run that writes the mappings as JSON (`--mapping-out`), and a notes run that
rewrites each room's notes by its own mapping (`--mapping-in`): `--keep-notes` by the manual
merges, `--other-notes` by the other room's mapping. Each run has its own dry run, prints ids,
counts and cosines only (never notes content), and writes nothing without `--apply`. Both run with
tsx from a checkout of this repository with `pnpm install` done at its root; on the cerebellum host
that is the install root.

Everything happens in one window with both services stopped, and the new code never runs before
the merge. The commands use `CEREBELLUM_ROOT=/opt/ambient/cerebellum`; put your own install root (or
your systemd unit) wherever it appears.

1. **Stop both.** When no turn is in progress, stop the channel, then the cerebellum, and confirm
   each is stopped:

   ```bash
   duoduo channel ambient stop
   duoduo channel ambient status                     # must not show it running
   CEREBELLUM_ROOT=/opt/ambient/cerebellum services/cerebellum/service_ctl.sh stop
   CEREBELLUM_ROOT=/opt/ambient/cerebellum services/cerebellum/service_ctl.sh status   # stopped
   ```

   With the channel stopped the brain gets no input, so it writes no notes while they are
   rewritten; with the cerebellum stopped nothing writes the libraries, and no channel redials it to
   open a room without its tenant.

2. **Deploy the new code to both hosts, and start neither:** the cerebellum's checkout (section 4)
   and the channel (section 2).

3. **Library run, on the cerebellum host,** from the install root. Find each room's library at
   `$CEREBELLUM_DATA_DIR/face-library/<sha256(room)[:16]>.json`
   (`printf %s <room_id> | sha256sum | cut -c1-16`). Load the env file the service loads
   (`CEREBELLUM_ENV_FILE`, `cere.env` by default): the script reads the floor and margin through the
   service's own sight configuration, so every sight key must be set as the service has it. Run it
   as the user the cerebellum runs as.

   ```bash
   set -a; . ./cere.env; set +a
   packages/cerebellum/node_modules/.bin/tsx services/cerebellum/merge-face-libraries.ts \
     --keep <kept room's library> --other <other room's library> --tenant <tenant> \
     [--drop <id,...>] [--merge <merges.json>] [--merge-other <merges.json>] \
     --mapping-out <mapping.json>
   ```

   The tenant follows the room id rule and differs from both rooms' names. Check and approve the
   printed mapping, then run the same command with `--apply`. It writes the tenant library beside
   the kept one and the mapping file, and changes no existing file. Write down the line
   `tenant <tenant>: <n> faces, next f<N>, file <path>`: the checks below compare against `<path>`
   and `f<N>`. A second `--apply` is refused once either file exists. If the apply wrote the tenant
   file but failed to write the mapping file, delete the tenant file and run the apply again.

4. **Notes run, on the channel host,** with the mapping file copied there:

   ```bash
   packages/cerebellum/node_modules/.bin/tsx services/cerebellum/merge-face-libraries.ts \
     --mapping-in <mapping.json> --keep-notes <kept room's notes.md> \
     --other-notes <other room's notes.md>
   ```

   The dry run prints, per file, how many face numbers it holds and how many it would rewrite, and
   for the other room the numbers that are `not in <room>`: numbers its notes use that its library
   does not have. Resolve every one of those (edit the line, or add it to the mapping by hand)
   before the apply. Then run it with `--apply`: it backs up each notes file
   (`<file>.bak-<16 hex>`) and rewrites it. A second apply is refused while a backup sits beside a
   target.

   The notes run may happen on another machine (a laptop, say) only like this:
   - take the copies after step 1, so the brain can no longer change the originals;
   - keep one folder per room, since both files are named `notes.md`;
   - before copying a rewritten file back, check that the host's `notes.md` still has the sha256
     whose first 16 hex digits are the suffix of its `.bak-` copy (`sha256sum notes.md`); if not,
     the original changed after the copy, so start the notes run again from a fresh copy;
   - copy the `.bak-*` file back beside `notes.md` along with it;
   - delete the local copies afterwards.

5. **Set the descriptors.** Put `tenant: <tenant>` in both rooms' `descriptor.md`, and update the
   kind config (2a).

6. **Check before the start,** on the cerebellum host: the tenant library is the file the library
   run printed, and the service user owns it.

   ```bash
   ls -l "$CEREBELLUM_DATA_DIR/face-library/$(printf %s <tenant> | sha256sum | cut -c1-16).json"
   ```

   The path must equal the printed `<path>`, and the owner must be the user the cerebellum runs as.

7. **Start the cerebellum, then the channel:**

   ```bash
   CEREBELLUM_ROOT=/opt/ambient/cerebellum services/cerebellum/service_ctl.sh start
   duoduo channel ambient start
   ```

8. **Check after the start,** reading only this boot's log, from its `cerebellum listening` line
   on. Both rooms must have connected and had a judged picture first: the library is opened on the
   first picture.

   ```bash
   LOG=/opt/ambient/cerebellum/cere.log
   from=$(grep -n 'cerebellum listening' "$LOG" | tail -1 | cut -d: -f1)
   tail -n +"$from" "$LOG" | grep -E 'room sight ready|face library (unreadable|malformed)|face number issued'
   ```

   - `room sight ready` appears once for each room and shows `"tenant":"<tenant>"`. A missing line,
     or a room that shows its own name, is a failure: stop both and start again in step 7's order.
   - No `face library unreadable` or `face library malformed` line appears.
   - The first `face number issued` line, if any, has an `id` of at least the printed `f<N>`.

9. **Move the identity lines.** In each room, send the brain one typed message (the room page or
   the app):

   ```text
   Housekeeping: face numbers are now shared by every room of this tenant. Move each line in this
   room's notes that says who a face number is into the tenant notes, merging it with any line
   there about the same number, and delete it from the room notes. Leave voice-number lines where
   they are. No need to answer aloud.
   ```

The brain's session history and its own memory still hold the other room's old face numbers. A
fresh session for that room starts without them; whoever runs the migration decides whether to
start one.

Rollback:

1. Stop the channel, then the cerebellum, and confirm both with `status` as in step 1.
2. Remove `tenant` from the descriptors.
3. Restore each rewritten notes file from its `.bak-` copy. This drops every edit the brain made to
   those notes since the merge.
4. Start the cerebellum, then the channel.

The rooms' own library files were never changed, so each room has its old numbers back. The tenant
library and `people.md` stay where they are, unused. The kind config keeps the new doctrine, which
is harmless: a room without a tenant has its own name as tenant, so its tenant notes are its own
file.

## Future work

The judge is the largest GPU requirement in either profile, and it is the only leg whose quality
this repository has measured for exactly one checkpoint. Both the constrained profile's local
`llama.cpp` server and a hosted OpenAI-compatible endpoint (`AMBIENT_UNDERSTAND_URL` plus
`AMBIENT_UNDERSTAND_API_KEY`) are deployment-complete today; what is missing in both cases is a
measurement, not a code change. The doctrine was tuned against the reference model, so run your own
comparison on whatever you point it at, and check that the endpoint accepts the request fields
listed in [service-contracts.md](service-contracts.md).
