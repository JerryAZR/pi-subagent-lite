import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import register from '../index.ts';

// The extension launches the current CLI script. Substitute a local, offline Pi.
process.argv[1] = fileURLToPath(new URL('./fake-pi.mjs', import.meta.url));
delete process.env.PI_SUBAGENT_LITE_DISABLE;
let tool, cwd;
register({ registerTool(value) { tool = value; } });
const run = (task, signal, update) => tool.execute('id', { task }, signal, update, { cwd });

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
});

test('renders failures without a success marker', () => {
	const theme = { fg: (color, text) => `${color}:${text}` };
	const result = { content: [{ type: 'text', text: 'failed' }] };
	const view = tool.renderResult(result, {}, theme, { isError: true }).render(80).join('');
	assert.match(view, /error:✗ failed/);
	assert.doesNotMatch(view, /✓/);
});
