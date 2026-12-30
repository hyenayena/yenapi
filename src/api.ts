import type {IncomingMessage, ServerResponse} from 'node:http';
import type {Duplex} from 'node:stream';

export type UiElement = object;

export type FocusDirection = 'left' | 'right';

export type ViewHost = {
	isFocused(): boolean;
	columns(): number;
	rows?(): number;
	subscribe(listener: () => void): () => void;
	move(direction: FocusDirection): boolean;
	togglePanel?(): boolean;
	quit?(): void;
	setTitle?(title: string | undefined, detail?: string): void;
	isHostKey(input: string, key?: {escape?: boolean; ctrl?: boolean}): boolean;
};

// A click on the line copies `copy`, or calls `press`; after `press` the transcript draws that print again, so its `render` can show the new state.
export type PrintAction = {line: number; copy: string} | {line: number; press: () => void};

export type RenderedPrint = {text: string; actions?: PrintAction[]};

export type PrintOptions = {actions?: PrintAction[]; render?: (width: number) => string | RenderedPrint};

export type SpanTone = 'accent' | 'muted' | 'ok' | 'warn' | 'error';

export type StyledSpan = {text: string; tone?: SpanTone; bold?: boolean; decor?: boolean};

export type StyledCell = string | StyledSpan | readonly (string | StyledSpan)[];

export type StyledBlock =
	| {kind: 'line'; spans: readonly (string | StyledSpan)[]; decor?: boolean}
	| {kind: 'rule'}
	| {kind: 'table'; head?: readonly string[]; rows: readonly (readonly StyledCell[])[]; flex?: number}
	| {kind: 'text'; text: string; tone?: SpanTone};

export type MountControl = {
	close(): void;
	print?: (text: string, options?: PrintOptions) => void;
	host?: ViewHost;
	copyToClipboard?: (text: string) => boolean;
	// Draws every print that has a `render` again, for state its `render` reads that changed elsewhere.
	refresh?: () => void;
};

export type MountTarget = 'main' | 'panel';

export type MountOptions = {
	target?: MountTarget;
	activity?: boolean;
};

export type AgentPolicy = 'safe' | 'confirm' | 'deny';

export type CommandInfoSub = {
	name: string;
	aliases: string[];
	usage: string;
	description: string;
	policy: AgentPolicy;
	subcommands?: CommandInfoSub[];
};

export type CommandInfo = {
	name: string;
	description: string;
	usage?: string;
	policy: AgentPolicy;
	subcommands: CommandInfoSub[];
};

// `question`: a running command asks the user something (CommandContext.confirm); always a prompt, never answered by
// auto mode or an "always" approval.
export type CommandConfirmRequest = {line: string; command: string; subcommand?: string; caller: string; question?: string};

export type CommandRunRequest = {
	line: string;
	caller: string;
	confirm?: (req: CommandConfirmRequest) => Promise<boolean>;
	signal?: AbortSignal;
	timeoutMs?: number;
};

export type CommandRunStatus = 'ok' | 'error' | 'invalid' | 'unknown' | 'denied' | 'declined' | 'off' | 'busy' | 'timeout' | 'aborted';

export type CommandRunResult = {status: CommandRunStatus; output: string; truncated: boolean; ms: number; reason?: string};

export type CommandErrorKind = 'usage' | 'not-found' | 'not-isolated' | 'invalid' | 'failed';

export type CommandError = Error & {kind: CommandErrorKind};

export type CommandBridge = {
	list(): CommandInfo[];
	run(req: CommandRunRequest): Promise<CommandRunResult>;
};

