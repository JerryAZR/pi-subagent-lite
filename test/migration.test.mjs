import assert from 'node:assert/strict';
import { test } from 'node:test';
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
	let tool;
	register({ registerTool(value) { tool = value; } });
	for (const [trusted, flags, expected] of [
		[false, [], '--no-approve'],
		[false, ['--approve'], '--no-approve'],
		[true, [], 'default'],
		[true, ['--approve'], '--approve'],
		[true, ['-a'], '--approve'],
	]) {
		test(`trust=${trusted}, parent flags=${flags}: child uses ${expected}`, async () => {
			process.argv.splice(2, Infinity, ...flags);
			const ctx = { cwd: process.cwd(), isProjectTrusted: () => trusted };
			const result = await tool.execute('id', { task: 'flags' }, undefined, undefined, ctx);
			assert.equal(result.content[0].text, expected);
		});
	}
	test('forces shutdown when the child ignores SIGTERM', { timeout: 10000, skip: process.platform === 'win32' }, async () => {
		const controller = new AbortController();
		const ctx = { cwd: process.cwd(), isProjectTrusted: () => false };
		await assert.rejects(tool.execute('id', { task: 'stall' }, controller.signal, update => {
			if (update.content[0].text.includes('--no-approve')) controller.abort();
		}, ctx), /Subagent aborted/);
	});
}
