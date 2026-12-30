# Stav CLI

Run your coding agent on [Stav](https://stav.ai), the EU-sovereign AI gateway.
The CLI signs you in, makes an API key for the app with only the access it
needs, and starts the app pointed at Stav.

```sh
npx @stav-ai/cli launch claude
npx @stav-ai/cli launch codex --model zai-org/glm-5-2
npx @stav-ai/cli launch dsh
npx @stav-ai/cli launch kilo
npx @stav-ai/cli launch copilot
npx @stav-ai/cli launch pi
npx @stav-ai/cli launch hermes
npx @stav-ai/cli launch kimi
npx @stav-ai/cli launch opencode
```

Always use the scoped name `@stav-ai/cli`. The unscoped `stav` package on npm
is not ours.

## Commands

| Command | What it does |
|---|---|
| `stav login` | Sign in through your browser |
| `stav logout` | Remove the sign-in from this machine |
| `stav whoami` | Who you are, and which workspace |
| `stav workspace [<slug>]` | Show your workspaces, or choose one |
| `stav apps` | The apps this CLI can launch, and the names you can type for each |
| `stav launch <app> [--model <id>] [--workspace <slug>] [--yes] [--verbose] [-- <app arguments>]` | Start an app on Stav |
| `stav setup [--agent <id>]` | Install the Stav plugin (the Stav skills and the MCP server) into the coding agents on this computer |

It launches **Claude Code** (`claude`), **Codex** (`codex`),
**DeepSeek Harness** (`dsh`), **Kilo Code** (`kilo`), the
**GitHub Copilot CLI** (`copilot`), **pi** (`pi`), **Oh My Pi** (`omp`),
**Hermes Agent** (`hermes`), **Kimi Code** (`kimi`) and **OpenCode**
(`opencode`). If the app is not installed, it offers to
install it with `npm install -g` and does so only if you say yes (Hermes
Agent is not on npm, and Oh My Pi runs on Bun: for those the CLI says how to
install them). With `--yes`, or with no terminal, it installs
nothing and prints the command instead.

`--model` takes a model, `auto` (your workspace's default Router) or a Router
(`@workspace/router`). Add one rule to the name to say where it may run:
`--model auto:eu`, `--model auto:eea`, or the lowest sovereignty level that
may serve, `--model auto:L3`. If nothing inside the rule can serve, the
request is refused and nothing is sent.

## What `stav setup` does

`stav setup` finds the coding agents on your `PATH` (Claude Code, Codex, the
GitHub Copilot CLI, OpenClaw, Oh My Pi, pi, Hermes Agent, Kimi Code, Cline,
Kilo Code and the Cursor CLI) and shows, for each, the exact commands it
would run. It runs them only after you say yes for that agent, and only in a
terminal; `--yes` does not skip that question.

- For an agent with a plugin (Claude Code, Codex, the GitHub Copilot CLI,
  OpenClaw, Oh My Pi, pi) it runs only that agent's own commands: its
  plugin install, its MCP server add where it needs one, and its MCP sign-in
  where the agent has a shell command for it. They fetch the Stav plugin
  from github.com/stavhq/customer-skills. Each runs in your home folder,
  with no shell and no `STAV_*` variable.
- It writes no file itself and sends nothing to Stav.
- It never runs `npx`, and never passes `--force` or a flag that answers an
  agent's own question for you: the agent asks you itself.
- For an agent with no plugin format (Hermes Agent, Cline, Kilo Code, the
  Cursor CLI) it runs nothing and prints every step for you: the MCP server
  add (or, for the Cursor CLI, the entry to add to `~/.cursor/mcp.json`),
  the skills command and the sign-in.
- It also prints the steps that work only inside an agent's session (for
  example `/mcp` in Claude Code, or the whole install in Kimi Code).

`stav launch` sends an agent's model traffic through Stav and changes no
agent setting; `stav setup` lets the agent manage your Stav workspace. Each
one ends with a line on the other.

## What `stav launch` does

1. Checks the app can be launched, and that your workspace has credits.
2. Shows a short plan (the key and its access, the model, and a warning if
   the app runs commands), and asks once.
   `--verbose` shows the details: the key's access, every setting it gives
   the app and any warning about the app.
3. Makes an API key for the app, or uses the one it saved last time:
   - a personal key, under your workspace's key policy; if that policy
     refuses it and you are an owner or admin, a workspace key instead;
   - named for the app and you, marked with the app in your request log;
   - with only the scope the app needs (`inference:messages` for Claude Code,
     `inference:chat` for Codex, DeepSeek Harness, Kilo Code, the
     GitHub Copilot CLI, pi and OpenCode).
4. Starts the app with the Stav gateway and the key in its environment.
   **No file is written.** Your `~/.claude` and `~/.codex/config.toml` are not
   changed. For a model Claude Code does not know, the CLI also tells it the
   model's context window (`CLAUDE_CODE_MAX_CONTEXT_TOKENS`, the largest
   window Stav serves that model at for your workspace; 200,000 for `auto` or
   a Router).

   DeepSeek Harness opens as a chat in your browser (`dsh --profile web`, on
   your own computer only). Choose the project folder in the page: it does
   not start in the folder you are in. Press Ctrl-C in the terminal to stop
   it; DeepSeek Harness can take up to a minute to close. For one task and no
   page, give the task after `--`: `stav launch dsh -- "run the tests"`
   (`dsh --profile headless`). The page's own options also go after `--`, for
   example `-- --no-open --port 3090`.

   DeepSeek Harness reads its model providers from a file, so the CLI starts
   it with `--patch` and a file that ships with the CLI. That file holds no
   key and no address: every value comes from the environment. For this run
   Stav is the only model provider, and your own providers in `~/.dsh` are not
   changed. Your chats are kept in `~/.dsh`, as always. The CLI also turns off
   DeepSeek Harness feedback uploads (`DSH_TELEMETRY_MODE=DISABLED`). If you
   have a `DEEPSEEK_API_KEY` in your environment, its web search asks
   DeepSeek, not Stav. DeepSeek Harness runs the commands the model writes
   without asking. Its own `SAFETY.md` says to run it in a container or a VM.

   Kilo Code takes the whole Stav provider from the environment
   (`KILO_CONFIG_CONTENT`, which it reads after its own config files). The
   key is only in `STAV_KILO_API_KEY`. For this run Stav is Kilo Code's only
   provider, and your `~/.config/kilo` is not changed. The CLI also turns off
   Kilo Code's usage data and session uploads to Kilo
   (`KILO_TELEMETRY_LEVEL=off`, `KILO_DISABLE_SESSION_INGEST=1`,
   `KILO_DISABLE_SHARE=1`). It starts the chat screen; for one task without
   it, give `run "<task>"` after `--`. `kilo run` cannot ask, so it refuses
   the shell commands it would ask about: add `--auto` after `run` to let it
   run them without asking.

   OpenCode (version 2, `npm install -g @opencode/cli`) takes the whole Stav
   provider from the environment (`OPENCODE_CONFIG_CONTENT`, which it reads
   after its own config files). The key is only in `STAV_OPENCODE_API_KEY`.
   For this run Stav is OpenCode's only provider, and your
   `~/.config/opencode` is not changed. The CLI adds `--standalone`, so
   OpenCode starts a private server for the run: its shared background server
   would not see the key. Web search and session sharing are off, because they
   do not go through Stav; OpenCode still checks for updates and reads its
   public model list. OpenCode runs the commands the model writes without
   asking, unless your OpenCode config has permission rules. It shows the cost
   with a `$`, but the number is in your Stav wallet's currency. For one task
   without the chat screen, give `run "<task>"` after `--`.

   The GitHub Copilot CLI takes Stav as its model provider from the
   environment (`COPILOT_PROVIDER_BASE_URL` and `COPILOT_PROVIDER_API_KEY`).
   It then needs no GitHub sign-in, and no provider settings are written to
   `~/.copilot`. The
   CLI also sets `COPILOT_OFFLINE=true`, so the Copilot CLI sends nothing to
   GitHub: no sign-in, telemetry, web tools, GitHub MCP server or
   auto-update. The Copilot CLI keeps the model name `auto` for GitHub's own
   router, so for `auto` or a Router the CLI names the model `stav-router`
   and sends the Stav value as `COPILOT_PROVIDER_WIRE_MODEL`. The Copilot CLI
   asks before it runs a tool; the CLI removes `COPILOT_ALLOW_ALL` from your
   shell for the run so that stays true. For one task without the chat
   screen, give `-p "<task>"` after `--`. `-p` cannot ask, so it refuses
   edits and commands: add `--allow-tool` or `--allow-all-tools` after the
   task to allow them without asking.

   pi reads a provider's address only from its own `models.json`, so the CLI
   starts it with `--extension` and a provider file that ships with the CLI.
   That file holds no key and no address: every value comes from the
   environment, and the key is only in `STAV_PI_API_KEY`. No provider
   settings are written to `~/.pi/agent`. The CLI also sets `PI_OFFLINE=1`, so pi does not refresh
   its model catalogue or check for updates at pi.dev. pi runs the commands
   the model writes without asking. For one task without the chat screen,
   give `-p "<task>"` after `--`.

   Oh My Pi (`omp`) reads a provider's address only from its own
   `models.yml`, so the CLI starts it with `--extension` and a provider file
   that ships with the CLI, the same way as pi. The key is only in
   `STAV_OMP_API_KEY`, and no provider settings are written to `~/.omp/agent`.
   omp cannot find such a provider's model from its own `--model` when the
   name has a colon (`auto:eea`), so the provider file sets the model when the
   session starts: choose it with `stav launch omp --model <id>`, not after
   `--`. The CLI adds `--offline`, so titles, subagents and other side work
   stay on Stav and not on another provider you signed in to; omp still
   refreshes its model catalogue at catalog.stencil.so and checks for updates
   at build.stencil.so. The first time it uses a model, omp sends about seven
   short calls to learn its thinking settings, and keeps the result for 30
   days. omp runs the commands the model writes without asking.
   For one task without the chat screen, give `-p "<task>"` after `--`.

   Hermes Agent runs every turn in a background process that keeps the key it
   started with, and reads a key saved in `~/.hermes/.env` before the
   environment. So the CLI starts Hermes with a home of its own in
   `~/.stav/hermes` (`HERMES_HOME`), one folder per API key, so a launch for
   another workspace never uses the key of one still open; a new key starts an
   empty folder. Sessions, memory
   and skills there are kept apart from your own Hermes, and `~/.hermes` is
   not read or changed.
   Hermes takes the provider from a settings folder that ships with the CLI
   (`HERMES_MANAGED_DIR`). That file holds no key and no address: every value
   comes from the environment, and the key is only in `STAV_HERMES_API_KEY`.
   The same file turns off the update check at GitHub and the free web search
   fallback. Hermes runs the commands the model writes; those it does not
   judge dangerous run without asking, and they can read
   `STAV_HERMES_API_KEY` from their environment. For one task without the chat screen,
   give `-z "<task>"` after `--`; then every command runs without asking.

   Kimi Code takes this run's model from its `KIMI_MODEL_*` variables, in
   memory, on the Anthropic Messages format; `~/.kimi-code/config.toml` is not
   changed. The CLI turns off its telemetry and update check
   (`KIMI_DISABLE_TELEMETRY`, `KIMI_CODE_NO_AUTO_UPDATE`); if you are signed in
   to a Kimi account, its web fetch tool still goes through Kimi. Choose the
   model with `stav launch kimi --model <id>`, not with `-m` after `--`, which
   would pick a model from your own config. Kimi Code runs the commands the
   model writes and asks first, unless you pass `--yolo` or `--auto` or your
   config sets another permission mode, and those commands can read
   `KIMI_MODEL_API_KEY` from their environment. For one task without the chat
   screen, give `-p "<task>"` after `--`; then every command runs without asking.

