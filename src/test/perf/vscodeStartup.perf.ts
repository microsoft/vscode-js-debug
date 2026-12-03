/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

/**
 * End-to-end benchmark of VS Code dev startup under the debugger. Emulates
 * VS Code running the "Renderer and Main processes" compound from the
 * vscode repo's launch.json ("Launch VS Code Internal" + "Attach to Main
 * Process") against js-debug's standalone DAP server (dapDebugServer.ts).
 *
 * The server is bundled with esbuild into `<outDir>/server` and run under
 * Electron-as-node (like the extension host) or plain node. A small DAP
 * client then plays VS Code: it handles `startDebugging` reverse requests
 * by opening a new connection per child target, sends breakpoints to every
 * session, polls the workbench renderer for the `code/didStartWorkbench`
 * performance mark, then tears everything down.
 *
 *   npx tsx src/test/perf/vscodeStartup.perf.ts --vscode Q:\vscode \
 *     --scenario none,bp --mode cold,warm --runs 3 --runtime electron
 *
 * Options (lists may be comma-separated or repeated):
 *   --scenario none|bp      `none` sets no breakpoints, `bp` sets breakpoints
 *                           (defaults below, override with --bp file:line)
 *   --mode cold|warm        `cold` deletes the breakpoint predictor cache
 *                           (__workspaceCachePath) before each run
 *   --runs N                measured runs per scenario/mode (default 3)
 *   --warmup N              unmeasured runs per scenario/mode (default 1)
 *   --runtime electron|node runtime for the DAP server (default electron)
 *   --outDir DIR            results, trace logs, server bundle
 *   --vscode DIR            VS Code dev checkout (default ../vscode)
 *   --chromePort / --mainPort / --userDataDir / --cacheDir / --timeout
 *   --noBuild               reuse an existing server bundle in outDir
 *   --reuseServer           use one DAP server for all runs, like relaunching in
 *                           the same VS Code window, instead of one per run
 *
 * Ports and the profile default to values different from launch.json so a
 * VS Code dev instance the user is running isn't disturbed. Only processes
 * started by this harness (identified by PID tree or the dedicated
 * user-data-dir in their command line) are ever killed.
 */

import { execFileSync, spawn } from 'child_process';
import * as esbuild from 'esbuild';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { parseArgs } from 'util';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { nativeNodeModulesPlugin } = require('../../build/esbuildPlugins');

const repoRoot = path.resolve(__dirname, '../../..');

const { values: args } = parseArgs({
  options: {
    scenario: { type: 'string', multiple: true, default: ['none,bp'] },
    mode: { type: 'string', multiple: true, default: ['cold,warm'] },
    runs: { type: 'string', default: '3' },
    warmup: { type: 'string', default: '1' },
    runtime: { type: 'string', default: 'electron' },
    vscode: { type: 'string', default: path.resolve(repoRoot, '../vscode') },
    outDir: { type: 'string', default: path.resolve(repoRoot, '../tmp/vscode-startup-bench') },
    userDataDir: {
      type: 'string',
      default: path.resolve(repoRoot, '../tmp/vscode-oss-bench-profile'),
    },
    cacheDir: { type: 'string' },
    chromePort: { type: 'string', default: '9333' },
    mainPort: { type: 'string', default: '5975' },
    timeout: { type: 'string', default: '180000' },
    bp: { type: 'string', multiple: true },
    noBuild: { type: 'boolean', default: false },
    reuseServer: { type: 'boolean', default: false },
  },
});

const splitList = (v: string[]) => v.flatMap(s => s.split(',')).filter(Boolean);
const scenarios = splitList(args.scenario as string[]);
const modes = splitList(args.mode as string[]);
const vscodeDir = path.resolve(args.vscode as string);
const outDir = path.resolve(args.outDir as string);
const userDataDir = path.resolve(args.userDataDir as string);
const cacheDir = path.resolve((args.cacheDir as string) || path.join(outDir, 'cache'));
const chromePort = Number(args.chromePort);
const mainPort = Number(args.mainPort);
const runTimeout = Number(args.timeout);
const electronExe = path.join(vscodeDir, '.build/electron/Code - OSS.exe');

