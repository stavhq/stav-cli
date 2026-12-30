import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { launch } from '../launch.js';
import { deps, prompter, standardRoutes } from '../testing/fakes.js';
import { AGENT_INSTALL, knownAgents, mayRun, planAgent, setup, sh, type SetupDeps } from './setup.js';

interface Spawned { command: string; args: string[]; cwd: unknown; env: NodeJS.ProcessEnv; shell: unknown }

function fake(on: string[], answers: string[], o: { interactive?: boolean; codes?: number[]; home?: string; platform?: NodeJS.Platform } = {}) {
  const spawned: Spawned[] = [];
  const said: string[] = [];
  const p = prompter(answers, o.interactive ?? true);
  const codes = [...(o.codes ?? [])];
  let signal: (() => void) | null = null;
  const d: SetupDeps = {
    prompter: p,
    env: { PATH: '/usr/bin', HOME: o.home ?? '/home/ada', STAV_API_KEY: 'sk_stav_live_SECRET', STAV_API_URL: 'x' },
    home: o.home ?? '/home/ada',
    which: (prog) => (on.includes(prog) ? `/bin/${prog}` : null),
    spawn: async (command, args, opts) => {
      spawned.push({ command, args, cwd: opts.cwd, env: opts.env as NodeJS.ProcessEnv, shell: opts.shell });
      const code = codes.shift() ?? 0;
      // A code of -1 here means: the person pressed Ctrl-C while this command ran.
      if (code === -1) {
        signal?.();
        return 130;
      }
      return code;
    },
    onSignal: (fn) => {
      signal = fn;
      return () => {
        signal = null;
      };
    },
    say: (l) => said.push(l),
    platform: o.platform ?? 'darwin',
  };
  return { d, spawned, said, asked: p.asked };
}

test('AC-13: Claude Code and Codex on PATH: both shown, only the one said yes to runs', async () => {
  const t = fake(['claude', 'codex'], ['n', 'y']);
  assert.equal(await setup({}, t.d), 0);
  const text = t.said.join('\n');
  assert.match(text, /Found: Claude Code, Codex\./);
  assert.match(text, /claude plugin marketplace add stavhq\/customer-skills/);
  assert.match(text, /codex plugin add stav@customer-skills/);
  assert.match(text, /Nothing was run for Claude Code\./);
  assert.deepEqual(t.asked, ['Run the commands for Claude Code? [y/N] ', 'Run the commands for Codex? [y/N] ']);
  assert.deepEqual(t.spawned.map((s) => [s.command, ...s.args].join(' ')), [
    '/bin/codex plugin marketplace add stavhq/customer-skills',
    '/bin/codex plugin add stav@customer-skills',
    '/bin/codex mcp login stav',
  ]);
});

test('every command runs in the home folder, with no shell and no STAV_* variable', async () => {
  const t = fake(['codex', 'openclaw', 'pi'], ['y', 'y', 'y']);
  assert.equal(await setup({}, t.d), 0);
  assert.ok(t.spawned.length > 0);
  for (const s of t.spawned) {
    assert.equal(s.cwd, '/home/ada');
    assert.equal(s.shell, false);
    assert.deepEqual(Object.keys(s.env).filter((k) => k.startsWith('STAV_')), []);
    assert.ok(!s.args.includes('--force') && !s.args.includes('--accept-capabilities'));
  }
});

test('never npx, and never a program other than the agent\'s own', async () => {
  const all = knownAgents().map(([, r]) => r.program!);
  const t = fake(all, all.map(() => 'y'));
  await setup({}, t.d);
  for (const s of t.spawned) {
    const prog = path.basename(s.command);
    assert.notEqual(prog, 'npx');
    assert.ok(all.includes(prog));
    assert.ok(!s.args.includes('npx') && !s.args.includes('skills'));
  }
  assert.match(t.said.join('\n'), /Run: npx -y skills add https:\/\/github.com\/stavhq\/customer-skills\/tree\/main\/plugins\/stav\/skills -g -a cline -y/);
});

