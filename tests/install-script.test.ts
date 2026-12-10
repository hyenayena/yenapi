import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {chmod, mkdir, mkdtemp, readdir, readFile, realpath, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const script = fileURLToPath(new URL('../install.sh', import.meta.url));
const MARK = '# yenapi launcher, written by the yenapi installer (install.sh)';
const ESC = String.fromCharCode(27);

const YENA_STUB = `#!/bin/sh
echo "yena $*" >> "$STUB_LOG"
for a in "$@"; do echo "arg:$a" >> "$STUB_LOG"; done
if [ "$1" = build ] && [ -n "\${STUB_BUILD_EXIT-}" ]; then exit "$STUB_BUILD_EXIT"; fi
exit 0
`;

const DOCKER_STUB = `#!/bin/sh
echo "docker $*" >> "$STUB_LOG"
case "$1 $2" in
"compose version")
	if [ "$3" = --short ] && [ -n "\${STUB_COMPOSE_VERSION-}" ]; then echo "$STUB_COMPOSE_VERSION"; fi
	exit "\${STUB_COMPOSE_EXIT:-0}" ;;
esac
if [ "$1" = run ]; then
	case "$*" in *apparmor=unconfined*) exit "\${STUB_RUN_UNCONFINED_EXIT:-0}" ;; esac
	exit "\${STUB_RUN_EXIT:-0}"
fi
if [ "$1" = info ]; then exit "\${STUB_INFO_EXIT:-0}"; fi
exit 0
`;

const GIT_STUB = `#!/bin/sh
echo "git $*" >> "$STUB_LOG"
if [ "$1" = clone ]; then
	mkdir -p "$3/.git" "$3/src"
	: > "$3/src/cli.ts"
	: > "$3/compose.yaml"
	cat > "$3/yenapi" <<'INNER'
${YENA_STUB}INNER
	chmod 755 "$3/yenapi"
	exit 0
fi
if [ "$1" = -C ]; then
	case "$3" in
	status) printf '%s' "\${STUB_GIT_STATUS-}"; exit 0 ;;
	pull) exit "\${STUB_PULL_EXIT:-0}" ;;
	esac
fi
exit 0
`;

async function makeFixture() {
	const root = await realpath(await mkdtemp(path.join(tmpdir(), 'install-script-')));
	const home = path.join(root, 'home');
	const bin = path.join(root, 'bin');
	const gitOnly = path.join(root, 'gitbin');
	const log = path.join(root, 'stub.log');
	for (const d of [home, bin, gitOnly]) await mkdir(d);
	await writeFile(path.join(bin, 'git'), GIT_STUB, {mode: 0o755});
	await writeFile(path.join(bin, 'docker'), DOCKER_STUB, {mode: 0o755});
	await writeFile(path.join(gitOnly, 'git'), GIT_STUB, {mode: 0o755});
	await chmod(path.join(bin, 'git'), 0o755);
	await chmod(path.join(bin, 'docker'), 0o755);
	await chmod(path.join(gitOnly, 'git'), 0o755);
	await writeFile(log, '');
	return {root, home, bin, gitOnly, log, work: path.join(root, 'Proj'), target: path.join(root, 'Proj', 'yenapi')};
}

type Fixture = Awaited<ReturnType<typeof makeFixture>>;

function run(fx: Fixture, extra: Record<string, string | undefined> = {}, opts: {file?: string; argv?: string[]; pathVar?: string} = {}) {
	const env: Record<string, string> = {
		PATH: opts.pathVar ?? `${fx.bin}:/usr/bin:/bin`,
		HOME: fx.home,
		STUB_LOG: fx.log,
		YENA_WORKPLACE: fx.work,
		// The machine checks look at the real host only in the tests that ask for them.
		YENA_INSTALL_MODE: 'local',
		YENA_INSTALL_MEMINFO: '/nonexistent',
		YENA_INSTALL_APPARMOR: '/nonexistent',
	};
	for (const [k, v] of Object.entries(extra)) {
		if (v === undefined) delete env[k];
		else env[k] = v;
	}
	const argv = opts.argv ?? [script];
	const r = spawnSync(opts.file ?? '/bin/sh', argv, {cwd: fx.root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000});
	return {status: r.status, stdout: r.stdout, stderr: r.stderr, out: r.stdout + r.stderr};
}

async function lines(fx: Fixture): Promise<string[]> {
	return (await readFile(fx.log, 'utf8')).split('\n').filter(l => l && !l.startsWith('arg:'));
}

const gitLines = (all: string[]) => all.filter(l => l.startsWith('git '));
const hasGit = (all: string[]) => gitLines(all).length > 0;

async function makeCheckout(dir: string) {
	await mkdir(path.join(dir, '.git'), {recursive: true});
	await mkdir(path.join(dir, 'src'));
	await writeFile(path.join(dir, 'src', 'cli.ts'), '');
	await writeFile(path.join(dir, 'compose.yaml'), '');
	await writeFile(path.join(dir, 'yenapi'), YENA_STUB, {mode: 0o755});
	await chmod(path.join(dir, 'yenapi'), 0o755);
}

const launcherOf = (fx: Fixture) => path.join(fx.home, '.local', 'bin', 'yenapi');
const URL_ = 'https://github.com/hyenayena/yenapi.git';

test('the installer passes a POSIX sh syntax check', () => {
	const r = spawnSync('/bin/sh', ['-n', script], {encoding: 'utf8'});
	assert.equal(r.status, 0, r.stderr);
});

test('a fresh install clones, builds, writes a launcher that forwards its arguments', async () => {
	const fx = await makeFixture();
	fx.work = path.join(fx.root, "my 'proj dir", 'new');
	fx.target = path.join(fx.work, 'yenapi');
	const r = run(fx);
	assert.equal(r.status, 0, r.out);
	assert.deepEqual(await lines(fx), [
		'docker compose version',
		'docker info',
		`git clone ${URL_} ${fx.target}`,
		'yena build',
	]);
	const launcher = launcherOf(fx);
	assert.equal((await stat(launcher)).mode & 0o777, 0o755);
	assert.match(await readFile(launcher, 'utf8'), new RegExp(MARK.replace(/[()]/g, '\\$&')));
	assert.ok(r.stdout.includes(fx.target));
	assert.ok(r.stdout.includes(fx.work));
	await writeFile(fx.log, '');
	const l = spawnSync(launcher, ['a', 'b c'], {env: {PATH: '/usr/bin:/bin', STUB_LOG: fx.log}, encoding: 'utf8'});
	assert.equal(l.status, 0, l.stderr);
	assert.deepEqual((await readFile(fx.log, 'utf8')).split('\n').filter(x => x.startsWith('arg:')), ['arg:a', 'arg:b c']);
});

test('a tilde in YENA_WORKPLACE expands to HOME', async () => {
	const fx = await makeFixture();
	const r = run(fx, {YENA_WORKPLACE: '~/P'});
	assert.equal(r.status, 0, r.out);
	assert.ok(existsSync(path.join(fx.home, 'P', 'yenapi', '.git')));
	assert.ok(gitLines(await lines(fx)).includes(`git clone ${URL_} ${path.join(fx.home, 'P', 'yenapi')}`));
});

for (const kind of ['home', 'home/.', 'root']) {
	test(`refuses ${kind} as the projects folder`, async () => {
		const fx = await makeFixture();
		const value = kind === 'home' ? fx.home : kind === 'root' ? '/' : `${fx.home}/.`;
		const r = run(fx, {YENA_WORKPLACE: value});
		assert.equal(r.status, 1);
		assert.match(r.stderr, /Pick a folder for your projects/);
		assert.ok(!hasGit(await lines(fx)));
	});
}

test('an existing checkout is updated: status, pull, build, rebuild', async () => {
	const fx = await makeFixture();
	await makeCheckout(fx.target);
	const r = run(fx);
	assert.equal(r.status, 0, r.out);
	const all = await lines(fx);
	assert.deepEqual(all.slice(2), [
		`git -C ${fx.target} status --porcelain --untracked-files=no`,
		`git -C ${fx.target} pull --ff-only`,
		'yena build',
		'yena rebuild',
	]);
	assert.ok(!all.some(l => l.startsWith('git clone')));
});

test('local changes in the checkout stop the update', async () => {
	const fx = await makeFixture();
	await makeCheckout(fx.target);
	const r = run(fx, {STUB_GIT_STATUS: ' M x'});
	assert.equal(r.status, 1);
	assert.match(r.stderr, /local changes/);
	const all = await lines(fx);
	assert.ok(!all.some(l => l.includes('pull') || l.startsWith('yena')));
});

test('a failed fast-forward stops before the build', async () => {
	const fx = await makeFixture();
	await makeCheckout(fx.target);
	const r = run(fx, {STUB_PULL_EXIT: '1'});
	assert.equal(r.status, 1);
	assert.match(r.stderr, /fast-forward/);
	assert.ok(!(await lines(fx)).some(l => l.startsWith('yena')));
});

test('a folder that is not a checkout is left untouched', async () => {
	const fx = await makeFixture();
	await mkdir(fx.target, {recursive: true});
	await writeFile(path.join(fx.target, 'notes.txt'), 'mine');
	const r = run(fx);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /not a yenapi checkout/);
	assert.deepEqual(await readdir(fx.target), ['notes.txt']);
	const all = await lines(fx);
	assert.ok(!hasGit(all));
	assert.ok(!all.some(l => l.startsWith('yena')));
});