/** Breakpoints in code that is only run on user action, so they're never hit. */
const breakpoints = (args.bp as string[] | undefined)?.map(s => {
  const i = s.lastIndexOf(':');
  return { file: path.resolve(vscodeDir, s.slice(0, i)), line: Number(s.slice(i + 1)) };
}) ?? [
  // `app.on('new-window-for-tab')` handler, macOS only
  { file: path.join(vscodeDir, 'src/vs/code/electron-main/app.ts'), line: 659 },
  // `deleteFiles()`, run when deleting from the explorer
  { file: path.join(vscodeDir, 'src/vs/workbench/contrib/files/browser/fileActions.ts'), line: 89 },
];

// ---------------------------------------------------------------------------
// DAP client

interface IDapMessage {
  seq: number;
  type: 'request' | 'response' | 'event';
  command?: string;
  event?: string;
  request_seq?: number;
  success?: boolean;
  message?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  arguments?: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body?: any;
}

class DapClient extends EventEmitter {
  private seq = 1;
  private buffer = Buffer.alloc(0);
  private readonly pending = new Map<
    number,
    { resolve(v: IDapMessage): void; reject(e: Error): void }
  >();
  public closed = false;

  public static connect(port: number) {
    return new Promise<DapClient>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => resolve(new DapClient(socket)));
      socket.once('error', reject);
    });
  }

  constructor(private readonly socket: net.Socket) {
    super();
    socket.on('data', d => this.onData(d));
    socket.on('error', () => undefined);
    socket.on('close', () => {
      this.closed = true;
      for (const p of this.pending.values()) {
        p.reject(new Error('connection closed'));
      }
      this.pending.clear();
      this.emit('close');
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  public request(command: string, args?: unknown): Promise<any> {
    if (this.closed) {
      return Promise.reject(new Error('connection closed'));
    }
    const seq = this.seq++;
    this.write({ seq, type: 'request', command, arguments: args });
    return new Promise<IDapMessage>((resolve, reject) => this.pending.set(seq, { resolve, reject }))
      .then(r => {
        if (!r.success) {
          throw new Error(`${command} failed: ${r.message} ${JSON.stringify(r.body)}`);
        }
        return r.body;
      });
  }

  public respond(req: IDapMessage, body: unknown = {}, success = true, message?: string) {
    this.write({
      seq: this.seq++,
      type: 'response',
      request_seq: req.seq,
      command: req.command,
      success,
      message,
      body,
    });
  }

  public close() {
    this.socket.destroy();
  }

  private write(msg: IDapMessage) {
    if (this.closed) {
      return;
    }
    const json = Buffer.from(JSON.stringify(msg), 'utf8');
    this.socket.write(`Content-Length: ${json.length}\r\n\r\n`);
    this.socket.write(json);
  }

  private onData(data: Buffer) {
    this.buffer = Buffer.concat([this.buffer, data]);
    while (true) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        return;
      }
      const header = this.buffer.subarray(0, headerEnd).toString('ascii');
      const length = Number(/Content-Length: *(\d+)/i.exec(header)?.[1]);
      if (this.buffer.length < headerEnd + 4 + length) {
        return;
      }
      const body = this.buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString('utf8');
      this.buffer = this.buffer.subarray(headerEnd + 4 + length);
      const msg: IDapMessage = JSON.parse(body);
      if (msg.type === 'response') {
        const p = this.pending.get(msg.request_seq!);
        this.pending.delete(msg.request_seq!);
        p?.resolve(msg);
      } else if (msg.type === 'event') {
        this.emit('event', msg);
      } else {
        this.emit('request', msg);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Session tree, emulating VS Code's debug service

interface ISessionRecord {
  id: number;
  parent?: number;
  type: string;
  name: string;
  request: string;
  started: number;
  initialized?: number;
  configurationDone?: number;
  launchResponse?: number;
  launchError?: string;
  terminated?: number;
}

interface IRunResult {
  scenario: string;
  mode: string;
  runtime: string;
  index: number;
  warmup: boolean;
  traceLog: string;
  serverStartMs: number;
  sessions: ISessionRecord[];
  stops: { session: string; reason: string; description?: string; time: number }[];
  errors: string[];
  rendererSessionId?: number;
  rendererSessionStarted?: number;
  rendererAttached?: number;
  mainAttachResponse?: number;
  mainChildAttached?: number;
  chromeLaunchResponse?: number;
  didStartWorkbenchPolled?: number;
  didStartWorkbench?: number;
  didLoadExtensions?: number;
  rendererMarks?: Record<string, number>;
  mainMarks?: Record<string, number>;
  timedOut?: boolean;
  codeProcessesBefore?: number;
  codeProcessesAfter?: number;
  leftoverKilled?: number;
}

class Session {
  public readonly record: ISessionRecord;
  public readonly children: Session[] = [];
  public launched = false;

  constructor(
    public readonly run: RunContext,
    public readonly dap: DapClient,
    public readonly config: Record<string, unknown>,
    parent?: Session,
  ) {
    this.record = {
      id: run.sessions.length,
      parent: parent?.record.id,
      type: String(config.type),
      name: String(config.name),
      request: String(config.request),
      started: run.now(),
    };
    run.sessions.push(this);
    dap.on('event', (e: IDapMessage) => this.onEvent(e));
    dap.on('request', (r: IDapMessage) => this.onRequest(r));
    dap.on('close', () => (this.record.terminated ??= run.now()));
  }

  /** Runs the startup sequence like VS Code does. */
  public async start() {
    await this.dap.request('initialize', {
      clientID: 'vscode',
      clientName: 'Visual Studio Code',
      adapterID: this.config.type,
      pathFormat: 'path',
      linesStartAt1: true,
      columnsStartAt1: true,
      supportsVariableType: true,
      supportsVariablePaging: true,
      supportsRunInTerminalRequest: true,
      locale: 'en',
      supportsProgressReporting: true,
      supportsInvalidatedEvent: true,
      supportsMemoryReferences: true,
      supportsArgsCanBeInterpretedByShell: true,
      supportsMemoryEvent: true,
      supportsStartDebuggingRequest: true,
      supportsANSIStyling: true,
    });

    // VS Code sends launch right after initialize, without waiting for configurationDone
    try {
      await this.dap.request(this.record.request, this.config);
      this.record.launchResponse = this.run.now();
      this.launched = true;
    } catch (e) {
      this.record.launchError = e.message;
      this.run.result.errors.push(`${this.record.name}: ${e.message}`);
    }
  }

  private async onInitialized() {
    this.record.initialized = this.run.now();
    await Promise.all(
      this.run.breakpoints.map(bp =>
        this.dap.request('setBreakpoints', {
          source: { name: path.basename(bp.file), path: bp.file },
          lines: [bp.line],
          breakpoints: [{ line: bp.line }],
          sourceModified: false,
        })
      ),
    );
    await this.dap.request('setExceptionBreakpoints', { filters: [] });
    await this.dap.request('configurationDone', {});
    this.record.configurationDone = this.run.now();
  }

  private onEvent(e: IDapMessage) {
    switch (e.event) {
      case 'initialized':
        this.onInitialized().catch(err => this.run.result.errors.push(String(err)));
        break;
      case 'stopped':
        this.run.result.stops.push({
          session: this.record.name,
          reason: e.body.reason,
          description: e.body.description ?? e.body.text,
          time: this.run.now(),
        });
        this.dap
          .request('continue', { threadId: e.body.threadId })
          .catch(err => this.run.result.errors.push(`continue: ${err.message}`));
        break;
      case 'terminated':
        this.record.terminated ??= this.run.now();
        break;
    }
  }

  private onRequest(r: IDapMessage) {
    switch (r.command) {
      case 'startDebugging':
        this.dap.respond(r, {});
        this.run.startChild(this, r.arguments).catch(err =>
          this.run.result.errors.push(`child: ${err.message}`)
        );
        break;
      case 'runInTerminal': {
        const [cmd, ...rest] = r.arguments.args as string[];
        const cp = spawn(cmd, rest, {
          cwd: r.arguments.cwd,
          env: { ...process.env, ...r.arguments.env },
          shell: !!r.arguments.argsCanBeInterpretedByShell,
          stdio: 'ignore',
        });
        this.run.extraPids.push(cp.pid!);
        this.dap.respond(r, { processId: cp.pid });
        break;
      }
      default:
        this.dap.respond(r, {});
    }
  }
}

// ---------------------------------------------------------------------------
// Process management (only our own processes)

interface IProc {
  pid: number;
  ppid: number;
  name: string;
  cmd: string;
}

function listProcesses(): IProc[] {
  const out = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress',
    ],
    { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
  );
  return (JSON.parse(out) as {
    ProcessId: number;
    ParentProcessId: number;
    Name: string;
    CommandLine: string | null;
  }[]).map(p => ({
    pid: p.ProcessId,
    ppid: p.ParentProcessId,
    name: p.Name,
    cmd: p.CommandLine ?? '',
  }));
}

const countCodeProcesses = (procs: IProc[]) =>
  procs.filter(p => p.name.toLowerCase() === 'code - oss.exe').length;

/** Gets processes we own: the given roots, anything using our profile, and their descendants. */
function ownedProcesses(procs: IProc[], rootPids: number[]) {
  const profile = userDataDir.toLowerCase();
  const owned = new Set(
    procs.filter(p => rootPids.includes(p.pid) || p.cmd.toLowerCase().includes(profile)).map(
      p => p.pid,
    ),
  );
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of procs) {
      if (!owned.has(p.pid) && owned.has(p.ppid) && p.pid !== process.pid) {
        owned.add(p.pid);
        grew = true;
      }
    }
  }
  return procs.filter(p => owned.has(p.pid));
}

function killOwned(rootPids: number[]) {
  const owned = ownedProcesses(listProcesses(), rootPids);
  for (const p of owned) {
    try {
      process.kill(p.pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  return owned;
}

// ---------------------------------------------------------------------------
// Running

const delay = (ms: number) => new Promise(r => setTimeout(r, ms));

let sharedServer: Awaited<ReturnType<typeof startServer>> | undefined;

async function startServer(runtime: string, logPath: string) {
  const serverJs = path.join(outDir, 'server', 'dapDebugServer.js');
  const exe = runtime === 'node' ? process.execPath : electronExe;
  const cp = spawn(exe, [serverJs, '0', '127.0.0.1'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const log = fs.createWriteStream(logPath);
  cp.stdout.pipe(log);
  cp.stderr.pipe(log);
  const port = await new Promise<number>((resolve, reject) => {
    let out = '';
    cp.stdout.on('data', d => {
      out += d;
      const m = /listening at .*:(\d+)/.exec(out);
      if (m) {
        resolve(Number(m[1]));
      }
    });
    cp.on('exit', code => reject(new Error(`server exited with ${code}: ${out}`)));
  });
  return { cp, port };
}

class RunContext {
  public readonly sessions: Session[] = [];
  public readonly extraPids: number[] = [];
  public t0 = Date.now();
  public serverPort = 0;

  constructor(
    public readonly result: IRunResult,
    public readonly breakpoints: { file: string; line: number }[],
  ) {}

  public now() {
    return Date.now() - this.t0;
  }

  public async startTopLevel(config: Record<string, unknown>) {
    const session = new Session(this, await DapClient.connect(this.serverPort), config);
    await session.start();
    return session;
  }

  public async startChild(parent: Session, req: { request: string; configuration: object }) {
    const config = { ...req.configuration, request: req.request };
    const child = new Session(this, await DapClient.connect(this.serverPort), config, parent);
    parent.children.push(child);
    await child.start();
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseEvalResult(result: string): any {
  let v: unknown = result;
  for (let i = 0; i < 3 && typeof v === 'string'; i++) {
    try {
      v = JSON.parse(v);
    } catch {
      v = (v as string).replace(/^'(.*)'$/s, '$1');
      try {
        v = JSON.parse(v as string);
      } catch {
        break;
      }
    }
  }
  return v;
}

const pollExpr = `(() => {
  try {
    if (typeof location === 'undefined' || !/workbench[^/]*\\.html/.test(location.href)) return 'notwb';
    const m = globalThis.MonacoPerformanceMarks;
    if (!m) return 'nomarks';
    const names = m.getMarks().map(x => x.name);
    return names.includes('code/didLoadExtensions') ? 'loaded' : names.includes('code/didStartWorkbench') ? 'ready' : 'wait';
  } catch (e) { return 'err:' + e; }
})()`;

const marksExpr =
  `JSON.stringify(globalThis.MonacoPerformanceMarks ? globalThis.MonacoPerformanceMarks.getMarks() : null)`;

async function fetchMarks(s: Session, t0: number) {
  const r = await s.dap.request('evaluate', { expression: marksExpr, context: 'clipboard' });
  const marks = parseEvalResult(r.result) as { name: string; startTime: number }[] | null;
  if (!marks) {
    return undefined;
  }
  const rel: Record<string, number> = {};
  for (const m of marks) {
    rel[m.name] ??= m.startTime - t0;
  }
  return rel;
}

async function runOnce(
  scenario: string,
  mode: string,
  runtime: string,
  index: number,
  warmup: boolean,
) {
  const tag = `${scenario}-${mode}-${runtime}-${warmup ? 'warmup' : 'run'}${index}`;
  const runDir = path.join(outDir, 'runs', tag);
  fs.rmSync(runDir, { recursive: true, force: true });
  fs.mkdirSync(runDir, { recursive: true });
  const traceLog = path.join(runDir, 'trace.json');

  if (mode === 'cold') {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
  fs.mkdirSync(cacheDir, { recursive: true });

  const before = listProcesses();
  const stale = ownedProcesses(before, []);
  if (stale.length) {
    console.warn(`  killing ${stale.length} stale processes using ${userDataDir}`);
    killOwned([]);
    await delay(1000);
  }

  const result: IRunResult = {
    scenario,
    mode,
    runtime,
    index,
    warmup,
    traceLog,
    serverStartMs: 0,
    sessions: [],
    stops: [],
    errors: [],
    codeProcessesBefore: countCodeProcesses(before),
  };

  const serverStart = Date.now();
  const server = args.reuseServer
    ? (sharedServer ??= await startServer(runtime, path.join(outDir, 'server-shared.log')))
    : await startServer(runtime, path.join(runDir, 'server.log'));
  const serverPids = args.reuseServer ? [] : [server.cp.pid!];
  result.serverStartMs = Date.now() - serverStart;

  const ctx = new RunContext(result, scenario === 'bp' ? breakpoints : []);
  ctx.serverPort = server.port;
  ctx.t0 = Date.now();

  const outFiles = [`${vscodeDir.replace(/\\/g, '/')}/out/**/*.js`];
  const common = {
    __workspaceFolder: vscodeDir,
    __workspaceCachePath: cacheDir,
  };
  const chromeConfig = {
    type: 'pwa-chrome',
    request: 'launch',
    name: 'Launch VS Code Internal',
    runtimeExecutable: path.join(vscodeDir, 'scripts/code.bat'),
    port: chromePort,
    timeout: 0,
    env: {
      VSCODE_EXTHOST_WILL_SEND_SOCKET: null,
      VSCODE_SKIP_PRELAUNCH: '1',
      VSCODE_DEV_DEBUG_OBSERVABLES: '1',
    },
    cleanUp: 'wholeBrowser',
    killBehavior: 'polite',
    runtimeArgs: [
      `--inspect-brk=${mainPort}`,
      '--no-cached-data',
      `--crash-reporter-directory=${path.join(vscodeDir, '.profile-oss/crashes')}`,
      '--disable-features=CalculateNativeWinOcclusion',
      '--disable-extension=vscode.vscode-api-tests',
    ],
    userDataDir,
    webRoot: vscodeDir,
    pauseForSourceMap: false,
    outFiles,
    browserLaunchLocation: 'workspace',
    ...common,
    trace: { logFile: traceLog.replace(/\.json$/, '-chrome.json') },
  };
  const nodeConfig = {
    type: 'pwa-node',
    request: 'attach',
    name: 'Attach to Main Process',
    timeout: 30000,
    port: mainPort,
    continueOnAttach: true,
    outFiles,
    ...common,
    trace: { logFile: traceLog.replace(/\.json$/, '-node.json') },
  };

  let chrome: Session | undefined;
  let node: Session | undefined;
  const deadline = ctx.t0 + runTimeout;
  try {
    const chromeP = ctx.startTopLevel(chromeConfig).then(s => (chrome = s));
    const nodeP = ctx.startTopLevel(nodeConfig).then(s => (node = s));
    chromeP.catch(e => result.errors.push(`chrome: ${e.message}`));
    nodeP.catch(e => result.errors.push(`node: ${e.message}`));

    // Poll pages until the workbench has started and loaded extensions
    let renderer: Session | undefined;
    const inflight = new Set<Session>();
    while (Date.now() < deadline && result.didLoadExtensions === undefined) {
      const candidates = renderer
        ? [renderer]
        : ctx.sessions.filter(s =>
          s.launched && s.record.type === 'pwa-chrome' && s.record.parent !== undefined
        );
      for (const s of candidates) {
        if (inflight.has(s) || s.dap.closed) {
          continue;
        }
        inflight.add(s);
        s.dap
          .request('evaluate', { expression: pollExpr, context: 'repl' })
          .then(r => {
            const status = String(parseEvalResult(r.result));
            if (status === 'notwb' || status.startsWith('err:')) {
              return;
            }
            if (!renderer) {
              renderer = s;
              result.rendererSessionId = s.record.id;
            }
            if (status === 'ready' || status === 'loaded') {
              result.didStartWorkbenchPolled ??= ctx.now();
            }
            if (status === 'loaded') {
              result.didLoadExtensions ??= ctx.now();
            }
          })
          .catch(() => undefined)
          .finally(() => inflight.delete(s));
      }
      await delay(100);
    }

    if (result.didLoadExtensions === undefined) {
      result.timedOut = true;
      result.errors.push(`timed out after ${runTimeout}ms`);
    }

    // The editor worker can start after extensions load, wait a bit for it.
    const workerDeadline = Math.min(deadline, Date.now() + 15_000);
    while (
      Date.now() < workerDeadline
      && !ctx.sessions.some(s =>
        s.record.name === 'editorWorkerService' && s.record.launchResponse !== undefined
      )
    ) {
      await delay(100);
    }

    if (renderer) {
      result.rendererSessionStarted = renderer.record.started;
      result.rendererAttached = renderer.record.launchResponse;
      try {
        result.rendererMarks = await fetchMarks(renderer, ctx.t0);
        result.didStartWorkbench = result.rendererMarks?.['code/didStartWorkbench'];
        result.didLoadExtensions = result.rendererMarks?.['code/didLoadExtensions']
          ?? result.didLoadExtensions;
      } catch (e) {
        result.errors.push(`renderer marks: ${e.message}`);
      }
    }

    const nodeRoot = ctx.sessions.find(s => s.config === nodeConfig);
    result.mainAttachResponse = nodeRoot?.record.launchResponse;
    result.chromeLaunchResponse = ctx.sessions.find(s => s.config === chromeConfig)?.record
      .launchResponse;
    const mainChild = ctx.sessions.find(s => s.record.parent === nodeRoot?.record.id && s.launched);
    result.mainChildAttached = mainChild?.record.launchResponse;
    if (mainChild) {
      try {
        result.mainMarks = await fetchMarks(mainChild, ctx.t0);
      } catch (e) {
        result.errors.push(`main marks: ${e.message}`);
      }
    }
  } finally {
    // Disconnect like stopping the compound in VS Code
    const tops = [chrome, node].filter((s): s is Session => !!s && !s.dap.closed);
    await Promise.all(
      tops.map(s =>
        Promise.race([
          s.dap.request('disconnect', { restart: false, terminateDebuggee: true }).catch(() =>
            undefined
          ),
          delay(10_000),
        ])
      ),
    );
    await Promise.race([
      Promise.all(tops.map(s => new Promise(r => (s.dap.closed ? r(0) : s.dap.once('close', r))))),
      delay(5000),
    ]);
    for (const s of ctx.sessions) {
      s.dap.close();
    }

    const killed = killOwned([...serverPids, ...ctx.extraPids]);
    result.leftoverKilled = killed.filter(p => p.pid !== server.cp.pid).length;
    await delay(1000);
    const after = listProcesses();
    const remaining = ownedProcesses(after, serverPids);
    if (remaining.length) {
      result.errors.push(
        `processes remaining after cleanup: ${remaining.map(p => p.pid).join(',')}`,
      );
    }
    result.codeProcessesAfter = countCodeProcesses(after);
    result.sessions = ctx.sessions.map(s => s.record);
    fs.writeFileSync(path.join(runDir, 'result.json'), JSON.stringify(result, null, 2));
  }

  return result;
}

async function buildServer() {
  const serverDir = path.join(outDir, 'server');
  fs.rmSync(serverDir, { recursive: true, force: true });
  const entries = [
    'src/dapDebugServer.ts',
    'src/common/sourceMaps/fsWorker.ts',
    'src/common/sourceMaps/renameWorker.ts',
    'src/common/hash/hash.ts',
    'src/targets/node/bootloader.ts',
    'src/targets/node/watchdog.ts',
  ];
  // fsWorkerPool and friends resolve their workers next to __dirname, so
  // emit every entry flat into the same directory.
  await esbuild.build({
    entryPoints: entries.map(e => path.join(repoRoot, e)),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outdir: serverDir,
    entryNames: '[name]',
    external: ['vscode'],
    logLevel: 'error',
    plugins: [nativeNodeModulesPlugin()],
  });
  const wasmDir = path.join(repoRoot, 'node_modules/@c4312/chromehash/pkg');
  for (const f of fs.readdirSync(wasmDir).filter(f => f.endsWith('.wasm'))) {
    fs.copyFileSync(path.join(wasmDir, f), path.join(serverDir, f));
  }
}

const median = (xs: (number | undefined)[]) => {
  const v = xs.filter((x): x is number => typeof x === 'number').sort((a, b) => a - b);
  if (!v.length) {
    return undefined;
  }
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};

const fmt = (n: number | undefined) => (n === undefined ? '-' : String(Math.round(n)));

const columns: [string, (r: IRunResult) => number | undefined][] = [
  ['mainAttach', r => r.mainAttachResponse],
  ['rendererStart', r => r.rendererSessionStarted],
  ['rendererAttach', r => r.rendererAttached],
  ['willLoadWbMain', r => r.rendererMarks?.['code/willLoadWorkbenchMain']],
  ['didStartWb', r => r.didStartWorkbench],
  ['didStartWbPoll', r => r.didStartWorkbenchPolled],
  ['didLoadExts', r => r.didLoadExtensions],
  ['mainDidStartMain', r => r.mainMarks?.['code/didStartMain']],
  ['editorWorker', r => {
    const s = r.sessions.find(s => s.name === 'editorWorkerService');
    return s?.launchResponse !== undefined && s.started !== undefined
      ? s.launchResponse - s.started
      : undefined;
  }],
  ['stops', r => r.stops.length],
];

function printRow(label: string, values: (number | undefined)[]) {
  console.log([label.padEnd(26), ...values.map(v => fmt(v).padStart(18))].join(''));
}

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  if (!args.noBuild) {
    console.log(`Bundling dapDebugServer into ${path.join(outDir, 'server')}`);
    await buildServer();
  } else if (!fs.existsSync(path.join(outDir, 'server', 'dapDebugServer.js'))) {
    throw new Error(`--noBuild was passed but no server bundle exists in ${outDir}`);
  }

  const runtime = args.runtime as string;
  const all: IRunResult[] = [];
  console.log(['run'.padEnd(26), ...columns.map(c => c[0].padStart(18))].join(''));
  for (const mode of modes) {
    for (const scenario of scenarios) {
      const total = Number(args.warmup) + Number(args.runs);
      for (let i = 0; i < total; i++) {
        const warmup = i < Number(args.warmup);
        const index = warmup ? i : i - Number(args.warmup);
        const r = await runOnce(scenario, mode, runtime, index, warmup);
        printRow(
          `${scenario}/${mode}${warmup ? ' (warmup)' : ` #${index}`}`,
          columns.map(c => c[1](r)),
        );
        if (r.errors.length) {
          console.log(`    errors: ${r.errors.join('; ')}`);
        }
        for (const s of r.stops) {
          console.log(`    stopped in ${s.session} (${s.reason}) at ${s.time}ms`);
        }
        console.log(
          `    Code - OSS processes before/after: ${r.codeProcessesBefore}/${r.codeProcessesAfter}, leftovers killed: ${r.leftoverKilled}`,
        );
        if (!warmup) {
          all.push(r);
        }
      }
    }
  }

  console.log(`\nMedians (ms since sessions were started, runtime=${runtime})`);
  console.log(['scenario/mode'.padEnd(26), ...columns.map(c => c[0].padStart(18))].join(''));
  for (const mode of modes) {
    for (const scenario of scenarios) {
      const rs = all.filter(r => r.mode === mode && r.scenario === scenario);
      printRow(`${scenario}/${mode} (n=${rs.length})`, columns.map(c => median(rs.map(c[1]))));
    }
  }
  fs.writeFileSync(path.join(outDir, `summary-${runtime}.json`), JSON.stringify(all, null, 2));
  if (sharedServer) {
    killOwned([sharedServer.cp.pid!]);
  }
  console.log(`\nResults and trace logs in ${path.join(outDir, 'runs')}`);
}

main().then(
  () => process.exit(0),
  e => {
    console.error(e);
    process.exit(1);
  },
);
