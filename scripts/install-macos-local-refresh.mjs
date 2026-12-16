// One-time macOS setup. Never builds, stops or starts the user's server.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { root } from './process.mjs';

const helper = createRequire(import.meta.url)('./pi-web-runtime.cjs');
const literal = value => JSON.stringify(value);

export function launchers(configFile, helperPath) {
  return {
    web: `#!/usr/bin/env node\nconst helper = require(${literal(helperPath)});\nhelper.runStart(${literal(configFile)});\n`,
    cli: `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { findPackageJSON } = require('node:module');
const { pathToFileURL } = require('node:url');
const config = require(${literal(helperPath)}).readConfig(${literal(configFile)});
const manifest = findPackageJSON('@earendil-works/pi-coding-agent', pathToFileURL(path.join(config.activeRoot, 'package.json')));
if (!manifest) throw new Error('The active local Pi SDK is missing');
const sdk = JSON.parse(fs.readFileSync(manifest, 'utf8'));
const bin = typeof sdk.bin === 'string' ? sdk.bin : sdk.bin?.pi;
if (!bin) throw new Error('The active local Pi CLI is missing');
const entry = path.resolve(path.dirname(manifest), bin);
process.env.PI_CODING_AGENT_DIR = config.agentDir;
process.argv[1] = entry;
import(pathToFileURL(entry).href).catch(error => { console.error(error); process.exitCode = 1; });
`,
  };
}

function readPlist(file) {
  return JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' }));
}
function assertCommand(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isSymbolicLink()) throw new Error(`Expected an existing command symlink: ${file}`);
}
function assertNoOperation(stateDir) {
  if (fs.existsSync(path.join(stateDir, 'refresh.lock'))) throw new Error('A local refresh is in progress or needs recovery; do not change its configuration');
}

export function prepareMacRefresh(options = {}) {
  if (process.platform !== 'darwin') throw new Error('This installer requires macOS');
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Use Node.js 24 or newer');
  const home = options.home ?? os.homedir();
  const agentDir = path.resolve(options.agentDir ?? path.join(home, '.pi/agent'));
  const support = path.join(home, 'Library/Application Support/Pi Web');
  const stateDir = path.join(agentDir, 'pi-web-runtime');
  const configFile = path.join(stateDir, 'runtime.json');
  const plistFile = path.join(support, 'server.plist');
  const binDir = path.resolve(options.binDir ?? '/opt/homebrew/bin');
  const sourceRoot = fs.realpathSync(options.sourceRoot ?? root);
  const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: sourceRoot, encoding: 'utf8' }).trim();
  if (fs.realpathSync(top) !== sourceRoot || !fs.existsSync(path.join(sourceRoot, 'scripts/task.mjs'))) {
    throw new Error('SourceRoot must be the trusted Pi monorepo worktree root');
  }
  assertNoOperation(stateDir);
  for (const name of ['pi', 'pi-web']) assertCommand(path.join(binDir, name));
  const original = readPlist(plistFile);
  if (!original.Label || !Array.isArray(original.ProgramArguments) || original.ProgramArguments.length < 2) {
    throw new Error('The existing desktop service has no valid label or command');
  }
  const nodePath = original.ProgramArguments[0];
  const version = execFileSync(nodePath, ['-p', 'process.versions.node'], { encoding: 'utf8' }).trim();
  if (Number(version.split('.')[0]) < 24) throw new Error('The desktop service needs Node.js 24 or newer');
  const existing = fs.existsSync(configFile) ? helper.readConfig(configFile) : null;
  const activeRoot = fs.realpathSync(options.releaseRoot ?? existing?.activeRoot
    ?? path.resolve(fs.realpathSync(path.join(binDir, 'pi-web')), '../..'));
  const release = helper.inspectRelease(activeRoot);
  const portIndex = original.ProgramArguments.indexOf('--port');
  const port = existing?.port ?? (portIndex >= 0 ? Number(original.ProgramArguments[portIndex + 1]) : 30141);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid desktop port');
  if (existing && existing.agentDir !== agentDir) throw new Error('The existing runtime uses a different agent directory');
  if (original.EnvironmentVariables?.PI_CODING_AGENT_DIR && original.EnvironmentVariables.PI_CODING_AGENT_DIR !== agentDir) {
    throw new Error('The desktop service uses a different agent directory; specify --agent-dir');
  }
  const helperPath = path.join(stateDir, 'pi-web-runtime.cjs');
  const builderPath = path.join(stateDir, 'pi-web-build.cjs');
  const webLauncher = path.join(support, 'pi-web-launch.cjs');
  const cliLauncher = path.join(support, 'pi-launch.cjs');
  const config = { ...existing, activeRoot, targetRoot: existing?.targetRoot ?? activeRoot, stateDir, helperPath, agentDir, port,
    sourceRoot, releaseStore: existing?.releaseStore ?? path.join(sourceRoot, '.local/releases') };
  const localSettings = path.join(agentDir, 'pi-web-local.json');
  if (!config.workspaceRoot && fs.existsSync(localSettings)) {
    const workspace = JSON.parse(fs.readFileSync(localSettings, 'utf8')).defaultWorkspaceRoot;
    if (workspace) config.workspaceRoot = path.resolve(workspace);
  }
  const plist = { ...original, ProgramArguments: [nodePath, helperPath, 'start', configFile],
    // The one-shot worker starts the replacement outside the launchd process
    // group. Automatic launchd restarts would race it and revive the old server.
    KeepAlive: false,
    EnvironmentVariables: { ...original.EnvironmentVariables, PI_CODING_AGENT_DIR: agentDir } };
  const entries = launchers(configFile, helperPath);
  const files = [
    { file: builderPath, bytes: fs.readFileSync(path.join(root, 'scripts/pi-web-build.cjs')), mode: 0o600 },
    { file: helperPath, bytes: fs.readFileSync(path.join(root, 'scripts/pi-web-runtime.cjs')), mode: 0o600 },
    { file: webLauncher, bytes: entries.web, mode: 0o700 },
    { file: cliLauncher, bytes: entries.cli, mode: 0o700 },
    { file: configFile, bytes: JSON.stringify(config, null, 2) + '\n', mode: 0o600 },
    { file: plistFile, bytes: JSON.stringify(plist), mode: 0o600, plist: true },
    { file: path.join(binDir, 'pi-web'), target: webLauncher },
    { file: path.join(binDir, 'pi'), target: cliLauncher },
  ];
  const sdkManifest = JSON.parse(fs.readFileSync(path.join(activeRoot, 'node_modules/@earendil-works/pi-coding-agent/package.json'), 'utf8'));
  const cli = typeof sdkManifest.bin === 'string' ? sdkManifest.bin : sdkManifest.bin?.pi;
  if (!cli || !fs.existsSync(path.join(activeRoot, 'node_modules/@earendil-works/pi-coding-agent', cli))) {
    throw new Error('The active SDK has no built Pi CLI');
  }
  // Validate the complete configuration and all executable files before writing.
  for (const bytes of [files[0].bytes, files[1].bytes, entries.web, entries.cli]) {
    execFileSync(nodePath, ['--check'], { input: bytes, stdio: ['pipe', 'pipe', 'pipe'] });
  }
  return { config, configFile, plistFile, nodePath, label: original.Label, release, files };
}