The key is kept in your operating system's keychain, or in a file only you
can read when there is no keychain. Never in your project folder.

## Without signing in

Set `STAV_API_KEY` to a key you made in the portal. The CLI then makes no key
and does not sign you in.

## Platforms

macOS and Linux. Windows is not supported yet, for `stav launch` and `stav setup`: use WSL.

## Privacy

The CLI sends no telemetry. It talks only to `stav.ai`, `api.stav.ai` and
`auth.stav.ai`, and with `stav agent` to `relay.stav.ai`, with one exception:
at most once a day it asks the npm registry (`registry.npmjs.org`) for the
newest version number, so it can tell you when there is an update. That
request holds no key, no account and nothing about your use; like any
request, it shows npm your IP address. Set `STAV_NO_UPDATE_CHECK=1` to turn it
off. It is also off in CI, when the output is not a terminal, and for
`stav agent` and `stav setup`. (If you say yes to installing an app, npm installs it.)
`stav setup` starts your agents' own installers, which fetch the Stav plugin
from github.com/stavhq/customer-skills.

## Source and releases

This repository is a mirror: the CLI is developed in Stav's own repository
and copied here for each release. Issues are welcome here; changes to the
code are made upstream, so a pull request here is read but not merged as is.

From 0.1.1 on, releases are built by this repository's `Release` workflow
with npm trusted publishing (no npm token), and a maintainer approves each
one with two-factor authentication before it is public.

## Licence

Apache-2.0.
