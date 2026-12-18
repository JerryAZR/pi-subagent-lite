import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';

if (!process.argv.includes('--append-system-prompt')) process.exit(0);
const prompt = process.argv[process.argv.indexOf('--append-system-prompt') + 1];
writeFileSync('prompt-path', prompt);
const message = (text, extra = {}) => JSON.stringify({
	type: 'message_end',
	message: { role: 'assistant', content: [{ type: 'text', text }], ...extra },
});

switch (process.argv.at(-1)) {
	case 'Task: stall':
		setTimeout(() => process.exit(1), 12000);
		break;
	case 'Task: wait':
		process.on('SIGTERM', () => writeFileSync('terminated', 'yes'));
		setTimeout(() => process.exit(1), 12000);
		console.log(message('ready'));
		break;
	case 'Task: signal':
		process.kill(process.pid, 'SIGTERM');
		break;
	case 'Task: fail':
		process.stderr.write('x'.repeat(20000) + 'failure');
		process.exitCode = 2;
		break;
	case 'Task: model error':
		console.log(message('', { stopReason: 'error', errorMessage: 'model failed' }));
		break;
	case 'Task: huge':
		console.log(message('x'.repeat(100000)));
		break;
	case 'Task: reordered reply':
		console.log(message('stale'));
		console.log(JSON.stringify({ type: 'message_end', message: {
			content: [{ type: 'text', text: 'x'.repeat(9 * 1024 * 1024) }], role: 'assistant',
		} }));
		break;
	case 'Task: oversized event':
	case 'Task: replacement':
		console.log(message('stale'));
		console.log(message('x'.repeat(9 * 1024 * 1024)));
		console.log(message('', { content: [] }));
		if (process.argv.at(-1) === 'Task: replacement') console.log(message('replacement'));
		break;
	case 'Task: transcript': {
		const aggregate = JSON.stringify({ type: 'agent_end', messages: ['x'.repeat(9 * 1024 * 1024)] });
		console.log(aggregate);
		console.log(message('complete'));
		console.log(aggregate);
		process.stdout.write(JSON.stringify({ messages: ['x'.repeat(9 * 1024 * 1024)], type: 'agent_end' }));
		break;
	}
	case 'Task: thinking':
		console.log(message('answer'));
		console.log(message('', { content: [{ type: 'thinking', thinking: '...' }] }));
		console.log(message('', { content: [] }));
		break;
	case 'Task: pipes': {
		const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], {
			stdio: ['ignore', 'inherit', 'inherit'], detached: true,
		});
		writeFileSync('descendant', String(child.pid));
		child.unref();
		console.log(message('done'));
		break;
	}
	case 'Task: descendants': {
		const pids = [];
		for (const detached of [true, false]) {
			const child = spawn(process.execPath, ['-e', `
				process.on('SIGTERM', () => {});
				setTimeout(() => process.exit(1), 12000);
				console.log('started');
			`], { detached, stdio: ['ignore', 'pipe', 'ignore'] });
			await new Promise(resolve => child.stdout.once('data', resolve));
			pids.push(child.pid);
		}
		writeFileSync('descendants', JSON.stringify(pids));
		console.log(message('ready'));
		break;
	}
	default:
		console.log('not json');
		console.log(message('first'));
		process.stdout.write(message('last'));
}
