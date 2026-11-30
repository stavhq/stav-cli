# Stav CLI

Run your coding agent on [Stav](https://stav.ai), the EU-sovereign AI gateway.
The CLI signs you in, makes an API key for the app with only the access it
needs, and starts the app pointed at Stav.

```sh
npx @stav-ai/cli launch claude
npx @stav-ai/cli launch codex --model zai-org/glm-5-2
npx @stav-ai/cli launch dsh -- "run the tests"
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
| `stav apps` | The apps this CLI can launch |
| `stav launch <app> [--model <id>] [--workspace <slug>] [--yes] [-- <app arguments>]` | Start an app on Stav |

It launches **Claude Code** (`claude`), **Codex** (`codex`) and
**DeepSeek Harness** (`dsh`). The app must already be installed.

## What `stav launch` does

1. Checks the app can be launched, and that your workspace has credits.
2. Shows what it will do, and asks once.
3. Makes an API key for the app, or uses the one it saved last time:
   - a personal key, under your workspace's key policy; if that policy
     refuses it and you are an owner or admin, a workspace key instead;
   - named for the app and you, marked with the app in your request log;
   - with only the scope the app needs (`inference:messages` for Claude Code,
     `inference:chat` for Codex and DeepSeek Harness).
4. Starts the app with the Stav gateway and the key in its environment.
   **No file is written.** Your `~/.claude` and `~/.codex/config.toml` are not
   changed. For a model Claude Code does not know, the CLI also tells it the
   model's context window (`CLAUDE_CODE_MAX_CONTEXT_TOKENS`, the largest
   window Stav serves that model at for your workspace).

   DeepSeek Harness reads its model providers from a file, so the CLI starts
   its one-shot command `dsh --profile headless` with `--patch` and a file
   that ships with the CLI. That file holds no key and no address: every
   value comes from the environment. Your `~/.dsh` is not changed. Give the
   task after `--`. The CLI also turns off DeepSeek Harness feedback uploads
   (`DSH_TELEMETRY_MODE=DISABLED`). DeepSeek Harness runs the commands the
   model writes without asking. Its own `SAFETY.md` says to run it in a
   container or a VM.

The key is kept in your operating system's keychain, or in a file only you
can read when there is no keychain. Never in your project folder.

## Without signing in

Set `STAV_API_KEY` to a key you made in the portal. The CLI then makes no key
and does not sign you in.

## Platforms

macOS and Linux. Windows is not supported yet: use WSL.

## Privacy

The CLI sends no telemetry. It talks only to `stav.ai`, `api.stav.ai` and
`auth.stav.ai`.

## Source and releases

This repository is a mirror: the CLI is developed in Stav's own repository
and copied here for each release. Issues are welcome here; changes to the
code are made upstream, so a pull request here is read but not merged as is.

From 0.1.1 on, releases are built by this repository's `Release` workflow
with npm trusted publishing (no npm token), and a maintainer approves each
one with two-factor authentication before it is public.

## Licence

Apache-2.0.
