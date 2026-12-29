import {readFile, realpath} from 'node:fs/promises';
import path from 'node:path';
import type {ModuleSkill} from '../api.js';

// A skill tells a model how to do one kind of task with the module's commands. A model first sees only its name and
// description, so both have to say when to open it.
export const SKILL_PATH = /^(?:[A-Za-z0-9._-]+\/)*SKILL\.md$/;
const MAX_SKILLS = 20;
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const COMMAND = /^[a-z0-9][a-z0-9_-]*$/;
const MAX_DESCRIPTION = 1024;
const HEAD = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

export function skillPathsProblem(value: unknown): string | undefined {
	if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SKILLS) return `"skills" must be a list of 1 to ${MAX_SKILLS} files`;
	const bad = value.find(p => typeof p !== 'string' || !SKILL_PATH.test(p) || p.split('/').some(s => s === '.' || s === '..'));
	if (bad !== undefined) return `"skills": ${JSON.stringify(bad)} is not a relative path of a SKILL.md inside the module, e.g. "SKILL.md" or "skills/use/SKILL.md"`;
	return new Set(value).size === value.length ? undefined : '"skills" names a file twice';
}

export type SkillsRead = {skills: ModuleSkill[]; problems: string[]};

/** The skills a module's manifest names. One that is wrong is left out and told in `problems`; the module still works. */
export async function readModuleSkills(dir: string, files: readonly string[] = []): Promise<SkillsRead> {
	const out: SkillsRead = {skills: [], problems: []};
	for (const rel of files) {
		try {
			const base = await realpath(dir);
			const file = await realpath(path.join(dir, rel));
			if (!file.startsWith(base + path.sep)) throw new Error('leads out of the module');
			const skill = parse(await readFile(file, 'utf8'));
			if (out.skills.some(s => s.name === skill.name)) throw new Error(`the name "${skill.name}" is taken by another skill of the module`);
			out.skills.push({...skill, file});
		} catch (err) {
			out.problems.push(`${rel}: ${(err as NodeJS.ErrnoException).code === 'ENOENT' ? 'there is no such file' : (err as Error).message}`);
		}
	}
	return out;
}

function parse(text: string): Omit<ModuleSkill, 'file'> {
	const head = HEAD.exec(text)?.[1];
	if (head === undefined) throw new Error('has no head (--- name, description, commands ---)');
	const value = (key: string) => new RegExp(`^${key}:[ \\t]*(.*)$`, 'm').exec(head)?.[1]?.trim() ?? '';
	const name = value('name');
	if (!NAME.test(name)) throw new Error(`"name" must be lowercase letters, digits and dashes, not "${name}"`);
	const description = value('description');
	if (description === '' || description.length > MAX_DESCRIPTION) throw new Error(`"description" must be one line of 1 to ${MAX_DESCRIPTION} characters that says when to use the skill`);
	const commands = value('commands').split(',').map(c => c.trim()).filter(Boolean);
	const bad = commands.find(c => !COMMAND.test(c));
	if (bad !== undefined) throw new Error(`"commands" are names of console commands separated by commas, not "${bad}"`);
	return {name, description, commands};
}

/** What a skill promises and yena cannot give: a command that is not there, or that no model may run. */
export function missingCommands(skill: ModuleSkill, commands: readonly {name: string}[]): string[] {
	const have = new Set(commands.map(c => c.name));
	return skill.commands.filter(c => !have.has(c));
}
