import type {GitSshResolver} from '../api.js';

let resolver: GitSshResolver | undefined;
let owner: string | undefined;

export function registerGitSsh(resolve: GitSshResolver, module?: string): boolean {
	if (resolver) return false;
	resolver = resolve;
	owner = module;
	return true;
}

/** Drops the resolver the module registered (its reload); another module's stays. */
export function releaseGitSsh(module: string): void {
	if (resolver && owner === module) {
		resolver = undefined;
		owner = undefined;
	}
}

export async function gitSshFor(account: string): Promise<string> {
	if (!resolver) throw new Error('--account needs the account module (mod install account)');
	return resolver(account);
}

export function resetGitSsh(): void {
	resolver = undefined;
	owner = undefined;
}
