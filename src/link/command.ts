import type {Command, CommandContext, Logger} from '../api.js';
import {usageError} from '../usage-error.js';
import {linkCodes, linkUrlOf} from './protocol/code.js';
import {fingerprint} from './protocol/fingerprint.js';
import type {Pairings} from './pairing.js';
import {DEVICE_NAME, type LinkStore} from './store.js';

export type LinkCommandDeps = {
	store: LinkStore | undefined;
	pairings: Pairings;
	/** The web address of this server (YENA_WEB_URL, else loopback). */
	baseUrl: () => string;
	log: Logger;
	/** Ends the device's live connection at once. */
	onForget?: (name: string) => void;
};

const ONLY_YOU = (sub: string) => `"link ${sub}" is only for you to run on the server (./yenapi ${sub}), never for an assistant`;
const NOT_FROM_UI = (sub: string) => `"link ${sub}" runs only in the server's own terminal (./yenapi ${sub}), not from a paired yena app: a device cannot pair or unpair devices`;
const NO_SERVICE = 'The yenapi service is not running, and pairing lives there: start it (./yenapi restart) and run this again';

/** Refuses an assistant's run, a paired ui's run and a run outside the service. */
function guard(ctx: CommandContext, sub: string, needsService: boolean): void {
	if (ctx.caller !== undefined || ctx.confirm !== undefined) throw Object.assign(new Error(ONLY_YOU(sub)), {kind: 'failed' as const});
	if (ctx.origin === 'ui') throw Object.assign(new Error(NOT_FROM_UI(sub)), {kind: 'failed' as const});
	if (needsService && ctx.headless === true) throw Object.assign(new Error(NO_SERVICE), {kind: 'failed' as const});
}

export function createLinkCommand(deps: LinkCommandDeps): Command {
	const store = (): LinkStore => {
		if (!deps.store) throw new Error('The ui link needs YENA_DATA: its keys are kept in the host data there');
		return deps.store;
	};
	return {
		name: 'link',
		description: 'The ui link: pair the yena app on your machines with this server, list and forget them',
		usage: 'link <subcommand>',
		args: [{name: 'subcommand', description: 'pair, devices or forget'}],
		service: true,
		agent: 'deny',
		subcommands: [
			{name: 'pair', usage: 'link pair [name]', description: 'Make a one-time pairing code for a yena app (10 minutes)', args: [{name: 'name', description: 'The device name, e.g. laptop (default: device-<n>)'}], agent: 'deny'},
			{name: 'devices', usage: 'link devices', description: 'List the paired devices with their fingerprints', agent: 'deny'},
			{name: 'forget', usage: 'link forget <name>', description: 'Unpair a device; it can no longer connect', args: [{name: 'name', description: 'The device name'}], agent: 'deny'},
		],
		async run(args, ctx) {
			const [sub, ...rest] = args;
			if (sub === undefined) {
				if (ctx.showHelp) ctx.showHelp();
				else ctx.print('link <subcommand>');
				return;
			}
			if (sub === 'pair') {
				guard(ctx, 'pair', true);
				if (rest.length > 1) throw usageError('Usage: link pair [name]');
				const s = store();
				const taken = new Set([...s.devices().map(d => d.name), ...deps.pairings.names()]);
				let name = rest[0];
				if (name === undefined) {
					let n = 1;
					while (taken.has(`device-${n}`)) n++;
					name = `device-${n}`;
				}
				if (!DEVICE_NAME.test(name)) throw usageError('A device name is 1 to 32 characters: a-z, 0-9 and -');
				if (s.devices().some(d => d.name === name)) throw usageError(`A device named ${name} is already paired (link forget ${name} first, or pick another name)`);
				const url = linkUrlOf(deps.baseUrl());
				const p = deps.pairings.create(name);
				const code = linkCodes.encode({pub: s.serverKey().pub, psk: p.psk, id: p.id, expires: Math.floor(p.expires / 1000), url});
				p.psk.fill(0);
				deps.log.info('link pairing code made', {device: name});
				ctx.print(`Pairing code for ${name} (works once, until ${new Date(p.expires).toISOString().slice(11, 16)} UTC):`);
				ctx.print('');
				ctx.print(code);
				ctx.print('');
				ctx.print(`In the yena app on that machine: yena connect, then paste the code. It connects to ${url}.`);
				if (/^ws:\/\/(127\.|localhost|\[::1\])/.test(url)) ctx.print('This address works only on this machine: set YENA_WEB_URL to the address other machines reach yenapi at.');
				ctx.print('Then compare the six words both sides show (link devices here).');
				return;
			}
			if (sub === 'devices') {
				guard(ctx, 'devices', false);
				if (rest.length > 0) throw usageError('Usage: link devices');
				const s = store();
				const list = s.devices();
				const waiting = deps.pairings.names();
				if (list.length === 0 && waiting.length === 0) {
					ctx.print('No device is paired. Pair one with ./yenapi pair [name].');
					return;
				}
				const apiPub = s.serverKey().pub;
				for (const d of list) ctx.print(`${d.name}  ${fingerprint(apiPub, Buffer.from(d.pub, 'hex'))}  paired ${d.added.slice(0, 10)}${d.lastSeen ? `, last seen ${d.lastSeen.slice(0, 16).replace('T', ' ')} UTC` : ''}`);
				for (const name of waiting) ctx.print(`${name}  (pairing code waiting)`);
				return;
			}
			if (sub === 'forget') {
				guard(ctx, 'forget', true);
				if (rest.length !== 1) throw usageError('Usage: link forget <name>');
				const name = rest[0] as string;
				if (!DEVICE_NAME.test(name) || !store().remove(name)) throw usageError(`No paired device named ${name.slice(0, 32)}`);
				deps.onForget?.(name);
				deps.log.info('link device forgotten', {device: name});
				ctx.print(`Forgot ${name}: it can no longer connect.`);
				return;
			}
			throw usageError(`Unknown subcommand: ${sub.slice(0, 64)}. See "help link"`);
		},
	};
}
