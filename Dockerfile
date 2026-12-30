# The image is yena itself: the host, core and rules. Every other module is installed into the data folder while yena runs
# (mod install) and stays there when the image is replaced. One image serves every user: bin/start picks who yena runs as.
# Ubuntu, not Alpine: libraries modules ask for come ready made for glibc (onnxruntime, for one, has nothing for musl), so a
# module installs them while yena runs. node comes from its official image.
FROM node:24-slim AS node
FROM ubuntu:26.04 AS yena
COPY --from=node /usr/local/bin/node /usr/local/bin/
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx
# git (+ ssh for git@ URLs) is used by `mod install` to download modules; bubblewrap and socat run the models' commands in
# their sandbox; tini reaps what they leave behind; python3 with venv holds the libraries modules ask for (src/pm/python.ts).
# The other packages are for the chat's small scripts: pip cannot write to the system Python (PEP 668).
RUN apt-get update && apt-get install -y --no-install-recommends \
		git openssh-client ca-certificates curl ripgrep bubblewrap socat tini tzdata procps jq \
		python3 python3-pip python3-venv python3-requests python3-yaml python3-rich python3-dateutil python3-jinja2 \
		python3-tabulate python3-click python3-bs4 python3-psutil python3-pexpect python3-wcwidth python3-tqdm \
		python3-markdown python3-pygments python3-pytest \
	&& pip install --no-cache-dir --break-system-packages ruff==0.17.8 \
	&& rm -rf /var/lib/apt/lists/*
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
# root's (after a docker exec -w into it), and git would then refuse the repository as someone else's. The same goes for
# the data when it is a folder of the Mac (a checkout's .yenapi): mod install fetches modules there.
RUN git config --system --add safe.directory '/workplace/*' \
	&& git config --system --add safe.directory '/data/*'
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install
# The host and the local copies of core and rules (see .dockerignore). Everything in /app is root's, and yena never runs
# as root in it, so nothing it runs can change it.
COPY . .
# dist/, then core and rules: a local copy, or else the locked version over https (no keys at build time), and the record
# of what went in (yenapi-image.json).
RUN npm run build && node --import tsx src/pm/bake.ts
# The user yena runs as is known only at the start, and ssh and git need it in /etc/passwd: the files are links into
# /run/yena, which bin/start fills, so this works with a read-only image too.
RUN mkdir -p /run/yena /data /workplace /stage /home/yenapi \
	&& for f in passwd group; do mv /etc/$f /etc/$f.image && cp /etc/$f.image /run/yena/$f && ln -s /run/yena/$f /etc/$f; done \
	&& ln -s /app/bin/console /usr/local/bin/yenapi
ENV YENA_DATA=/data HOME=/home/yenapi
EXPOSE 80
ENTRYPOINT ["/usr/bin/tini", "--", "sh", "/app/bin/start"]

# For work on yena from a checkout (compose.yaml): cargo runs the Rust tests of modules (dev's cargo suites, e.g.
# modules/doer/host). Crates are fetched into ~/.cargo on first use.
FROM yena AS dev
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev && rm -rf /var/lib/apt/lists/*
COPY --from=rust:1-slim /usr/local/rustup /usr/local/rustup
COPY --from=rust:1-slim /usr/local/cargo/bin /usr/local/bin
ENV RUSTUP_HOME=/usr/local/rustup

# The one to publish: a plain docker build makes it.
FROM yena