test('a foreign launcher is kept with a warning; an installer launcher is replaced', async () => {
	const fx = await makeFixture();
	await mkdir(path.dirname(launcherOf(fx)), {recursive: true});
	await writeFile(launcherOf(fx), 'foreign\n');
	const r = run(fx);
	assert.equal(r.status, 0, r.out);
	assert.match(r.stderr, /Warning/);
	assert.equal(await readFile(launcherOf(fx), 'utf8'), 'foreign\n');

	const fy = await makeFixture();
	const first = run(fy);
	assert.equal(first.status, 0, first.out);
	fy.work = path.join(fy.root, 'Other');
	const second = run(fy);
	assert.equal(second.status, 0, second.out);
	const text = await readFile(launcherOf(fy), 'utf8');
	assert.ok(text.includes(path.join(fy.root, 'Other', 'yenapi')));
	assert.ok(!text.includes(path.join(fy.root, 'Proj', 'yenapi')));
});

test('the PATH hint appears only when ~/.local/bin is not on PATH', async () => {
	const fx = await makeFixture();
	const off = run(fx);
	assert.match(off.stdout, /export PATH=/);
	const fy = await makeFixture();
	const on = run(fy, {}, {pathVar: `${fy.bin}:${fy.home}/.local/bin:/usr/bin:/bin`});
	assert.equal(on.status, 0, on.out);
	assert.doesNotMatch(on.stdout, /export PATH=/);
});