test('tier 3 is printed, never run: Hermes, Cline, Kilo Code, the Cursor CLI', async () => {
  const t = fake(['hermes', 'cline', 'kilo', 'cursor-agent'], []);
  assert.equal(await setup({}, t.d), 0);
  assert.deepEqual(t.spawned, []);
  assert.deepEqual(t.asked, [], 'nothing to run, so nothing to ask');
  const text = t.said.join('\n');
  // Hermes's config value is one shell word, quoted to paste.
  assert.match(text, /Run: hermes config set mcp_servers\.stav '\{url: "https:\/\/stav\.ai\/mcp", auth: oauth, trust: untrusted\}'/);
  assert.match(text, /Run: hermes mcp login stav/);
  assert.match(text, /Run: kilo mcp auth stav/);
  assert.match(text, /Add to ~\/\.cursor\/mcp\.json: \{"mcpServers":\{"stav":\{"url":"https:\/\/stav\.ai\/mcp"\}\}\}/);
  assert.match(text, /Run in each project folder: cursor-agent mcp login stav/);
  assert.doesNotMatch(text, /In a Cursor CLI session, type: \/plugin/, 'the skills come from npx skills; /plugin would install Stav twice');
});

test('session steps: Kimi installs in its session; Claude Code signs in there, with no second install', async () => {
  const t = fake(['kimi', 'claude'], ['y']);
  assert.equal(await setup({}, t.d), 0);
  const text = t.said.join('\n');
  assert.match(text, /In a Kimi Code session, type: \/plugins install https:\/\/github.com\/stavhq\/customer-skills, then \/reload, then \/mcp-config login plugin-stav:stav/);
  assert.match(text, /In a Claude Code session, type: \/reload-plugins, then \/mcp/);
  assert.doesNotMatch(text, /type: \/plugin,/);
});

test('pi signs in from the shell, so its session sign-in is not printed again', () => {
  const p = planAgent('pi', AGENT_INSTALL.agents.pi);
  assert.deepEqual(p.run.map((a) => a.join(' ')), [
    'pi install git:github.com/stavhq/customer-skills',
    'pi mcp add stav --url https://stav.ai/mcp',
    'pi mcp login stav --timeout 600',
  ]);
  assert.deepEqual(p.yours, ['In a pi session, type: /reload']);
});

test('OpenClaw: install, then the MCP add, then the sign-in (R-18 order)', () => {
  const p = planAgent('openclaw', AGENT_INSTALL.agents.openclaw);
  assert.deepEqual(p.run.map((a) => a[1] + ' ' + a[2]), ['plugins install', 'plugins enable', 'mcp add', 'mcp login']);
});

test('refused without a terminal; refused on Windows', async () => {
  const t = fake(['codex'], [], { interactive: false });
  await assert.rejects(setup({}, t.d), (e: Error & { code?: string }) => e.code === 'confirm_required' && !/--yes/.test(e.message));
  assert.deepEqual(t.spawned, []);
  const w = fake(['codex'], ['y'], { platform: 'win32' });
  await assert.rejects(setup({}, w.d), (e: Error & { code?: string }) => e.code === 'unsupported_platform');
});

test('--agent picks one; an unknown or unlisted id is refused without naming the unlisted row', async () => {
  const t = fake(['claude', 'codex'], ['y']);
  assert.equal(await setup({ agent: 'codex' }, t.d), 0);
  assert.ok(t.spawned.every((s) => s.command === '/bin/codex'));
  const u = fake(['dsh'], []);
  await assert.rejects(setup({ agent: 'deepseek-harness' }, u.d), (e: Error) => /Unknown agent/.test(e.message) && !/deepseek/.test(e.message.split('knows:')[1]));
});

test('nothing on PATH: says so, points to the setup page, runs nothing', async () => {
  const t = fake([], []);
  assert.equal(await setup({}, t.d), 1);
  assert.match(t.said.join('\n'), /https:\/\/stav\.ai\/apps\.md/);
  assert.doesNotMatch(t.said.join('\n'), /DeepSeek/);
});

test('a failed command: asks to go on, and the run ends with code 1', async () => {
  const t = fake(['codex'], ['y', 'n'], { codes: [1] });
  assert.equal(await setup({}, t.d), 1);
  assert.equal(t.spawned.length, 1);
  assert.equal(t.asked[1], 'Go on with the next command for Codex? [y/N] ');
});

