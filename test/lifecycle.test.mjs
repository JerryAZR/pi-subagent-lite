import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import register from '../index.ts';

// The extension launches the current CLI script. Substitute a local, offline Pi.
process.argv[1] = fileURLToPath(new URL('./fake-pi.mjs', import.meta.url));
delete process.env.PI_SUBAGENT_LITE_DISABLE;
let tool, cwd;
register({ on() {}, registerTool(value) { tool = value; } });
const run = (task, signal, update) => tool.execute('id', { task }, signal, update, { cwd, isProjectTrusted: () => false });

beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), 'subagent-test-'));
	delete process.env.PI_SUBAGENT_TIMEOUT_MS;
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

function assertCleanedUp() {
	const prompt = readFileSync(join(cwd, 'prompt-path'), 'utf8');
	assert.equal(existsSync(dirname(prompt)), false);
}

test('uses the final unterminated event, skips malformed JSON and cleans up long tasks', async () => {
	process.env.PI_SUBAGENT_TIMEOUT_MS = '0';
	const updates = [];
	const result = await run('x'.repeat(5000), undefined, update => updates.push(update));
	assert.equal(result.content[0].text, 'last');
	assert.equal(updates.length, 3);
	assertCleanedUp();
});

test('rejects before spawning on cancellation or invalid configuration', async () => {
	await assert.rejects(run('wait', AbortSignal.abort()), /aborted/);
	process.env.PI_SUBAGENT_TIMEOUT_MS = '-1';
	await assert.rejects(run('wait'), /PI_SUBAGENT_TIMEOUT_MS/);
	assert.equal(existsSync(join(cwd, 'prompt-path')), false);
});

test('times out a stalled child', async () => {
	process.env.PI_SUBAGENT_TIMEOUT_MS = '20';
	await assert.rejects(run('stall'), /timed out after 20 ms/);
});

test('escalates cancellation when SIGTERM is ignored', { skip: process.platform === 'win32', timeout: 10000 }, async () => {
	const controller = new AbortController();
	await assert.rejects(run('wait', controller.signal, update => {
		if (update.content[0].text.includes('ready')) controller.abort();
	}), /aborted/);
	assert.ok(existsSync(join(cwd, 'terminated')));
	assertCleanedUp();
});

test('preserves spawn errors when the working directory is missing', async () => {
	rmSync(cwd, { recursive: true });
	await assert.rejects(run('missing cwd'), { code: 'ENOENT' });
});

test('reports signal exits', { skip: process.platform === 'win32' }, async () => {
	await assert.rejects(run('signal'), /SIGTERM/);
});

test('propagates model and CLI failures, retaining only the stderr tail', async () => {
	await assert.rejects(run('model error'), /model failed/);
	await assert.rejects(run('fail'), err => err.message.length === 8192 && err.message.endsWith('failure'));
	assertCleanedUp();
});

test('bounds final output and rejects oversized JSON events', async () => {
	const result = await run('huge');
	assert.equal(result.content[0].text, 'x'.repeat(65536) + '\n[truncated]');
	await assert.rejects(run('oversized event'), /size limit/);
	await assert.rejects(run('reordered reply'), /size limit/);
	assert.equal((await run('replacement')).content[0].text, 'replacement');
});

test('retains the last text reply without repeating it in later progress updates', async () => {
	const updates = [];
	const result = await run('thinking', undefined, update => updates.push(update.content[0].text));
	assert.equal(result.content[0].text, 'answer');
	assert.doesNotMatch(updates.at(-1), /answer/);
});

test('skips oversized transcript lines before and after the answer', async () => {
	assert.equal((await run('transcript')).content[0].text, 'complete');
});

test('bounds pipe draining after CLI exit', { skip: process.platform === 'win32', timeout: 3000 }, async () => {
	process.env.PI_SUBAGENT_TIMEOUT_MS = '0';
	const result = await run('pipes');
	const pid = Number(readFileSync(join(cwd, 'descendant'), 'utf8'));
	try { process.kill(pid, 'SIGKILL'); } catch (error) { assert.equal(error.code, 'ESRCH'); }
	assert.equal(result.content[0].text, 'done');
});

test('kills detached and same-group children even if the CLI and its pipes exit first', {
	skip: process.platform === 'win32', timeout: 10000,
}, async () => {
	const controller = new AbortController();
	await assert.rejects(run('descendants', controller.signal, update => {
		if (update.content[0].text.includes('ready')) controller.abort();
	}), /aborted/);
	const pids = JSON.parse(readFileSync(join(cwd, 'descendants'), 'utf8'));
	await sleep(100);
	for (const pid of pids) {
		// Orphaned children may be zombies until the system reaps them.
		const state = spawnSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
		assert.match(state.stdout.trim(), /^(Z.*)?$/, `descendant ${pid} still running`);
	}
});

test('legacy Pi hosts can render without a context argument', () => {
	const theme = { fg: (_, text) => text };
	const result = { content: [{ type: 'text', text: 'ok' }] };
	assert.match(tool.renderResult(result, {}, theme).render(80).join(''), /✓.*ok/);
});

test('renders failures without a success marker', () => {
	const theme = { fg: (color, text) => `${color}:${text}` };
	const result = { content: [{ type: 'text', text: 'failed' }] };
	const view = tool.renderResult(result, {}, theme, { isError: true }).render(80).join('');
	assert.match(view, /error:✗ failed/);
	assert.doesNotMatch(view, /✓/);
});