test('missing compose v2 and a stopped daemon stop before any git call', async () => {
	const fx = await makeFixture();
	const a = run(fx, {STUB_COMPOSE_EXIT: '1'});
	assert.equal(a.status, 1);
	assert.match(a.stderr, /Compose v2/);
	const b = run(fx, {STUB_INFO_EXIT: '1'});
	assert.equal(b.status, 1);
	assert.match(b.stderr, /Docker does not answer/);
	assert.ok(!hasGit(await lines(fx)));
});

test('missing docker stops the installer', {skip: ['/bin/docker', '/usr/bin/docker'].some(existsSync) ? 'docker is installed' : false}, async () => {
	const fx = await makeFixture();
	const r = run(fx, {}, {pathVar: `${fx.gitOnly}:/usr/bin:/bin`});
	assert.equal(r.status, 1);
	assert.match(r.stderr, /Docker is not installed/);
	assert.ok(!hasGit(await lines(fx)));
});

const setsid = ['/usr/bin/setsid', '/bin/setsid'].find(existsSync);
test('without a terminal or YENA_WORKPLACE the default folder is used', {skip: setsid ? false : 'setsid is missing'}, async () => {
	const fx = await makeFixture();
	const r = run(fx, {YENA_WORKPLACE: undefined}, {file: setsid, argv: ['/bin/sh', script]});
	assert.equal(r.status, 0, r.out);
	assert.ok(existsSync(path.join(fx.home, 'Projects', 'yenapi', '.git')));
});

