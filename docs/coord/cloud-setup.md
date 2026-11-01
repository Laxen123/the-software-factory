# Setting up Anthropic cloud environments

This guide is for someone who has never used Claude Code in the cloud. It walks you from zero to a
scheduled cloud session that picks up and lands plans on its own. It covers three things:

1. The pieces: what a cloud environment, a cloud session and a routine are.
2. The setup: connecting the repository, creating an environment, and picking its network level.
3. The tokens: where they live, how they get into the cloud, and how to change them safely.

Everything here is optional. The kit works fully on your own machine. Do this only if you want
plans to run while you are away.

For how a cloud session behaves once it runs (which plans it may take, the heartbeat, the escape
hatch), read [`cloud-drains.md`](cloud-drains.md). This guide only covers the setup.

## The pieces

**A cloud session** is a Claude Code session that runs on a computer Anthropic manages, not on
yours. You start and watch it at [claude.ai/code](https://claude.ai/code). It clones your
repository from GitHub, does its work, and pushes branches back. It keeps running when you close
your laptop.

**A cloud environment** is the saved setup a cloud session runs in. It holds three things:

- the **network level**: which internet hosts the session may reach;
- the **environment variables**: names and values the session can read, like a token;
- an optional **setup script** that installs tools before the session starts.

An environment belongs to one claude.ai account. If you use more than one account, each account
needs its own environment, with its own variables. Every session and routine you start on an
account runs in one of that account's environments.

**A routine** is a saved prompt that starts a new cloud session for you. It can run on a schedule
(for example every night), when you press a button, or on a GitHub event. A one-off cloud session
is one you start by hand and type into. A routine is the same kind of session, started for you,
with the same prompt every time. Routines are what make a cloud drain run on its own.

## Letting Claude do the website steps

Most steps below happen on the claude.ai website: connecting the repository, creating the
environment, finding its id, and creating a routine. You can click through them yourself, or let a
local Claude Code session drive the browser for you. Either of these browser tools works:

- **Claude in Chrome**: the Chrome extension. It drives a Chrome window you are already signed
  into.
- **Chrome DevTools**: the Chrome DevTools MCP server. It drives a Chrome started with a remote
  debugging port, such as the separate Chrome profile from step 4a.

One rule holds whichever tool you use: **the session never types, pastes or reads a token value.**
Do not let it open the environment's variables box to read or fill it, and do not let it take a
page snapshot while that box is open, because the snapshot would copy every value into the
session's transcript. Getting values into the box is the sync script's job (step 4), which runs as
a plain program outside any session.

## Step 1: Connect the repository

A cloud session clones your repository from GitHub, so Claude needs access to it.

1. Open [claude.ai/code](https://claude.ai/code) and sign in.
2. Follow the onboarding. When it asks, install the **Claude GitHub App** on your GitHub account.
3. When GitHub asks which repositories the app may access, choose **Only select repositories**
   and pick this repository. Do not grant it every repository.
4. Back on claude.ai/code, check that the repository shows up in the repository picker.

If the repository does not appear, open the app's settings on GitHub (your GitHub settings, then
**Applications**, then the Claude app) and add the repository there.

## Step 2: Create the environment and pick its network level

Onboarding usually creates an environment called **Default** for you. You can use it, or make a
new one for this repository.

1. On [claude.ai/code](https://claude.ai/code), click the cloud icon with the environment name. It
   sits just above the message box.
2. Choose **Cloud**, then **Add cloud environment**. To change an existing one, hover over it and
   click the settings icon on its right.
3. Give it a clear name, for example the repository name plus the network level.
4. Pick the **Network access** level (see below).
5. Leave **Environment variables** empty for now. Step 4 fills it from a file, so you never type a
   token into this box.
6. Save it.

### Which network level to pick

The settings screen offers these levels. The kit's `cloudEnv` routing key (see
[`cloud-drains.md`](cloud-drains.md) § The cloudEnv axis) maps onto them like this:

| Network level in the settings | What it allows                                         | Kit rung it can serve                              |
| ----------------------------- | ------------------------------------------------------ | -------------------------------------------------- |
| **None**                      | No internet at all                                     | Not useful for a drain                             |
| **Trusted** (the default)     | A fixed list of hosts: GitHub, package registries, ... | `trusted`                                          |
| **Custom**                    | Your own host list, optionally plus the default list   | `trusted`, unless you measure more                 |
| **Full**                      | Any host                                               | `full`, and a candidate for `webkit` and `browser` |

How to choose:

- Start with **Trusted**. It runs ordinary repository work, tests and allowed fetches. It is the
  safest level.
- Add a **Full** environment only when plans need to reach arbitrary hosts, or need to install a
  browser engine. `/gpt-review` in the cloud also needs **Full**, because the Codex CLI must reach
  its own API.
- **Measure a rung, never assume it.** Full egress does not prove a browser can reach live sites
  from the sandbox. Before you route `webkit` or `browser` plans to an environment, run a small
  probe there (fetch one live page with that engine) and record that it passed. An environment the
  probe fails on does not get the rung.

Many people end up with two environments per account: a **Trusted** one for cheap, plain plans
and a **Full** one for everything else.

## Step 3: Tokens, and how we work with them

This project's own credential locations, fleet refresh procedure and account membership are owned by [cloud-drain-landing — The account fleet](../runbooks/cloud-drain-landing.md#the-account-fleet--generated-from-the-registry), which links the secret-handling policy and reads membership from the account registry rather than a copied box/key count. The generic recipe below explains configurable adoption, not a second credential-location inventory.

A cloud session needs one token, sometimes two. They live in the environment's variables. These
rules keep them safe and keep every environment in step.

### The rules

1. **One master file.** The ONE master copy of every cloud token is the file named by
   `cloudEnvFile` in `coord.config.json`. If you do not set that key, it is `drain.env` at the root
   of your repository, and this guide calls it `drain.env` from here on. Start from the template:
   copy `drain.env.example` to the path `cloudEnvFile` names (by default, to `drain.env` at the
   repository root). If you set `cloudEnvFile` to another path, use that path everywhere this
   guide says `drain.env`, including in the `git check-ignore` check below.
   - **It must be ignored by git.** `coord-init.mjs` takes care of this when you adopt the kit. If
     your repository had no `.gitignore`, the one it creates already ignores the file. If you
     already had a `.gitignore`, it adds ONE line naming the file at the end, unless a rule you
     have already ignores it. It never changes your other lines, and running it again adds
     nothing. If you change `cloudEnvFile` later, run `coord-init.mjs` again, or add the line
     yourself. Check it before you put a token in the file: `git check-ignore drain.env` must
     print the file name. The sync script also refuses to run while the file is not ignored.
   - **The format:** one `KEY=value` per line. Spaces around the value are dropped, and one pair
     of quotes around it is removed. **Comments go on their own line**, starting with `#`. A `#`
     after a value is kept as part of the value, because a token may contain `#`.
   - **No empty values.** A `KEY=` line with no value is refused before anything is sent: the
     sync stops with exit 11, and the refusal lives in the shared core, so any tool built on it
     refuses the same way. A fresh copy of the template can therefore never blank a working
     token. To leave a key out, put `#` in front of its line.
2. **Every key goes into the file first.** Never add a variable only in the environment's
   settings box. The box is rebuilt from the file, so a key that lives only in the box is removed
   on the next sync (the sync asks for `--allow-remove` before it deletes anything).
3. **The box is replaced from the file, whole.** You never edit the box by hand. The sync script
   in step 4 writes it.
4. **Never show a token to a Claude session, and never commit it.** Do not paste a token into a
   chat, a plan, a commit, an issue or a log. Do not ask a session to read `drain.env`. Edit the
   file yourself in your own editor. The sync script never prints a value, only key names.
5. **An edit is not done until every environment is synced.** After any change to `drain.env`,
   run the sync for each environment that uses it, and finish with a dry run that shows no
   difference (exit code 0).

A note on what the cloud can see: the values in an environment's variables are readable inside
every session that runs in that environment. That is how the session uses them. Anyone who can
use the environment can read them too. So keep each environment personal, and give each token the
smallest scope that works.

### Which tokens, and why

**`GIT_PUSH_TOKEN` (required for drains).** The kit reads the variable whose name is set by
`gitPatEnvVar` in `coord.config.json`. The default name is `GIT_PUSH_TOKEN`.

Why it is needed: a cloud session pushes through Anthropic's git proxy. The proxy lets a session
push an ordinary branch, but it blocks the coordination refs the kit relies on (a plan claim, the
landing queue, counters) and every branch deletion. Without this token a cloud session can do the
work and push a branch, but it can never claim or land a plan.
`scripts/coord/ensure-coord-reroute.mjs` uses the token to send those pushes straight to GitHub.

How to make it:

1. On GitHub, open your settings, then **Developer settings**, then **Personal access tokens**,
   then **Fine-grained tokens**, then **Generate new token**.
2. Set an expiry date, and put a reminder in your calendar a few days before it.
3. Under **Repository access**, choose **Only select repositories** and pick this repository only.
4. Under **Repository permissions**, set **Contents** to **Read and write**. Leave the rest alone.
   (If plans may change files under `.github/workflows/`, also set **Workflows** to **Read and
   write**.)
5. Generate it and copy it straight into `drain.env`, on the `GIT_PUSH_TOKEN=` line. Do not save it
   anywhere else.

**`CODEX_LOGIN_B64` (optional).** The kit reads the variable whose name is set by
`codexAuthEnvVar`. The default name is `CODEX_LOGIN_B64`. You only need it if you want
`/gpt-review` to run in the cloud. Without it, a cloud review falls back to `/sonnet-review`. It
only works in a **Full** environment.

The value is your Codex login file, encoded as base64 so it fits on one line. Sign in to the Codex
CLI on your own machine first, then append the line to `drain.env` from your own terminal (not
through a Claude session), so the value never appears on screen:

```bash
# macOS / Linux
printf 'CODEX_LOGIN_B64=%s\n' "$(base64 < "$HOME/.codex/auth.json" | tr -d '\n')" >> drain.env
```

```powershell
# Windows PowerShell
"CODEX_LOGIN_B64=" + [Convert]::ToBase64String([IO.File]::ReadAllBytes("$HOME\.codex\auth.json")) | Add-Content drain.env
```

If you named the variables differently in `coord.config.json`, use your names in `drain.env`.

### Changing a token (rotation)

1. Make the new token (or sign in to Codex again).
2. Replace the value in `drain.env`.
3. Run the sync with `--apply` for every environment that uses the file (step 4).
4. Run a dry run for each one and check it exits 0.
5. Only then revoke the old token on GitHub.

## Step 4: Copy the file into the environment

`scripts/coord/sync-cloud-env.mjs` copies `drain.env` into one environment's variables. It runs on
your own machine, as a plain program, so no Claude session ever sees a value. It talks to
claude.ai through a Chrome window you are signed into, the same way the website does when you
press Save.

### 4a. Start a Chrome you can drive

The script controls Chrome through Chrome's remote debugging port. Current Chrome ignores that
port on your everyday profile, so start a SEPARATE profile just for this:

```bash
# Windows (Command Prompt)
"C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9333 --user-data-dir="%LOCALAPPDATA%\cdp-chrome"

# macOS
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --remote-debugging-port=9333 --user-data-dir="$HOME/.cdp-chrome"

# Linux
google-chrome --remote-debugging-port=9333 --user-data-dir="$HOME/.cdp-chrome"
```

A new, empty Chrome window opens. While it runs, any program on your machine can control it, so
use this profile only for this job and close it when you are done.

Check that it is listening: open `http://127.0.0.1:9333/json/version` in any browser. You should
see a short block of text that names Chrome.

### 4b. Sign in and find the environment id

1. In that new Chrome window, open [claude.ai/code](https://claude.ai/code) and sign in with the
   account that owns the environment. Keep exactly one claude.ai tab open.
2. Find the environment id. It starts with `env_` and is not a secret. The settings screen does
   not show it, but the page sends it when you save:
   1. Press F12 to open Chrome's developer tools, and pick the **Network** tab.
   2. Type `env_` into the Network tab's filter box.
   3. Open the environment's settings (the cloud icon, then hover over the environment and click
      its settings icon) and click **Save changes** without changing anything.
   4. A request appears whose address ends in `/environments/env_...`. That last part is the id.
      Write it down next to the environment's name.

### 4c. Dry run, then apply

From the root of your repository:

```bash
node scripts/coord/sync-cloud-env.mjs --env env_YOURID            # dry run: changes nothing
node scripts/coord/sync-cloud-env.mjs --env env_YOURID --apply    # writes the variables
```

Options:

- `--file <path>`: use another file. The default is `cloudEnvFile` in `coord.config.json`, which
  defaults to `drain.env`.
- `--cdp-port <n>`: Chrome's debugging port, if you did not use 9333.
- `--marker <text>`: pick the claude.ai tab whose address contains this text, if more than one is
  open.
- `--allow-remove`: let the write delete keys that are in the environment but not in the file.

Before it sends anything, the script checks the file. If `drain.env` is tracked by git, or not
ignored by `.gitignore`, it stops and tells you how to fix it. If any key has an empty value, it
stops and names that key.

### What the output means

The script prints one block of JSON with key NAMES only, and a plain line under it:

- `added`: keys in the file that the environment does not have yet.
- `removed`: keys in the environment that the file does not have. A write that would remove keys
  stops unless you pass `--allow-remove`.
- `changed`: keys whose value differs. The values themselves are never shown.
- `verified: true` after `--apply`: the script read the environment back and it matches the file.

Exit codes:

| Code | Meaning                                                                                                                  |
| ---- | ------------------------------------------------------------------------------------------------------------------------ |
| 0    | Dry run: already in step. Apply: written and checked, or nothing needed writing.                                         |
| 1    | The file is missing or empty, or something unexpected went wrong.                                                        |
| 2    | A command-line option is wrong.                                                                                          |
| 3    | No claude.ai tab found, or more than one matched. Open one tab, or use `--marker`.                                       |
| 4    | The tab did not answer (closed, still loading, or navigated away).                                                       |
| 5    | claude.ai refused: not signed in, the wrong account for this id, or a wrong id.                                          |
| 6    | Apply: the write was rejected.                                                                                           |
| 7    | Apply: stopped because it would remove keys. Add them to the file, or pass `--allow-remove`.                             |
| 8    | Apply: the write returned OK but reading it back does not match. Run a dry run.                                          |
| 9    | The file is tracked by git or not ignored. Nothing was sent.                                                             |
| 10   | Dry run: the environment differs from the file. Run again with `--apply`.                                                |
| 11   | A key in the file has an empty value (its name is shown). Fill it in, or put `#` in front of the line. Nothing was sent. |

A running cloud session keeps the values it read when it started. New values reach new sessions
right away, and an existing session picks them up the next time it wakes from idle.

## Step 5: Create a scheduled routine

1. Open [claude.ai/code/routines](https://claude.ai/code/routines) and click **New routine**.
2. Give it a name.
3. **Prompt:** keep it to a few lines that point at a prompt file committed in your repository,
   for example: "Read the file `cloud-routines/drain.md` in this repository and follow it exactly."
   The file holds the real instructions. This way the repository is the one place the prompt
   lives, it is reviewed like code, and every routine that uses it stays the same. See
   [`cloud-drains.md`](cloud-drains.md) § The prompt-template shape for what that file should
   contain.
4. **Model:** pick it with the selector in the prompt box. Every run uses that model.
5. **Repositories:** add this repository.
6. **Environment:** pick the environment you set up in step 2. Its network level and variables
   apply to every run.
7. **Trigger:** under **Select a trigger**, choose **Schedule** and a frequency. You enter the
   time in your own time zone and it is converted for you. Pick a few minutes past the hour (for
   example 03:07, not 03:00), because runs set exactly on the hour can start late. The shortest
   gap between runs is one hour. For a custom pattern, pick the closest preset, then run
   `/schedule update` in the Claude Code CLI to set a cron expression, and check the time it
   confirms.
8. **Connectors:** remove every connector the routine does not need. A routine can use every
   connector you leave on without asking. Keep a mail connector only if your prompt file tells
   the session to mail you a summary.
9. Click **Create**.

To run it now instead of waiting, open the routine and click **Run now**. To pause it, use the
on and off switch at the top of the routine's page. A green mark on a run only means the session
started and ended without a crash. Open the run to see what it actually did.

## Troubleshooting

**The claim or the land fails with a push error (often HTTP 403).** The token is missing or too
narrow. Check that `drain.env` has the `GIT_PUSH_TOKEN` line (or your `gitPatEnvVar` name), that
the sync ran with `--apply` for this environment, and that the token is for this repository with
**Contents: Read and write**. If the session started before your sync, start a new one. A token
past its expiry date fails the same way.

**A variable vanished from the environment.** It lived only in the box, and the last sync
replaced the box from the file. Add the key to `drain.env` and sync again. This is the rule
working as intended: the file is the master.

**The sync stops with exit 9.** `drain.env` is tracked by git or not ignored. Follow the fix it
prints. If it was ever committed, its tokens are in your history: revoke them and make new ones.

**The sync stops with exit 11.** A key has no value, often the `GIT_PUSH_TOKEN=` line of a fresh
copy of the template. Put the token after the `=`, or put `#` in front of a line you do not need.

**A token that looks right still fails.** Check that nothing follows the value on its line. A
`# note` after a value becomes part of the value; move notes to their own line.

**The sync stops with exit 3 or 5.** Open exactly one claude.ai tab in the debugging Chrome, signed
into the account that owns the environment id, and run it again.

**A plan routed to a rung fails in the cloud.** The environment does not really provide that rung.
Run the probe for that rung in the environment. If it fails, route the plan to an environment
where the probe passes, or lower the plan's rung.

**`/gpt-review` falls back to `/sonnet-review` in the cloud.** The Codex login variable is missing,
expired, or the environment is not **Full**. Sign in to Codex again on your machine, rebuild the
`CODEX_LOGIN_B64` line, and sync.
