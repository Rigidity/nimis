import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { efficiency } from "../src/main/efficiency.ts";

const path = process.argv[2] ?? join(homedir(), "Library/Application Support/nimis/nimis.db");
const db = new DatabaseSync(path, { readOnly: true });
try {
  db.exec("BEGIN");
  console.log(JSON.stringify(efficiency(db), null, 2));
} finally {
  db.close();
}