test('R-19: the hint after setup names the launch only for one launchable agent', async () => {
  const one = fake(['codex'], ['y']);
  await setup({}, one.d);
  assert.equal(one.said.at(-1), "Send this agent's model traffic through Stav: stav launch codex");
  const two = fake(['claude', 'codex'], ['y', 'y']);
  await setup({}, two.d);
  assert.equal(two.said.at(-1), "Send this agent's model traffic through Stav: stav launch claude or stav launch codex");
  const none = fake(['openclaw'], ['y']);
  await setup({}, none.d);
  assert.equal(none.said.at(-1), "Send this agent's model traffic through Stav: see https://stav.ai/apps.md");
  const declined = fake(['codex'], ['n']);
  await setup({}, declined.d);
  assert.doesNotMatch(declined.said.join('\n'), /model traffic/);
});

test('Cline: the person runs the server, skills and the `cline mcp` sign-in menu, then starts a new session', () => {
  const p = planAgent('cline', AGENT_INSTALL.agents.cline);
  assert.deepEqual(p.run, []);
  assert.ok(p.yours.includes('Run: cline mcp'));
  assert.ok(!p.yours.some((l) => l.includes('from its MCP menu or in a session')));
  assert.equal(p.yours.at(-1), 'Start a new Cline session.');
});

test('Ctrl-C in a command stops setup: no more questions, nothing more runs', async () => {
  const t = fake(['codex', 'pi'], ['y', 'y'], { codes: [-1] });
  assert.equal(await setup({}, t.d), 130);
  assert.equal(t.spawned.length, 1);
  assert.equal(t.asked.length, 1);
});

test('a command that ends with 255 by itself is a failure, not a stop: setup asks to go on', async () => {
  const t = fake(['codex'], ['y', 'y'], { codes: [255] });
  assert.equal(await setup({}, t.d), 1);
  assert.equal(t.spawned.length, 3);
  assert.equal(t.asked[1], 'Go on with the next command for Codex? [y/N] ');
});

test('AC-13: in cli.ts, setup is taken before the update check and the store are opened', async () => {
  const src = await fs.readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.ts'), 'utf8');
  const at = src.indexOf("if (command === 'setup')");
  assert.ok(at > 0);
  assert.ok(at < src.indexOf('await updateNotice('), 'the update check writes a cache file');
  assert.ok(at < src.indexOf('await openStore()'), 'the store may write');
});

test('mayRun: only the row\'s own program, and no flag that answers for the person', () => {
  const row = AGENT_INSTALL.agents.codex;
  assert.ok(mayRun(row, ['codex', 'mcp', 'login', 'stav']));
  assert.ok(!mayRun(row, ['npx', 'skills']));
  assert.ok(!mayRun(row, ['codex', 'plugin', 'add', 'x', '--force']));
  assert.ok(!mayRun(AGENT_INSTALL.agents.cline, ['cline', 'mcp', 'add', 'stav', '--yes']));
  assert.equal(sh('{a: b}'), "'{a: b}'");
  assert.equal(sh("it's"), "'it'\\''s'");
});

test('setup itself writes nothing in the home folder', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'stav-setup-'));
  try {
    const t = fake(['claude', 'codex', 'hermes'], ['y', 'y'], { home });
    await setup({}, t.d);
    assert.deepEqual(await fs.readdir(home), []);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('AC-14: after stav launch exits, the hint to stav setup is printed', async () => {
  const t = deps(standardRoutes());
  assert.equal(await launch({ app: 'claude', appArgs: [] }, t.d), 0);
  assert.equal(t.logs.at(-1), 'Manage your workspace from this agent: stav setup');
});

test('the stav program refuses setup without a terminal, also with --yes, and leaves no file', async () => {
  const dir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'stav-setup-cli-')), 'home');
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.ts');
  const r = await new Promise<{ code: number; err: string }>((resolve) => {
    execFile(process.execPath, ['--import', 'tsx', cli, 'setup', '--yes'], { env: { PATH: process.env.PATH, HOME: dir, STAV_CONFIG_DIR: path.join(dir, 'stav') } },
      (e, _out, err) => resolve({ code: Number(e?.code ?? 0), err }));
  });
  assert.equal(r.code, 2);
  assert.match(r.err, /Run it in a terminal/, '--yes does not get round the question');
  assert.ok(!existsSync(dir), 'no config folder, no update-check cache');
});
