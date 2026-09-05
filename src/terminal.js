import { createInterface } from "node:readline/promises";

const BLUE = "\u001b[38;2;65;145;255m";
const DIM = "\u001b[2m";
const RESET = "\u001b[0m";
const RED = "\u001b[31m";
const YELLOW = "\u001b[33m";
const GREEN = "\u001b[32m";

export const SPM_ART = String.raw`
 ███████╗██████╗ ███╗   ███╗
 ██╔════╝██╔══██╗████╗ ████║
 ███████╗██████╔╝██╔████╔██║
 ╚════██║██╔═══╝ ██║╚██╔╝██║
 ███████║██║     ██║ ╚═╝ ██║
 ╚══════╝╚═╝     ╚═╝     ╚═╝`;

export function logo(output = process.stdout) {
  output.write(`${BLUE}${SPM_ART}${RESET}\n${DIM}  Local Proxy${RESET}\n\n`);
}

export function blue(text) {
  return `${BLUE}${text}${RESET}`;
}

export function red(text) {
  return `${RED}${text}${RESET}`;
}

export function yellow(text) {
  return `${YELLOW}${text}${RESET}`;
}

export function green(text) {
  return `${GREEN}${text}${RESET}`;
}

export async function promptLine(question, {
  input = process.stdin,
  output = process.stdout,
  defaultValue = "",
} = {}) {
  const rl = createInterface({ input, output });
  try {
    const suffix = defaultValue ? ` ${DIM}[${defaultValue}]${RESET}` : "";
    const answer = (await rl.question(`${question}${suffix}: `)).trim();
    return answer || defaultValue;
  } finally {
    rl.close();
  }
}

export async function promptSecret(question, {
  input = process.stdin,
  output = process.stdout,
} = {}) {
  if (!input.isTTY || typeof input.setRawMode !== "function") {
    return promptLine(question, { input, output });
  }
  output.write(`${question}: `);
  input.setRawMode(true);
  input.resume();
  let value = "";
  try {
    return await new Promise((resolve, reject) => {
      const onData = (chunk) => {
        for (const character of chunk.toString("utf8")) {
          if (character === "\u0003") {
            input.off("data", onData);
            reject(new Error("Cancelled"));
            return;
          }
          if (character === "\r" || character === "\n") {
            input.off("data", onData);
            output.write("\n");
            resolve(value);
            return;
          }
          if (character === "\u007f" || character === "\b") {
            if (value) {
              value = value.slice(0, -1);
              output.write("\b \b");
            }
            continue;
          }
          value += character;
          output.write("•");
        }
      };
      input.on("data", onData);
    });
  } finally {
    input.setRawMode(false);
    input.pause();
  }
}

function itemText(item, fields) {
  return fields.map((field) => String(item[field] ?? "")).join(" ").toLowerCase();
}

export function rankItems(items, query, fields = ["id", "name"]) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return [...items];
  return items
    .map((item, index) => {
      const text = itemText(item, fields);
      if (!terms.every((term) => text.includes(term))) return null;
      let score = 0;
      for (const term of terms) {
        if (String(item.id ?? "").toLowerCase() === term) score += 100;
        else if (String(item.id ?? "").toLowerCase().startsWith(term)) score += 50;
        else if (String(item.name ?? "").toLowerCase().startsWith(term)) score += 30;
        else score += 10;
      }
      return { item, index, score };
    })
    .filter(Boolean)
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map(({ item }) => item);
}

export async function searchMenu({
  title,
  items,
  fields = ["id", "name"],
  render = (item) => `${item.name} (${item.id})`,
  input = process.stdin,
  output = process.stdout,
  pageSize = 12,
}) {
  let query = "";
  let page = 0;
  while (true) {
    const ranked = rankItems(items, query, fields);
    const pages = Math.max(1, Math.ceil(ranked.length / pageSize));
    page = Math.min(page, pages - 1);
    const visible = ranked.slice(page * pageSize, (page + 1) * pageSize);
    output.write(`\n${blue(title)}\n`);
    output.write(`${DIM}Search: ${query || "all"} · ${ranked.length} results · page ${page + 1}/${pages}${RESET}\n`);
    visible.forEach((item, index) => output.write(`  ${index + 1}. ${render(item)}\n`));
    output.write(`${DIM}Enter a number, search text, n, p, or q.${RESET}\n`);
    const answer = await promptLine("Select", { input, output });
    if (answer.toLowerCase() === "q") throw new Error("Cancelled");
    if (answer.toLowerCase() === "n") {
      page = Math.min(page + 1, pages - 1);
      continue;
    }
    if (answer.toLowerCase() === "p") {
      page = Math.max(0, page - 1);
      continue;
    }
    const number = Number(answer);
    if (Number.isInteger(number) && number >= 1 && number <= visible.length) {
      return visible[number - 1];
    }
    query = answer;
    page = 0;
  }
}
