export type SilentPlace = {line: number; code: string};

// A failure dropped without a word: an empty catch, a promise's catch that only gives a value, an error listener that does nothing.
const VALUE = String.raw`(?:undefined|null|false|true|''|0|\[\]|\{\}|\(\{\}\))`;
const SILENT = new RegExp(
	[
		String.raw`catch(?: \([^)]*\))? \{(?:\s|//[^\n]*\n)*\}`,
		String.raw`\.catch\(\(\w*\) => (?:/\*[^*]*\*/ )?${VALUE}\)`,
		String.raw`\.on(?:ce)?\('error', \(\) => (?:/\*[^*]*\*/ )?${VALUE}\)`,
	].join('|'),
	'g',
);

/**
 * Where the code drops a failure and says nothing. A place that must, says why in a comment starting with "quiet:", in it
 * or on the line above. Reads the text only: a catch that does something else and still hides the error is not found.
 */
export function silentPlaces(code: string): SilentPlace[] {
	const lines = code.split('\n');
	const out: SilentPlace[] = [];
	for (const m of code.matchAll(SILENT)) {
		const line = code.slice(0, m.index).split('\n').length;
		const end = line + m[0].split('\n').length - 1;
		if (lines.slice(Math.max(0, line - 2), end).some(l => l.includes('quiet:'))) continue;
		out.push({line, code: lines[line - 1]!.trim()});
	}
	return out;
}
