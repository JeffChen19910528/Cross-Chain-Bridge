import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const HISTORY = 64;

/**
 * Durable scan position for one direction of the bridge. Keeps a short history of
 * {block, hash} so a reorg or node reset can be detected and rewound.
 */
export class CheckpointStore {
  constructor(directory, key) {
    const name = createHash("sha256").update(key).digest("hex").slice(0, 32);
    this.file = path.join(directory, `${name}.json`);
    this.key = key;
    this.history = null;
  }

  load() {
    if (this.history) return this.history;
    try {
      const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      this.history = data.key === this.key && Array.isArray(data.history) ? data.history : [];
    } catch (error) {
      // A missing or corrupt file only costs a rescan: delivery is idempotent on-chain.
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
      this.history = [];
    }
    return this.history;
  }

  push(checkpoint) {
    this.replace([...this.load(), checkpoint].slice(-HISTORY));
  }

  replace(history) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ key: this.key, history }));
    fs.renameSync(temporary, this.file); // atomic: never leaves a half-written file
    this.history = history;
  }
}
