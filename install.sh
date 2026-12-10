#!/bin/sh
# Installer for yenapi: curl -fsSL <url>/install.sh | sh
set -eu

REPO_URL='https://github.com/hyenayena/yenapi.git'
MARK='# yenapi launcher, written by the yenapi installer (install.sh)'

paint() {
	if [ -z "${NO_COLOR:-}" ] && [ -t "$1" ]; then
		printf '\033[%sm%s\033[0m' "$2" "$3"
	else
		printf '%s' "$3"
	fi
}

say() {
	printf '%s\n' "$*"
}

heading() {
	paint 1 1 "$*"
	printf '\n'
}

warn() {
	{
		paint 2 33 'Warning:'
		printf ' %s\n' "$*"
	} >&2
}

die() {
	{
		paint 2 31 'Error:'
		printf ' %s\n' "$*"
	} >&2
	exit 1
}

die_build() {
	die "yena $1 failed (exit $2). Fix the problem and run the installer again, or run $target/yenapi build yourself."
}

has_tty() {
	(: </dev/tty) 2>/dev/null
}

# ask <question> <default>: the answer from the terminal (the default on an empty line), else the default.
ask() {
	if has_tty; then
		printf '%s' "$1" >/dev/tty
		reply=''
		read -r reply </dev/tty || reply=''
		answer=${reply:-$2}
	else
		answer=$2
	fi
}

# yes_no <question>: y/N on the terminal; no without one.
yes_no() {
	ask "$1 [y/N]: " n
	case $answer in [yY] | [yY][eE][sS]) return 0 ;; *) return 1 ;; esac
}

check_prereqs() {
	command -v git >/dev/null 2>&1 ||
		die 'git is not installed. Install git, then run the installer again.'
	command -v docker >/dev/null 2>&1 ||
		die 'Docker is not installed. Install Docker (Docker Desktop on macOS), then run the installer again.'
	docker compose version >/dev/null 2>&1 ||
		die 'Docker Compose v2 is missing (the docker compose plugin). Install it, then run the installer again.'
	docker info >/dev/null 2>&1 ||
		die 'Docker does not answer. Start Docker Desktop or the docker service (on Linux your user may need to be in the docker group), then run the installer again.'
	[ -n "${HOME:-}" ] || die 'HOME is not set.'
}

