/**
 * Minimal subagent extension
 *
 * Delegates a task to a fresh pi process with an isolated context window.
 * Optionally loads startup skills via --skill flags.
 */

import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { parseArgs, type AgentToolResult, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const MAX_TASK_ARG_LENGTH = 4000;
const MAX_EVENT_CHARS = 8 * 1024 * 1024;
const MAX_RESULT_CHARS = 64 * 1024;
const MAX_STDERR_CHARS = 8192;

function getTimeoutMs(): number {
	const value = process.env.PI_SUBAGENT_TIMEOUT_MS?.trim() || "600000";
	if (!/^\d+$/.test(value) || Number(value) > 2_147_483_647) {
		throw new Error("PI_SUBAGENT_TIMEOUT_MS must be an integer from 0 to 2147483647");
	}
	return Number(value);
}

function limitResult(text: string): string {
	return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n[truncated]` : text;
}

const MINIMAL_SYSTEM_PROMPT = `You are a subagent running in an isolated pi process with access to file system and shell tools.

Your job is to focus exclusively on the assigned task, use tools as needed, and provide a clear, concise report or summary at the end.

Guidelines:
- Stay focused on the task. Do not drift into unrelated work.
- Be concise, but include enough detail for the parent agent to act on your findings.
- End with a clear summary or conclusion.`;

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	if (currentScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}
	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}
	return { command: "pi", args };
}

// Pi's bash tool starts a detached shell. Capture its group before signaling
// Pi, while the parent-child relationships are still available.
function processGroups(root: number): Set<number> {
	const groups = new Set([root]);
	const leaders = new Set<number>();
	const children = new Map<number, number[]>();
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

function hasApprovalFlag(): boolean {
	// Pi consumes --agent-dir and its value before parsing CLI flags.
	const args: string[] = [];
	for (let i = 2; i < process.argv.length; i++) {
		const arg = process.argv[i];
		if (arg === "--") {
			args.push(...process.argv.slice(i));
			break;
		}
		if (arg === "--agent-dir") i++;
		else args.push(arg);
	}
	return parseArgs(args).projectTrustOverride === true;
}

async function runSubagent(
	cwd: string,
	task: string,
	skills: string[],
	projectTrusted: boolean | undefined,
	signal?: AbortSignal,
	onUpdate?: (result: AgentToolResult) => void,
): Promise<string> {
	if (signal?.aborted) throw new Error("Subagent aborted");
	const timeoutMs = getTimeoutMs();
	const args = ["--mode", "json", "-p", "--no-session"];
	if (projectTrusted !== undefined) args.push(projectTrusted ? "--approve" : "--no-approve");

	for (const skill of skills) {
		args.push("--skill", skill);
	}

	let tmpDir: string | null = null;

	try {
		onUpdate?.({ content: [{ type: "text", text: "Subagent running..." }], details: undefined });

		tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
		const promptFile = path.join(tmpDir, "prompt.md");
		await fs.promises.writeFile(promptFile, MINIMAL_SYSTEM_PROMPT, { encoding: "utf-8", mode: 0o600 });
		args.push("--append-system-prompt", promptFile);

		if (task.length > MAX_TASK_ARG_LENGTH) {
			const taskFile = path.join(tmpDir, "task.md");
			await fs.promises.writeFile(taskFile, task, { encoding: "utf-8", mode: 0o600 });
			args.push(`Task: Please read ${taskFile} and follow the instructions there.`);
		} else {
			args.push(`Task: ${task}`);
		}

		if (signal?.aborted) throw new Error("Subagent aborted");
		const invocation = getPiInvocation(args);
		const group = process.platform !== "win32";
		const proc = spawn(invocation.command, invocation.args, {
			cwd,
			shell: false,
			detached: group,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, PI_SUBAGENT_LITE_DISABLE: "true" },
		});

		let buffer = "";
		let skipping = false;
		let stderr = "";
		let output = "";
		let assistantError = "";
		let failure: Error | undefined;
		let escalation: NodeJS.Timeout | undefined;
		let escalated: Promise<void> | undefined;
		let drain: NodeJS.Timeout | undefined;
		let groups = new Set<number>();
		const endDrain = () => {
			proc.stdout.destroy();
			proc.stderr.destroy();
		};
		const stop = (reason: string) => {
			if (failure) return;
			failure = new Error(reason);
			if (!proc.pid || proc.exitCode !== null || proc.signalCode !== null) return;
			if (group) {
				groups = processGroups(proc.pid);
				signalGroups(groups, "SIGTERM");
			} else {
				try {
					execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(proc.pid), "/T", "/F"], { timeout: 1000, stdio: "ignore" });
				} catch {
					proc.kill();
				}
			}
			escalated = new Promise<void>((resolve) => {
				escalation = setTimeout(() => {
					signalGroups(groups, "SIGKILL");
					endDrain();
					resolve();
				}, 5000);
			});
		};

		let turnCount = 0;
		const processLine = (line: string) => {
			if (!line.trim()) return;
			let event: { type?: string; message?: Message } | null;
			try {
				event = JSON.parse(line);
			} catch {
				return;
			}
			if (event?.type === "message_end" && event.message?.role === "assistant") {
				const msg = event.message;
				assistantError = msg.stopReason === "error" || msg.stopReason === "aborted"
					? limitResult(msg.errorMessage || `Subagent stopped: ${msg.stopReason}`) : "";
				const parts = Array.isArray(msg.content) ? msg.content : [];
				const text = parts.filter((c) => c?.type === "text").map((c) => c.text).join("\n");
				if (text) output = limitResult(text);
				if (onUpdate) {
					turnCount++;
					const toolCalls = parts.filter((c) => c?.type === "toolCall");
					let updateText = "";
					if (toolCalls.length > 0) {
						const counts = new Map<string, number>();
						for (const c of toolCalls) counts.set(c.name, (counts.get(c.name) || 0) + 1);
						const toolsStr = Array.from(counts.entries())
							.map(([name, count]) => (count > 1 ? `${name} (x${count})` : name))
							.join(", ");
						updateText = `Turn ${turnCount}: ${toolsStr}`;
					} else {
						updateText = `Turn ${turnCount}: thinking...`;
					}
					if (text) {
						const preview = text.length > 60 ? text.slice(0, 60) + "..." : text;
						updateText += `\n${preview}`;
					}
					onUpdate({ content: [{ type: "text", text: limitResult(updateText) }], details: undefined });
				}
			}
		};

		proc.stdout.setEncoding("utf8").on("data", (data: string) => {
			if (failure) return;
			// Scan only the new chunk, not the entire accumulated event.
			const lines = data.split("\n");
			for (const [i, part] of lines.entries()) {
				if (!skipping) buffer += part;
				if (buffer.length > MAX_EVENT_CHARS) {
					// Pi repeats the entire transcript in agent_end. Drop the rest
					// of this line without losing the last complete assistant reply.
					if (/^\s*\{\s*"type"\s*:\s*"message_end"\s*,\s*"message"\s*:\s*\{\s*"role"\s*:\s*"assistant"/.test(buffer)) {
						assistantError = "Subagent assistant message exceeded the size limit";
					}
					skipping = true;
					buffer = "";
				}
				if (i < lines.length - 1) {
					if (!skipping) processLine(buffer);
					skipping = false;
					buffer = "";
					if (failure) return;
				}
			}
		});
		proc.stderr.setEncoding("utf8").on("data", (data: string) => {
			stderr = (stderr + data).slice(-MAX_STDERR_CHARS);
		});

		const onAbort = () => stop("Subagent aborted");
		signal?.addEventListener("abort", onAbort, { once: true });
		const deadline = timeoutMs ? setTimeout(() => stop(`Subagent timed out after ${timeoutMs} ms`), timeoutMs) : undefined;
		await new Promise<void>((resolve) => {
			proc.once("error", (err) => { failure ??= err; });
			proc.once("exit", () => {
				// A descendant may keep the CLI's pipes open indefinitely.
				clearTimeout(deadline);
				drain = setTimeout(endDrain, 500);
			});
			proc.once("close", () => resolve());
		});
		clearTimeout(drain);
		clearTimeout(deadline);
		// A process group may outlive both its leader and its pipes.
		signalGroups(groups, 0);
		if (groups.size) await escalated;
		else clearTimeout(escalation);
		signal?.removeEventListener("abort", onAbort);
		if (failure) throw failure;
		if (buffer) processLine(buffer);
		if (proc.signalCode) throw new Error(`Subagent terminated by ${proc.signalCode}`);
		if (proc.exitCode !== 0) {
			throw new Error(stderr.trim() || assistantError || `Subagent exited with code ${proc.exitCode}`);
		}
		if (assistantError) throw new Error(assistantError);
		return output;
	} finally {
		if (tmpDir) {
			try {
				await fs.promises.rm(tmpDir, { recursive: true, force: true });
			} catch {
				/* ignore */
			}
		}
	}
}

const SubagentParams = Type.Object({
	task: Type.String({ description: "Task to delegate to the subagent" }),
	skills: Type.Optional(
		Type.Array(Type.String({ description: "Skill path or name to load via --skill" }), {
			description: "Optional startup skills to load into the subagent process",
		}),
	),
});

export default function (pi: ExtensionAPI) {
	if (process.env.PI_SUBAGENT_LITE_DISABLE === "true") {
		return;
	}

	// Pi emits project_trust only when evaluating gated resources, not when
	// it implicitly trusts an empty project. Observe the check without voting;
	// isProjectTrusted() below provides the actual outcome, including denials.
	let checkedCwd: string | undefined;
	pi.on("project_trust", (event) => {
		checkedCwd = event.cwd;
		return { trusted: "undecided" };
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: "Delegate tasks to fresh pi subagents with isolated context windows. You may invoke multiple subagents in parallel via separate tool calls. Each subagent returns a concise summary or report when its work is done. Optional startup skills can be preloaded.",
		promptSnippet: "Delegate a task to an isolated subagent process",
		promptGuidelines: [
			"Delegate non-trivial, self-contained tasks to subagents so you can stay focused on the overall picture.",
		],
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			let trusted: boolean | undefined;
			if (!ctx.isProjectTrusted()) trusted = false;
			else if (checkedCwd === ctx.cwd || hasApprovalFlag()) trusted = true;
			const output = await runSubagent(ctx.cwd, params.task, params.skills ?? [], trusted, signal, onUpdate);
			return {
				content: [{ type: "text", text: output || "(no output)" }],
				details: undefined,
			};
		},

		renderCall(args, theme) {
			const taskPreview = args.task.length > 60 ? args.task.slice(0, 60) + "..." : args.task;
			let text = theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("dim", taskPreview);
			const skillsArr = args.skills ?? [];
			if (skillsArr.length > 0) {
				text += ` ${theme.fg("accent", `+${skillsArr.length} skills`)}`;
			}
			return new Text(text, 0, 0);
		},

		renderResult(result, options, theme, context) {
			const output = result.content.find((c) => c.type === "text")?.text ?? "";
			if (context?.isError) {
				return new Text(theme.fg("error", `✗ ${output || "Subagent failed"}`), 0, 0);
			}
			if (options.isPartial) {
				return new Text(theme.fg("muted", output || "Subagent running..."), 0, 0);
			}
			const marker = theme.fg("success", "✓ ");
			const separator = theme.fg("muted", "--- Result ---");
			const text = `${marker}${separator}\n${output}`;
			return new Text(text, 0, 0);
		},
	});
}