export type CommandContext = {
	print: (text: string, options?: PrintOptions) => void;
	printStyled?: (blocks: readonly StyledBlock[]) => void;
	clear: () => void;
	exit: () => void;
	mount?: (build: (control: MountControl) => UiElement, options?: MountOptions) => Promise<void>;
	suspend?: <T>(fn: () => T | Promise<T>) => Promise<T>;
	copyToClipboard?: (text: string) => boolean;
	commandBridge?: CommandBridge;
	signal?: AbortSignal;
	headless?: boolean;
	showHelp?: (path?: string[]) => void;
	caller?: string;
	// Set for an assistant's run: asks the user a yes/no question while the command runs (false when it cannot ask).
	// Unset when the user typed the line themselves.
	confirm?: (question: string) => Promise<boolean>;
	/** 'ui': a paired yena app sent the line over the link; what only the server's own terminal may do refuses it. */
	origin?: 'ui';
	/** Set for a ui's run: runs a program in a terminal the yena app shows (a pseudo-terminal on the server). */
	terminal?: (spec: TerminalSpec) => Promise<TerminalExit>;
	/** Set for a ui's run: questions the yena app asks the user while the command runs (no views over the link). */
	dialog?: Dialog;
	/** Set for a ui's run: a view the yena app shows (its own code, fed with `spec`); resolves when the user leaves it. */
	view?: (spec: ViewSpec) => Promise<void>;
};

/**
 * A view the yena app shows for a command run over the link. `chat`: chat's view on the chat in the service, `data` being
 * `{provider, req}` as the chat host's `open` frame takes them (the module checks them in the app). `module`: one of a
 * module's views from its `ui` bundle, `data` being `{module, view, props?}`.
 */
export type ViewSpec = {kind: 'chat' | 'module'; data: Record<string, unknown>};

export type PromptKind = 'text' | 'secret' | 'typed' | 'choice';
/** `typed`: the user types `expect` to confirm (e.g. reset); `choice`: one of `choices`; `secret` is never shown or kept. */
export type PromptRequest = {kind: PromptKind; label: string; initial?: string; choices?: readonly string[]; expect?: string};

export type Dialog = {
	/** Yes or no. */
	ask(question: string): Promise<boolean>;
	/** The answer, or undefined when the user cancelled. */
	prompt(req: PromptRequest): Promise<string | undefined>;
	/** Opens the user's editor on `text` (a temporary file named after `name`); the edited text, or undefined when cancelled. */
	edit(name: string, text: string): Promise<string | undefined>;
};

export type TerminalSpec = {command: string; args?: readonly string[]; cwd?: string; env?: NodeJS.ProcessEnv};
export type TerminalExit = {code?: number; signal?: string};

export type SettingOption = {
	value: string;
	label: string;
	description?: string;
	/** What the option means, point by point: shown under it while it is selected. */
	details?: readonly string[];
};

export type SettingInline = {row: string; label?: string; section?: string};

export type Setting = {
	key: string;
	label: string;
	description?: string;
	options: SettingOption[];
	inline?: SettingInline;
	get: () => string | undefined | Promise<string | undefined>;
	set: (value: string) => void | Promise<void>;
	readOnly?: string;
};

export type SettingAction = {
	key: string;
	label: string;
	description?: string;
	open: (control: MountControl) => UiElement;
	/** For a yena app, where `open` cannot run: the console line that does the same (e.g. `account new`)… */
	line?: string;
	/** …or one text the app asks for and the service sets. */
	text?: SettingText;
};

export type SettingText = {
	label: string;
	hint?: string;
	maxLength?: number;
	initial: () => string | Promise<string>;
	/** Throws with the reason when the value is refused. */
	set: (value: string) => void | Promise<void>;
};

export type SettingsTab = {
	title: string;
	settings: Setting[];
	actions?: SettingAction[];
};

export type ArgumentDoc = {
	name: string;
	description: string;
	optional?: boolean;
	repeatable?: boolean;
};

export type OptionDoc = {
	name: string;
	aliases?: string[];
	value?: string;
	description: string;
	repeatable?: boolean;
};

export type Subcommand = {
	name: string;
	aliases?: string[];
	usage: string;
	description: string;
	agent?: AgentPolicy;
	args?: ArgumentDoc[];
	options?: OptionDoc[];
	notes?: string[];
	subcommands?: Subcommand[];
};

export type Command = {
	name: string;
	description: string;
	usage?: string;
	args?: ArgumentDoc[];
	options?: OptionDoc[];
	notes?: string[];
	subcommands?: Subcommand[];
	autostart?: boolean;
	// Runs in the background service (`--serve`, the container's main process) when one runs: its state (a
	// server, connections, a timer) is shared by every window, which sends it the command instead of running it.
	service?: boolean;
	agent?: AgentPolicy;
	settings?: SettingsTab;
	run: (args: string[], ctx: CommandContext) => void | Promise<void>;
};