choose_folder() {
	nl='
'
	case $HOME in *"$nl"*) die 'HOME contains a newline.' ;; esac

	if [ -n "${YENA_WORKPLACE:-}" ]; then
		raw=$YENA_WORKPLACE
	elif (: </dev/tty) 2>/dev/null; then
		printf 'Projects folder (yena goes into <folder>/yenapi) [~/Projects]: ' >/dev/tty
		ans=''
		read -r ans </dev/tty || ans=''
		raw=${ans:-$HOME/Projects}
	else
		raw=$HOME/Projects
		say "No terminal to ask on; using the default projects folder $raw"
	fi

	case $raw in *"$nl"*) die 'The projects folder must not contain a newline.' ;; esac
	case $raw in
	'~') raw=$HOME ;;
	'~/'*) raw=$HOME/${raw#'~/'} ;;
	'~'*) die "Use a full path for the projects folder, not $raw" ;;
	/*) ;;
	*) raw=$PWD/$raw ;;
	esac

	mkdir -p -- "$raw" || die "Could not create $raw"
	folder=$(CDPATH= cd -- "$raw" && pwd -P) || die "Could not enter $raw"
	home_phys=$(CDPATH= cd -- "$HOME" && pwd -P) || die "Could not enter $HOME"
	if [ "$folder" = / ] || [ "$folder" = "$home_phys" ]; then
		die 'Pick a folder for your projects, not your home folder (it is mounted into the container as /workplace).'
	fi
	target=$folder/yenapi
}

is_checkout() {
	[ -d "$target/.git" ] && [ -f "$target/yenapi" ] &&
		[ -f "$target/compose.yaml" ] && [ -f "$target/src/cli.ts" ]
}

# The whole body sits in functions and main runs on the last line: a download
# cut short by `curl | sh` must run nothing.
install_checkout() {
	action=installed
	if [ -e "$target" ] || [ -L "$target" ]; then
		is_checkout || die "$target exists but is not a yenapi checkout; left untouched. Move it away or pick another projects folder."
		action=updated
		changes=$(git -C "$target" status --porcelain --untracked-files=no) ||
			die "Could not read the git status of $target."
		[ -z "$changes" ] ||
			die "$target has local changes; commit or stash them yourself, then run the installer again."
		git -C "$target" pull --ff-only ||
			die "Could not fast-forward $target (it has diverged from the remote or its branch tracks no remote branch). Update it yourself with git, then run the installer again."
	else
		git clone "$REPO_URL" "$target" ||
			die "git clone failed. Check your network, then run the installer again."
	fi
}

build_image() {
	"$target/yenapi" build || die_build build $?
}

# An update recreates the container last, so it starts with the settings written above.
recreate() {
	[ "$action" = updated ] || return 0
	say 'Recreating the container (a running yena app stops).'
	"$target/yenapi" rebuild || die_build rebuild $?
}

# --- Where yena runs: this computer (the defaults) or a server reached over the internet. ---

choose_mode() {
	mode=${YENA_INSTALL_MODE:-}
	if [ -z "$mode" ]; then
		if [ -n "${YENA_WEB_URL:-}" ]; then
			mode=server
		elif has_tty; then
			printf '%s\n' 'Where does yena run?' '  1) this computer' '  2) a server, its pages and /doer reached over the internet (behind a reverse proxy)' >/dev/tty
			ask 'Choose [1]: ' 1
			case $answer in 1 | local) mode=local ;; 2 | server) mode=server ;; *) die "Answer 1 or 2, not $answer" ;; esac
		else
			mode=local
		fi
	fi
	case $mode in local | server) ;; *) die "YENA_INSTALL_MODE is local or server, not $mode" ;; esac
}

valid_url() {
	printf '%s' "$1" | grep -Eq '^https?://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?/?$'
}

valid_name() {
	printf '%s' "$1" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$'
}

# The server answers: each preset variable skips its question.
ask_server() {
	web_url=${YENA_WEB_URL-}
	if [ -z "${YENA_WEB_URL+x}" ]; then
		ask 'Public address of yena, e.g. https://yena.example.com (empty: none yet): ' ''
		web_url=$answer
	fi
	[ -z "$web_url" ] || valid_url "$web_url" || die "The address must look like https://yena.example.com, not $web_url"

	web_proxy=${YENA_WEB_PROXY-}
	if [ -z "${YENA_WEB_PROXY+x}" ] && yes_no 'Is the domain proxied by Cloudflare (orange cloud or a Tunnel)?'; then
		web_proxy=cloudflare
	fi
	case $web_proxy in '' | cloudflare) ;; *) die "YENA_WEB_PROXY is cloudflare or empty, not $web_proxy" ;; esac

	proxy_net=${YENA_PROXY_NETWORK-}
	if [ -z "${YENA_PROXY_NETWORK+x}" ]; then
		ask 'Docker network of your reverse proxy, if it runs in Docker (empty: the proxy reaches 127.0.0.1:<port>): ' ''
		proxy_net=$answer
	fi
	[ -z "$proxy_net" ] || valid_name "$proxy_net" || die "Not a Docker network name: $proxy_net"

	web_port=${YENA_WEB_PORT:-8080}
	printf '%s' "$web_port" | grep -Eq '^[0-9]{1,5}$' || die "YENA_WEB_PORT is a port number, not $web_port"
}

# env_set <name> <value>: added to .env when it has no line for <name>; a value already there is kept.
env_set() {
	[ -n "$2" ] || return 0
	if [ -f "$env_file" ] && grep -q "^$1=" "$env_file"; then
		say "  .env keeps its $1"
		return 0
	fi
	printf '%s=%s\n' "$1" "$2" >>"$env_file" || die "Could not write $env_file"
	say "  .env: $1=$2"
}

write_env() {
	[ "$mode" = server ] || return 0
	env_file=$target/.env
	[ -e "$env_file" ] || (umask 077 && : >"$env_file") || die "Could not create $env_file"
	say 'Server settings:'
	# Only the reverse proxy reaches the port: never published on every interface of a server.
	env_set YENA_WEB_BIND 127.0.0.1
	env_set YENA_WEB_PORT "$web_port"
	env_set YENA_WEB_URL "$web_url"
	env_set YENA_WEB_PROXY "$web_proxy"
	env_set YENA_WEB_PROXY_FROM "${YENA_WEB_PROXY_FROM-}"
	[ -z "${YENA_WORKPLACE:-}" ] || env_set YENA_WORKPLACE "$folder"
}

# --- Checks of the machine ---

# Building the image needs about 1.5 GB of memory; a small server without swap fails in the middle of it.
check_memory() {
	meminfo=${YENA_INSTALL_MEMINFO:-/proc/meminfo}
	[ -r "$meminfo" ] || return 0
	mem=$(awk '/^MemTotal:/ {print $2}' "$meminfo")
	swap=$(awk '/^SwapTotal:/ {print $2}' "$meminfo")
	[ -n "$mem" ] && [ -n "$swap" ] || return 0
	[ $((mem + swap)) -lt 2000000 ] || return 0
	warn "This machine has $((mem / 1024)) MB of memory and $((swap / 1024)) MB of swap; building yena may run out. A swap file helps (as root):"
	say '  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile' >&2
	say "  echo '/swapfile none swap sw 0 0' >> /etc/fstab" >&2
}

# The chat's Bash sandbox (bubblewrap) needs mount in a user namespace. Ubuntu's docker-default AppArmor profile
# forbids it; then only apparmor=unconfined for this container lets the sandbox work.
sandbox_try() {
	docker run --rm --entrypoint sh --security-opt "seccomp=$target/seccomp.json" --security-opt no-new-privileges:true \
		--cap-drop NET_RAW --cap-drop MKNOD --cap-drop AUDIT_WRITE "$@" yenapi \
		-c 'bwrap --ro-bind / / --dev /dev --unshare-all --die-with-parent true' >/dev/null 2>&1
}

check_sandbox() {
	apparmor=keep
	[ -d "${YENA_INSTALL_APPARMOR:-/sys/kernel/security/apparmor}" ] || return 0
	sandbox_try && return 0
	if ! sandbox_try --security-opt apparmor=unconfined; then
		warn "The chat's Bash sandbox (bubblewrap) does not start in the container, even without AppArmor; chats cannot run Bash until that is fixed."
		return 0
	fi
	say ''
	say "Docker's AppArmor profile blocks the chat's Bash sandbox (bubblewrap cannot mount in its namespace)."
	say 'Without AppArmor for this container it works; seccomp, no-new-privileges and the dropped capabilities still apply.'
	case ${YENA_APPARMOR:-} in
	unconfined) apparmor=unconfined ;;
	keep) ;;
	'') if yes_no 'Turn AppArmor off for the yenapi container (compose.override.yaml)?'; then apparmor=unconfined; fi ;;
	*) die "YENA_APPARMOR is unconfined or keep, not $YENA_APPARMOR" ;;
	esac
	[ "$apparmor" = unconfined ] || warn 'AppArmor stays on: chats cannot run Bash. Run the installer again to change it.'
}

# `ports: !reset []` (no port on the host) needs Compose 2.24 or newer.
compose_resets() {
	v=$(docker compose version --short 2>/dev/null) || return 1
	v=${v#v}
	major=${v%%.*}
	rest=${v#*.}
	minor=${rest%%.*}
	case $major$minor in '' | *[!0-9]*) return 1 ;; esac
	[ "$major" -gt 2 ] || { [ "$major" -eq 2 ] && [ "$minor" -ge 24 ]; }
}

# compose.override.yaml (not in git): the proxy's network and AppArmor. One that exists is never changed.
write_override() {
	proxy_net=${proxy_net:-}
	[ -n "$proxy_net" ] || [ "$apparmor" = unconfined ] || return 0
	override=$target/compose.override.yaml
	body='# Written by the yena installer for this machine (not in git). Yours to change.
services:
  app:'
	if [ -n "$proxy_net" ]; then
		body="$body
    # The reverse proxy reaches yena at yenapi:$web_port on its network; nothing is published on the host.
    networks:
      - default
      - $proxy_net"
		if compose_resets; then
			body="$body
    ports: !reset []"
		else
			warn "Compose is older than 2.24, so the port stays published on 127.0.0.1:$web_port as well."
		fi
	fi
	if [ "$apparmor" = unconfined ]; then
		body="$body
    # Docker's AppArmor profile forbids the mount that bubblewrap (the chat's Bash sandbox) needs.
    security_opt:
      - apparmor=unconfined"
	fi
	if [ -n "$proxy_net" ]; then
		body="$body
networks:
  $proxy_net:
    name: $proxy_net
    external: true"
	fi
	if [ -e "$override" ] || [ -L "$override" ]; then
		warn "$override exists and was left as is. It should contain:"
		printf '%s\n' "$body" >&2
		return 0
	fi
	printf '%s\n' "$body" >"$override" || die "Could not write $override"
	say "Wrote $override"
}

install_launcher() {
	launcher_ok=0
	L=$HOME/.local/bin/yenapi
	if { [ -e "$L" ] || [ -L "$L" ]; } &&
		! { [ -f "$L" ] && ! [ -L "$L" ] && grep -qF -- "$MARK" "$L"; }; then
		warn "~/.local/bin/yenapi exists and was not written by this installer; left as is. Remove it and run the installer again, or start yena with $target/yenapi."
		return 0
	fi

	mkdir -p -- "$HOME/.local/bin" || die 'Could not create ~/.local/bin'
	quoted=$(printf '%s' "$target/yenapi" | sed "s/'/'\\\\''/g")
	tmp=$HOME/.local/bin/.yenapi.tmp.$$
	{
		printf '#!/bin/sh\n%s\n' "$MARK"
		printf "exec '%s' \"\$@\"\n" "$quoted"
	} >"$tmp" || die 'Could not write the launcher.'
	chmod 755 "$tmp" && mv -f -- "$tmp" "$L" || {
		rm -f -- "$tmp"
		die 'Could not install the launcher.'
	}
	launcher_ok=1

	case ":$PATH:" in
	*":$HOME/.local/bin:"*) on_path=1 ;;
	*)
		on_path=0
		sh_name=${SHELL:-}
		case ${sh_name##*/} in
		zsh) rc='~/.zshrc' ;;
		bash) rc='~/.bashrc' ;;
		*) rc='~/.zshrc or ~/.bashrc' ;;
		esac
		say "~/.local/bin is not on your PATH. Add it ($rc), then open a new terminal:"
		say 'export PATH="$HOME/.local/bin:$PATH"'
		;;
	esac
}

