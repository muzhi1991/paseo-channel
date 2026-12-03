// The vendored channel sources use Bun's synchronous SQLite interface. Keep
// their SQL and locking behavior when building for Paseo's Node runtime.
import { DatabaseSync } from "node:sqlite";
export class Database extends DatabaseSync {
  constructor(filename, options = {}) {
    super(filename, { readOnly: options.readonly ?? false });
  }
  query(sql) { return this.prepare(sql); }
}
