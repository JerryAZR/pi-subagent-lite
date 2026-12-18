import { execFileSync, type ChildProcessByStdio } from "node:child_process";
import { join } from "node:path";
import type { Readable } from "node:stream";

// Pi starts bash in a new process group. Find descendant group leaders before
// signaling Pi, while the parent-child relationships are still available.
function processGroups(root: number): Set<number> {
	const groups = new Set([root]);
	const children = new Map<number, number[]>();
	const leaders = new Set<number>();
	try {
		const rows = execFileSync("/bin/ps", ["-A", "-o", "pid=,ppid=,pgid="], {
			encoding: "utf8", timeout: 500, stdio: ["ignore", "pipe", "ignore"],
		});
		for (const row of rows.trim().split("\n")) {
			const [pid, parent, group] = row.trim().split(/\s+/).map(Number);
			if (!children.has(parent)) children.set(parent, []);
			children.get(parent)!.push(pid);
			if (pid === group && pid > 1) leaders.add(pid);
		}
	} catch {
		// Minimal systems may not have ps. Pi's own group still works.
		return groups;
	}
	const pending = [root];
	for (const parent of pending) {
		for (const child of children.get(parent) ?? []) {
			if (leaders.has(child)) groups.add(child);
			pending.push(child);
		}
	}
	return groups;
}

function signalGroups(groups: Set<number>, signal: NodeJS.Signals | 0): void {
	for (const group of groups) {
		try {
			process.kill(-group, signal);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ESRCH") groups.delete(group);
		}
	}
}

// Detached groups no longer receive terminal interrupts with their host.
// Keep one cleanup hook for concurrent calls and defer to Pi's own handlers.
const active = new Set<() => void>();
const hostSignals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
function onExit() {
	for (const kill of active) kill();
}
function onSignal(signal: NodeJS.Signals) {
	if (process.listenerCount(signal) > 1) return;
	process.off(signal, onSignal);
	onExit();
	process.kill(process.pid, signal);
}
function watchHost(kill: () => void) {
	if (active.size === 0) {
		process.on("exit", onExit);
		for (const signal of hostSignals) process.prependListener(signal, onSignal);
	}
	active.add(kill);
	return () => {
		active.delete(kill);
		if (active.size === 0) {
			process.off("exit", onExit);
			for (const signal of hostSignals) process.off(signal, onSignal);
		}
	};
}

/** The caller must spawn Pi as a process group leader on POSIX. */
export async function waitForClose(
	proc: ChildProcessByStdio<null, Readable, Readable>,
	signal?: AbortSignal,
	timeoutMs = 0,
): Promise<void> {
	let failure: Error | undefined;
	let escalation: NodeJS.Timeout | undefined;
	let drain: NodeJS.Timeout | undefined;
	let groups = new Set<number>();
	const endDrain = () => {
		proc.stdout.destroy();
		proc.stderr.destroy();
	};

	const unwatch = process.platform === "win32" ? undefined : watchHost(() => {
		if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
			for (const group of processGroups(proc.pid)) groups.add(group);
		}
		signalGroups(groups, "SIGKILL");
	});
	await new Promise<void>((resolve) => {
		let closed = false;
		const stop = (reason: Error) => {
			if (failure) return;
			failure = reason;
			if (!proc.pid) return;
			const exited = proc.exitCode !== null || proc.signalCode !== null;
			if (process.platform === "win32") {
				if (exited) return;
				const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
				try {
					execFileSync(taskkill, ["/PID", String(proc.pid), "/T", "/F"], { timeout: 1000, stdio: "ignore" });
				} catch {
					proc.kill();
				}
			} else {
				groups = exited ? new Set([proc.pid]) : processGroups(proc.pid);
				signalGroups(groups, "SIGTERM");
			}
			escalation = setTimeout(() => {
				signalGroups(groups, "SIGKILL");
				groups.clear();
				endDrain();
				if (closed) resolve();
			}, 5000);
		};
		const onAbort = () => stop(new Error("Subagent aborted"));
		const deadline = timeoutMs ? setTimeout(() => stop(new Error(`Subagent timed out after ${timeoutMs} ms`)), timeoutMs) : undefined;
		signal?.addEventListener("abort", onAbort, { once: true });
		proc.once("error", (err) => { failure ??= err; });
		proc.once("exit", () => {
			// A descendant may keep the CLI's pipes open indefinitely.
			clearTimeout(deadline);
			drain = setTimeout(endDrain, 500);
		});
		proc.once("close", () => {
			closed = true;
			clearTimeout(deadline);
			clearTimeout(drain);
			signal?.removeEventListener("abort", onAbort);
			// A process group may outlive both its leader and its pipes.
			signalGroups(groups, 0);
			if (!groups.size) {
				clearTimeout(escalation);
				resolve();
			}
		});
		if (signal?.aborted) onAbort();
	});
	unwatch?.();
	if (failure) throw failure;
}
