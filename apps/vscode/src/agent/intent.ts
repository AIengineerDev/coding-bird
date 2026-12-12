/**
 * What a chat message asks for, so the agent answers questions instead of editing, and ends analyses with a
 * written answer in reasonable time. A guess from the wording; "change" is the default, so a request to make a
 * change is normally allowed; explicit planning/no-edit requests take precedence.
 */
export type Intent = "change" | "question" | "analysis" | "plan";

/** Words that ask for a change to be made. */
const DO = /\b(fix|add|change|update|implement|make|write|create|remove|delete|rename|refactor|apply|edit|replace|move|convert|migrate|bump|commit|run|install|generate|set up|setup|go ahead|do it|proceed)\b/i;

/** Polite requests: "can you fix it?" asks for the change, not for an opinion. */
const POLITE = /^(please\s+)?(can|could|would|will)\s+(you|u)\s+(please\s+)?/i;

/** Openers of a request to look at something and report. Loose on spelling: "analzye", "analyse", "reveiw". */
const LOOK =
  /^(please\s+)?(anal\w*|review|rev\w*w|explain|summari[sz]e|describe|audit|investigate|inspect|walk me through|tell me|show me|look at|check out|what|why|how|where|which|who|when|is|are|does|do|did)\b/i;

export function classifyIntent(message: string): Intent {
  // Only the user's own words: drop quoted code and pasted output.
  const text = message
    .replace(/```[\s\S]*?```/g, " ")
    .split("\n")
    .filter((l) => !/^\s*>/.test(l))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "change";
  // Explicit no-change instructions win over verbs mentioned in the requested plan.
  const planOnly = /\bplan(?:ning)?[ -]only\b|\bonly (?:a )?plan\b|\b(?:do not|don't|don’t) (?:edit|modify|change|write|create) (?:any |the )?(?:files|code)\b/i.test(text);
  const planRequest = /^(?:please\s+)?(?:(?:can|could|would|will) you\s+)?(?:plan\b|(?:create|write|draft|make|give me|prepare|outline)\s+(?:(?:a|an|the)\s+)?(?:(?:implementation|development|detailed|technical)\s+)?plan\b)/i.test(text);
  const executePlan = /\b(?:and|then)\s+(?:please\s+)?(?:implement|execute|build|apply|make the changes)\b/i.test(text);
  if (planOnly || (planRequest && !executePlan)) return "plan";
  const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean);
  const startsWithDo = (s: string) => DO_START.test(s.replace(/^please\s+/i, ""));
  // "Why do the tests fail? Fix them." The imperative wins.
  if (sentences.some((s) => !s.endsWith("?") && startsWithDo(s))) return "change";
  const asks = sentences.some((s) => s.endsWith("?"));

  // "The std is wrong. Can you find out why and fix it?" A polite request to change something, in any sentence or
  // clause, is a change request even when it ends with a question mark.
  if (!ADVICE.test(text) && clauses(sentences).some(politeChange)) return "change";

  const polite = POLITE.exec(text);
  if (polite) {
    // "Can you fix it?" asks for the change; "could you explain why?" asks a question.
    if (startsWithDo(text.slice(polite[0].length))) return "change";
    return asks ? "question" : "change";
  }
  if (asks) {
    // "Fix the import?" is a terse request.
    if (startsWithDo(text) && !ADVICE.test(text)) return "change";
    return "question";
  }
  if (LOOK.test(text)) return AND_DO.test(text) ? "change" : "analysis";
  return "change";
}

/** Sentences split further at commas and at "and"/"so" that start a new request. */
function clauses(sentences: string[]): string[] {
  return sentences.flatMap((s) => s.split(/,\s*|\s+(?:and|so)\s+(?=(?:please\s+)?(?:can|could|would|will)\s+(?:you|u)\b)/i));
}

/** "Can you fix it", "could you find out why and fix it": a polite ask whose verb, or a later "and <verb>", is a change. */
function politeChange(clause: string): boolean {
  const p = POLITE.exec(clause.trim());
  if (!p) return false;
  const rest = clause.trim().slice(p[0].length);
  return DO_START.test(rest) || AND_DO.test(rest);
}

/** "... and fix it", "... then add a test": a change requested after looking. */
const AND_DO = /\b(and|then)\s+(please\s+)?(fix|add|change|update|implement|apply|make|remove|write|rename|refactor|delete|replace)\b/i;

/** A sentence that starts with a verb asking for a change. */
const DO_START = new RegExp(`^${DO.source}`, "i");

/** Asking for advice rather than for the change itself. */
const ADVICE = /\b(suggest\w*|advice|advise|ideas?|thoughts|opinion|recommend\w*|options?|should (i|we))\b/i;

/** A note appended to the user's message for the model, or undefined for a change request. */
export function intentNote(intent: Intent, answerBy: number): string | undefined {
  if (intent === "plan") {
    return `(Planning only. Inspect with read tools and return a plan. File edits and all shell commands are disabled for this turn. Answer within about ${answerBy} tool steps.)`;
  }
  if (intent === "question") {
    return `(The user asked a question. Answer it: explain, and show any change you propose as a diff or code block. Don't edit files in this reply; the user will ask if they want it applied. Answer within about ${answerBy} tool steps.)`;
  }
  if (intent === "analysis") {
    return `(The user asked for an analysis. Investigate with the read and git tools and answer in writing within about ${answerBy} tool steps. Don't edit files, and don't run the build or tests unless the answer depends on it.)`;
  }
  return undefined;
}

/** Defense in depth: hide write tools AND reject unsolicited calls in a planning turn. */
export function intentAllowsTool(intent: Intent, name: string): boolean {
  if (intent === "plan") return ["list_files", "read_file", "search", "git_status", "git_diff", "git_log", "git_show"].includes(name);
  return intent === "change" || (name !== "edit_file" && name !== "write_file");
}
