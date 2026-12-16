import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { prepareMacRefresh, installMacRefresh } from './install-macos-local-refresh.mjs';
const helper = createRequire(import.meta.url)('./pi-web-runtime.cjs');
const macOnly = { skip: process.platform !== 'darwin', timeout: 30000 };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pi mac-refresh-'));
  const label = `local.pi-refresh-test.${process.pid}.${path.basename(home).replace(/[^a-zA-Z0-9]/g, '')}`;
  const domain = `gui/${process.getuid()}`;
  const agentDir = path.join(home, '.pi/agent');
  const binDir = path.join(home, 'bin');
  const sourceRoot = path.join(home, 'repo');
  const plistFile = path.join(home, 'Library/Application Support/Pi Web/server.plist');
  const reservation = net.createServer(); reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
  const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
  const write = async (file, bytes) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, bytes); };
  await write(path.join(sourceRoot, 'scripts/task.mjs'), '// trusted fixture');
  execFileSync('git', ['init', '-q'], { cwd: sourceRoot });
  for (const [name, version] of [['old', '0.17.0'], ['new', '0.20.0']]) {
    const release = path.join(home, name, 'projects/pi-web');
    for (const [file, data] of Object.entries({
      'package.json': { name: '@agegr/pi-web', version, dependencies: { '@earendil-works/pi-coding-agent': '1.7.0' } },
      '.next/required-server-files.json': { config: { env: { NEXT_PUBLIC_APP_VERSION: version, NEXT_PUBLIC_PI_VERSION: '1.7.0' } } },
      'node_modules/@earendil-works/pi-coding-agent/package.json': { name: '@earendil-works/pi-coding-agent', type: 'module', version: '1.7.0', main: 'index.js', exports: { '.': { import: './index.js' } }, bin: { pi: './cli.mjs' } },
      'node_modules/next/package.json': { name: 'next', version: '16.4.6' },
    })) await write(path.join(release, file), JSON.stringify(data));
    await write(path.join(release, '.next/BUILD_ID'), name);
    await write(path.join(release, '.next/server/app/api/local-refresh/route.js'), '// fixture API');
    await write(path.join(release, 'node_modules/@earendil-works/pi-coding-agent/index.js'), 'export {};');
    await write(path.join(release, 'node_modules/@earendil-works/pi-coding-agent/cli.mjs'), `console.log(JSON.stringify({version:${JSON.stringify(version)},args:process.argv.slice(2),cwd:process.cwd(),agent:process.env.PI_CODING_AGENT_DIR}));`);
    await write(path.join(release, 'bin/pi-web.js'), `
      const path=require('node:path'), fs=require('node:fs'), {spawn}=require('node:child_process');
      const root=path.resolve(__dirname,'..');
      if(process.argv[2]==='--version') console.log(JSON.parse(fs.readFileSync(path.join(root,'package.json'))).version);
      else {
        const child=spawn(process.execPath,[path.join(root,'node_modules/next/dist/bin/next'),...process.argv.slice(2)],{cwd:root,env:process.env,stdio:'inherit'});
        child.once('exit',()=>process.exit(0));
        process.on('SIGTERM',()=>child.kill());
      }
    `);
    await write(path.join(release, 'node_modules/next/dist/bin/next'), `
      const fs=require('node:fs'),path=require('node:path'),http=require('node:http');
      const arg=process.argv.includes('-p')?'-p':'--port';
      const port=Number(process.argv[process.argv.indexOf(arg)+1]);
      const version=JSON.parse(fs.readFileSync('package.json')).version;
      const instance=process.env.PI_WEB_RUNTIME_INSTANCE;
      const configFile=process.env.PI_WEB_LOCAL_REFRESH_CONFIG;
      const h=configFile?require(JSON.parse(fs.readFileSync(configFile)).helperPath):null;
      const agent=process.env.PI_CODING_AGENT_DIR;fs.mkdirSync(agent,{recursive:true});
      fs.appendFileSync(path.join(agent,'pids.txt'),process.pid+'\\n');
      http.createServer((req,res)=>{
        if(req.url==='/api/local-refresh'&&req.method==='POST') {
          req.resume();req.on('end',()=>res.end(JSON.stringify({pid:process.pid,instance})));
        } else if(req.url==='/api/local-refresh') {
          res.setHeader('Content-Type','application/json');res.end(JSON.stringify({
            current:{webVersion:version,sdkVersion:'1.7.0',buildId:fs.readFileSync('.next/BUILD_ID','utf8')},
            instance,pid:process.pid,...(h?h.status(configFile):{})
          }));
        } else res.end('<title>Pi Web</title>');
      }).listen(port,'127.0.0.1');process.on('SIGTERM',()=>process.exit(0));
    `);
    await write(path.join(release, 'bin/rotate-preview-secrets.js'), 'exports.rotatePreviewSecrets=()=>({ok:true});');
    await write(path.join(release, 'bin/run-records.js'), `const fs=require('node:fs'),path=require('node:path');
      exports.getRunDir=env=>path.join(env.PI_CODING_AGENT_DIR,'pi-web-run');
      exports.writeRunRecord=(dir,r)=>{fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,r.pid+'.json'),JSON.stringify(r));};
      exports.removeRunRecord=(dir,pid)=>fs.rmSync(path.join(dir,pid+'.json'),{force:true});`);
  }
  await fs.mkdir(binDir);
  await fs.symlink(path.join(home, 'old/projects/pi-web/bin/pi-web.js'), path.join(binDir, 'pi-web'));
  await fs.symlink(path.join(home, 'old/projects/pi-web/node_modules/@earendil-works/pi-coding-agent/cli.mjs'), path.join(binDir, 'pi'));
  await write(plistFile, JSON.stringify({ Label: label, ProgramArguments: [process.execPath, path.join(binDir, 'pi-web'), '--port', String(port)],
    WorkingDirectory: home, KeepAlive: true, RunAtLoad: true, EnvironmentVariables: { PATH: process.env.PATH, PI_CODING_AGENT_DIR: agentDir },
    StandardOutPath: path.join(home, 'server.log'), StandardErrorPath: path.join(home, 'server.log') }));
  execFileSync('/usr/bin/plutil', ['-convert', 'xml1', plistFile]);
  t.after(async () => {
    try { execFileSync('/bin/launchctl', ['bootout', `${domain}/${label}`], { stdio: 'ignore' }); } catch { /* May not have been loaded. */ }
    for (const file of await fs.readdir(home, { recursive: true })) {
      if (!file.endsWith('pids.txt')) continue;
      for (const pid of (await fs.readFile(path.join(home, file), 'utf8')).trim().split('\n').filter(Boolean).map(Number)) {
        try { process.kill(pid); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      }
    }
    await delay(200);
    await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { home, binDir, sourceRoot, plistFile, agentDir, domain, label, port };
}

test('macOS setup validates without writing, backs up commands, and preserves desktop environment', macOnly, async t => {
  const options = await fixture(t);
  const before = await fs.readFile(options.plistFile);
  const originalLink = await fs.readlink(path.join(options.binDir, 'pi-web'));
  const plan = prepareMacRefresh(options);
  assert.deepEqual(await fs.readFile(options.plistFile), before);
  assert.equal(await fs.stat(plan.configFile).catch(() => null), null);
  assert.equal(await fs.readlink(path.join(options.binDir, 'pi-web')), originalLink);
  const backup = installMacRefresh(plan);
  assert.equal(helper.status(plan.configFile).buildAvailable, true);
  const plist = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', options.plistFile], { encoding: 'utf8' }));
  assert.equal(plist.KeepAlive, false);
  assert.equal(plist.EnvironmentVariables.PATH, process.env.PATH);
  assert.equal(plist.WorkingDirectory, options.home);
  assert.equal(await fs.stat(path.join(backup, 'manifest.json')).then(stat => stat.isFile()), true);
  const cli = JSON.parse(execFileSync(process.execPath, [path.join(options.binDir, 'pi'), '--continue'], { cwd: options.home, encoding: 'utf8' }));
  assert.deepEqual(cli, { version: '0.17.0', args: ['--continue'], cwd: await fs.realpath(options.home), agent: options.agentDir });
});

test('macOS setup rejects a busy runtime and restores original files if installation fails', macOnly, async t => {
  const options = await fixture(t);
  const plan = prepareMacRefresh(options);
  const before = await fs.readFile(options.plistFile);
  const originalLink = await fs.readlink(path.join(options.binDir, 'pi-web'));
  await fs.mkdir(path.join(plan.config.stateDir, 'refresh.lock'), { recursive: true });
  assert.throws(() => installMacRefresh(plan), /in progress/);
  await fs.rmdir(path.join(plan.config.stateDir, 'refresh.lock'));
  // Force a real atomic-rename failure after the helpers and config were written.
  plan.files.find(entry => entry.file === options.plistFile).bytes = 'not valid plist';
  assert.throws(() => installMacRefresh(plan));
  assert.deepEqual(await fs.readFile(options.plistFile), before);
  assert.equal(await fs.readlink(path.join(options.binDir, 'pi-web')), originalLink);
  assert.equal(await fs.stat(plan.configFile).catch(() => null), null);
});

test('macOS launchd does not revive the old release; detached refresh survives and CLI follows the new pointer', macOnly, async t => {
  const options = await fixture(t);
  const plan = prepareMacRefresh(options);
  installMacRefresh(plan);
  const config = { ...helper.readConfig(plan.configFile), targetRoot: path.join(options.home, 'new/projects/pi-web') };
  helper.atomicJson(plan.configFile, config);
  execFileSync('/bin/launchctl', ['bootstrap', options.domain, options.plistFile]);
  const waitStatus = async predicate => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${options.port}/api/local-refresh`, { signal: AbortSignal.timeout(1000) });
        const state = await response.json();
        if (predicate(state)) return state;
      } catch { /* Initial start/cutover may briefly have no listener. */ }
      await delay(100);
    }
    assert.fail('The isolated launchd service did not reach the expected state: ' + await fs.readFile(path.join(options.home, 'server.log'), 'utf8'));
  };
  const before = await waitStatus(state => state.current.webVersion === '0.17.0');
  const job = helper.begin(plan.configFile, before.pid, before.instance);
  const after = await waitStatus(state => state.job?.id === job.id && state.job.state === 'complete');
  assert.equal(after.current.webVersion, '0.20.0');
  assert.notEqual(after.instance, before.instance);
  assert.throws(() => process.kill(before.pid, 0));
  await delay(1000);
  assert.throws(() => process.kill(job.workerPid, 0), 'The refresh helper must exit');
  const stable = await waitStatus(state => state.instance === after.instance);
  assert.equal(stable.pid, after.pid, 'launchd must not replace or race the detached server');
  const cli = JSON.parse(execFileSync(process.execPath, [path.join(options.binDir, 'pi'), '--version'], { encoding: 'utf8' }));
  assert.equal(cli.version, '0.20.0');
  const webVersion = execFileSync(process.execPath, [path.join(options.binDir, 'pi-web'), '--version'], { encoding: 'utf8' }).trim();
  assert.equal(webVersion, '0.20.0');
  // The loaded desktop job can start the current pointer again after the
  // detached replacement has stopped, without recreating the legacy plist.
  process.kill(after.pid);
  await delay(300);
  execFileSync('/bin/launchctl', ['kickstart', `${options.domain}/${options.label}`]);
  const reopened = await waitStatus(state => state.current.webVersion === '0.20.0' && state.instance !== after.instance);
  assert.notEqual(reopened.pid, after.pid);
});