test('output on a pipe has no escape bytes', async () => {
	const fx = await makeFixture();
	const ok = run(fx);
	assert.ok(!ok.out.includes(ESC));
	const bad = run(fx, {YENA_WORKPLACE: fx.home});
	assert.ok(!bad.out.includes(ESC));
});

test('a failed build exits 1 with its exit code', async () => {
	const fx = await makeFixture();
	const r = run(fx, {STUB_BUILD_EXIT: '3'});
	assert.equal(r.status, 1);
	assert.match(r.stderr, /failed \(exit 3\)/);
});

const hasBash = existsSync('/bin/bash') || existsSync('/usr/bin/bash');
const busybox = ['/bin/busybox', '/usr/bin/busybox'].find(existsSync);

test('a fresh install works under bash --posix', {skip: hasBash ? false : 'bash is missing'}, async () => {
	const fx = await makeFixture();
	const r = run(fx, {}, {file: 'bash', argv: ['--posix', script], pathVar: `${fx.bin}:/usr/bin:/bin`});
	assert.equal(r.status, 0, r.out);
	assert.ok(existsSync(path.join(fx.target, '.git')));
});

test('a fresh install works under busybox sh', {skip: busybox ? false : 'busybox is missing'}, async () => {
	const fx = await makeFixture();
	const r = run(fx, {}, {file: busybox, argv: ['sh', script]});
	assert.equal(r.status, 0, r.out);
	assert.ok(existsSync(path.join(fx.target, '.git')));
});

const SERVER = {YENA_INSTALL_MODE: 'server', YENA_WEB_URL: 'https://yena.example.com', YENA_WEB_PROXY: 'cloudflare', YENA_PROXY_NETWORK: 'edge', STUB_COMPOSE_VERSION: '2.30.1'};

test('a local install writes no .env and no override', async () => {
	const fx = await makeFixture();
	const r = run(fx);
	assert.equal(r.status, 0, r.out);
	assert.ok(!existsSync(path.join(fx.target, '.env')));
	assert.ok(!existsSync(path.join(fx.target, 'compose.override.yaml')));
	assert.doesNotMatch(r.stdout, /Reverse proxy/);
});

