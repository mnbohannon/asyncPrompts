<div align="center">

# asyncPrompts

### Your agent just threw 10 questions at you?

Stop scrolling back through chat to find what it asked. With asyncPrompts, each topic
gets its own card: answer at your pace, switch topics freely, and pick up right where
you left off.

A local web inbox for OMP, [Claude Code](https://claude.com/claude-code) and other MCP clients.

<img src="https://raw.githubusercontent.com/ankitkumar746/asyncPrompts-media/681dd6555937b5bca697b75f90e2e19fdc417988/topics.gif" alt="Opening one topic and asking Claude to explain, switching to another topic and picking an option, then coming back to find Claude's answer inside the first card and resolving it" width="860" />

</div>

### OMP: non-blocking questions

Build this fork and load its extension in an interactive OMP session.
You do not need a separate question plugin or MCP server.
Use Node.js 20.11 or later and OMP 19.5.1.

From the checkout on macOS (zsh) or Linux (bash):

```sh
npm ci
npm run build
omp -e "$PWD/dist/server/omp/index.js"
```

Ask OMP to use `ask_async` for each decision and continue independent work.
The tool returns a card ID and revision after the hub saves the question.
Use `single_choice` (default), `multi_choice` or `question` for free text.
For a choice, supply two or more options with stable IDs.
Set `allowOther` to accept a custom choice.
Name the work that must wait in `blockedWork` and other available tasks in `independentWork`.

Open `/questions` in OMP or `/questions web` for the browser.
In the terminal, select a question and choose an answer or **Ask for details**.
For multiple choices, toggle the options and select **Review selections**.
Add an optional note and confirm the answer.
Escape cancels the current input without approval.

In the browser, use **Send reply** or **Send reply only** to ask for details without a decision.
OMP can reply in the card with `question_update`.
For free text, select **Send answer** to submit a decision.
The keyboard shortcut on a free-text card sends a reply, not a decision.
For choices, select the options, add an optional note and send the choice.
The first valid answer in either interface closes the card.
The inbox does not replace permission prompts.

Use the hub and OMP extension from the same build.
The hub can read older cards. Older builds cannot read a project after it saves a structured form.
Use the same OMP session and branch to recover an answer.
Another session in the same folder cannot take it over.

The browser and terminal use the same local hub.
If the hub stops, the extension tries to reconnect to the same store.
If the connection fails, keep dependent work on hold and use `/questions` to reconnect.
For a new browser link after a restart, use `/questions web`.
**Recorded by OMP** means the original session recorded the message, not that the agent finished the task.
If the receipt is unconfirmed, check the original conversation before you act.
The extension does not automatically repeat an uncertain submission.
To disable it, start OMP without the extension.
Keep the hub data directory for recovery. Use a build that supports its saved file version.

### Quick start

```bash
git clone https://github.com/ankitkumar746/asyncPrompts.git && cd asyncPrompts
npm ci && npm run build
claude mcp add --scope user asyncPrompts -- node "$(pwd)/dist/server/index.js"

# A short command for Claude with live delivery (bash: use ~/.bashrc)
echo "alias claude-ap='claude --dangerously-load-development-channels server:asyncPrompts'" >> ~/.zshrc
source ~/.zshrc
claude-ap
```

Then ask Claude: _"Plan the checkout feature and ask me whatever you need via asyncPrompts."_
It replies with a link to your cards. Needs Node.js 20.11+ and Claude Code 2.1.80+;
details in [Setup](#setup-claude-code).

---

## The problem

A Claude Code session rarely has just one thing for you. It has a design
question, a choice between two libraries, a change to approve and a result to
check, all at once. In the chat they share one scroll:

- You answer two, go on a tangent about the third, and the last two get buried.
- "I don't understand question 3" turns into a long back-and-forth, and the
  context for questions 4 and 5 scrolls out of view.
- You can't come back to a topic later without digging for it.

## How asyncPrompts works

1. **Every topic becomes a card.** Claude posts its questions, choices,
   suggestions and results to a page on your machine, then **keeps working**.
2. **Each card is its own thread.** Ask "why?" in one card and Claude answers
   **inside that card**. Everything about that topic stays in one place.
3. **Jump between topics freely.** Answer in any order, leave one half-done,
   come back later. Each answer reaches Claude **the moment you send it**.
4. **Done means both of you agree.** Either side can say "this is resolved";
   the card closes when the other agrees, and you can always reopen it.

## Features

### Every project on one page

<img src="https://raw.githubusercontent.com/ankitkumar746/asyncPrompts-media/681dd6555937b5bca697b75f90e2e19fdc417988/projects.gif" alt="Switching between three projects in the sidebar, collapsing it to a strip, and switching between light and dark themes" width="860" />

- Each folder Claude works in is listed with its state and how many cards need you.
  Pin projects to the top, and reorder them by dragging, ⌥↑ / ⌥↓, or the ⋯ menu.
- The bar at the bottom sends Claude something new (a task, a change of plan) without a card. Its replies show in the panel above the bar. It goes to the most recently active Claude session in the folder, or the one you pick; it needs live delivery.
- Ended sessions stay listed and answerable; answers wait for the next session.
- Collapse the list to a strip. Light and dark themes.

### Cards you can answer cold

<img src="https://raw.githubusercontent.com/ankitkumar746/asyncPrompts-media/681dd6555937b5bca697b75f90e2e19fdc417988/rich.gif" alt="Opening More on a suggestion to show highlighted SQL with a copy button and a sequence diagram, then a results table" width="860" />

- The question, a short background and what each option leads to are always
  shown. Evidence is one click away under **More**.
- Tables, highlighted code, [Mermaid](https://mermaid.js.org) diagrams and screenshots.
- Copy any message, or a whole card's conversation as Markdown.

### Stay on top of many cards

<img src="https://raw.githubusercontent.com/ankitkumar746/asyncPrompts-media/681dd6555937b5bca697b75f90e2e19fdc417988/focus.gif" alt="Filtering to P1 cards, opening one, viewing it full screen and returning" width="860" />

- Claude marks each card P1–P3 (with a reason); your own priority wins.
  Filter by priority, or pin a card to the top.
- Cards fold to one line while Claude works on them. New cards arrive folded
  (a header button switches that off); each section has Fold all / Unfold all.
- Open any card full screen; summarize a long thread into one message.

<details>
<summary><b>And the small things</b></summary>

- Rename a card for yourself; your name survives Claude rewriting it.
- Hide a long list of options to one line, so the conversation gets the room.
- A long thread scrolls inside its card and follows Claude's newest message.
- Drafts are saved as you type; a refresh never loses anything.
- Delivery ticks show whether Claude has actually seen your answer.
- ⌘/Ctrl + Enter sends. Optional Claude Code look (monospace) for Claude's words.
- Narrow windows show the projects as tabs.
- Runs only on your machine (`127.0.0.1`), behind a one-time login link.

</details>

## Setup (Claude Code)

**Requirements:** Node.js 20.11+ and Claude Code 2.1.80+ (for live delivery).

```bash
git clone https://github.com/ankitkumar746/asyncPrompts.git
cd asyncPrompts
npm ci
npm run build

# Register it with Claude Code for all your projects
claude mcp add --scope user asyncPrompts -- node "$(pwd)/dist/server/index.js"
```

Start Claude Code with **live delivery** turned on:

```bash
claude --dangerously-load-development-channels server:asyncPrompts
```

To skip typing the flag every time, add a short alias to your shell (zsh shown;
for bash use `~/.bashrc`), then start Claude with `claude-ap`:

```bash
echo "alias claude-ap='claude --dangerously-load-development-channels server:asyncPrompts'" >> ~/.zshrc
source ~/.zshrc
```

It's a separate name on purpose: aliasing `claude` itself would put the flag in
front of every `claude` command, including `claude mcp …`.

Then ask Claude something that needs your input, for example _"Plan the
checkout feature and ask me whatever you need via asyncPrompts."_ Claude
replies with a link; open it in any browser to see the cards. The link works
once, within 2 hours. If it expires, you close the tab, or asyncPrompts has
restarted since, the page says so: ask Claude for a new asyncPrompts link.

asyncPrompts runs as one background process (the **hub**), started by the
first Claude Code session that loads asyncPrompts and shared by every later
one. It keeps every folder's cards on disk, so they
survive restarting Claude Code, reconnecting, restarting the hub and
rebooting. The page stays at `http://127.0.0.1:4545`, so its theme,
notification settings and drafts are kept too. One page lists every project
folder in a sidebar; the selected one is in the address (`#/p/<key>`), so a
reload or a bookmark keeps it.

> **Why the long flag?** Answers are pushed into your Claude session as they
> arrive, using Claude Code's [channels](https://code.claude.com/docs/en/channels)
> feature. Channels are a research preview, and custom ones need this flag.
> **Without the flag everything still works**: Claude just sees your answers the
> next time it checks in, rather than instantly. The badge at the top of the page
> always shows which mode you're in.

### Recommended: let asyncPrompts know when Claude is busy

Claude Code treats a live answer that arrives **while Claude is in the
middle of a task** as "not from your user", so it won't act on an approval
sent then (for example "deploy"). With a few Claude Code hooks, asyncPrompts knows
when Claude is busy, holds your answers, and delivers them the moment Claude
finishes. They then arrive as a fresh turn that Claude trusts.

```bash
npm run build           # once: the hooks run dist/server/hook.js
npm run hooks:install   # adds the hooks to ~/.claude/settings.json (original kept)
```

The hooks are silent command hooks (`node …/dist/server/hook.js busy|idle "$PPID"`)
that tell the hub which session is busy. They replace the older `mcp_tool`
hooks: if you installed those, run `npm run hooks:install` again to upgrade.
Hooks don't see the MCP server's environment, so if you set
`ASYNC_PROMPTS_HOME`, set it when you run `hooks:install` too: its path is
written into the hook command (run the installer again if it changes).

Restart running Claude Code sessions afterwards. While Claude is busy, the badge
says **Claude is busy** and your sent cards say **Queued**. If Claude looks
stuck, click **Deliver now** on the card. Do this after pressing Esc: Claude Code
runs no hook when you interrupt, so otherwise answers wait up to 15 minutes.
To undo, run `npm run hooks:install -- --remove` (it clears both forms).

### Optional: context and plan usage in the project list

Claude Code passes each session's context use, its cost estimate and, on Pro,
Max and Ultra plans, your 5-hour and 7-day limits to its status line command.
With asyncPrompts' status line installed, each project row shows how full its
sessions' context is, and the foot of the project list shows your plan usage
(or, with an API key, a list-price cost estimate).

```bash
npm run build                 # once: it runs dist/server/statusline.js
npm run statusline:install    # sets statusLine in ~/.claude/settings.json (original kept)
```

Your own status line keeps working: its command is saved in
`~/.asyncPrompts/statusline.json` and run with the same input, and its output is
printed unchanged. `npm run statusline:install -- --remove` puts it back. The
numbers update with each Claude message, so the page shows how old they are.
Plan limits appear after Claude's first reply in a session.

### If Claude goes quiet

Without live delivery, an idle Claude can't be woken: it sees your answers only
the next time it calls asyncPrompts. This happens, for example, when you press
Esc while it is waiting. Nothing is lost. The page says so ("Sent. Claude hasn't
seen it yet"), and you just tell Claude in your terminal: _"check asyncPrompts"_.

| What happens                   | Your cards and answers                        | Claude                                                                      |
| ------------------------------ | --------------------------------------------- | --------------------------------------------------------------------------- |
| Laptop sleeps                  | kept; the page reconnects                     | carries on                                                                  |
| You press Esc while it waits   | kept                                          | idle until you message it, or until your next answer if live delivery is on |
| Claude Code exits or restarts  | kept on disk; ask the new session for a link  | a new session in the same folder finds them with `list_items`               |
| The hub restarts or you reboot | kept on disk; an open tab asks for a new link | the next tool call restarts the hub; its own cards are still its own        |

### Try it without Claude

```bash
npm run demo
```

This opens the UI with a scripted "agent" that posts sample cards and replies
to you, so you can play with every feature.

## What the agent can do

asyncPrompts gives the agent eight tools. It learns how to use them from the
server's built-in instructions.

| Tool          | What it does                                                                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ask`         | Post one or more cards, optionally with images. Returns immediately: the agent keeps working. Re-posting an id replaces the card until you reply. |
| `reply`       | Reply inside a card (for example to clarify), optionally with images, and update its text or options. With a status, it is a progress update.     |
| `set_status`  | Mark a card working, on hold, or blocked by another card, so it waits under "Claude is working" instead of "Needs you".                           |
| `summarize`   | Answer your Summarize press on a card with one summary of its conversation; the older messages then fold away (or go, per your setting).          |
| `resolve`     | Propose, accept or decline closing a card, or reopen one.                                                                                         |
| `get_updates` | Fetch answers it hasn't seen yet. Can wait for one (the fallback when live delivery is off).                                                      |
| `list_items`  | Re-read every card after a long session.                                                                                                          |
| `ui_link`     | Give you the page's link again, for example if you closed the tab or the link expired.                                                            |

Card types: **question** (free text), **single choice**, **multiple choice**
(optionally with "Other"), **suggestion** (approve or reject) and **result**
(acknowledge or comment).

A card you have read can be folded to one line with the chevron in its
corner. It stays folded until you open it, even when Claude replies: the row
then says "New from Claude". New cards in "Needs you" start folded, with a
blue dot until you open them, and show a line of their background; the rows
button in the header makes them start open instead. "Fold all" on a section
folds (or opens) every card in it. On a choice card, options you picked in an
earlier answer are marked "✓ answered", so what is left stands out.

## Where your cards live

Cards are saved under `~/.asyncPrompts/projects/<key>/` (`state.json` plus
attachments), owner-only (`0700` folders, `0600` files). A folder's directory
is made when its first card is saved. Resolved cards are
dropped after 30 days, or at once with **Clear resolved cards** in the project's
⋯ menu. **Remove project…** (offered once no session is connected, after a
confirmation) deletes the folder's cards, open ones included, and its
directory. **Rename…** in the same menu gives the project a name of your own,
saved in its `state.json` (the folder itself isn't touched; a blank name goes
back to the folder's). `ASYNC_PROMPTS_HOME` points asyncPrompts at another folder; existing cards
aren't moved.
If a folder's `state.json` can't be read, Claude says so ("asyncPrompts can't
read its saved cards for this folder (see hub.log)") and the file is left
untouched. The hub logs to `~/.asyncPrompts/hub.log`.

An answer is pushed live only to the session that posted the card. If that
session is gone, the answer waits until a session in the folder picks the card
up (by replying on it, or by calling `get_updates`). The card then says
"Waiting: the session that asked is gone. Tell Claude: check asyncPrompts".

### Stopping the hub

Its pid is in `~/.asyncPrompts/hub.json`:

```bash
kill <pid>    # SIGTERM: it saves every project and cleans up
```

It also exits by itself 30 minutes after the last session closes, if no tab
is open. Your cards stay on disk; the next session starts a new hub.

### Upgrading

1. Pull and rebuild: `git pull && npm ci && npm run build`.
2. Run `npm run hooks:install` again (it updates the hook command).
3. Start (or restart) a Claude Code session. Its first asyncPrompts call
   replaces the running hub, no `kill` needed; sessions already open move to
   the new hub on their next call. Until then the old hub keeps serving the
   page it started with, so nothing breaks mid-build. If the socket protocol
   changed, old sessions can't use the new hub: the old hub stays until they
   close, and a session still on the old version says "asyncPrompts was
   upgraded: restart this Claude Code session."
4. Open tabs belong to the old hub: ask Claude for a new link.

## Known limitations

- **One project per folder.** Sessions in the same folder share a project in
  the sidebar.
- **A `#card=` address doesn't name the project.** It only works in a tab
  already showing that project.
- **Live push pauses if the hub dies.** Until Claude's next asyncPrompts tool
  call restarts it, answers wait ("Claude hasn't seen it yet"); they aren't
  lost. The session then reattaches under the same id, so answers on its own
  cards are pushed to it again.
- **Tabs don't survive a hub restart.** The page's token lasts one hub
  lifetime, so after a restart (or 30 idle minutes) ask Claude for a new link.
- **The first session decides the port and web root.** The hub keeps the
  `ASYNC_PROMPTS_PORT` and `ASYNC_PROMPTS_WEB_ROOT` of the session that
  started it, until it exits.
- Hooks pair with a session by Claude's pid, or by folder if only one session
  is there. With two sessions in one folder and an unmatched pid, a hook is
  ignored.

## Configuration

Set these as environment variables, for example
`claude mcp add … -e ASYNC_PROMPTS_PORT=4600 -- node …`. The port, home and web
root are the hub's, so the first session that starts it decides them;
`ASYNC_PROMPTS_DELIVERY`, `_OPEN` and `_SESSION_NAME` apply per session.

| Variable                     | Default           | Meaning                                                                                                                       |
| ---------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `ASYNC_PROMPTS_DELIVERY`     | `auto`            | `auto` (push, and fall back if not confirmed), `channel` (trust push), `poll` (never push)                                    |
| `ASYNC_PROMPTS_PORT`         | `4545`            | Port of the hub's web server. If taken, a random port is used (warning in `hub.log`). The session that starts the hub decides |
| `ASYNC_PROMPTS_HOME`         | `~/.asyncPrompts` | Data directory: cards, socket, log                                                                                            |
| `ASYNC_PROMPTS_OPEN`         | `0`               | Set to `1` to open your default browser automatically instead of getting a link                                               |
| `ASYNC_PROMPTS_SESSION_NAME` | folder name       | Label shown at the top of the page                                                                                            |

## Security

The page can put text in front of your agent, so it's locked down:

- It listens on `127.0.0.1` only, and requests must come from that exact
  address and origin. This blocks DNS-rebinding and cross-site requests.
- You open the page through a **single-use link code** for one project that
  expires after 2 hours. It is swapped for a session token, which never
  appears in your history or in any process listing. The token lasts one hub
  lifetime and lives in the tab's `sessionStorage`; it is never saved to disk.
- The data folder and the hub's socket are owner-only, so other local users
  can't read or answer your cards.
- A strict Content-Security-Policy is in place, with no third-party scripts or
  fonts; everything is bundled. Agent-written Markdown is sanitized.
- Rate limits and size caps stop a leaked token from flooding your agent.

Details: [`docs/ARCHITECTURE.md` §6](docs/ARCHITECTURE.md#6-http--ui-transport-srchttp).
To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Development

```bash
npm ci
npm run demo       # API + scripted agent on :4545
npm run dev:web    # Vite dev server with hot reload, proxied to :4545
npm run ci         # lint → typecheck → tests → build → e2e (all local)
npm run media      # record the README GIFs into .media/ to review
npm run media:publish  # push them to the asyncPrompts-media repo
```

The end-to-end tests and media capture use your installed **Google Chrome**
(no browser download) and `ffmpeg` for the GIFs.

GitHub Actions runs `npm run ci` on every pull request, and a `pre-push` hook
runs it locally. See [CONTRIBUTING.md](CONTRIBUTING.md) and the architecture
in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## License

[Apache License 2.0](LICENSE). Contributions are accepted under the same
licence, with a [sign-off](CONTRIBUTING.md#licence-and-sign-off) on each commit.
