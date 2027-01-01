# yenapi

A terminal workspace with an assistant. yena is a small host that loads modules: the terminal UI and console (`core`) and the `.yenarules` engine (`rules`), both required, a chat with the models you choose (`claude`, `gemini`, `grok`), projects, tasks, a scheduler, an encrypted credential store (`account`) and more. Everything runs in a Docker container.

The models are equal: each is a module over its company's own command line tool, any of them can do any job in yena, and yena works with one, several or, without a chat, none. Which one a new chat uses is your setting.

yena is an independent project. It is not made, endorsed or supported by Anthropic, Google or xAI. It runs their unmodified tools.

## Requirements

- Docker
- A key or a sign-in for at least one model, see [Models](#models)

## Quick start

> The ready image is not on Docker Hub yet. For now, start [from a checkout](#from-a-checkout).

yena is one ready image. Save the profile the sandbox for the models' commands needs, then start yena:

```sh
docker run --rm hyenayena/yenapi seccomp > yena-seccomp.json
docker run -d --name yenapi --restart unless-stopped \
  --security-opt seccomp=yena-seccomp.json --security-opt no-new-privileges \
  -v yena-data:/data -v yena-stage:/stage -v ~/Projects:/workplace \
  -p 127.0.0.1:80:80 hyenayena/yenapi
```

Then add modules and pair the yena app:

```sh
docker exec -it yenapi yenapi mod install                # chat, accounts, projects and what else yena offers for a start
docker exec -it yenapi yenapi mod install claude gemini  # the models you want: claude, gemini, grok
docker exec -it yenapi yenapi pair                       # a one-time code for the app
```

| Folder in the container | Holds |
|---|---|
| `/data` | Settings, modules, chats, encrypted credentials. Keep it in a volume, never in the projects folder: models can read that one |
| `/workplace` | Your projects |
| `/stage` | Working copies the models change before you accept them |

- **The user:** yena runs as the owner of the projects folder, or as user 1000 when that is root. `-e YENA_UID=$(id -u) -e YENA_GID=$(id -g)` chooses another. Only the first step of the start runs as root.
- **Without the profile** the models' shell stays off, because their commands never run outside the sandbox.
- **Ubuntu and other hosts with AppArmor:** when a chat says its sandbox cannot start, add `--security-opt apparmor=unconfined`. Docker's AppArmor profile forbids what the sandbox needs; the other limits stay.
- **A new version of yena:** `docker pull hyenayena/yenapi`, `docker rm -f yenapi`, then the same `docker run`. Modules and data stay.
- **Modules** do not belong to the image. `mod install`, `mod update` and `mod remove` change them in the running service.
- **Console commands** below written as `./yenapi <words>` are `docker exec -it yenapi yenapi <words>` here.

## From a checkout

For changing yena itself. This also needs git and Docker Compose v2. One command clones it, builds the image and starts it:

```sh
curl -fsSL https://raw.githubusercontent.com/hyenayena/yenapi/main/install.sh | sh
```

The installer checks git, Docker and Compose, asks for your projects folder (default `~/Projects`; `YENA_WORKPLACE=<dir>` presets it and skips the question), clones yenapi into `<folder>/yenapi`, builds the image and adds the `yenapi` command in `~/.local/bin`. It asks where yena runs:

- **This computer** (the default, also without a terminal): nothing more to set.
- **A server** reached over the internet through a reverse proxy (Caddy, nginx, a Cloudflare Tunnel): it asks for the public address, whether Cloudflare proxies the domain and the proxy's Docker network, and writes them to `.env` (mode 0600; a value already there is kept): the web port (8080) only on `127.0.0.1`, or, on the proxy's network, not published at all. At the end it prints the proxy setup (a Caddy block with HSTS) and the next steps.

Each answer can be preset, for an install without questions: `YENA_INSTALL_MODE=local|server`, `YENA_WEB_URL` (implies server), `YENA_WEB_PROXY=cloudflare`, `YENA_PROXY_NETWORK=<network>`, `YENA_WEB_PORT`, `YENA_WEB_PROXY_FROM` (§ Web server below), `YENA_APPARMOR=unconfined|keep`, e.g.

```sh
curl -fsSL https://raw.githubusercontent.com/hyenayena/yenapi/main/install.sh | YENA_WORKPLACE=/srv YENA_WEB_URL=https://yena.example.com YENA_WEB_PROXY=cloudflare YENA_PROXY_NETWORK=edge sh
```

On Linux it also warns when memory and swap are too small to build the image (with the commands for a swap file), and checks that the chat's Bash sandbox (bubblewrap) starts in the container: Ubuntu's `docker-default` AppArmor profile blocks it, and the installer then offers to turn AppArmor off for the yenapi container only (seccomp, `no-new-privileges` and the dropped capabilities stay). The proxy's network and that choice go into `compose.override.yaml` (not in git; one that exists is never changed). Run it again to update, or `./yenapi update` in the checkout: it fast-forwards the checkout (not when it has local changes or has diverged) and rebuilds the image; the service and background chats stop and start again. After the service starts it looks for updates of yenapi and its modules in the background (once a day; `YENA_UPDATE_CHECK=off` turns it off). The console command `update` updates the modules that have a newer version in the running service; yenapi itself is updated only with `./yenapi update` on the server.

Or by hand:

```sh
git clone https://github.com/hyenayena/yenapi.git
cd yenapi
./yenapi build   # builds the image; core and rules only
./yenapi up      # starts the container and the service
./yenapi         # shows the status
```

The checkout folder must be named `yenapi`. Its parent folder is mounted as `/workplace` (your projects); set `YENA_WORKPLACE=<dir>` to mount another folder. App data (settings, chat history, encrypted credentials) lives in `./.yenapi`, outside the image.

yenapi has no window of its own: the terminal UI is the yena app (its connection to yenapi is being built). The container runs the yenapi service (`bin/serve`, restarted by itself and by Docker after a reboot): the web server, the doers' connections, the scheduler and the chat live there. `./yenapi` (or `./yenapi status`) shows whether the container and the service run and the address; `./yenapi logs` shows the service's output; `./yenapi restart` restarts it.

## When something goes wrong

yena logs what it and its modules do to `<YENA_DATA>/host/logs/yena.log`. You can read it, or ask a model to: both use the same commands.

| Command | Shows |
|---|---|
| `log problems [--since 2h] [--module chat]` | Warnings and errors, the same ones counted together. Start here |
| `log show --trace <id>` | Everything one action did, in every module. The id stands after `#` in `log problems` |
| `log show [--level warn] [--module chat] [--since 30m] [--find text] [--last 100]` | Other records |
| `log level [level]` | The level, or a new one |

- **Details only when needed:** at the default level the details stay in memory and are written when their action fails, marked `kept`.
- **Never written:** keys and tokens are masked, and message texts, prompts and outputs are left out before a record reaches the file.
- **For developers:** log through `host.log`. An error that is dropped without a record fails `tests/log/silent.test.ts`: use `noted` (`src/log/noted.ts`), or say why in a comment that starts with `quiet:`.

## Web server
The yenapi service runs one web server; it serves the ui link (`/ui`, the host's own), the modules' WebSocket endpoints (`/doer`, `/pin`) and module pages (through the `web` module, behind a sign-in). It listens only in the service, never in a console one-shot. Modules reach it as `host.server` (`src/api.ts`, `ModuleServer`): `registerUpgrade` only under their own name, `handleRequests` for one module (web), `status`, `baseUrl`, and the proxy-aware `clientAddress` and `viaHttps`.

| Variable | Meaning |
|---|---|
| `YENA_WEB_PORT` | Port, 1 to 65535 (default 80). Set it before `./yenapi rebuild`: compose publishes the same port. An invalid value leaves the server off with a warning in `./yenapi logs` and in `web status`. |
| `YENA_WEB_URL` | The address uis, doers and people reach yenapi at, e.g. `https://yena.example.com` behind a Cloudflare Tunnel; only `http(s)://<host>[:port]`. Links and `web status` use it instead of `http://127.0.0.1`. |
| `YENA_WEB_PROXY` | `cloudflare` when yenapi sits behind a Cloudflare Tunnel: on a connection from this machine or a private network the client address comes from `CF-Connecting-IP` (rate limits, doer blocks) and `X-Forwarded-Proto: https` counts as HTTPS. A direct client from a public address cannot forge either. Unset: the socket's peer, never a header. |
| `YENA_WEB_PROXY_FROM` | Only these addresses are the proxy: IPs or IPv4 CIDRs, comma-separated (e.g. `172.30.0.0/29`). Unset: any private address counts, so another container on the proxy's network could forge the headers. Needs `YENA_WEB_PROXY`. |

When the port is busy the server retries every 30 s. Limits: 64 connections, 64 headers, 100 requests per connection, a request within 15 s.

## Pairing the yena app (ui link)
The yena app on your machines reaches yenapi through `/ui` on the web server, end-to-end encrypted (Noise; `protocol/README.md`), whatever proxy sits in between. A device has to be paired first, on the server itself:

- `./yenapi pair [name]` prints a one-time code (10 minutes) for the app's `yena connect`; it carries this server's key and its address (`YENA_WEB_URL`). After pairing both sides show six words: they must match.
- `./yenapi devices` lists the paired devices with their six words; `./yenapi forget <name>` unpairs one at once.

From a paired app, `terminal` opens a shell on the server in the app (a pseudo-terminal through `python3`, which the image has).

These are the console command `link`, which runs only in the service and never for an assistant. The server key and the device list are kept in `<YENA_DATA>/host/link` (private files); pending codes only in the service's memory.

`./yenapi help` lists the script's commands. Any other word runs one console line on the server, e.g. `./yenapi mod list` (`./yenapi console help` for the console's own help).

## Models

Install the ones you want with `mod install <name>` and give each a key or a sign-in:

| Module | Runs | API key | Sign-in with a subscription |
|---|---|---|---|
| `claude` | Claude Code | `claude auth add`, or `ANTHROPIC_API_KEY` | `claude auth login`; see [Anthropic's rules](#anthropics-rules) |
| `gemini` | Gemini CLI | account kind `gemini-key`, or `GEMINI_API_KEY` | none |
| `grok` | Grok Build | account kind `xai-key`, or `XAI_API_KEY` | `grok login` |

- **A key kept in yena** is encrypted: `account add <name> --kind <kind>`, `account secret <name> key`, then `account grant <module>`. For `claude`, `account grant claude` comes first and `claude auth add` asks for the key.
- **A key from the environment** is a variable of the container: `docker run -e GEMINI_API_KEY …`, or `.env` in a checkout.
- **Which model a new chat uses:** the one set in the `Chat` tab of the settings, else the one used last, or `chat new --provider <name>` for one chat. No model is preferred by yena.
- **What they share** (chats, history, permissions, the console tools, logs) is the `connector` module, installed with any of them. Its README tells how to add another model.

## Anthropic's rules

These apply only to the `claude` module. Using Claude through yena is subject to Anthropic's terms: the [Consumer Terms](https://www.anthropic.com/legal/consumer-terms) for subscriptions, the [Commercial Terms](https://www.anthropic.com/legal/commercial-terms) for API keys, the [Usage Policy](https://www.anthropic.com/legal/aup) and Claude Code's [legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) page. In short:

- Use only accounts that are your own. Do not share credentials or run yena for other people on your account.
- A subscription is for ordinary, individual use, signed in only through Claude Code's own login. yena stores no claude.ai login or subscription token and never switches accounts at a usage limit.
- Anything automated or unattended uses an API key. Chats started by yena's scheduler run only on an API key; do not script Claude Code on a subscription (e.g. from a scheduled shell job).
- Building something for other people on top of yena: use API keys, each user with their own.

Details: the `claude` module README, section "Policy caveat".

## Development

- `./yenapi dev check [suite…]` typechecks and tests the host and the modules (`host` and module names; none = all).
- In dev mode (`./yenapi mode dev`) the service starts from this checkout, so code changes apply after `restart` (a console line, in a chat too; `./yenapi restart` restarts the container); otherwise they reach the image with `./yenapi build` and `./yenapi rebuild`. `mode dev` refuses a checkout without a module that runs now (`--without` goes on without it) and names the older ones. A service that does not start from the checkout, or ends by itself within a minute, runs from the image instead; the next start tries the checkout again.
- `mod install`, `mod update` and `mod remove` change the running service at once. A module that does not load goes back to the version before. Only core, and a module core imports, need a restart: the new version first starts apart, then the service starts again by itself. The copies before stay until the service has run with the new ones for 20 seconds; if it ends before that, its next start puts them back and says so (`src/pm/pending.ts`). `mod update` skips a module whose source folder is gone and names it. For a module's changed files there is `mod reload` (every module) or `mod reload <name…>` (several separated by spaces), typed in the yena app or run with `./yenapi console mod reload …` (sent to the service). Each module is taken down (its `host.onDispose` callbacks last first, then the commands, event subscriptions, server endpoints, view calls and providers it registered with the host) and its plugin runs again from its files as they are now: the import hooks give the module's files a new URL (`?yena-gen=<n>`), so they run anew while other modules keep theirs. A module that imports a reloaded one goes along (every model's module with chat, for example). A chat stays open: chat opens its session again, tells the assistant what was loaded (`yena.modules-reloaded` on the bus) and a turn that was cut off goes on. A run of a reloaded module ends. The app reads the commands and views again after the line. What a module starts on its own (timers, processes, sockets, `process` listeners, registrations in another module) it undoes in `onDispose`, or it stays behind with the old code.
- A module names the Python libraries it needs in `yena.json`, each at one exact version: `"python": ["numpy==2.3.1"]`. yena installs them into an environment of the module's own in its data, and `host.python` is the interpreter that has them. npm packages come from the module's `package.json`. Only system packages need a new image.
- A module's `yena.json` lists its skills, `"skills": ["SKILL.md"]`: one file for each kind of task, with `name`, `description` (what it does and "Use when …") and `commands`, the console commands it cannot do without. Every model gets them, a model without one of those commands does not. A skill that is out of order is left out and named in `log problems`; `tests/module-skills.test.ts` checks them all.
- Dev mode is for changing yena itself without building the image. Modules do not need it.
- GitHub Actions run the same checks on every push and pull request: here `.github/workflows/ci.yml` (the host with its locked modules, then every module's `develop` against it), in a module's repository a `ci.yml` that calls `module.yml` from here. A new module gets that `ci.yml` and a place in the `modules` list of ours.
- Modules live in `modules/` (gitignored), one repository each under [github.com/hyenayena](https://github.com/hyenayena); `mod install|update|remove|list|fix|lock` manages them.
- A module of your own, the layout of all modules and your changes to installed ones: [docs/modules.md](docs/modules.md).

## License

MIT, see [LICENSE](LICENSE).