summary() {
	say ''
	heading "yena $action in $target"
	say "Projects folder (mounted as /workplace): $folder"
	say ''
	say 'Next:'
	if [ "$launcher_ok" = 1 ] && [ "$on_path" = 1 ]; then
		cmd=yenapi
	else
		cmd=$target/yenapi
	fi
	say "  $cmd                    start yena (a window; open as many as you like)"
	say '  claude auth login       in yena: sign in with your Claude subscription,'
	say '  claude auth add         or store an API key (see "Signing in" in the README)'
	say '  import <file>.yna       in yena: bring settings and data from another install'
	if [ "$mode" = server ]; then
		say ''
		say 'On this server:'
		if [ -n "${proxy_net:-}" ]; then
			say "  Reverse proxy -> http://yenapi:$web_port (Docker network $proxy_net)"
		else
			say "  Reverse proxy -> http://127.0.0.1:$web_port"
		fi
		say '  Caddy, for example:'
		host=${web_url#*://}
		host=${host%/}
		say "    ${host:-yena.example.com} {"
		say '        header Strict-Transport-Security "max-age=31536000"'
		if [ -n "${proxy_net:-}" ]; then say "        reverse_proxy yenapi:$web_port"; else say "        reverse_proxy 127.0.0.1:$web_port"; fi
		say '    }'
		if [ -n "${proxy_net:-}" ] && [ -z "${YENA_WEB_PROXY_FROM:-}" ] && [ -n "$web_proxy" ]; then
			say "  Other containers on $proxy_net could forge the proxy headers: give yena and the proxy a network of"
			say '  their own, or set YENA_WEB_PROXY_FROM=<the proxy'"'"'s IP> in .env (web README).'
		fi
		say '  web link                in yena: a sign-in link for its pages'
		say '  doer install            in yena: the line that installs yenadoer on another machine'
	fi
	say "  $cmd help               the script's commands"
}

main() {
	on_path=0
	check_prereqs
	choose_folder
	choose_mode
	[ "$mode" = local ] || ask_server
	install_checkout
	write_env
	check_memory
	build_image
	check_sandbox
	write_override
	recreate
	install_launcher
	summary
}

main "$@"