export type EventBus = {
	emit(topic: string, payload: unknown): void;
	on(topic: string, handler: (payload: unknown) => void): () => void;
};

export type LogFields = Record<string, unknown>;

export type LogLevel = 'error' | 'warn' | 'info' | 'debug';

export type LogThreshold = LogLevel | 'off';

export type Logger = {
	error(message: string, fields?: LogFields): void;
	warn(message: string, fields?: LogFields): void;
	info(message: string, fields?: LogFields): void;
	debug(message: string, fields?: LogFields): void;
	child(scope: string): Logger;
	addRedactor(redact: (text: string) => string): void;
	redact?(text: string): string;
	level?(): LogThreshold;
	onLevel?(listener: (level: LogThreshold) => void): () => void;
	/**
	 * Runs `run` in a trace: every record written in it, by any module, carries the same `trace` id. It stays in the trace
	 * already open; `'new'` starts another, and an id goes on with that one (an event that came from outside, as from a process).
	 */
	trace?<T>(run: () => T, id?: string): T;
};

export type StartupAlert = {text: string; detail?: string};

/** How to do one kind of task with a module's commands; `commands` are those it cannot do without. */
export type ModuleSkill = {name: string; description: string; commands: string[]; file: string};

export type BuildInfo = {
	version: string;
	// skills: the module's skills (manifest "skills") that are in order.
	modules: {name: string; version: string; credentials?: Record<string, CredentialAccess>; category?: string; skills?: ModuleSkill[]}[];
	root?: {mode: 'image' | 'dev'; path: string; workCopy?: string};
};

export type ModuleExportRules = {deny: string[]};

export type ModuleDirs = {name: string; codeDir: string; dataDir: string; legacyExport?: ModuleExportRules};

export type RulesLayout = {root?: string; modules: ModuleDirs[]};

export type ExportFilter = {denied(rel: string, isDir: boolean): Promise<boolean>; note?: string};

export type RulesProvider = {
	exportFilter(target: ModuleDirs, part: 'data' | 'code'): Promise<ExportFilter | undefined>;
	/** The folders an assistant may write in now: the isolated projects. */
	writable?(): Promise<readonly string[]>;
};

export type RulesHostAccess = {layout(): Promise<RulesLayout>};

export type ModuleLockInfo = {source: string; version: string; commit?: string; account?: string};

export type ModuleInfo = {
	name: string;
	version: string;
	origin: 'image' | 'overlay';
	exportList?: boolean;
	lock?: ModuleLockInfo;
	host?: string;
	code: {carry: false} | {carry: true; reason: string};
};

export type ModuleDataFile = {path: string; mode: number; mtimeMs: number; data: Uint8Array};

export type ModuleDataLimits = {maxFiles: number; maxFileBytes: number; maxTotalBytes: number};

export type ModuleDataRead = {files: ModuleDataFile[]; skipped: number; notes: string[]; defaultDeny: boolean};

export type ModuleDataReplace = {name: string; files: readonly ModuleDataFile[]};

export type ModuleDataReplaced = {name: string; written: number; removed: number; kept: number; skipped: number; defaultDeny: boolean};

export type ModuleTarget = {
	name: string;
	version: string;
	source?: string;
	commit?: string;
	account?: string;
	host?: string;
	code?: readonly ModuleDataFile[];
};

export type ImportAction = 'install' | 'update' | 'downgrade' | 'unchanged';

export type ImportStep = {
	name: string;
	action: ImportAction;
	from?: string;
	to: string;
	fromCommit?: string;
	toCommit?: string;
	source?: string;
	fromFile?: boolean;
};

export type ImportPlan = {hostVersion: string; steps: ImportStep[]; untouched: string[]; problems: string[]};

export type ImportRequest = {targets: readonly ModuleTarget[]; data: readonly ModuleDataReplace[]; backupDir: string};

export type ImportResult = {plan: ImportPlan; replaced: ModuleDataReplaced[]};

