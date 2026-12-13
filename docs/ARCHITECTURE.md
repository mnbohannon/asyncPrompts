# asyncPrompts — Architecture

How the code works today: the delivery model, the domain model, the MCP and
HTTP surfaces, the security boundaries and the processes. Section numbers are
cited from code comments (`docs/ARCHITECTURE.md` §3 and so on), so keep them
stable when editing.

## 1. Intent

When an agent asks several questions, offers suggestions, or reports results in
one chat turn, answering in the chat gets messy. A partial answer or a tangent
buries the questions that are still open. asyncPrompts gives each item its own
**card**, and each card is a **thread** between the human and the agent:

- The agent posts a batch of items (questions, choices, suggestions, results).
- The human answers **any subset, in any order**. Each answer goes to the agent
  **immediately**, without waiting for the others.
- An answered card is not cleared. It shows _"Claude is working"_, and the agent
  replies **inside that card** (for example, a clarification after "I don't
  understand, explain more").
- A card is cleared only when **both sides agree** it is resolved.

Result: each item keeps all of its context, and an item the human can't answer
yet never blocks the ones they can.

## 2. Goals / non-goals / anti-goals

**Goals**

- Per-item threads with two-party resolution.
- True async delivery to Claude Code (push), plus a portable fallback for any
  MCP client.
- A delightful local web UI: dark and light themes, smooth animations, drafts
  that survive a refresh.
- Secure by default. The UI is a path into the agent's context, so the server
  must treat it like one.

**Non-goals**

- Multi-user use, or reaching the UI from another machine.
- Syncing with a database or the cloud.

**Anti-goals** (this would be failure even if it "works")

- An answer is silently lost, so the human thinks Claude saw it and Claude
  never did.
- The UI becomes a bigger form that blocks until everything is answered.
- Any web page or local process other than the human's tab can inject text
  into the agent.

## 3. Delivery: how answers reach the agent

MCP tools are request/response, so a server can't push into a chat turn using
tools alone. Two mechanisms:

| Mode                        | Mechanism                                                                                                                                                                                                                         | Pros                                | Cons                                                                                                    |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------- |
| **A. Channel (primary)**    | `notifications/claude/channel` ([Claude Code channels](https://code.claude.com/docs/en/channels-reference)). The event lands in the session as a `<channel source="asyncPrompts" …>` tag and starts a turn even if Claude is idle | True async; Claude can keep working | Claude Code only, research preview. Needs `--dangerously-load-development-channels server:asyncPrompts` |
| **B. Long-poll (fallback)** | The `get_updates` tool, with `wait_seconds` set, blocks until a human event arrives                                                                                                                                               | Works with any MCP client           | Keeps the agent's turn busy while it waits                                                              |

**Considered and rejected:** one blocking `ask` call that returns everything
at once. This is the original brief's design, and it is exactly the
"answer everything first" coupling we want to remove.

### At-least-once delivery

Claude Code **never acknowledges** channel events, and the server is never told
whether channels are on: events are "dropped silently". So the server can't
treat "pushed" as "seen". Each human event moves through these states:

```
pending ──push──▶ pushed ──ack──▶ delivered
   └──────────── returned by a tool ────────────┘
```

- **Returned = delivered:** an event becomes `delivered` once a tool result
  contains it (`get_updates`, a piggyback, or the reply/resolve result
  described next).
- **Proof of channel receipt (`channel_ack`):** every channel event carries a
  random 64-bit `ack` nonce that appears **only** in that channel payload,
  never in a tool result. When the agent responds with `reply` or `resolve`,
  it passes the nonce back as `channel_ack`. That proves it saw the event,
  because the nonce is unguessable, unlike a sequence number. Pushed events on
  that item up to that point become `delivered`, and the channel is confirmed
  live.
- **After confirmation, push counts as delivery.** Whether channels are enabled
  is fixed for the life of the Claude Code session, and so for the life of
  this server process. Once confirmed, everything already pushed, and every
  later successful push, is `delivered`. This also stops a "no action needed"
  event from being served again later.
- **Acting on an item is not proof:** the human may have added a newer message
  since. `reply`/`resolve` results include every other undelivered event on
  the item, so nothing is marked delivered unseen. (Considered and rejected:
  "ack by touch", i.e. marking everything on the item delivered, which could
  swallow a newer message; and echoing the integer `seq`, which a model could
  guess or hallucinate.)
- **Cancelled calls take nothing:** if a tool call is cancelled, its response
  is dropped, so no piggyback is attached to it.
- **Piggyback:** every tool result _starts_ with any undelivered events, under a
  "Pending human updates" heading. They go first so that client-side truncation
  can't cut them off. Nothing is lost, even if channels are off.
- **Honest status in the UI:** `session.listening` is true while a blocking
  `get_updates` call is in progress. The page says "Claude is working" only
  when the message has been delivered, the channel is live, or Claude is
  listening. Otherwise it says the message hasn't been seen yet, and that the
  human can nudge Claude from the terminal. A timed-out wait tells the agent
  either to wait again, or to tell the human how to resume before it ends its
  turn.
- **Mode-aware guidance:** the server instructions, the `ask` result, and
  whether `claude/channel` is declared at all all follow the delivery mode. In
  poll mode, or while the channel is unconfirmed, the agent is told to call
  `get_updates(wait_seconds=300)` when it runs out of work, rather than ending
  its turn with nothing to wake it.
- The UI shows delivery state on every human message (_sent → delivered_),
  plus a session badge (_Live channel_ / _Polling: Claude sees answers on its
  next check-in_). The human always knows the truth.
- `ASYNC_PROMPTS_DELIVERY=auto|channel|poll` overrides this (default `auto`).

### 3.1 Busy-safe delivery (Claude Code hooks)

**Problem** (seen in real use; cause `single-source`): Claude Code wraps a
channel event that arrives mid-turn as "NOT from your user … untrusted
external data". An approval sent while Claude is running tools therefore
can't be acted on. An event that arrives while Claude is idle starts a turn
and is acted on.

**Fix:** know when Claude is busy, and push only when it is idle.

- **Signals:** `scripts/install-hooks.ts` adds silent command hooks:
  `node …/dist/server/hook.js busy|idle "$PPID"` (so `npm run build` comes
  first). `hook.js` reads the hook's JSON for `cwd` and writes one `activity`
  line to the hub socket; it never prints and never fails the hook.
  `UserPromptSubmit` reports busy; `Stop`, `StopFailure` and `SessionStart`
  (matcher `clear|resume` only) report idle. These replace the earlier
  `mcp_tool` hooks, which showed up in Claude Code's output. Re-running the
  installer upgrades them; `--remove` clears both forms.
  - The hub pairs a hook with a session by Claude Code pid (`$PPID` against
    the thin server's `process.ppid`), else by cwd when exactly one session
    has it, else ignores it. `$PPID` is the Claude Code pid (`fact`, verified 2026-12-06 on Claude
    Code 2.1.337 with `claude -p` and the installed command hooks: `hub.log`
    showed "activity matched by claudePid" for busy and idle). The cwd match
    is the safety net.
  - `SessionStart` is limited because at launch the thin server is not up
    yet, and on `compact` it can fire in the middle of a turn
    (`fact`, from the hooks docs).
  - The flush runs about 300 ms after idle, so the Stop hook has returned
    first. A Stop hook that blocks restarts the turn, which flips the state
    back to busy. The server also counts
    any of its own tool calls as busy (a heartbeat).
  - A push sets busy only when the channel is trusted (mode `channel`, or
    confirmed by an ack), because only then does it start a turn.
  - An unconfirmed push may never be seen. Marking that as busy would queue
    the next answer for nothing.
- **Holding:** while busy, a human message stays `pending`. It reaches the
  agent in its next asyncPrompts tool result (piggyback), or it is pushed
  when the agent goes idle. A message that is already delivered is never
  pushed again.
- **`hook_activity` bypasses the piggyback:** its result goes to the hook, not
  to the model, so any answers included there would be marked delivered but
  never read.
- **Safety valves:**
  - Busy expires 15 minutes after the last busy signal. `Stop` does not run
    after an Esc interrupt (`fact`: "Does not run if the stoppage occurred
    due to a user interrupt"), so after Esc, answers wait for the timeout,
    Claude's next asyncPrompts call, or the human.
  - The page offers **Deliver now** (`POST /api/deliver-now`), which forces
    the idle path.
- **Without hooks:** nothing changes. Only a hook turns holding on; a forced
  delivery or our own tool calls never do.
- **Known gap:** a turn that starts without `UserPromptSubmit` is seen as
  busy only once the agent calls asyncPrompts. Until then a push can still
  land mid-turn, as it did before this change. This should be rare: the
  hooks docs say `UserPromptSubmit` also fires for scheduled tasks,
  background subagents reporting back, and cross-session messages.

## 4. Domain model (`src/core`, pure, no I/O)

```ts
type ItemKind = 'question' | 'single_choice' | 'multi_choice' | 'suggestion' | 'result';

interface Item {
  id: string; // agent-chosen slug, unique per session
  kind: ItemKind;
  title: string; // the ask, as one full sentence
  background?: string; // shown: what this is, what is true now (required via MCP)
  recommendation?: string; // shown: "Claude suggests"
  impact?: string; // shown: "After you answer" / "If approved"
  body?: string; // folded: markdown evidence
  otherFacts?: string[]; // folded: related facts judged not to change the answer
  options?: Option[]; // choice kinds
  optionsVersion: number; // bumped on option edits; stale choices → 409
  allowOther?: boolean; // choice kinds: free-text "other"
  group?: string; // batch label for visual grouping
  thread: Message[]; // append-only
  resolution: Resolution; // two-party protocol
  work?: {
    state: 'working' | 'on_hold' | 'blocked';
    note?: string;
    blockedBy?: string;
    at: number;
  };
  createdAt: number;
  updatedAt: number;
  version: number;
}

interface Message {
  id: string;
  seq: number; // seq: session-global monotonic counter
  author: 'agent' | 'human';
  at: number;
  text?: string; // markdown
  choices?: { id: string; label: string }[]; // snapshotted labels
  other?: string; // human free-text "other"
  verdict?: 'approve' | 'reject' | 'acknowledge';
  event:
    | 'post'
    | 'reply'
    | 'resolve_propose'
    | 'resolve_accept'
    | 'resolve_decline'
    | 'reopen'
    | 'summarize_request'
    | 'summary';
  summaryMode?: 'fold' | 'delete' | 'keep_last'; // summarize requests and summaries
  throughSeq?: number; // summaries: the request's seq; it covers every message up to it
  changes?: string[]; // item fields the agent patched with this reply
  work?: 'working' | 'on_hold' | 'blocked'; // agent reply: the work state it set (progress update)
  delivery?: 'pending' | 'pushed' | 'delivered'; // human messages only
  clientId?: string; // idempotency key (human messages, resolution actions)
}

type Resolution =
  | { state: 'open' }
  | { state: 'proposed'; by: 'agent' | 'human'; summary?: string; at: number }
  | { state: 'resolved'; summary?: string; at: number };
```

**Derived status.** Status is never stored: it is computed from the thread,
the resolution and the agent's `work`, so it can never disagree with them.

- `resolved`: `resolution.state === 'resolved'`
- `awaiting_agent` (_Claude is working_): the last thread message is by the
  human, or the agent has set `work` (working, on hold, or blocked by another
  card) and has not proposed resolving
- `awaiting_human` (_Needs you_): otherwise. Rule: _Needs you_ holds only
  cards where the next move is the human's.

**Agent work state.** `work` is set by `reply(…, status)` (a progress update)
or by `set_status` (no thread message). It is cleared by an agent reply
without a status (the agent is asking), an agent proposal, resolving or
reopening. A human reply leaves it alone. A repeated identical verdict
without text, sent while the card is `awaiting_agent`, is a duplicate: it is
not appended or delivered (real use: a double "Approve"); only progress
replies may sit between the two, so a verdict that answers a newer question
is never swallowed. A re-post (replace-by-id) keeps `work`. When a card
resolves, the agent is told which open cards were blocked by it, and the UI
says the blocker is settled.

**Resolution protocol.** Either side proposes, and the _other_ side accepts or
declines. Proposing while the other side has a proposal pending counts as
accepting it. A new reply from either side cancels a pending proposal. Either
side can reopen a resolved item; a human reopen emits a `reopen` event to the
agent. Human actions are idempotent on `clientId`, which makes retries safe.

**Summarizing a card** (`summary.ts`).
The human's Summarize press appends a `summarize_request` (human, delivered
like an answer) carrying the page's setting. Claude answers with the
`summarize` tool, which appends a `summary` covering every message up to the
request; the tool is refused without a pending request. The summary folds
what it covers, never the post: `fold` folds all of it, `keep_last` keeps the
last human reply and what follows it, `delete` folds it until the human
presses **Delete N earlier messages**, which is refused while any covered human
message is undelivered. Claude's `list_items` leaves folded messages out.
Summarize can't be pressed on a resolved card, on fewer than 6 messages since
the post or the last summary, or while the last request is undelivered.

**Store.** `SessionStore` owns the items and emits typed change events. It is
the single writer. The HTTP and MCP layers call its commands and subscribe to
its events; they never mutate items directly. `Inbox` (`inbox.ts`)
tracks delivery states and channel confirmation.

## 5. MCP surface (`src/mcp`)

Server name `asyncPrompts`. Capabilities: `tools`, plus
`experimental['claude/channel']`. The server's `instructions` teach the agent
this workflow: post with `ask`, don't wait, handle `<channel>` events, reply
in the card rather than in chat, propose resolution when an item is settled,
and fall back to `get_updates`.

| Tool          | Input                                                                                                                                                           | Returns                                                                                    |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `ask`         | `items[]` (id, kind, title, background, recommendation?, impact?, body?, other_facts?, options?, allow_other?, group?, priority, priority_reason, attachments?) | Created ids + UI URL. **Non-blocking.** If no tab is connected, a link for the human       |
| `reply`       | `item_id`, `text`, `update?` (patch title/body/options/priority), `status?`, `status_note?`, `blocked_by?`, `channel_ack?`                                      | Ack + any unseen newer human events on the item                                            |
| `set_status`  | `item_id`, `status: working\|on_hold\|blocked\|needs_human`, `status_note?`, `blocked_by?`, `channel_ack?`                                                      | Where the card now sits + unseen newer human events                                        |
| `resolve`     | `item_id`, `action: propose\|accept\|decline\|reopen`, `summary?`, `channel_ack?`                                                                               | New resolution state + unseen newer human events                                           |
| `summarize`   | `item_id`, `summary`, `channel_ack?`                                                                                                                            | Only after the human's summarize request: how many messages the summary folds              |
| `get_updates` | `wait_seconds?` (0–600)                                                                                                                                         | Undelivered human events; marks them delivered                                             |
| `list_items`  | `status?`, `item_id?`                                                                                                                                           | A snapshot with the last 20 messages of each thread. For context recovery after compaction |
| `ui_link`     | —                                                                                                                                                               | A single-use link to the page, for the agent to show the human                             |

Channel event format (meta keys are identifiers only, because hyphenated keys
are silently dropped):

```
<channel source="asyncPrompts" item_id="db-choice" kind="single_choice" event="reply" ack="9f3c2a71d04be6c8">
[db-choice] Which database should we use?  (single_choice)
Human chose: Postgres (pg)
Human wrote:
> only if it's managed
→ Respond in the card with reply(item_id="db-choice", channel_ack="9f3c2a71d04be6c8", …), not in chat; or resolve(…, action="propose") if this settles it.
</channel>
```

Several events that arrive while Claude is busy are batched by Claude Code
into its next turn. That's fine, because each event is self-describing.

## 6. HTTP + UI transport (`src/http`)

Hono on `@hono/node-server`, run by the hub (§8), bound to **127.0.0.1** on
port 4545, or `ASYNC_PROMPTS_PORT` if set. If that port is taken, the hub
logs a warning to `hub.log` and uses a random free port; the real port is in
`hub.json` and in the links. Each project has its own page at `/#/p/<key>`
and its own routes under `/api/p/<key>/`.

| Route                                   | Purpose                                                                                                   |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `GET /`                                 | SPA (built assets from `dist/web`)                                                                        |
| `POST /api/session`                     | Swap a launch code for the session token (and the project it opens)                                       |
| `GET /api/p/:key/state`                 | Session info + all items of project `key`                                                                 |
| `GET /api/p/:key/events`                | SSE: a `snapshot` first, then `item` (full item upsert) and `session` events, with a heartbeat every 15 s |
| `POST /api/p/:key/items/:id/messages`   | Human reply `{text?, choices?, other?, verdict?, clientId}` (idempotent on `clientId`)                    |
| `POST /api/p/:key/items/:id/resolution` | `{action: propose\|accept\|decline\|reopen, summary?}`                                                    |

The page also uses `PUT …/items/:id/{title,priority,pin}`,
`POST …/deliver-now` and `GET …/attachments/:id` under the same prefix.

The server sends the **full item** on every change, which is idempotent and
order-tolerant. The client reducer is just `items[id] = item` when the
`version` is newer.

**Security.** The UI can put text in front of the agent, which makes it a
prompt-injection vector.

- **Launch:** the page is opened at `/#code=…`, carrying a single-use code
  that expires after 2 hours. Codes belong to one project, and the hub drops
  a project's unused codes when its last session detaches. By default no browser is opened: the agent
  shows the human the link and they open it in any browser they like
  (`ASYNC_PROMPTS_OPEN=1` opens the default browser instead). The same unused
  link is repeated until it is used or expires, so the human never juggles
  several. The fragment never reaches the server, a Referer, or a cache. The
  SPA exchanges the code via `POST /api/session` for the 256-bit session token
  and keeps the token in `sessionStorage`. The token lasts one hub lifetime: it
  is never written to disk, so after the hub restarts a tab gets 401 and shows
  "ask Claude for a new link" (the Gate). Preferences and drafts stay in
  `localStorage` on the stable origin.
  - A code in terminal scrollback, the agent's transcript, `ps` (the `open`
    argv) or browser history is harmless once it is used.
  - Until then, any local process that sees it could use it first. The 2
    hours are a trade-off between that window and giving the human time to
    click. An agent that wanted to answer its own cards could do it through its
    shell anyway, so the link adds no new power there.
- **Auth:** API calls send `Authorization: Bearer`. SSE alone may use
  `?token=`, because EventSource can't set headers; it isn't readable
  cross-origin (no CORS headers). Tokens are compared in constant time.
- **Host must be exactly `127.0.0.1:<port>`**, the port the hub actually
  bound. This defeats DNS rebinding. `localhost` isn't trusted, because
  another local user could bind `[::1]` on the same port.
- **Writes:** `Origin` must match, and cross-site `Sec-Fetch-Site` is
  rejected. The server binds 127.0.0.1 only.
- **Flood control:** a stolen token must not become a context flood or cost
  attack on the agent. Writes go through a token bucket (60 burst, 1/s).
  `clientId` is mandatory over HTTP (idempotent retries). Each thread is capped
  at 500 messages. SSE allows at most 8 streams; HEAD is rejected (it would
  leak a subscriber), and a slow reader is dropped after 64 unflushed events.
  The server allows at most 64 connections, with a 10 s header timeout.
- **Headers:** a strict CSP (`default-src 'self'`; `style-src 'self'`, with
  inline style _attributes_ only for animations). No CDNs: all assets are
  bundled, so the UI works offline. `Cache-Control: no-store` on everything
  except hashed assets. `no-referrer`, `nosniff`, COOP/CORP.
- **Input:** the request body limit is 64 KB; all input is validated with zod.
- **Agent markdown** is rendered with `marked`, then `DOMPurify` (no `style`
  tags or attributes, no forms; links get `noopener noreferrer`). Error
  messages are rendered as text only.
- **On disk:** `~/.asyncPrompts` is `0700`; `state.json`, blobs, `hub.json`,
  the lock and `hub.sock` are `0600`. Another local user can't read or answer
  cards. The socket takes no auth beyond that: any process of the same OS user
  can connect.
- **Residual risk (accepted):** a process running as the _same OS user_ (for
  example the agent's own shell) can read browser storage, the saved cards,
  or the hub's memory. No token scheme defends against that.

## 7. Web UI (`web/`)

React 19, Vite, TypeScript, `motion` for layout and presence animations. The
UI tree:

- **Project list** (`Sidebar.tsx`): every project the hub knows, with its
  state and how many cards need the human; one SSE stream per tab
  (`/api/events?project=<key>`) carries the list and the open project. It
  collapses to a strip; narrow windows show tabs instead.
- **Header:** session name (agent cwd basename), delivery badge, counts,
  priority filter, and settings including the theme (system / light / dark,
  persisted).
- **Sections:** _Needs you_ → _Claude is working_ → _Resolved_ (collapsed).
  Cards animate between sections, using layout animations.
- **Card:** kind badge, title, background, suggestion and impact lines, a
  fold with the evidence and other facts (§7.2), an input that
  fits the kind (textarea / radio / checkbox + other / approve-reject /
  acknowledge), the thread (chat-like, with delivery ticks), and resolution
  controls.
- **Drafts:** each card's unsent input is saved to `localStorage`, keyed by
  session id and item id, and restored after a refresh.
- **Niceties:** ⌘/Ctrl+Enter sends; the tab title shows the _Needs you_ count;
  an optional desktop notification fires when the agent replies;
  `prefers-reduced-motion` is respected.

### 7.1 Rich content and images

- **Markdown pipeline:** marked → DOMPurify, then an enhancement pass over the
  DOM (`web/src/lib/enhance.ts`). Agent markdown keeps exactly one class,
  `language-*` on `<code>`, which selects the highlighter. All other classes,
  ids and `data-*` attributes are stripped.
- **Highlighting:** highlight.js core plus about 30 languages, loaded as a
  separate chunk only when a block names a language. Its output is escaped
  text in `<span class="hljs-*">` elements that our own code adds after
  sanitizing.
- **Diagrams:** a ` ```mermaid ` block is drawn by mermaid, treating the
  diagram text as untrusted:
  - `%%{init}%%` directives and front-matter config are removed, and every
    config key that affects rendering is listed as `secure`, so diagram text
    can't override it.
  - `securityLevel: 'strict'` and SVG text labels (no `<foreignObject>`).
  - The SVG is sanitized again with DOMPurify's SVG profile.
  - Each diagram lives in its own shadow root, and its CSS is adopted only
    there. The page's CSP forbids inline `<style>`, so the CSS is applied as a
    constructed stylesheet, which is CSSOM and not governed by CSP. Because of
    the shadow root, whatever CSS a diagram carries (`classDef`, `style`,
    theme CSS) can only style that diagram. CSP still blocks any `url()`
    fetches.
  - Mermaid's off-screen measuring pass still tries an inline `<style>`. The
    CSP blocks it, which logs one console message and has no visible effect.
  - If a diagram fails to draw, its source is shown instead.
- **Images:** `ask` and `reply` accept `attachments` (file paths).
  - **Roots:** the client's MCP roots when it offers them, else the server's
    cwd, plus the temp folders. `/` and the home directory are never roots.
  - **Path checks:** the path is checked lexically before the filesystem is
    touched, and again after resolving symlinks. A missing file and a
    not-allowed one get the same message, so the error can't be used to probe
    for files.
  - **Reading:** the file is opened with `O_NOFOLLOW|O_NONBLOCK` and checked
    on the open handle (a regular file, owned by us, at most 5 MB), then read
    through that handle with a hard cap.
  - **Type:** sniffed from the bytes (PNG, JPEG, GIF or WebP; never SVG).
  - **Limits:** 6 per message, 12 per call, 50 MB per session.
  - **All or nothing:** a call validates its input before reading any file,
    reads files one at a time, and checks the session budget before storing
    anything. If the post then fails, the stored images are removed, so
    failed calls cost nothing.
  - **Serving:** messages carry the store's own record of each image, never
    metadata the caller supplied. The page fetches the bytes from
    `GET /api/attachments/:id` with its bearer token and shows them as
    `blob:` URLs. The CSP is `img-src 'self' data: blob:`.
- **Copy = what you see:** code blocks are flattened to plain text before
  they're enhanced, so hidden markup can't put unseen commands on the
  clipboard.
- **Sanitizer isolation:** the app and mermaid use separate DOMPurify
  instances, so neither one's hooks apply to the other.
- **Fold:** "More: …" opens the body, attached images and other facts (§7.2);
  the open state is kept per card for the tab.

## 7.2 Self-contained cards

Cards are read later, away from the terminal, by someone who doesn't have the
conversation.

- **Two layers: "cut words, not facts".**
  - **Shown:** the title (the ask as one full sentence), `background` (what this
    is and what is true now), the options with their consequences, and,
    optionally, "Claude suggests" (`recommendation`) and "After you answer" or
    "If approved" (`impact`).
  - **Folded:** behind a toggle that names what it holds ("More: evidence, 3
    other facts"). It contains `body` (code, tables, diagrams), images and
    `other_facts`: every related fact the agent judged not to change the
    answer.
  - The agent's relevance judgement can move a fact down a layer, never
    delete it, because the human may see a connection the agent can't.
- **Where the guidance lives:** in the `ask` description and the field
  descriptions, which hold the layer rule, plain-language rules and two
  examples. The `ask` description and the server instructions each stay under
  Claude Code's 4,096-character cut, and a test checks this.
- **One hard rule:** `background` is required, and a missing or blank one is
  rejected with a message that says what to write. Nothing else is required,
  so a yes/no card stays cheap.
- **Rewrites are safe for the human:**
  - A replaced card keeps its place, rings briefly, and is announced as
    "Claude rewrote".
  - Answers carry the revision they were written against (`thread[0].id`),
    and an answer to an older revision gets a 409.
  - A change of kind, options or `allowOther` bumps `optionsVersion`, so a
    pick in progress is dropped.
  - Images of the old post are freed after the whole batch succeeds, and
    they count toward the budget only once.
- **Patching:** `reply.update` can change any of these fields. An empty
  string or list clears an optional field; `background` can be changed but
  not removed.
- **Soft notes:** cheap string checks run on every card: it repeats the title,
  it refers to "as discussed" or "option B", it names something in the title
  without explaining it, it points at files without quoting them, its options
  have no consequences, the shown part is long, or it uses filler or hedges.
  - Hits are returned as notes in the `ask` result; the card is still posted.
  - Re-posting the same id replaces the card until anything follows the
    original post.
  - There is no readability score: those scores don't predict comprehension.
- **Never pre-selected:** the suggested option is shown as a line, never
  ticked for the human, because defaults bias choices.

## 8. Process & lifecycle

Two kinds of process:

```
 Claude Code A --stdio-- thin MCP A --+  unix socket (JSON lines)
 Claude Code B --stdio-- thin MCP B --+-- ~/.asyncPrompts/hub.sock --- hub
 hook.js (command hook) --------------+                                |
 browser tab ---- http 127.0.0.1:4545 ---------------------------------+
```

- **Thin MCP server** (`src/index.ts`, `src/mcp/relay.ts`), one per Claude
  session. It holds no cards. It registers the same tools, forwards each call
  to the hub, and turns the hub's pushes into channel notifications. stdout
  belongs to MCP, so logs go to stderr.
  - It finds the hub or starts it, detached (`src/hub/spawn.ts`), when Claude
    Code finishes initializing it, then sends `hello` (protocol, its session
    id, pid, parent pid, cwd, delivery mode, name, whether to open the
    browser). Per-session settings travel in `hello`; the hub's own
    `ASYNC_PROMPTS_PORT` and web root come from the session that started it,
    and win until the hub exits.
  - The session id is made once per thin-server process and sent in every
    `hello`, and the hub uses it. If a session with that id is attached right
    now (a reconnect the hub hasn't seen close yet), the latest connection
    wins: the session's link is replaced in place, so it never stops being
    live (no orphaned cards, no revoked launch codes). The old connection is
    closed, its calls in flight are aborted, and answers it never confirmed
    are pushed again on the new one. Its late close doesn't detach the
    session: a session is detached only by the connection that holds it.
  - If the hub dies mid-call, that call fails with "asyncPrompts lost its
    hub; call again." The next call restarts the hub and reattaches under the
    same session id, without restarting Claude, so the session's own cards
    are still its own and their answers are pushed to it again. Live push
    pauses until then.
- **Hub** (`src/hub/main.ts`), one per data dir, logging to `hub.log`.
  - `hub.lock` (pid) makes it a single instance; a lock whose pid is dead, or
    that no hub answers for and is old, is taken over. `hub.json` records
    pid, port, origin, protocol and socket path. On SIGTERM, SIGINT or idle
    exit it saves every project, then removes `hub.json`, `hub.sock` and the
    lock.
  - **Idle exit:** 30 minutes with no session attached and no browser stream
    open. The cards stay on disk.
  - One `Project` per folder (key: a hash of the folder's real path) with its
    own store, inbox and attachments. Two sessions in one folder share it.
- **Socket protocol** (`src/hub/protocol.ts`): one JSON message per line.
  Thin to hub: `hello`, `call`, `cancel`, `pushed` (the push was written);
  hook to hub: `activity`; hub to thin: `reply`, `push`. A line that is not a
  known message closes the connection. `PROTOCOL_VERSION` is an integer,
  bumped only when this protocol changes; the persisted `schema` is separate.
  - A protocol error names the hub's protocol. A client older than the hub is
    told "asyncPrompts was upgraded: restart this Claude Code session." (final
    for that process).
  - A `hello` with a newer protocol makes the hub **retire**, once the
    refusal has been written: it refuses every new `hello`, and shuts down
    (saving) once its last session detaches, at once if none is attached,
    whatever tabs are open. The newer thin server waits up to 3 s for that hub
    to go (its pid exits, `hub.json` names another, or the socket stops
    answering), then starts a new hub and retries the call once, so an upgrade
    with no other session running shows no error. If the old hub is still
    serving, the call names the pid in `hub.json` and asks to restart the
    other Claude Code sessions (or kill that pid); the next call tries again.
  - **Builds:** `npm run build` stamps `dist/build.json`, and each `hello`
    carries that build. A `hello` from a later build of the same protocol makes
    the hub refuse it and **hand over**: it saves and exits at once, since the
    sessions attached now speak the same protocol and reattach to the new hub
    on their next call. The hub reads the page (`dist/web/index.html`) into
    memory at start, so until then it keeps serving the page it started with.
- **Persistence** (`src/hub/persist.ts`): `~/.asyncPrompts/projects/<key>/`
  holds `state.json` (items, threads, delivery state) and `blobs/`
  (attachments), made on the first save or image. Directories `0700`, files
  `0600`. Writes are debounced
  (about 200 ms), atomic (temp file, fsync, rename) and flushed on exit; a
  failed write is retried and reported in `hub.log`. Resolved cards older than
  30 days are pruned on load, with their images. `ASYNC_PROMPTS_HOME` moves
  the whole directory.
  - A `state.json` that is corrupt, has an unknown `schema`, or holds cards
    without the shape the hub relies on is never rewritten. The project loads empty and read-only, and every tool says
    "asyncPrompts can't read its saved cards for this folder (see hub.log)".
- **MCP ownership:** each ordinary card records the session that posted it (or adopted
  it). An answer is pushed only to that session, so it never lands in a
  conversation that didn't ask. If the owner is gone, the card is an orphan:
  its answer waits, and a session adopts it when it replies on the card (or
  sets its status or resolves it) or calls `get_updates`. Only a change that
  succeeds adopts. `ask` never adopts: re-posting another session's id is a
  `conflict`. A card owned by another live session can't be changed (a
  `conflict` that points at `list_items`, which shows every card, marked
  "asked by another session" or "asked by an earlier session"). The page
  marks an orphan's undelivered answer: "Waiting: the session that asked is
  gone. Tell Claude: check asyncPrompts".
- **Browser token:** one per hub process (§6), so it is gone with the hub.
- **Stopping it:** find the pid in `~/.asyncPrompts/hub.json` and `kill <pid>`
  (SIGTERM saves and cleans up). Otherwise it exits on its own (idle exit).
- On stdin close or SIGTERM a thin server exits; closing its socket detaches
  the session in the hub.

### 8.1 OMP decisions

The OMP entry point negotiates decision channel 1 on the local socket.
The MCP protocol stays at version 2 so existing clients can share the hub.
An OMP client must supply its session and branch marker, not just the visible owner ID.
An incompatible client cannot use MCP calls as a fallback for a bound question.

The hub assigns each form a card ID. Two sessions can use the same local question ID.
The first post in the active thread identifies the revision.
To replace an open form, supply that revision. The hub keeps the old thread with its original form.
The `post`, `clarify`, `reply`, `submit`, `withdraw` and `receipt` commands do not use rendered Markdown.
The question tools can post, reply or withdraw. They cannot submit an answer.

The hub accepts typed answers at `POST /api/p/:key/items/:id/submissions`.
Send `revision`, `clientId`, `answers` and an optional `note`.
Each answer identifies its field with `fieldId`.
The value is one option ID, an array of IDs, text or a number.
Use `other` for a custom choice, `note` for a field note and `optionNotes` for notes keyed by option ID.
The hub checks the entire group before it saves any answer.
The first valid submission wins. The same submission with the same client ID returns the original result.
Use the existing `messages` route with text, revision and client ID for clarification.
The OMP tool posts one existing card per decision.
For single or multiple choices, the hub converts the browser choice payload into the same submission as the terminal.
Text without a choice stays in the discussion.
For a free-text question, only **Send answer** uses the submissions route.
The normal reply and its keyboard shortcut never submit a free-text decision.
The OMP tool does not offer grouped fields, numeric controls or per-option notes.

An OMP route binds a session ID to a marker in its active branch.
Another session in the same project cannot adopt these cards.
Tree navigation starts a new route to prevent a late answer from reaching a different branch.
The extension restores the current marker when a session resumes.

The hub saves each change to a bound card before it notifies the browser or the session.
If the write fails, the hub rejects the change.
Files with structured forms use disk schema 2 so older hubs refuse to rewrite them.
The hub also reads schema 1 files. Projects with no structured forms retain schema 1.
An unconfirmed answer is not eligible for automatic cleanup.

The hub marks a delivery attempt before it sends the event.
The extension sends a decision to a busy OMP session at a step boundary or requests a new turn when idle.
It checks the original branch for the custom message with the matching event ID.
This receipt confirms a session entry, not that the model acted on the decision.
If the receipt does not arrive, the hub does not automatically repeat the event.
On reconnect, the extension checks the card ID and event ID in the original branch before it confirms an earlier attempt.

## 9. Quality

- **Unit** (vitest): store and resolution protocol, inbox and delivery,
  formatting.
- **Integration:** the HTTP app via `app.request`, and the MCP server via an
  SDK `Client` + `InMemoryTransport` (asserting channel notifications).
- **E2E** (Playwright, using the installed Chrome): a scripted fake agent
  drives the real server, and the browser answers.
- **Lint/format:** Biome. **Types:** `tsc --noEmit` for server and web.
- **CI:** `npm run ci` runs all of the above. GitHub Actions runs it on every
  pull request, and a `pre-push` hook runs it locally.
- `npm run demo` runs a scripted agent against the real server, for trying the
  UI and for capturing README media (`npm run media`).
