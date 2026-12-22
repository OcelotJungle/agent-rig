import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lutimesSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

const REPOSITORY = join(import.meta.dir, "..");
const HOOK_SCRIPT = join(REPOSITORY, "base", "hooks", "project-tmp.sh");
// Git Bash on Windows; a bare `bash` can resolve to WSL's System32\bash.exe.
const WINDOWS_BASH = "C:/Program Files/Git/bin/bash.exe";
const POSIX_BASH = "bash";
const EXECUTABLE_MODE = 0o755;
const PROCESS_SUCCESS = 0;
const CYGPATH_NAME = "cygpath";
const POWERSHELL_NAME = "pwsh.exe";
const POWERSHELL_ARGS_NAME = "powershell-args.txt";
// The clone's own settings script, found next to the hook: base/hooks/project-tmp-settings.ps1.
const SETTINGS_SCRIPT_PATTERN = /base[\\/]hooks[\\/]project-tmp-settings\.ps1$/;
const WINDOWS_PLATFORM = "win32";
const MS_PER_DAY = 86_400_000;
// Older than the hook's 3-day cutoff.
const OLD_DAYS = 10;
const REPORT_PREFIX = "project-tmp:";
const ICACLS_NAME = "icacls";
// Denies the user deleting the folder and its children (the children inherit the deny).
const DENY_DELETE_ENTRIES = "(OI)(CI)(DE,DC)";
const READ_ONLY_DIR_MODE = 0o555;
const WRITABLE_DIR_MODE = 0o755;

// Stand-ins for Windows tools, so the Windows branch of the hook runs on any machine.
// cygpath prints its last argument unchanged.
const CYGPATH_SCRIPT = String.raw`#!/usr/bin/env bash
for last; do :; done
printf '%s\n' "$last"
`;

// The fake PowerShell logs its arguments and fails when the -File script does not exist.
const POWERSHELL_SCRIPT = String.raw`#!/usr/bin/env bash
dir="$(cd "$(dirname "$0")" && pwd)"
printf '%s\n' "$@" > "$dir/powershell-args.txt"
previous=""
for arg in "$@"; do
  if [ "$previous" = "-File" ] && [ ! -f "$arg" ]; then
    echo "script not found: $arg" >&2
    exit 1
  fi
  previous="$arg"
done
exit 0
`;

const runHook = (scratch: string, project: string, overrides: Record<string, string | undefined> = {}, input = "") => {
	const home = join(scratch, "home");
	mkdirSync(home, { recursive: true });
	const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
	const env: Record<string, string | undefined> = {
		...process.env,
		HOME: home,
		CLAUDE_PROJECT_DIR: project,
		TEMP: join(scratch, "foreign-temp"),
		TMPDIR: join(scratch, "foreign-temp"),
		TMP: join(scratch, "foreign-temp"),
		[pathKey]: process.env[pathKey],
		GIT_CEILING_DIRECTORIES: dirname(scratch),
		...overrides,
	};
	const bash = process.platform === WINDOWS_PLATFORM ? WINDOWS_BASH : POSIX_BASH;
	return spawnSync(bash, [HOOK_SCRIPT], { cwd: project, env, input, encoding: "utf8" });
};

// Environment for cleanup tests: the Bash temp already names the project .tmp, so only cleanup output shows.
const cleanupEnv = (scratch: string, tmp: string): Record<string, string> => ({
	CLAUDE_ENV_FILE: join(scratch, "claude-env"),
	TEMP: tmp,
	TMP: tmp,
	TMPDIR: tmp,
});

const daysAgo = (days: number): Date => new Date(Date.now() - days * MS_PER_DAY);

const backdate = (path: string, when: Date): void => {
	utimesSync(path, when, when);
};

const toForwardSlashes = (path: string): string => path.replaceAll("\\", "/");

// Makes a folder undeletable for the current user. Returns the function that undoes it.
const lockFolder = (folder: string): (() => void) => {
	if (process.platform === WINDOWS_PLATFORM) {
		const user = userInfo().username;
		runChecked(ICACLS_NAME, [folder, "/deny", `${user}:${DENY_DELETE_ENTRIES}`]);
		return () => runChecked(ICACLS_NAME, [folder, "/remove:d", user]);
	}
	chmodSync(folder, READ_ONLY_DIR_MODE);
	return () => chmodSync(folder, WRITABLE_DIR_MODE);
};

