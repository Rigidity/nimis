import { DatabaseSync } from "node:sqlite";
import { efficiency } from "../src/main/efficiency.ts";
import { defaultDatabasePath } from "../src/main/relaunch.ts";
import { scriptArgs } from "../src/main/scriptArgs.ts";

const path = scriptArgs()[0] ?? defaultDatabasePath();
const db = new DatabaseSync(path, { readOnly: true });
try {
  db.exec("BEGIN");
  console.log(JSON.stringify(efficiency(db), null, 2));
} finally {
  db.close();
}
