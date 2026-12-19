import { DatabaseSync } from "node:sqlite";
import { efficiency } from "../src/main/efficiency.ts";
import { defaultDatabasePath } from "../src/main/relaunch.ts";

const path = process.argv[2] ?? defaultDatabasePath();
const db = new DatabaseSync(path, { readOnly: true });
try {
  db.exec("BEGIN");
  console.log(JSON.stringify(efficiency(db), null, 2));
} finally {
  db.close();
}