const runChecked = (command: string, args: string[]): void => {
	const result = spawnSync(command, args, { encoding: "utf8" });
	if (result.status !== PROCESS_SUCCESS) {
		throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr}`);
	}
};

describe("project-tmp.sh on the Windows branch", () => {
	let scratch: string;

	beforeEach(() => {
		scratch = mkdtempSync(join(tmpdir(), "project-tmp-hook-"));
	});

	afterEach(() => {
		rmSync(scratch, { recursive: true, force: true });
	});

	test("passes the clone's own settings script, not a path under HOME", () => {
		const home = join(scratch, "home");
		const project = join(scratch, "project");
		const fakeDir = join(scratch, "bin");
		mkdirSync(home);
		mkdirSync(project);
		mkdirSync(fakeDir);
		writeTool(fakeDir, CYGPATH_NAME, CYGPATH_SCRIPT);
		writeTool(fakeDir, POWERSHELL_NAME, POWERSHELL_SCRIPT);
		const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
		const env: Record<string, string | undefined> = {
			...process.env,
			HOME: home,
			CLAUDE_PROJECT_DIR: project,
			[pathKey]: [fakeDir, process.env[pathKey] ?? ""].join(delimiter),
			// Keeps git from finding the real repository above the scratch folder.
			GIT_CEILING_DIRECTORIES: dirname(scratch),
		};
		const bash = process.platform === WINDOWS_PLATFORM ? WINDOWS_BASH : POSIX_BASH;

		const result = spawnSync(bash, [HOOK_SCRIPT], { cwd: project, env, encoding: "utf8" });

		expect(result.stderr).not.toContain("failed to update");
		expect(result.status).toBe(PROCESS_SUCCESS);
		const passed = readFileSync(join(fakeDir, POWERSHELL_ARGS_NAME), "utf8").split(/\r?\n/);
		expect(passed.some((arg) => SETTINGS_SCRIPT_PATTERN.test(arg))).toBe(true);
	});
});

describe("project-tmp.sh SessionStart warnings", () => {
	let scratch: string;

	beforeEach(() => {
		scratch = mkdtempSync(join(tmpdir(), "project-tmp-warning-"));
	});

	afterEach(() => {
		rmSync(scratch, { recursive: true, force: true });
	});

	test("warns when CLAUDE_ENV_FILE is absent and inherited TEMP is foreign", () => {
		const project = join(scratch, "project");
		mkdirSync(project);

		const result = runHook(scratch, project);

		expect(result.stdout).toContain("WARNING:");
		expect(result.stdout).toContain(join(scratch, "foreign-temp").replaceAll("\\", "/"));
		expect(result.stdout).toContain(join(project, ".tmp").replaceAll("\\", "/"));
		expect(result.stdout.split(/\r?\n/).filter(Boolean)).toHaveLength(1);
	});

	test("stays silent when CLAUDE_ENV_FILE is updated", () => {
		const project = join(scratch, "project");
		const envFile = join(scratch, "claude-env");
		mkdirSync(project);
		writeFileSync(envFile, "");

		const result = runHook(scratch, project, { CLAUDE_ENV_FILE: envFile });

		expect(result.stdout).toBe("");
		expect(readFileSync(envFile, "utf8")).toContain("# project-tmp hook");
	});

	test("stays silent when inherited TEMP already names project .tmp", () => {
		const project = join(scratch, "project");
		mkdirSync(project);
		const projectTemp = join(project, ".tmp");

		const result = runHook(scratch, project, { TEMP: projectTemp, TMPDIR: projectTemp, TMP: projectTemp });

		expect(result.stdout).toBe("");
	});

	test("warns and names settings step when settings update fails", () => {
		const project = join(scratch, "project");
		mkdirSync(project);
		writeFileSync(join(project, ".claude"), "not a directory");

		const result = runHook(scratch, project, { CLAUDE_ENV_FILE: join(scratch, "claude-env") });

		expect(result.stdout).toContain("WARNING:");
		expect(result.stdout).toContain("settings.local.json step failed");
		expect(result.stderr).toContain("failed to update .claude/settings.local.json");
	});

	test("warns when creating project .tmp fails", () => {
		const project = join(scratch, "project");
		mkdirSync(project);
		writeFileSync(join(project, ".tmp"), "not a directory");

		const result = runHook(scratch, project);

		expect(result.stdout).toContain("WARNING:");
		expect(result.stdout).toContain("Creating project .tmp failed");
		expect(result.stdout).toContain(join(project, ".tmp").replaceAll("\\", "/"));
		expect(result.stdout.split(/\r?\n/).filter(Boolean)).toHaveLength(1);
	});

	test("stays silent outside a project in the home directory", () => {
		const home = join(scratch, "home");
		mkdirSync(home);

		const result = runHook(scratch, home, { CLAUDE_PROJECT_DIR: home });

		expect(result.stdout).toBe("");
	});
});

describe("project-tmp.sh inside a subagent", () => {
	let scratch: string;
	let project: string;
	let envFile: string;

	beforeEach(() => {
		scratch = mkdtempSync(join(tmpdir(), "project-tmp-subagent-"));
		project = join(scratch, "project");
		envFile = join(scratch, "claude-env");
		mkdirSync(project);
		writeFileSync(envFile, "");
	});

	afterEach(() => {
		rmSync(scratch, { recursive: true, force: true });
	});

	const compaction = (extra: Record<string, string>): string => JSON.stringify({ hook_event_name: "SessionStart", source: "compact", ...extra });

	test("does nothing", () => {
		const result = runHook(scratch, project, { CLAUDE_ENV_FILE: envFile }, compaction({ agent_id: "a1b2", agent_type: "general-purpose" }));

		expect(result.status).toBe(PROCESS_SUCCESS);
		expect(result.stdout).toBe("");
		expect(readFileSync(envFile, "utf8")).toBe("");
		expect(existsSync(join(project, ".tmp"))).toBe(false);
		expect(existsSync(join(project, ".claude"))).toBe(false);
	});

	test("still runs at a compaction of the main session", () => {
		const result = runHook(scratch, project, { CLAUDE_ENV_FILE: envFile }, compaction({}));

		expect(result.status).toBe(PROCESS_SUCCESS);
		expect(readFileSync(envFile, "utf8")).toContain("# project-tmp hook");
		expect(existsSync(join(project, ".tmp"))).toBe(true);
	});
});

describe("project-tmp.sh cleanup of .tmp", () => {
	let scratch: string;
	let project: string;
	let tmp: string;

	beforeEach(() => {
		scratch = mkdtempSync(join(tmpdir(), "project-tmp-cleanup-"));
		project = join(scratch, "project");
		tmp = join(project, ".tmp");
		mkdirSync(tmp, { recursive: true });
	});

	afterEach(() => {
		rmSync(scratch, { recursive: true, force: true });
	});

	test("deletes old files inside a fresh folder, keeps fresh files and the top-level claude entry", () => {
		const vmin = join(tmp, "vmin");
		const claude = join(tmp, "claude");
		mkdirSync(vmin);
		mkdirSync(claude);
		const oldFile = join(vmin, "old.txt");
		const claudeOld = join(claude, "old.txt");
		writeFileSync(oldFile, "old");
		writeFileSync(join(vmin, "fresh.txt"), "fresh");
		writeFileSync(claudeOld, "kept");
		backdate(oldFile, daysAgo(OLD_DAYS));
		backdate(claudeOld, daysAgo(OLD_DAYS));
		backdate(claude, daysAgo(OLD_DAYS));

		const result = runHook(scratch, project, cleanupEnv(scratch, tmp));

		expect(result.status).toBe(PROCESS_SUCCESS);
		expect(result.stdout).toBe("");
		expect(existsSync(oldFile)).toBe(false);
		expect(existsSync(join(vmin, "fresh.txt"))).toBe(true);
		expect(existsSync(vmin)).toBe(true);
		expect(existsSync(claudeOld)).toBe(true);
	});

	test("removes old empty folders at any depth and folders emptied by the cleanup, keeps fresh empty folders", () => {
		const work = join(tmp, "work");
		mkdirSync(work);
		const oldEmpty = join(work, "old-empty");
		const freshEmpty = join(work, "fresh-empty");
		const staleTree = join(work, "stale-tree");
		const staleFile = join(staleTree, "old.txt");
		mkdirSync(oldEmpty);
		mkdirSync(freshEmpty);
		mkdirSync(staleTree);
		writeFileSync(staleFile, "old");
		backdate(staleFile, daysAgo(OLD_DAYS));
		backdate(staleTree, daysAgo(OLD_DAYS));
		backdate(oldEmpty, daysAgo(OLD_DAYS));

		const result = runHook(scratch, project, cleanupEnv(scratch, tmp));

		expect(result.status).toBe(PROCESS_SUCCESS);
		expect(result.stdout).toBe("");
		expect(existsSync(oldEmpty)).toBe(false);
		expect(existsSync(staleFile)).toBe(false);
		expect(existsSync(staleTree)).toBe(false);
		expect(existsSync(freshEmpty)).toBe(true);
		expect(existsSync(work)).toBe(true);
	});

	test("names in the output an entry it cannot delete", () => {
		const locked = join(tmp, "locked");
		mkdirSync(locked);
		const stuck = join(locked, "old.txt");
		writeFileSync(stuck, "stuck");
		backdate(stuck, daysAgo(OLD_DAYS));

		const restore = lockFolder(locked);
		try {
			const result = runHook(scratch, project, cleanupEnv(scratch, tmp));

			expect(result.status).toBe(PROCESS_SUCCESS);
			const lines = result.stdout.split(/\r?\n/).filter(Boolean);
			expect(lines).toHaveLength(2);
			expect(lines[0]?.startsWith(REPORT_PREFIX)).toBe(true);
			expect(lines[1]).toBe(toForwardSlashes(stuck));
			expect(existsSync(stuck)).toBe(true);
		} finally {
			restore();
		}
	});

	test("does not follow a junction or symlink into another folder", () => {
		const outside = join(scratch, "outside");
		mkdirSync(outside);
		const far = join(outside, "far.txt");
		writeFileSync(far, "far");
		backdate(far, daysAgo(OLD_DAYS));
		const work = join(tmp, "work");
		mkdirSync(work);
		const link = join(work, "link");
		symlinkSync(outside, link, "junction");
		lutimesSync(link, daysAgo(OLD_DAYS), daysAgo(OLD_DAYS));

		const result = runHook(scratch, project, cleanupEnv(scratch, tmp));

		expect(result.status).toBe(PROCESS_SUCCESS);
		expect(result.stdout).toBe("");
		expect(existsSync(far)).toBe(true);
		expect(existsSync(link)).toBe(false);
	});
});

const writeTool = (directory: string, name: string, content: string): void => {
	const path = join(directory, name);
	writeFileSync(path, content);
	chmodSync(path, EXECUTABLE_MODE);
};
