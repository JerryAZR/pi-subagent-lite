import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import register from '../index.ts';

// Stand in for the Pi CLI when this script is relaunched by the extension.
if (process.argv.includes('--no-session')) {
	const flags = process.argv.filter(arg => ['--approve', '--no-approve'].includes(arg));
	if (process.argv.at(-1) === 'Task: stall') {
		process.on('SIGTERM', () => {});
		setTimeout(() => process.exit(1), 15000);
	}
	console.log(JSON.stringify({ type: 'message_end', message: {
		role: 'assistant', content: [{ type: 'text', text: flags.join(' ') || 'default' }],
	} }));
} else {
	process.argv[1] = fileURLToPath(import.meta.url);
	delete process.env.PI_SUBAGENT_LITE_DISABLE;
	let tool, checkTrust;
	register({
		registerTool(value) { tool = value; },
		on(event, callback) { if (event === 'project_trust') checkTrust = callback; },
	});
	for (const [trusted, flags, expected] of [
		[false, [], '--no-approve'],
		[false, ['--approve'], '--no-approve'],
		[true, [], 'default'],
		[true, ['--approve'], '--approve'],
		[true, ['-a'], '--approve'],
		[true, ['--agent-dir', '--approve'], 'default'],
		[true, ['--', '--approve'], 'default'],
		[true, ['--name', '--', '--approve'], '--approve'],
	]) {
		test(`trust=${trusted}, parent flags=${flags}: child uses ${expected}`, async () => {
			process.argv.splice(2, Infinity, ...flags);
			const ctx = { cwd: process.cwd(), isProjectTrusted: () => trusted };
			const result = await tool.execute('id', { task: 'flags' }, undefined, undefined, ctx);
			assert.equal(result.content[0].text, expected);
		});
	}
	test('forwards session approval only after Pi evaluated trust, not when resources appeared later', async t => {
		process.argv.splice(2);
		const cwd = mkdtempSync(join(tmpdir(), 'trust-test-'));
		t.after(() => rmSync(cwd, { force: true, recursive: true }));
		const ctx = { cwd, isProjectTrusted: () => true };
		const flags = async () => (await tool.execute('id', { task: 'flags' }, undefined, undefined, ctx)).content[0].text;
		mkdirSync(join(cwd, '.pi'));
		writeFileSync(join(cwd, '.pi', 'settings.json'), '{}');
		assert.equal(await flags(), 'default');
		assert.deepEqual(await checkTrust({ type: 'project_trust', cwd }), { trusted: 'undecided' });
		assert.equal(await flags(), '--approve');
		ctx.isProjectTrusted = () => false;
		assert.equal(await flags(), '--no-approve');
	});
	test('forces shutdown when the child ignores SIGTERM', { timeout: 10000, skip: process.platform === 'win32' }, async () => {
		const controller = new AbortController();
		const ctx = { cwd: process.cwd(), isProjectTrusted: () => false };
		await assert.rejects(tool.execute('id', { task: 'stall' }, controller.signal, update => {
			if (update.content[0].text.includes('--no-approve')) controller.abort();
		}, ctx), /Subagent aborted/);
	});
}
