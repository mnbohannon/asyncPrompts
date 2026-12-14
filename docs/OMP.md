# asyncPrompts for OMP

This fork adds non-blocking questions to OMP (oh-my-pi).
The OMP extension gives the agent the tools `ask_async` and `question_update`, and you get the command `/questions`.
You answer in the browser inbox or in the OMP terminal.
The agent continues independent work while a question is open.
You do not need a separate question plugin or MCP server.

The design is in [ARCHITECTURE.md, section 8.1](ARCHITECTURE.md#81-omp-decisions).

## Supported versions

| Component        | Supported                                    | Tested                |
| ---------------- | -------------------------------------------- | --------------------- |
| Node.js          | 20.11 or later (`engines` in `package.json`) | 26.14.0               |
| OMP              | 19.5.1                                       | 19.5.1                |
| Browser          | A current browser                            | Google Chrome 158     |
| Operating system | macOS and Linux                              | macOS 27.2.1 on arm64 |

- The extension works only in an interactive OMP session (TUI) with a user interface, in the main agent.
  It does not work in print mode, RPC mode or a subagent.
- Other OMP versions are not tested.
  After an OMP update, run the [acceptance check](#acceptance-check) before you depend on the extension.
- Other browsers and Linux are not tested with OMP cards.

## Setup

### Load the extension from a checkout

Use this procedure for development.
Run the commands in the checkout, on macOS (zsh) or Linux (bash).

1. Install the dependencies: `npm ci`
2. Build the fork: `npm run build`
3. Start OMP with the extension: `omp -e "$PWD/dist/server/omp/index.js"`

### Load the extension from the package archive

Use this procedure to test the package as a user gets it.
Run the commands on macOS (zsh) or Linux (bash).

1. In the checkout, build the fork: `npm run build`
2. Make the package archive in a new folder: `npm pack --pack-destination ~/async-prompts-package`
3. Go to that folder: `cd ~/async-prompts-package`
4. Install the archive: `npm install ./async-prompts-1.0.0.tgz`
5. Start OMP with the extension: `omp -e "$PWD/node_modules/async-prompts/dist/server/omp/index.js"`

The `omp.extensions` field in `package.json` names the extension file of the package.

### Load the extension in each session

Add the full path of the extension file to the `extensions` list in `~/.omp/agent/config.yml`:

```yaml
extensions:
  - /path/to/async-prompts/dist/server/omp/index.js
```

The built-in `ask` tool stays available.
The extension tells the agent to use `ask_async` for decisions.
Keep `ask.enabled` set to `true` if you want a blocking question for urgent cases.

### Settings

| Environment variable | Default           | Effect                                                                                                              |
| -------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------- |
| `ASYNC_PROMPTS_HOME` | `~/.asyncPrompts` | The hub data folder: questions, answers, `hub.json`, `hub.log` and the socket.                                      |
| `ASYNC_PROMPTS_OPEN` | `0`               | Set `1` to open the browser inbox when a question arrives. Otherwise OMP shows a link.                              |
| `ASYNC_PROMPTS_PORT` | `4545`            | The port of the browser inbox. If the port is in use, the hub uses a random port and writes a warning in `hub.log`. |

## Use

1. The agent posts a question with `ask_async`.
   The tool returns a card ID and a revision after the hub saves the question.
   The tool does not wait for an answer.
2. The card type is `single_choice` (default), `multi_choice` or `question` (free text).
   A choice card has two or more options with stable IDs.
   With `allowOther`, you can give your own choice.
3. `blockedWork` names the work that waits for the answer.
   `independentWork` names work that the agent can do now.
4. Answer in one of the two interfaces:
   - In OMP, type `/questions`, select the question and select an answer or **Ask for details**.
     For multiple choices, toggle the options and select **Review selections**.
     Add a note if necessary and confirm the answer.
     Escape cancels the input and sends nothing.
   - In the browser, type `/questions web` in OMP to get the link.
     Select the options or type the answer, add a note if necessary and send the answer.
     On a free-text card, select **Send answer** to send a decision.
     The keyboard shortcut on a free-text card sends a reply, not a decision.
5. To ask for details without a decision, select **Send reply** or **Send reply only** in the browser.
   The agent replies in the same card with `question_update`.
   A reply and a withdrawal are never decisions.
6. The first valid answer in either interface closes the card.
   A later answer from the other interface gets a conflict, and the first answer stays.
7. The extension delivers the answer only to the session and branch that asked.
   An idle session starts a new turn.
   A busy session gets the answer beside the current turn.

The inbox does not replace permission prompts.
Silence, a draft, a recommendation and a withdrawal are not answers.

## Delivery status in the browser

| Status                             | Meaning                                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------------------ |
| **Saved. Waiting for OMP**         | The hub saved the answer. The session that asked is not connected.                               |
| **Saved. OMP receipt unconfirmed** | The hub sent the answer to OMP, but OMP did not confirm the receipt.                             |
| **Recorded by OMP**                | The session that asked recorded the answer. This does not mean that the agent finished the work. |

## Recovery

| Symptom                                                                                            | Cause                                                           | Action                                                                                                                                                                                                             |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| OMP shows "asyncPrompts disconnected. Work that needs an answer must wait."                        | The hub stopped and the extension could not start a new hub.    | Type `/questions` to start the hub again. If it fails, read `hub.log` in the hub data folder.                                                                                                                      |
| The hub process stopped, and OMP shows no message.                                                 | The extension started a new hub with the same data.             | No action. Answers that you saved during the outage arrive one time.                                                                                                                                               |
| The browser tab shows an alert that asks for a new asyncPrompts link.                              | The hub started again. The old link is not valid.               | Type `/questions web` in OMP and open the new link. Your drafts stay in the browser.                                                                                                                               |
| A card shows **Saved. Waiting for OMP**.                                                           | The session or branch that asked is not active.                 | Go back to the same OMP session and branch. The answer then arrives one time. Another session in the same folder cannot take the answer.                                                                           |
| A card shows **Saved. OMP receipt unconfirmed**, or OMP warns "Unconfirmed asyncPrompts delivery". | OMP got the answer, but the receipt did not arrive.             | Read the original conversation before you do the work again. The extension does not send the answer again. When the session connects, the extension confirms the receipt from a matching entry in the same branch. |
| The browser does not accept your answer, and the card shows a different answer.                    | The other interface answered first.                             | No action. The first answer stays.                                                                                                                                                                                 |
| The hub stops after a long time with no activity.                                                  | The hub stops after 30 minutes with no session and no open tab. | No action. The next question or `/questions` starts it again.                                                                                                                                                      |

Use the hub and the OMP extension from the same build.

## Rollback

1. Remove the extension from OMP.
   Remove the `-e` option, or remove the entry from the `extensions` list in `~/.omp/agent/config.yml`.
2. Start a new OMP session.
   The built-in `ask` tool stays available.
3. Keep the hub data folder.
   Open questions and saved answers stay there.
   Without the extension, OMP does not get these answers.
4. If you go back to an older asyncPrompts build, keep this limit in mind:
   a project with an OMP card uses disk schema 2.
   An older hub opens such a project read-only and shows no cards.
   It does not change the file.
   Projects without OMP cards keep schema 1.
5. To stop the hub now, send `SIGTERM` to the process ID in `hub.json` (macOS zsh or Linux bash):

   ```sh
   kill "$(node -p 'require(process.env.HOME + "/.asyncPrompts/hub.json").pid')"
   ```

   If you set `ASYNC_PROMPTS_HOME`, use that folder instead of `~/.asyncPrompts`.

## Acceptance check

`npm run acceptance:omp` runs the live acceptance check of the OMP integration.
It needs OMP on the PATH (or `OMP_BIN`), Google Chrome and `python3`.
It builds the fork and installs the package archive in a temporary folder.
It starts a real interactive OMP session with the installed extension, a scripted model and a separate hub.
It does not change OMP settings or the default hub data.

The check does these steps with synthetic data:

1. The model posts a free-text question and a multiple-choice question with different dependent work.
   It does independent work before you answer either question.
2. In Chrome, the check types a draft on the first card and selects an option on the second card.
   While a tool runs, it asks for details with **Send reply only**.
   The tool finishes, and the model replies in the same card.
   The draft and the selection stay, and neither card closes.
3. The check sends the second choice with a note.
   Only the work of the second decision runs.
4. The check closes Chrome and stops the hub process.
   The extension starts a new hub with the same data.
5. In the terminal, the check answers the first question with `/questions` and a note.
   The first task runs.
   Each card has one submission and one receipt, and there is one question store.

The check prints `READY`, `FAILED` or `TIMEOUT` with the elapsed time for each step.
At the end, it prints the result and the versions of Node.js, OMP, Chrome and the package.
If the check fails, it keeps its temporary folder and the terminal output, and prints the folder path.

The model is scripted.
The check shows delivery, order and recovery.
It does not show that an unscripted model always chooses `ask_async`.

## Automated tests

| Case                                                                                           | Tests                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An answer that you save while the session is away arrives one time when the session comes back | `src/hub/protocol.test.ts`: "delivers an offline answer only when its owner returns". `src/omp/index.test.ts`: "keeps an offline answer with the original session, including after extension restart".                                                                                                                                                  |
| A hub outage while the extension runs                                                          | `src/omp/index.test.ts`: "reconnects after a hub outage to the same store and delivers an answer saved meanwhile once" and "reports a hub that does not come back and reconnects through /questions".                                                                                                                                                   |
| A disconnect after a submission, before the receipt                                            | `src/hub/protocol.test.ts`: "persists uncertain pushes through a hub restart and reconciles only an exact receipt". `src/omp/index.test.ts`: "confirms a lost receipt only from a matching entry on the restored branch". `e2e/omp.spec.ts`: "a hub restart keeps an OMP answer, a draft and an unconfirmed receipt, and the old tab needs a new link". |
| A duplicate event                                                                              | `src/core/forms.test.ts`: "treats a retry with the same client id and answers as a duplicate". `src/omp/index.test.ts`: "requires a matching journal event, not a send call, and respects an explicit stop".                                                                                                                                            |
| An old browser tab                                                                             | `e2e/omp.spec.ts`: "a browser submission that a terminal answer overtakes is refused, and the terminal answer stays" and "a revised card invalidates a draft and a terminal decision closes the open browser card". `e2e/hub.spec.ts`: "an open tab after a hub restart shows the gate asking for a new link".                                          |
| A terminal answer and a later browser answer                                                   | `src/omp/index.test.ts`: "refuses a browser submission after a terminal answer and keeps the terminal answer".                                                                                                                                                                                                                                          |
| A busy session                                                                                 | `src/omp/index.test.ts`: "delivers a decision to a busy session beside the current turn".                                                                                                                                                                                                                                                               |

## Checks in this fork

This fork has no CI.
GitHub Actions is off in the repository settings, so `.github/workflows/ci.yml` does not run.
The README and the pull request template come from upstream and say that GitHub Actions runs `npm run ci`.
That is not true for this fork.

The `pre-push` hook runs `npm run ci` on your computer before each push.
Do not push with `--no-verify` unless you record the reason in the pull request.
Run `npm run acceptance:omp` before a merge that changes the OMP extension.

### Decision: no CI for this fork

Mat decided this on 2026-12-13.
The agent turned off GitHub Actions in the repository settings on the same day.

- Reason: Mat does not want CI for this fork.
  The `pre-push` hook already runs the full check on the computer that pushes.
- `ci.yml` stays in the fork.
  If the fork deletes it, each upstream merge can get a conflict.
- Revisit if other people send pull requests to the fork, or if a change gets to `main` without the full local check.
