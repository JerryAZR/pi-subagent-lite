import { writeFileSync } from 'node:fs';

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
	case 'Task: oversized event':
		process.stdout.write('x'.repeat(9 * 1024 * 1024));
		break;
	default:
		console.log('not json');
		console.log(message('first'));
		process.stdout.write(message('last'));
}