test('a server install writes its settings to a private .env, joins the proxy network and prints the proxy setup', async () => {
	const fx = await makeFixture();
	const r = run(fx, SERVER);
	assert.equal(r.status, 0, r.out);
	const env = await readFile(path.join(fx.target, '.env'), 'utf8');
	assert.equal(env, `YENA_WEB_BIND=127.0.0.1\nYENA_WEB_PORT=8080\nYENA_WEB_URL=https://yena.example.com\nYENA_WEB_PROXY=cloudflare\nYENA_WORKPLACE=${await realpath(fx.work)}\n`);
	assert.equal((await stat(path.join(fx.target, '.env'))).mode & 0o777, 0o600);
	const override = await readFile(path.join(fx.target, 'compose.override.yaml'), 'utf8');
	assert.match(override, /networks:\n      - default\n      - edge\n    ports: !reset \[\]/);
	assert.match(override, /\nnetworks:\n  edge:\n    name: edge\n    external: true\n/);
	assert.doesNotMatch(override, /apparmor/);
	assert.match(r.stdout, /yena\.example\.com \{\n.*Strict-Transport-Security.*\n\s+reverse_proxy yenapi:8080/);
	assert.match(r.stdout, /YENA_WEB_PROXY_FROM/, 'warns that neighbours on the network could forge the headers');
	assert.match(r.stdout, /web link/);
});

test('a value already in .env is kept, and an existing override is left as is', async () => {
	const fx = await makeFixture();
	await makeCheckout(fx.target);
	await writeFile(path.join(fx.target, '.env'), 'YENA_WEB_PORT=9000\n');
	await writeFile(path.join(fx.target, 'compose.override.yaml'), 'mine\n');
	const r = run(fx, {...SERVER, YENA_WEB_PROXY_FROM: '172.30.0.2'});
	assert.equal(r.status, 0, r.out);
	const env = await readFile(path.join(fx.target, '.env'), 'utf8');
	assert.match(env, /^YENA_WEB_PORT=9000\n/);
	assert.doesNotMatch(env, /YENA_WEB_PORT=8080/);
	assert.match(env, /YENA_WEB_PROXY_FROM=172\.30\.0\.2/);
	assert.equal(await readFile(path.join(fx.target, 'compose.override.yaml'), 'utf8'), 'mine\n');
	assert.match(r.stderr, /compose\.override\.yaml exists and was left as is/);
	const yena = (await lines(fx)).filter(l => l.startsWith('yena '));
	assert.deepEqual(yena, ['yena build', 'yena rebuild'], 'the container is recreated after the settings are written');
	assert.doesNotMatch(r.stdout, /could forge/, 'no warning once YENA_WEB_PROXY_FROM is set');
});

test('a bad server answer stops before anything is cloned', async () => {
	const fx = await makeFixture();
	for (const bad of [{YENA_WEB_URL: 'https://x.example.com/path'}, {YENA_WEB_URL: "https://a'b"}, {YENA_PROXY_NETWORK: 'a b'}, {YENA_WEB_PROXY: 'nginx'}, {YENA_INSTALL_MODE: 'cloud'}]) {
		const r = run(fx, {...SERVER, ...bad});
		assert.equal(r.status, 1, JSON.stringify(bad));
	}
	assert.ok(!hasGit(await lines(fx)));
});

test('an old Compose keeps the port on 127.0.0.1 with a warning', async () => {
	const fx = await makeFixture();
	const r = run(fx, {...SERVER, STUB_COMPOSE_VERSION: '2.20.0'});
	assert.equal(r.status, 0, r.out);
	assert.doesNotMatch(await readFile(path.join(fx.target, 'compose.override.yaml'), 'utf8'), /reset/);
	assert.match(r.stderr, /older than 2\.24/);
});

test('when AppArmor blocks the sandbox: unconfined goes to the override, keep warns, a sandbox broken anyway only warns', async () => {
	const apparmor = await mkdtemp(path.join(tmpdir(), 'apparmor-'));
	const blocked = {YENA_INSTALL_APPARMOR: apparmor, STUB_RUN_EXIT: '1'};

	const yes = await makeFixture();
	let r = run(yes, {...blocked, YENA_APPARMOR: 'unconfined'});
	assert.equal(r.status, 0, r.out);
	assert.match(await readFile(path.join(yes.target, 'compose.override.yaml'), 'utf8'), /security_opt:\n      - apparmor=unconfined/);

	const no = await makeFixture();
	r = run(no, {...blocked, YENA_APPARMOR: 'keep'});
	assert.equal(r.status, 0, r.out);
	assert.ok(!existsSync(path.join(no.target, 'compose.override.yaml')));
	assert.match(r.stderr, /AppArmor stays on/);

	const broken = await makeFixture();
	r = run(broken, {...blocked, STUB_RUN_UNCONFINED_EXIT: '1'});
	assert.match(r.stderr, /even without AppArmor/);
	assert.ok(!existsSync(path.join(broken.target, 'compose.override.yaml')));

	const fine = await makeFixture();
	r = run(fine, {YENA_INSTALL_APPARMOR: apparmor});
	assert.doesNotMatch(r.out, /AppArmor/);
});

test('little memory and no swap: a warning with the swap commands, and the install goes on', async () => {
	const fx = await makeFixture();
	const meminfo = path.join(fx.root, 'meminfo');
	await writeFile(meminfo, 'MemTotal:         949000 kB\nMemFree: 1 kB\nSwapTotal:             0 kB\n');
	let r = run(fx, {YENA_INSTALL_MEMINFO: meminfo});
	assert.equal(r.status, 0, r.out);
	assert.match(r.stderr, /926 MB of memory and 0 MB of swap/);
	assert.match(r.stderr, /mkswap \/swapfile/);
	await writeFile(meminfo, 'MemTotal:         949000 kB\nSwapTotal:        2097148 kB\n');
	r = run(await makeFixture(), {YENA_INSTALL_MEMINFO: meminfo});
	assert.doesNotMatch(r.stderr, /swap/);
});
