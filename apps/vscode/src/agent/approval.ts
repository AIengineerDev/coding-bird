/**
 * Which tool calls need the user's OK before they run. Plain Node so the rules are unit-tested.
 */

/**
 * - readOnly: no edit or command tools at all.
 * - ask: every edit and command waits for the user (they can allow a kind for the rest of the chat).
 * - autoEdit: edits run straight away, commands wait.
 * - auto: edits and commands run straight away, except risky commands.
 */
export type Permissions = "readOnly" | "ask" | "autoEdit" | "auto";

export const PERMISSIONS: Permissions[] = ["readOnly", "ask", "autoEdit", "auto"];

export type ApprovalKind = "edit" | "command";

export function approvalKind(tool: string): ApprovalKind | undefined {
  if (tool === "edit_file" || tool === "write_file") return "edit";
  // check_page runs the page's own scripts in a browser, so it is approved like a command.
  if (tool === "run_command" || tool === "check_page") return "command";
  return undefined;
}

/**
 * Commands that publish, delete or reach outside the machine. They always wait for the user,
 * whatever the permission mode or earlier "allow for this chat".
 */
const RISKY = [
  /\bgit\s+(push|reset\s+--hard|clean\b|checkout\s+--\s|restore\b|rebase\b|branch\s+-D|tag\b|commit\b|merge\b|stash\s+(drop|clear))/,
  /\brm\s+(-\w*[rf]|--recursive|--force)/,
  /\b(sudo|su|doas)\b/,
  /\b(curl|wget|scp|rsync|ssh|nc|ftp)\b/,
  /\b(npm|pnpm|yarn|bun)\s+(publish|unpublish|login|logout|adduser|token)\b/,
  /\b(npm|pnpm|yarn|bun)\s+(i|install|add|remove|uninstall|update|upgrade)\b.*\s-g\b|\s--global\b/,
  /\b(firebase|vercel|netlify|fly|heroku|eas|gcloud|aws|az|kubectl|terraform|docker\s+push|gh\s+(pr\s+merge|release|repo\s+delete))\b/,
  /\bdeploy\b/i,
  /\b(brew|port|apt(-get)?|yum|dnf)\s+(install|upgrade|uninstall|remove)\b/,
  /\b(chmod|chown)\s+-R\b/,
  /\b(kill|killall|pkill|shutdown|reboot|launchctl|osascript|defaults\s+write)\b/,
  /\b(mkfs|dd\s+if=|diskutil)\b/,
  /(^|[\s;&|])>\s*\/(?!dev\/null)/,
  /\bxargs\s+.*\brm\b/,
  /\bfind\b.*\s-(delete|exec\s+rm)\b/,
  /\b(drop\s+(database|table)|truncate\s+table)\b/i,
];

export function isRiskyCommand(command: string): boolean {
  return RISKY.some((re) => re.test(command));
}

/**
 * True when `command` is risky, not counting plain `rm` / `rm -f` of files the agent itself created in
 * this chat (`created`: workspace-relative paths), so cleaning up its own scratch files needs no OK.
 * The command is judged per `&&`, `||` or `;` segment; a risk that only shows across segments still counts.
 */
export function isRiskyInChat(command: string, created: ReadonlySet<string> = new Set()): boolean {
  if (!isRiskyCommand(command)) return false;
  if (created.size === 0) return true;
  const segments = command.split(/&&|\|\||;/);
  const risky = segments.filter((seg) => isRiskyCommand(seg));
  if (risky.length === 0) return true;
  return risky.some((seg) => !isScratchCleanup(seg, created));
}

/** `rm [-f] path...` where every path is one the agent created in this chat. */
export function isScratchCleanup(segment: string, created: ReadonlySet<string>): boolean {
  const m = /^\s*rm\s+(?:-f\s+)?((?:[\w.@+-][\w./@+-]*\s*)+)$/.exec(segment);
  if (!m) return false;
  const paths = m[1]!.trim().split(/\s+/);
  return paths.every((p) => {
    const rel = p.replace(/^(\.\/)+/, "");
    return !rel.split("/").includes("..") && created.has(rel);
  });
}

/**
 * True when the call must wait for the user. `allowed` holds the kinds the user allowed for this chat;
 * `created` the files the agent created in it (see isRiskyInChat).
 */
export function needsApproval(
  tool: string,
  args: Record<string, unknown>,
  mode: Permissions,
  allowed: ReadonlySet<ApprovalKind>,
  created?: ReadonlySet<string>,
): boolean {
  const kind = approvalKind(tool);
  if (!kind) return false;
  if (kind === "edit") return mode === "ask" && !allowed.has("edit");
  const command = typeof args.command === "string" ? args.command : "";
  if (isRiskyInChat(command, created)) return true;
  return mode !== "auto" && !allowed.has("command");
}

/** A short line-based diff of an edit for the approval card: removed lines with "-", added with "+". */
export function editPreview(oldText: string, newText: string, maxLines = 80): string {
  const a = oldText.split("\n");
  const b = newText.split("\n");
  // Trim the lines both sides share at the start and end, so the card shows only what changes.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const ctx = (lines: string[]) => lines.map((l) => `  ${l}`);
  const out = [
    ...ctx(a.slice(Math.max(0, start - 2), start)),
    ...a.slice(start, endA).map((l) => `- ${l}`),
    ...b.slice(start, endB).map((l) => `+ ${l}`),
    ...ctx(a.slice(endA, endA + 2)),
  ];
  return out.length > maxLines ? `${out.slice(0, maxLines).join("\n")}\n… ${out.length - maxLines} more lines` : out.join("\n");
}
