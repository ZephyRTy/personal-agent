export type CodeTokenKind = "plain" | "comment" | "string" | "keyword" | "number" | "type";

export interface CodeToken {
  kind: CodeTokenKind;
  text: string;
}

const KEYWORDS = new Set([
  "async", "await", "break", "case", "catch", "class", "const", "continue", "default",
  "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for", "from",
  "function", "if", "implements", "import", "in", "instanceof", "interface", "let", "new",
  "null", "of", "private", "protected", "public", "readonly", "return", "static", "super",
  "switch", "this", "throw", "true", "try", "type", "typeof", "undefined", "var", "void",
  "while", "with", "yield", "as", "is", "keyof", "infer",
  // Python / Go / Rust / Shell / SQL
  "def", "elif", "except", "lambda", "None", "True", "False", "pass", "raise", "not", "and", "or",
  "func", "package", "struct", "defer", "go", "chan", "select", "range", "map",
  "fn", "let", "mut", "pub", "impl", "trait", "match", "use", "mod", "crate", "where", "Self",
  "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "CREATE",
  "TABLE", "JOIN", "LEFT", "ON", "ORDER", "BY", "GROUP", "LIMIT", "AND", "OR", "NOT", "AS",
  "fi", "then", "done", "esac", "echo", "cd", "export", "local",
]);

const MAX_HIGHLIGHT_CHARS = 24_000;

/**
 * Lightweight, zero-dependency syntax tokenizer for code blocks.
 * Prioritizes speed, zero ReDoS risk, and calm Linear-style readability across light/dark themes.
 */
export function tokenizeCode(code: string, lang?: string): CodeToken[] {
  if (!code || code.length > MAX_HIGHLIGHT_CHARS) {
    return [{ kind: "plain", text: code }];
  }
  const normalized = (lang ?? "").toLowerCase();
  if (normalized === "text" || normalized === "txt" || normalized === "plain" || normalized === "diff") {
    return [{ kind: "plain", text: code }];
  }

  const hashComment = /^(py|python|sh|bash|zsh|shell|yaml|yml|toml|ruby|rb|dockerfile)$/.test(normalized);
  const sqlComment = normalized === "sql";

  const tokens: CodeToken[] = [];
  const push = (kind: CodeTokenKind, text: string) => {
    if (!text) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === kind) {
      prev.text += text;
    } else {
      tokens.push({ kind, text });
    }
  };

  let i = 0;
  const n = code.length;
  while (i < n) {
    const ch = code[i];
    const next = i + 1 < n ? code[i + 1] : "";

    // Line comments: //, # (for sh/py/yaml), -- (for sql)
    if (
      (ch === "/" && next === "/") ||
      (hashComment && ch === "#") ||
      (sqlComment && ch === "-" && next === "-")
    ) {
      let j = i + 1;
      while (j < n && code[j] !== "\n") j++;
      push("comment", code.slice(i, j));
      i = j;
      continue;
    }

    // Block comments: /* ... */
    if (ch === "/" && next === "*") {
      let j = i + 2;
      while (j < n && !(code[j] === "*" && code[j + 1] === "/")) j++;
      j = Math.min(n, j + 2);
      push("comment", code.slice(i, j));
      i = j;
      continue;
    }

    // Strings: '...', "...", `...`
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      let j = i + 1;
      while (j < n) {
        if (code[j] === "\\") {
          j += 2;
          continue;
        }
        if (code[j] === quote) {
          j++;
          break;
        }
        if (quote !== "`" && code[j] === "\n") break;
        j++;
      }
      push("string", code.slice(i, j));
      i = j;
      continue;
    }

    // Numbers
    if (ch >= "0" && ch <= "9" && (i === 0 || !/[A-Za-z0-9_$]/.test(code[i - 1]))) {
      let j = i + 1;
      while (j < n && /[0-9a-fA-FxXoObB._]/.test(code[j])) j++;
      push("number", code.slice(i, j));
      i = j;
      continue;
    }

    // Identifiers / keywords / PascalCase types
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(code[j])) j++;
      const word = code.slice(i, j);
      if (KEYWORDS.has(word)) {
        push("keyword", word);
      } else if (/^[A-Z][A-Za-z0-9_]+$/.test(word)) {
        push("type", word);
      } else {
        push("plain", word);
      }
      i = j;
      continue;
    }

    push("plain", ch);
    i++;
  }

  return tokens;
}
