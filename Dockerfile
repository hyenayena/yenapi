FROM node:24-alpine
# git (+ ssh for git@ URLs) is used by `mod install` to download modules; bubblewrap and socat run the
# chat's Bash in its sandbox (modules/claude src/chat/sandbox.ts); curl and GNU grep replace the BusyBox
# applets, which lack downloads and grep -P / --include; python3 runs the chat's scripts and tools (packages go
# into a venv under /tmp or a project: the image is read-only and Alpine's pip refuses system installs, PEP 668)
RUN apk add --no-cache git openssh-client bash ripgrep bubblewrap socat curl grep python3 py3-pip tzdata gcompat
# cargo (with rust) runs the Rust tests of modules (dev's cargo suites, e.g. modules/doer/host); release binaries are
# built only by each module's own CI. Crates are fetched into ~/.cargo (the home is a tmpfs) on first use.
RUN apk add --no-cache cargo
# Python libraries for the chat's small dev scripts, installed from apk because pip cannot write to the system
# Python (PEP 668); anything else still goes into a venv. jq and ruff are standalone binaries.
RUN apk add --no-cache jq ruff py3-requests py3-yaml py3-rich py3-dateutil py3-jinja2 py3-tabulate py3-click \
	py3-beautifulsoup4 py3-psutil py3-pexpect py3-wcwidth py3-tqdm py3-markdown py3-pygments py3-pytest
# GitHub's published host keys (docs.github.com, "GitHub's SSH key fingerprints"), so ssh to github.com is
# verified on a fresh container without mounting the host's known_hosts. Rebuild the image if GitHub rotates them.
RUN printf '%s\n' \
	'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' \
	'github.com ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT/y6v0mKV0U2w0WZ2YB/++Tpockg=' \
	'github.com ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQCj7ndNxQowgcQnjshcLrqPEiiphnt+VTTvDP6mHBL9j1aNUkY4Ue1gvwnGLVlOhGeYrnZaMgRK6+PKCUXaDbC7qtbW8gIkhL7aGCsOr/C56SJMy/BCZfxd1nWzAOxSDPgVsmerOBYfNqltV9/hWCqBywINIR+5dIg6JTJ72pcEpEjcYgXkE2YEFXV1JHnsKgbLWNlhScqb2UmyRkQyytRLtL+38TGxkxCflmO+5Z8CSSNY7GidjMIZ7Q4zMjA2n1nGrlTDkzwDCsw+wqFPGQA179cnfGWOWRVruj16z6XyvxvjJwbz0wQZ75XK5tKSb7FNyeIEs4TT4jk+S4dhPeAUC5y+bDYirYgM4GC7uEnztnZyaVWQ7B381AK4Qdrwt51ZqExKbQpTUNn+EjqoTwvqNj4kqx5QUCI0ThS/YkOxJCXmPUWZbhjpCg56i+2aB6CmK2JGhn57K5mj0MNdBXA4/WnwH6XoPWJzK5Nyu2zB3nAZp+S5hpQs+p1vN1/wsjk=' \
	> /etc/ssh/ssh_known_hosts
# The account module's ssh config: git in a repository that uses an account signs through that account's
# ssh-agent, also inside the chat's Bash sandbox, whose own GIT_SSH_COMMAND bypasses core.sshCommand
# (modules/account src/agent.ts). The file is in YENA_DATA, which the sandbox cannot write. It goes into the
# main config: the sandbox hides /etc/ssh/ssh_config.d (Claude Code masks that folder, not the main file).
RUN printf '\nInclude /data/account/ssh_config\n' >> /etc/ssh/ssh_config
# The projects belong to the user yena runs as, but Docker Desktop on a Mac sometimes reports a mounted folder as
# root's (after a docker exec -w into it), and git would then refuse the repository as someone else's.
RUN git config --system --add safe.directory '/workplace/*'
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install
# The host and the local module copies (see .dockerignore). The image's /app is read-only at runtime
# (compose.yaml read_only); it changes only with ./yenapi build.
COPY . .
# dist/ for ./yenapi start; then modules: install scripts of the local copies, locked modules missing from
# the context fetched over https (no keys at build time), and the record of what went in (yenapi-image.json).
RUN npm run build && node --import tsx src/pm/bake.ts
# The user everything runs as (compose.yaml user): the one who runs ./yenapi, so files made in the projects are theirs.
# ssh needs the uid in /etc/passwd, and the image is read-only at runtime, so it is made here; an image user with the
# same uid (node, 1000) gives way. Last, so a build for another user reuses every layer above. 0 keeps root.
ARG YENA_UID=0
ARG YENA_GID=0
RUN if [ "$YENA_UID" != 0 ]; then \
		for u in $(awk -F: -v id="$YENA_UID" '$3 == id {print $1}' /etc/passwd); do deluser "$u"; done; \
		group=$(awk -F: -v id="$YENA_GID" '$3 == id {print $1}' /etc/group); \
		if [ -z "$group" ]; then addgroup -g "$YENA_GID" yenapi && group=yenapi; fi; \
		adduser -D -H -h /home/yenapi -s /bin/sh -u "$YENA_UID" -G "$group" yenapi; \
	fi
CMD ["npm", "run", "dev"]
