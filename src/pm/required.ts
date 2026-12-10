// Modules every yena needs: core runs the app, rules owns the .yenarules engine and the export filters.
export const REQUIRED_MODULES = ['core', 'rules'] as const;

export const isRequiredModule = (name: string): boolean => (REQUIRED_MODULES as readonly string[]).includes(name);
