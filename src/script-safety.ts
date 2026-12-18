type ScriptToken = { kind: "identifier" | "string" | "punctuation"; value: string };

/**
 * Finds common blocking After Effects dialogs in JSX before execution.
 * This is a reliability check, not a security boundary: indirect calls or
 * scripts loaded by the JSX can still open UI.
 */
export function findBlockingDialogCall(source: string): string | undefined {
  const tokens = tokenize(source);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (
      token.kind === "identifier" &&
      (token.value === "alert" || token.value === "confirm" || token.value === "prompt") &&
      tokens[index + 1]?.value === "("
    ) {
      return `${token.value}()`;
    }
    if (
      token.kind === "identifier" && token.value === "Window" &&
      tokens[index + 1]?.value === "(" &&
      tokens[index + 2]?.kind === "string" &&
      tokens[index + 2]?.value.toLowerCase() === "dialog"
    ) {
      return 'Window("dialog")';
    }
  }
  return undefined;
}

function tokenize(source: string): ScriptToken[] {
  const tokens: ScriptToken[] = [];
  let index = 0;
  while (index < source.length) {
    const current = source[index];
    if (/\s/.test(current)) {
      index += 1;
      continue;
    }
    if (current === "/" && source[index + 1] === "/") {
      index += 2;
      while (index < source.length && source[index] !== "\n" && source[index] !== "\r") index += 1;
      continue;
    }
    if (current === "/" && source[index + 1] === "*") {
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) index += 1;
      index = Math.min(source.length, index + 2);
      continue;
    }
    if (current === "'" || current === '"' || current === "`") {
      const quote = current;
      index += 1;
      let value = "";
      while (index < source.length) {
        const character = source[index++];
        if (character === "\\" && index < source.length) {
          value += source[index++];
          continue;
        }
        if (character === quote) break;
        value += character;
      }
      tokens.push({ kind: "string", value });
      continue;
    }
    if (/[A-Za-z_$]/.test(current)) {
      const start = index++;
      while (index < source.length && /[A-Za-z0-9_$]/.test(source[index])) index += 1;
      tokens.push({ kind: "identifier", value: source.slice(start, index) });
      continue;
    }
    tokens.push({ kind: "punctuation", value: current });
    index += 1;
  }
  return tokens;
}
