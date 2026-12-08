export interface PostEditAddedLine {
  filePath?: string;
  line?: number;
  text: string;
}

export interface PostEditCommentFinding {
  filePath?: string;
  line?: number;
  marker: string;
  snippet: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function lowerToolName(toolName?: string): string {
  return (toolName ?? "").trim().toLowerCase();
}

function editLikeKey(toolName?: string): string {
  const key = lowerToolName(toolName);
  const stripped = key.split(/[.:]/).filter(Boolean).at(-1) ?? key;
  return stripped;
}

function isEditLikeKey(key: string): boolean {
  return key === "write" ||
    key === "edit" ||
    key === "multiedit" ||
    key === "multi_edit" ||
    key === "notebookedit" ||
    key === "applypatch" ||
    key === "apply_patch";
}

export function isEditLikeToolName(toolName?: string): boolean {
  return isEditLikeKey(editLikeKey(toolName));
}

function stringField(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function patchText(toolInput: unknown): string | undefined {
  if (typeof toolInput === "string" && toolInput.includes("*** Begin Patch")) return toolInput;
  if (!isRecord(toolInput)) return undefined;
  const candidate = toolInput.patch ?? toolInput.command ?? toolInput.input ?? toolInput.content;
  return typeof candidate === "string" && candidate.includes("*** Begin Patch") ? candidate : undefined;
}

function addedLinesFromText(text: string, filePath?: string): PostEditAddedLine[] {
  return text.split(/\r?\n/).map((line, index) => ({ filePath, line: index + 1, text: line }));
}

function addedLinesFromReplacement(replacement: string, oldText: string | undefined, filePath?: string): PostEditAddedLine[] {
  if (!oldText) return addedLinesFromText(replacement, filePath);
  const oldLineCounts = new Map<string, number>();
  for (const line of oldText.split(/\r?\n/)) {
    oldLineCounts.set(line, (oldLineCounts.get(line) ?? 0) + 1);
  }
  return replacement.split(/\r?\n/).flatMap((line, index): PostEditAddedLine[] => {
    const remaining = oldLineCounts.get(line) ?? 0;
    if (remaining > 0) {
      oldLineCounts.set(line, remaining - 1);
      return [];
    }
    return [{ filePath, text: line }];
  });
}

function addedLinesFromPatch(patch: string): PostEditAddedLine[] {
  const lines: PostEditAddedLine[] = [];
  let currentFile: string | undefined;
  let currentOperation: "add" | "update" | "delete" | undefined;
  for (const rawLine of patch.split(/\r?\n/)) {
    const add = rawLine.match(/^\*\*\* Add File: (.+)$/);
    const update = rawLine.match(/^\*\*\* Update File: (.+)$/);
    const del = rawLine.match(/^\*\*\* Delete File: (.+)$/);
    const move = rawLine.match(/^\*\*\* Move to: (.+)$/);
    if (add?.[1]) {
      currentFile = add[1].trim();
      currentOperation = "add";
      continue;
    }
    if (update?.[1]) {
      currentFile = update[1].trim();
      currentOperation = "update";
      continue;
    }
    if (del?.[1]) {
      currentFile = del[1].trim();
      currentOperation = "delete";
      continue;
    }
    if (move?.[1] && currentOperation === "update") {
      currentFile = move[1].trim();
      continue;
    }
    if (!currentFile || currentOperation === "delete" || rawLine.startsWith("@@")) continue;
    if (!rawLine.startsWith("+") || rawLine.startsWith("+++")) continue;
    lines.push({ filePath: currentFile, text: rawLine.slice(1) });
  }
  return lines;
}

export function addedLinesFromEditInput(toolName: string | undefined, toolInput: unknown): PostEditAddedLine[] {
  if (!isEditLikeToolName(toolName)) return [];
  const key = editLikeKey(toolName);
  if (key === "apply_patch" || key === "applypatch") {
    const patch = patchText(toolInput);
    return patch ? addedLinesFromPatch(patch) : [];
  }
  if (!isRecord(toolInput)) return [];
  const filePath = stringField(toolInput, "file_path", "filePath", "path", "target");
  if (key === "write") {
    const content = stringField(toolInput, "content", "text");
    return content ? addedLinesFromText(content, filePath) : [];
  }
  if (key === "edit" || key === "notebookedit") {
    const replacement = stringField(toolInput, "new_string", "newString", "replacement", "replacementContent");
    const oldText = stringField(toolInput, "old_string", "oldString", "oldContent", "original");
    return replacement ? addedLinesFromReplacement(replacement, oldText, filePath) : [];
  }
  if (key === "multiedit" || key === "multi_edit") {
    const edits = Array.isArray(toolInput.edits) ? toolInput.edits : [];
    return edits.flatMap((edit) => {
      if (!isRecord(edit)) return [];
      const replacement = stringField(edit, "new_string", "newString", "replacement", "replacementContent");
      const oldText = stringField(edit, "old_string", "oldString", "oldContent", "original");
      const editFilePath = stringField(edit, "file_path", "filePath", "path", "target") ?? filePath;
      return replacement ? addedLinesFromReplacement(replacement, oldText, editFilePath) : [];
    });
  }
  return [];
}

function commentSegment(line: string): string | undefined {
  const match = line.match(/(?:^|\s)(?:\/\/|#|--|\/\*+|\*|<!--|;)\s*(.*)$/);
  return match?.[1]?.trim();
}

/**
 * Markdown prose is not code comments. `commentSegment` treats a bare `*`, `#`, `-` or
 * `;` at line start as a comment opener, which every markdown bullet and heading
 * satisfies — so a `.md` bullet that merely used the word in running prose produced a
 * comment-debt finding, and in the fleet guard that finding is a hard BLOCK for writable
 * lanes (G121, triage-0821). Documents are skipped wholesale rather than partially: an
 * HTML comment inside markdown is still prose about the doc, not code debt.
 */
const MARKDOWN_LIKE_PATH = /\.(?:md|mdx|markdown)$/i;

function isMarkdownLikePath(filePath: string | undefined): boolean {
  return Boolean(filePath && MARKDOWN_LIKE_PATH.test(filePath.trim()));
}

function commentMarker(segment: string): string | undefined {
  // Case-SENSITIVE on purpose: the debt convention is an all-caps marker. Matching
  // case-insensitively turned the ordinary lowercase word in prose into a finding.
  const unresolved = segment.match(/\b(TODO|FIXME|HACK|XXX)\b(?:\([^)]*\))?\s*:?\s*(.*)?$/);
  if (unresolved?.[1]) return unresolved[1].toUpperCase();
  const suppression = segment.match(/\b(@ts-ignore|@ts-expect-error|eslint-disable(?:-next-line)?|biome-ignore|type:\s*ignore|noqa|istanbul ignore)\b/i);
  return suppression?.[1];
}

function snippet(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, 160);
}

export function commentFeedbackFindingsFromEditInput(
  toolName: string | undefined,
  toolInput: unknown,
  limit = 8
): PostEditCommentFinding[] {
  return addedLinesFromEditInput(toolName, toolInput)
    .flatMap((line): PostEditCommentFinding[] => {
      if (isMarkdownLikePath(line.filePath)) return [];
      const segment = commentSegment(line.text);
      if (!segment) return [];
      const marker = commentMarker(segment);
      if (!marker) return [];
      return [{ filePath: line.filePath, line: line.line, marker, snippet: snippet(line.text) }];
    })
    .slice(0, limit);
}
