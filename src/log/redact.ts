import {maskSecrets} from '../kit/secrets.js';

const MAX_REDACTORS = 64;

export type Redactor = {
	add(redact: (text: string) => string): void;
	apply(text: string): string;
};

export function createRedactor(): Redactor {
	const registered: Array<(text: string) => string> = [];
	return {
		add(redact) {
			if (typeof redact !== 'function' || registered.includes(redact)) return;
			registered.push(redact);
			if (registered.length > MAX_REDACTORS) registered.shift();
		},
		apply(text) {
			let out = text;
			for (const redact of registered) {
				try {
					const next = redact(out);
					if (typeof next !== 'string') return '[unredactable]';
					out = next;
				} catch {
					return '[unredactable]';
				}
			}
			return maskSecrets(out);
		},
	};
}
