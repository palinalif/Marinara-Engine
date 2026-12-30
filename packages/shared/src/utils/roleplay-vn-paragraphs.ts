/** Splits text into VN paragraphs delimited by blank lines; fenced code stays together. */
export function splitRoleplayParagraphs(content: string, streaming = false): string[] {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  let fence = "";
  let paragraph: string[] = [];
  const paragraphs: string[] = [];

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = "";
    }
    // The last split item has no terminating newline while a stream is open.
    if (!fence && !line.trim() && (!streaming || index < lines.length - 1)) {
      const completed = paragraph.join("\n").trim();
      if (completed) paragraphs.push(completed);
      paragraph = [];
    } else {
      paragraph.push(line);
    }
  }

  if (!streaming) {
    const tail = paragraph.join("\n").trim();
    if (tail) paragraphs.push(tail);
  }

  return paragraphs;
}

/** A paragraph cue is tied to the specific text, not just a potentially stale page index. */
export interface VnExpressionCue {
  paragraph: number;
  text: string;
  expressions: Record<string, string>;
}

export function resolveVnExpressionPicks(
  cues: unknown,
  index: number,
  text: string,
): Array<{ ownerId: string; expression: string }> {
  if (!Array.isArray(cues) || !text.trim()) return [];
  const cue = cues.find(
    (row): row is VnExpressionCue =>
      !!row && typeof row === "object" && row.paragraph === index + 1 && row.text === text.trim(),
  );
  if (!cue?.expressions || typeof cue.expressions !== "object" || Array.isArray(cue.expressions)) return [];
  return Object.entries(cue.expressions).flatMap(([ownerId, expression]) =>
    typeof expression === "string" && expression ? [{ ownerId, expression }] : [],
  );
}