export type ModuleRegistry = {
	list(): Promise<ModuleInfo[]>;
	readData(name: string, limits: ModuleDataLimits): Promise<ModuleDataRead>;
	readCode(name: string, limits: ModuleDataLimits): Promise<ModuleDataRead>;
	planImport(targets: readonly ModuleTarget[]): Promise<ImportPlan>;
	applyImport(request: ImportRequest, log: (line: string) => void): Promise<ImportResult>;
};

export type Yena = {
	commands: Command[];
	dataDir: string;
	events: EventBus;
	log: Logger;
	alerts?: StartupAlert[];
	modules?: ModuleRegistry;
	build?: BuildInfo;
	reload?: () => void;
	// Set in a window (and a one-shot run) while the background service runs: the service commands go there.
	service?: ServiceClient;
	/** Set in yena's service: core's calls from a yena app (its settings), as a module's `registerUi`. */
	registerUi?: (calls: UiCalls) => void;
};

/** A command a window sends to the background service. */
export type ServiceRun = {name: string; args: string[]; caller?: string};

/** What the service gives the command back to the window that sent it. */
export type ServiceIo = {
	print: (text: string) => void;
	printStyled: (blocks: readonly StyledBlock[]) => void;
	// Set when the window can ask its user (an assistant's run): the question is answered there.
	confirm?: (question: string) => Promise<boolean>;
	signal: AbortSignal;
};

export type ServiceHandler = (run: ServiceRun, io: ServiceIo) => Promise<void>;

export type ServiceClient = {
	/** Runs the command in the service, printing and asking through ctx; when the service is gone it throws an error with code 'ESERVICEDOWN' before anything ran. */
	run: (run: ServiceRun, ctx: CommandContext) => Promise<void>;
};

export type GitSshResolver = (account: string) => Promise<string>;

export type DevFailure = {
	at: string;
	devRoot: string;
	name: string;
	message: string;
	stack?: string;
};

export type CredentialAccess = 'read' | 'write';

export type CredentialAccount = {
	name: string;
	kind: string;
	fields: Record<string, string>;
	secrets: string[];
	disabled: boolean;
	missing: string[];
};

export type CredentialGrant = {kind: string; declared: CredentialAccess; granted?: CredentialAccess};

export type CredentialCaller = {module: string; declared: Readonly<Record<string, CredentialAccess>>};

export type CredentialCreateInput = {name: string; kind: string; fields?: Record<string, string>};

export type Credentials = {
	available(): boolean;
	grants(): Promise<CredentialGrant[]>;
	list(kind?: string): Promise<CredentialAccount[]>;
	read(account: string, field: string): Promise<string | undefined>;
	write(account: string, field: string, value: string | undefined): Promise<void>;
	create(input: CredentialCreateInput): Promise<CredentialAccount>;
	remove(account: string): Promise<void>;
};

export type CredentialProvider = {
	grants(caller: CredentialCaller): Promise<CredentialGrant[]>;
	list(kind: string | undefined, caller: CredentialCaller): Promise<CredentialAccount[]>;
	read(account: string, field: string, caller: CredentialCaller): Promise<string | undefined>;
	write(account: string, field: string, value: string | undefined, caller: CredentialCaller): Promise<void>;
	create(input: CredentialCreateInput, caller: CredentialCaller): Promise<CredentialAccount>;
	remove(account: string, caller: CredentialCaller): Promise<void>;
};

export type PluginHost = {
	dataDir: string;
	events: EventBus;
	log: Logger;
	build?: BuildInfo;
	devFailure?: () => Promise<DevFailure | undefined>;
	registerGitSsh?: (resolve: GitSshResolver) => void;
	credentials?: Credentials;
	registerCredentialProvider?: (provider: CredentialProvider) => void;
	registerRulesProvider?: (provider: RulesProvider) => RulesHostAccess;
	/** The host's web server (it listens only in the service). */
	server?: ModuleServer;
	/** The calls this module's views make from a yena app (`call` frames); the last registration wins. */
	registerUi?: (calls: UiCalls) => void;
	/** Set for a module that asks for Python libraries (`python` in its yena.json): the interpreter that has them. */
	python?: string;
	/**
	 * Called when the module is taken down (`mod reload`, and an update or removal of the module): what it started outside the host's
	 * own registries (timers, processes, sockets, process listeners, registrations in other modules) is undone here.
	 * The host itself drops the module's commands, event subscriptions, server endpoints, view calls and providers.
	 * Several may be given; they run last first.
	 */
	onDispose?: (dispose: () => void | Promise<void>) => void;
};