export function installMacRefresh(plan) {
  assertNoOperation(plan.config.stateDir);
  const backup = path.join(plan.config.stateDir, 'setup-backups', `${Date.now()}-${crypto.randomUUID()}`);
  fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(plan.config.stateDir, 'refresh.lock'));
  const originals = [];
  const temps = [];
  try {
    for (const [i, entry] of plan.files.entries()) {
      const stat = fs.lstatSync(entry.file, { throwIfNoEntry: false });
      const saved = path.join(backup, String(i));
      if (stat?.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(entry.file), saved);
      else if (stat?.isFile()) { fs.copyFileSync(entry.file, saved); fs.chmodSync(saved, 0o600); }
      else if (stat) throw new Error(`Refusing to replace a special file: ${entry.file}`);
      originals.push({ file: entry.file, saved: stat ? saved : null, mode: stat?.mode });
    }
    fs.writeFileSync(path.join(backup, 'manifest.json'), JSON.stringify(originals, null, 2) + '\n', { mode: 0o600 });
    for (const entry of plan.files) {
      fs.mkdirSync(path.dirname(entry.file), { recursive: true });
      const temp = `${entry.file}.${crypto.randomUUID()}.tmp`;
      temps.push(temp);
      if (entry.target) fs.symlinkSync(entry.target, temp);
      else {
        fs.writeFileSync(temp, entry.bytes, { mode: entry.mode, flag: 'wx' });
        if (entry.plist) execFileSync('/usr/bin/plutil', ['-convert', 'xml1', temp]);
      }
      fs.renameSync(temp, entry.file);
    }
    if (!helper.status(plan.configFile).buildAvailable) throw new Error('The installed source builder is unavailable');
    return backup;
  } catch (error) {
    // Restore only the exact files covered by this setup operation.
    for (const original of originals.reverse()) {
      if (!original.saved) { fs.rmSync(original.file, { force: true }); continue; }
      const stat = fs.lstatSync(original.saved);
      fs.rmSync(original.file, { force: true });
      if (stat.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(original.saved), original.file);
      else { fs.copyFileSync(original.saved, original.file); fs.chmodSync(original.file, original.mode & 0o777); }
    }
    throw error;
  } finally {
    for (const temp of temps) fs.rmSync(temp, { force: true });
    fs.rmdirSync(path.join(plan.config.stateDir, 'refresh.lock'));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { apply: { type: 'boolean' }, 'source-root': { type: 'string' },
      'release-root': { type: 'string' }, 'agent-dir': { type: 'string' } } });
    const plan = prepareMacRefresh({ sourceRoot: values['source-root'], releaseRoot: values['release-root'], agentDir: values['agent-dir'] });
    console.log(JSON.stringify({ activeRoot: plan.config.activeRoot, sourceRoot: plan.config.sourceRoot,
      current: { webVersion: plan.release.webVersion, sdkVersion: plan.release.sdkVersion, buildId: plan.release.buildId },
      files: plan.files.map(entry => entry.file), keepAlive: false }, null, 2));
    if (values.apply) {
      console.log(`Configured; backup: ${installMacRefresh(plan)}`);
      console.log('No service was stopped or started. After finishing tasks, run from an external terminal:');
      console.log(`launchctl bootout "gui/$(id -u)/${plan.label}" && launchctl bootstrap "gui/$(id -u)" ${literal(plan.plistFile)}`);
    } else console.log('Read-only check. Add --apply to install; update the desktop launcher as documented first.');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
