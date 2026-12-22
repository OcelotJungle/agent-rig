import type { Messages } from "../messages.js";
import type { Result } from "../result.js";

import { chooseBackupPath } from "../backup-path.js";
import { hashText } from "../content-hash.js";

// Who reads a chunk: "shared" any agent, "claude" any Claude agent, "main" the Claude main session only.
export const RULE_TARGETS = ["shared", "claude", "main"] as const;

export type RuleTarget = (typeof RULE_TARGETS)[number];

export type RuleChunk = {
  target: RuleTarget;
  text: string;
};

export type RuleTexts = {
  codex: string;
  claude: string;
  style: string;
  repairs: Array<"codex" | "style">;
};

export type RuleFile = {
  path: string;
  content: string;
};

export type RuleFilePorts = {
  read: (path: string) => Promise<Result<string | null>>;
  write: (path: string, content: string) => Promise<Result<void>>;
  rename: (from: string, to: string) => Promise<Result<void>>;
  clock: () => string;
  messages: Messages;
};

const BEGIN_MARKER = "<!-- rig:begin -->";
const END_MARKER = "<!-- rig:end -->";
const CODEX_IMPORT = "@../.codex/AGENTS.md";
const GENERATED_IMPORT = "@../.agent-rig/generated/CLAUDE.md";
const UTF8_BOM = "\uFEFF";
const TEMP_SUFFIX = ".tmp";
const MARKER_KIND_GROUP = 1;
// A marker line: the marker alone on its line, indentation and trailing blanks tolerated for the repair path.
const MARKER_LINE_PATTERN = /^[ \t]*<!-- rig:(begin|end) -->[ \t]*(?=\r\n|\n|\r|$)/gm;
const MARKER_LINE_REMOVAL_PATTERN = /^[ \t]*<!-- rig:(?:begin|end) -->[ \t]*(?:\r\n|\n|\r|$)/gm;
// The name of the Claude Code output style rig owns; settings.json selects it by this name.
export const OUTPUT_STYLE_NAME = "agent-rig";
// keep-coding-instructions: without it an output style replaces the coding part of Claude Code's system prompt.
const STYLE_FRONT_MATTER = [
  "---",
  `name: ${OUTPUT_STYLE_NAME}`,
  "description: Rules for the Claude main session, built by rig",
  "keep-coding-instructions: true",
  "---",
];
// YAML front matter: a first line "---" up to the next line "---", its line break included.
const FRONT_MATTER_PATTERN = /^---[ \t]*(?:\r\n|\n|\r)(?:[\s\S]*?(?:\r\n|\n|\r))??---[ \t]*(?:\r\n|\n|\r|$)/;
const LINE_BREAK_END_PATTERN = /[\r\n]$/;

export function assembleRules(
  chunks: readonly RuleChunk[],
  existing: { codex?: string; style?: string } = {},
): RuleTexts {
  const codexSource = existing.codex ?? "";
  const styleSource = existing.style ?? "";
  const codexNewline = detectNewline(codexSource);
  const codex = assembleBlockFile(codexSource, joinChunks(chunks, "shared", codexNewline), null);
  const style = assembleBlockFile(styleSource, joinChunks(chunks, "main", detectNewline(styleSource)), STYLE_FRONT_MATTER);
  const repairs: RuleTexts["repairs"] = [];
  if (codex.repaired) repairs.push("codex");
  if (style.repaired) repairs.push("style");

  return {
    codex: codex.content,
    claude: joinChunks(chunks, "claude", codexNewline),
    style: style.content,
    repairs,
  };
}

export function ensureClaudeImports(source: string): string {
  const hasBom = source.startsWith(UTF8_BOM);
  const body = hasBom ? source.slice(UTF8_BOM.length) : source;
  const newline = detectNewline(body);
  const lines = body.split(/\r\n|\n|\r/);
  const imports = [CODEX_IMPORT, GENERATED_IMPORT].filter((line) => !lines.includes(line));

  if (imports.length === 0) {
    return source;
  }

  const prefix = imports.join(newline);
  const separator = body.length > 0 ? newline : "";
  return `${hasBom ? UTF8_BOM : ""}${prefix}${separator}${body}`;
}

export type RuleWrite = {
  path: string;
  content: string;
};

export type RuleFilePlan = {
  backups: RuleWrite[];
  writes: RuleWrite[];
};

export async function updateRuleFiles(
  files: readonly RuleFile[],
  ports: RuleFilePorts,
): Promise<Result<string[]>> {
  const plan = await planRuleFiles(files, ports);
  if (!plan.ok) {
    return plan;
  }
  const executed = await executeRuleFilePlan(plan.value, ports);
  if (!executed.ok) {
    return executed;
  }
  return { ok: true, value: plan.value.writes.map((write) => write.path) };
}

