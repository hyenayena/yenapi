# yenapi

A terminal workspace with an assistant. yena is a small host that loads modules: the terminal UI and console (`core`) and the `.yenarules` engine (`rules`), both required, a chat that runs Claude Code through the Agent SDK (`claude`), projects, tasks, a scheduler, an encrypted credential store (`account`) and more. Everything runs in a Docker container.

yena is an independent project. It is not made, endorsed or supported by Anthropic. It runs the unmodified Claude Code published by Anthropic.

## Requirements

- git
- Docker with Compose v2
- A POSIX shell (Linux or macOS)
- An Anthropic API key (recommended), or your own Claude subscription (see [Anthropic's rules](#anthropics-rules))

## Quick start

One command installs yenapi (it needs the requirements above; the Docker daemon must be running):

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

On Linux it also warns when memory and swap are too small to build the image (with the commands for a swap file), and checks that the chat's Bash sandbox (bubblewrap) starts in the container: Ubuntu's `docker-default` AppArmor profile blocks it, and the installer then offers to turn AppArmor off for the yenapi container only (seccomp, `no-new-privileges` and the dropped capabilities stay). The proxy's network and that choice go into `compose.override.yaml` (not in git; one that exists is never changed). Run it again to update, or `./yenapi update` in the checkout: it fast-forwards the checkout (not when it has local changes or has diverged) and rebuilds the image; the service and background chats stop and start again. After the service starts it looks for updates of yenapi and its modules in the background (once a day; `YENA_UPDATE_CHECK=off` turns it off). The console command `update` updates the modules that have a newer version and restarts the service; yenapi itself is updated only with `./yenapi update` on the server.

Or by hand:

```sh
git clone https://github.com/hyenayena/yenapi.git
cd yenapi
./yenapi build   # builds the image; the base modules in yenapi-modules.json are fetched over https
./yenapi up      # starts the container and the service
./yenapi         # shows the status
```

The checkout folder must be named `yenapi`. Its parent folder is mounted as `/workplace` (your projects); set `YENA_WORKPLACE=<dir>` to mount another folder. App data (settings, chat history, encrypted credentials) lives in `./.yenapi`, outside the image.

yenapi has no window of its own: the terminal UI is the yena app (its connection to yenapi is being built). The container runs the yenapi service (`bin/serve`, restarted by itself and by Docker after a reboot): the web server, the doers' connections, the scheduler and the chat live there. `./yenapi` (or `./yenapi status`) shows whether the container and the service run and the address; `./yenapi logs` shows the service's output; `./yenapi restart` restarts it.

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

## Signing in

Pick one:

- **API key (recommended):** export `ANTHROPIC_API_KEY` on the host before `./yenapi` starts the container, or store a key from the console: `mod install account`, then `account grant claude` and `claude auth add` (hidden input; the key is encrypted at rest).
- **Your own Claude subscription:** `claude auth login` runs Claude Code's own sign-in. yena does not store this login; Claude Code keeps it in its own config.

`claude auth status` shows which account a new chat uses. Open the chat with `chat`.

## Anthropic's rules

Using Claude through yena is subject to Anthropic's terms: the [Consumer Terms](https://www.anthropic.com/legal/consumer-terms) for subscriptions, the [Commercial Terms](https://www.anthropic.com/legal/commercial-terms) for API keys, the [Usage Policy](https://www.anthropic.com/legal/aup) and Claude Code's [legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) page. In short:

- Use only accounts that are your own. Do not share credentials or run yena for other people on your account.
- A subscription is for ordinary, individual use, signed in only through Claude Code's own login. yena stores no claude.ai login or subscription token and never switches accounts at a usage limit.
- Anything automated or unattended uses an API key. Chats started by yena's scheduler run only on an API key; do not script Claude Code on a subscription (e.g. from a scheduled shell job).
- Building something for other people on top of yena: use API keys, each user with their own.

Details: the `claude` module README, section "Policy caveat".

## Development

- `./yenapi dev check [suite…]` typechecks and tests the host and the modules (`host` and module names; none = all).
- In dev mode (`./yenapi mode dev`) the service starts from this checkout, so code changes apply after a restart (`./yenapi restart`); otherwise they reach the image with `./yenapi build` and `./yenapi rebuild`.
- A module's changes apply without a restart in dev mode: `mod reload` (every module) or `mod reload <name…>` (several separated by spaces), typed in the yena app or run with `./yenapi console mod reload …` (sent to the service). Each module is taken down (its `host.onDispose` callbacks last first, then the commands, event subscriptions, server endpoints, view calls and providers it registered with the host) and its plugin runs again from its files as they are now: the import hooks give the module's files a new URL (`?yena-gen=<n>`), so they run anew while other modules keep theirs. A module that imports a reloaded one goes along (claude, gemini, grok, clan, pin and interact with chat, for example). core, and a module core imports, are not reloaded: restart the service for them. A chat or run of a reloaded module ends; the app reads the commands and views again after the line. What a module starts on its own (timers, processes, sockets, `process` listeners, registrations in another module) it undoes in `onDispose`, or it stays behind with the old code.
- Modules live in `modules/` (gitignored), one repository each under [github.com/hyenayena](https://github.com/hyenayena); `mod install|update|remove|list|fix|lock` manages them.

## License

MIT, see [LICENSE](LICENSE).