/** A module's calls from its views in a yena app: each takes the view's argument (JSON) and returns JSON (or nothing). */
export type UiCalls = Record<string, (arg: unknown) => unknown>;

/** What a module's view gets in a yena app: its props from the command (JSON), its module's calls, and its mount. */
export type UiViewProps = {props: unknown; call: (op: string, arg?: unknown) => Promise<unknown>; control: MountControl};

/**
 * A module's `ui` file, bundled by the service and run in a yena app: its views by name. It imports react, ink, its own
 * files and core's kit (`core/src/kit/ui.js`); the app gives it its own copies of those.
 */
export type UiModule = {views: Record<string, (p: UiViewProps) => UiElement>};

export type ServerState = 'stopped' | 'starting' | 'running' | 'busy' | 'failed';
export type ServerStatus = {state: ServerState; port?: number; baseUrl?: string; error?: string; since?: number};
/** What the server knows of a request: enough to find the client's address. */
export type ServerRequestInfo = {headers: Readonly<Record<string, string | string[] | undefined>>; socket: {remoteAddress?: string}};
export type UpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
export type RequestHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

/** The host's web server as one module sees it. */
export type ModuleServer = {
	/** A WebSocket endpoint at an exact path, /<module> or /<module>/<segment…>; it authenticates its clients itself. */
	registerUpgrade(path: string, handle: UpgradeHandler): () => void;
	/** Serves the plain HTTP requests (module pages); one module at a time. Without one every request gets 404. */
	handleRequests(handle: RequestHandler): () => void;
	status(): ServerStatus;
	/** YENA_WEB_URL when set, else this machine's loopback address. */
	baseUrl(): string;
	/** The client's address: the proxy's when the request came through the configured proxy, else the socket's peer. */
	clientAddress(req: ServerRequestInfo): string;
	/** The client reached the server over HTTPS, as the configured proxy says. */
	viaHttps(req: ServerRequestInfo): boolean;
};

export type ModulePlugin = (host: PluginHost) => Command[] | Promise<Command[]>;

/**
 * The default export of `extend.ts` in the user's changes to a module (`mod changes`): gets the module's commands and
 * gives back those yena is to have. `load` imports one of the module's files, e.g. `src/public.ts`.
 */
export type ModuleExtension = (commands: readonly Command[], host: PluginHost & {load: (file: string) => Promise<unknown>}) => Command[] | Promise<Command[]>;

export type ModuleMain = (yena: Yena) => void | Promise<void>;

export type HeadlessRequest = {
	args: string[];
	catalog?: boolean;
	// The background service: core starts the service commands and answers the windows through listen.
	serve?: {
		listen: (handler: ServiceHandler) => void;
		lines?: (runner: LineRunner) => void;
		catalog?: (provider: UiCatalogProvider) => void;
		/** The host reloads modules (`mod reload`): core takes the swap that puts their new commands in place of the old. */
		swap?: (swap: CommandSwap) => void;
	};
};

/**
 * Core's side of a module reload in the service: the old commands leave its list, the new ones take their place
 * (a new service command with autostart is started, as at the service's start). Resolves when that is done.
 */
export type CommandSwap = (removed: readonly Command[], added: readonly Command[]) => Promise<void>;

/** Where one ui-run line's output goes, and how it is cancelled. */
export type LineIo = {
	print(text: string): void;
	printStyled(blocks: readonly StyledBlock[]): void;
	signal: AbortSignal;
	copyToClipboard?(text: string): boolean;
	terminal?(spec: TerminalSpec): Promise<TerminalExit>;
	dialog?: Dialog;
	view?(spec: ViewSpec): Promise<void>;
};

/** Runs one console line for a paired ui in the service: any command, as if the user typed it in the console. */
export type LineRunner = (line: string, io: LineIo) => Promise<void>;

/** The command catalogue as plain JSON (core's own shape: names, usage, descriptions, arguments, options), for a ui's help and completion. */
export type UiCatalogProvider = () => readonly object[];

export type HeadlessMain = (yena: Yena, request: HeadlessRequest) => Promise<void>;