// Reads the disk and decides which files change and what is copied first; writes nothing.
// A backup of different content under the same name is never overwritten: the copy takes the next free number.
export async function planRuleFiles(
  files: readonly RuleFile[],
  ports: RuleFilePorts,
): Promise<Result<RuleFilePlan>> {
  const plan: RuleFilePlan = { backups: [], writes: [] };

  for (const file of files) {
    const currentResult = await ports.read(file.path);
    if (!currentResult.ok) {
      return { ok: false, error: currentResult.error };
    }
    if (currentResult.value === file.content) {
      continue;
    }

    if (currentResult.value !== null) {
      const backup = await chooseBackupPath(
        `${file.path}.bak-${ports.clock()}`,
        hashText(currentResult.value),
        async (path) => {
          const existing = await ports.read(path);
          return existing.ok ? { ok: true, value: existing.value === null ? null : hashText(existing.value) } : existing;
        },
        ports.messages,
      );
      if (!backup.ok) {
        return backup;
      }
      if (!backup.value.exists) {
        plan.backups.push({ path: backup.value.path, content: currentResult.value });
      }
    }
    plan.writes.push({ path: file.path, content: file.content });
  }

  return { ok: true, value: plan };
}

export async function executeRuleFilePlan(plan: RuleFilePlan, ports: RuleFilePorts): Promise<Result<void>> {
  for (const write of [...plan.backups, ...plan.writes]) {
    const written = await writeAtomically(write.path, write.content, ports);
    if (!written.ok) {
      return written;
    }
  }
  return { ok: true, value: undefined };
}

// Writes the rig block into a file that also holds the user's own text: a valid block is replaced where it stands,
// otherwise the block goes to the top. A file that needs YAML front matter keeps it above the block, and gets
// `frontMatter` when it has none.
function assembleBlockFile(
  source: string,
  rules: string,
  frontMatter: readonly string[] | null,
): { content: string; repaired: boolean } {
  const newline = detectNewline(source);
  const block = `${BEGIN_MARKER}${newline}${rules}${newline}${END_MARKER}`;
  const hasBom = source.startsWith(UTF8_BOM);
  const text = hasBom ? source.slice(UTF8_BOM.length) : source;
  const existingHead = frontMatter === null ? "" : FRONT_MATTER_PATTERN.exec(text)?.[0] ?? "";
  const body = text.slice(existingHead.length);
  let head = existingHead;
  if (frontMatter !== null && existingHead === "") head = `${frontMatter.join(newline)}${newline}`;
  else if (existingHead !== "" && !LINE_BREAK_END_PATTERN.test(existingHead)) head = `${existingHead}${newline}`;
  const prefix = `${hasBom ? UTF8_BOM : ""}${head}`;
  // Only a marker that is alone on its line counts. The same text inside a sentence is the user's own words.
  const markerLines = [...body.matchAll(MARKER_LINE_PATTERN)];
  const beginLines = markerLines.filter((line) => line[MARKER_KIND_GROUP] === "begin");
  const endLines = markerLines.filter((line) => line[MARKER_KIND_GROUP] === "end");
  const beginLine = beginLines[0];
  const endLine = endLines[0];
  const isValidPair =
    beginLines.length === 1 && endLines.length === 1 && beginLine !== undefined && endLine !== undefined &&
    beginLine.index < endLine.index &&
    beginLine[0] === BEGIN_MARKER && endLine[0] === END_MARKER;

  if (isValidPair) {
    return {
      content: `${prefix}${body.slice(0, beginLine.index)}${block}${body.slice(endLine.index + END_MARKER.length)}`,
      repaired: false,
    };
  }

  const repaired = markerLines.length > 0;
  const preserved = body.replace(MARKER_LINE_REMOVAL_PATTERN, "");
  const separator = preserved.length > 0 ? newline : "";
  return {
    content: `${prefix}${block}${separator}${preserved}`,
    repaired,
  };
}

function joinChunks(chunks: readonly RuleChunk[], target: RuleTarget, newline: string): string {
  return chunks
    .filter((chunk) => chunk.target === target)
    .map(endWithNewline)
    .join(newline);
}

// Chunks are joined with one newline, which leaves a blank line between them only when each chunk ends with a newline.
// A chunk file that lost its last newline must not glue its last line to the next chunk, so the end is normalised here.
function endWithNewline(chunk: RuleChunk): string {
  return chunk.text.length === 0 || chunk.text.endsWith("\n") ? chunk.text : `${chunk.text}\n`;
}

function detectNewline(source: string): string {
  return source.includes("\r\n") ? "\r\n" : "\n";
}

async function writeAtomically(
  path: string,
  content: string,
  ports: RuleFilePorts,
): Promise<Result<void>> {
  const tempPath = `${path}${TEMP_SUFFIX}`;
  const writeResult = await ports.write(tempPath, content);
  if (!writeResult.ok) {
    return writeResult;
  }
  return ports.rename(tempPath, path);
}
