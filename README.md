# Rafiki AI Code CLI

`rafikicode` is the terminal coding agent of [Rafiki AI Code](https://code.rafikiai.io), part of Rafiki AI by PANEOTECH. It works inside your repository: it reads your project's `AGENTS.md`, edits files and runs commands. Model calls go through the Rafiki AI gateway and use credits from your Rafiki AI account.

Rafiki AI Code CLI is a fork of the open source project [opencode](https://github.com/anomalyco/opencode). See [Attribution](#attribution).

## Install

Linux and macOS:

```bash
curl -fsSL https://get.rafikiai.io | bash
```

Windows, in PowerShell 5.1 or later:

```powershell
irm https://github.com/paneotech-dev/rafiki-code-cli/releases/latest/download/install.ps1 | iex
```

Both installers pick the build for your machine, check it against the published `SHA256SUMS`, install it into `~/.rafikicode/bin` (`%USERPROFILE%\.rafikicode\bin` on Windows), add that folder to your PATH and run `rafikicode --version`. Options and the details for each platform are in [docs/install.md](./docs/install.md). Release notes are on the [releases page](https://github.com/paneotech-dev/rafiki-code-cli/releases).

| Platform | Command | Notes |
| --- | --- | --- |
| Linux x64, arm64 (glibc or musl) | `curl -fsSL https://get.rafikiai.io \| bash` | needs `curl` and `tar` |
| macOS 13 or newer, Apple Silicon and Intel | `curl -fsSL https://get.rafikiai.io \| bash` | ad-hoc signed, not notarised |
| Windows x64, arm64 | the PowerShell line above | not Authenticode signed; the full screen interface needs Windows Terminal |
| Windows, inside WSL | `curl -fsSL https://get.rafikiai.io \| bash` | installs the Linux build |

Update with `rafikicode update`. `rafikicode --version` shows the version you have.

## Quick start

```bash
rafikicode login                       # sign in with your Rafiki AI account
mkdir -p ~/calc && cd ~/calc
rafikicode run "Create a calculator web page in index.html with basic styling"
rafikicode                             # the interactive terminal interface
```

`rafikicode login` prints a code and a link. Open https://console.rafikiai.io/device, sign in, enter the code and approve. `rafikicode whoami` shows the account in use and `rafikicode logout` signs out.

On a server or in CI, use an API key from [code.rafikiai.io/keys](https://code.rafikiai.io/keys):

```bash
export RAFIKICODE_API_KEY=...          # the key you created
rafikicode doctor                      # checks the key, the gateway and the install
rafikicode run "fix the failing test in packages/api" < /dev/null
```

The full walkthrough is in [docs/quickstart.md](./docs/quickstart.md).

## Models

The CLI asks the Rafiki AI gateway for a tier, never for a provider model name:

| Tier | Use it for | Credits |
| --- | --- | --- |
| `rafiki-fast` | everyday edits, fixes and questions (default) | 1x |
| `rafiki-pro` | long tasks and larger features | 4x |
| `rafiki-max` | the hardest problems | 15x |

Choose one with `--model rafiki/rafiki-pro`, with `/models` in the terminal interface, or with `"model"` in your configuration.

## Configuration

Global settings live in `~/.rafikicode/config.json`. A `rafikicode.json` file or a `.rafikicode/` folder at the root of a repository overrides them for that project. Put an `AGENTS.md` in your repository and the agent reads it in every session. Every setting and environment variable is listed in [docs/configuration.md](./docs/configuration.md).

## Documentation

- [Quick start](./docs/quickstart.md)
- [Install and update](./docs/install.md)
- [Configuration](./docs/configuration.md)
- [What a task costs](./docs/cost.md)
- [Headless and CI](./docs/headless-and-ci.md)
- [Pull request review](./docs/review-recipe.md) and the [GitHub Action recipe](./docs/github-action.md)
- [MCP: n8n and Dify](./docs/mcp-rafiki-services.md)
- [Editors (Zed, JetBrains, Cline, Aider)](./docs/ide.md)
- [Workspace trust](./docs/security/workspace-trust.md)
- [Troubleshooting](./docs/troubleshooting.md)

## Building from source

Requirements: Bun 1.3 or newer and Node 22 or newer.

```bash
bun install
cd packages/opencode
bun run src/index.ts --help            # run from source
bun run script/build.ts --single       # standalone binary in dist/
```

Releases are built by `.github/workflows/release.yml` when a `v<version>` tag is pushed; see [docs/releasing.md](./docs/releasing.md). How this fork follows upstream, and every upstream file it changes, is in [docs/upstream.md](./docs/upstream.md).

## Attribution

Rafiki AI Code CLI is a fork of [opencode](https://github.com/anomalyco/opencode), copyright (c) 2025 opencode and contributors, released under the MIT License. The upstream licence and copyright notice are kept unchanged in [LICENSE](./LICENSE), and [NOTICE](./NOTICE) describes the fork. We thank the opencode maintainers and contributors: most of the code in this repository is theirs.

Rafiki AI Code is not built by, affiliated with or endorsed by the opencode project. Documentation for features that this fork leaves unchanged is at [opencode.ai/docs](https://opencode.ai/docs).

## Licence

MIT, see [LICENSE](./LICENSE). Changes made for Rafiki AI Code are copyright (c) 2026 PANEOTECH under the same licence.
