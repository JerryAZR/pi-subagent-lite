import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { waitForClose } from '../shutdown.ts';

const posix = { skip: process.platform === 'win32', timeout: 10000 };
const childOptions = { detached: true, stdio: ['ignore', 'pipe', 'pipe'] };
const sleeper = 'setTimeout(() => {}, 12000)';

async function assertStopped(pid) {
	await sleep(100);
	const state = spawnSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
	assert.match(state.stdout.trim(), /^(Z.*)?$/, `process ${pid} still running`);
}

test('interrupting a host with default signal handling stops detached work', posix, async () => {
	const code = `
		import { spawn } from 'node:child_process';
		import { waitForClose } from './shutdown.ts';
		const cli = spawn(process.execPath, ['-e', '${sleeper}'], ${JSON.stringify(childOptions)});
		const done = waitForClose(cli);
		console.log(cli.pid);
		await done;
	`;
	const host = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', code], childOptions);
	const [data] = await once(host.stdout, 'data');
	const exited = once(host, 'exit');
	host.kill('SIGINT');
	const [, signal] = await exited;
	assert.equal(signal, 'SIGINT');
	await assertStopped(Number(data));
});

test('host SIGTERM with Pi lockfile handlers stops helpers during pipe drain', posix, async () => {
	const cliCode = `
		const { spawn } = require('node:child_process');
		const child = spawn(process.execPath, ['-e', '${sleeper}'], { stdio: 'inherit' });
		console.log(child.pid);
		child.unref();
	`;
	const code = `
		import 'proper-lockfile';
		import { spawn } from 'node:child_process';
		import { waitForClose } from './shutdown.ts';
		const cli = spawn(process.execPath, ['-e', ${JSON.stringify(cliCode)}], ${JSON.stringify(childOptions)});
		const done = waitForClose(cli);
		let pid;
		cli.stdout.on('data', data => { pid = Number(data); });
		cli.once('exit', () => console.log(pid));
		await done;
	`;
	const host = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', code], childOptions);
	const [data] = await once(host.stdout, 'data');
	const exited = once(host, 'exit');
	host.kill('SIGTERM');
	const [, signal] = await exited;
	assert.equal(signal, 'SIGTERM');
	await assertStopped(Number(data));
});

test('deadline settles even when the child never emits close', posix, async () => {
	const cli = spawn(process.execPath, ['-e', sleeper], childOptions);
	const done = waitForClose(cli, undefined, 50);
	// Simulate a child handle that never completes its close notification.
	cli.removeAllListeners('close');
	await assert.rejects(done, /timed out/);
});

test('abort during pipe draining still stops helpers in the exited CLI group', posix, async () => {
	const code = `
		const { spawn } = require('node:child_process');
		const child = spawn(process.execPath, ['-e', '${sleeper}'], { stdio: 'inherit' });
		console.log(child.pid);
		child.unref();
	`;
	const cli = spawn(process.execPath, ['-e', code], childOptions);
	const abort = new AbortController();
	const done = waitForClose(cli, abort.signal);
	cli.once('exit', () => abort.abort());
	const [data] = await once(cli.stdout, 'data');
	await assert.rejects(done, /aborted/);
	await assertStopped(Number(data));
});

test('cancellation stops a detached helper before returning', posix, async () => {
	const code = `
		const { spawn } = require('node:child_process');
		const child = spawn(process.execPath, ['-e', '${sleeper}'], { stdio: 'inherit', detached: true });
		console.log(child.pid);
	`;
	const cli = spawn(process.execPath, ['-e', code], childOptions);
	const abort = new AbortController();
	const done = waitForClose(cli, abort.signal);
	const [data] = await once(cli.stdout, 'data');
	abort.abort();
	await assert.rejects(done, /aborted/);
	await assertStopped(Number(data));
});
