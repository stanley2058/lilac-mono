import { Database } from "bun:sqlite";
import { Result, TaggedError } from "better-result";

// The index of the package also runs git, and the limit of the test cuts off what git writes to its own index.
import { classifyBunSqliteError, runBunSqliteTransaction } from "../../persistence";

class Refused extends TaggedError("Refused")<{ readonly code: string; readonly message: string }> {}

/** Inserts rows until SQLite refuses a COMMIT, and prints the failure and whether each earlier row is there. */
const database = new Database(process.argv[2]!, { strict: true });
database.run("PRAGMA journal_mode = WAL");
database.run("PRAGMA wal_autocheckpoint = 0");
database.run("CREATE TABLE entries (value INTEGER NOT NULL)");

function insert(value: number) {
  return runBunSqliteTransaction(
    database,
    () => {
      database.run("INSERT INTO entries (value) VALUES (?)", [value]);
      return Result.ok(undefined);
    },
    (cause) => {
      const code = classifyBunSqliteError(cause)?.code;
      return code === undefined ? undefined : new Refused({ code, message: cause.message });
    },
  );
}

for (let value = 0; ; value += 1) {
  const refused = insert(value).match({ ok: () => null, err: (error) => error });
  if (!refused) continue;
  const row = database.query<{ count: number }, []>("SELECT count(*) AS count FROM entries").get();
  console.log(JSON.stringify({ code: refused.code, isComplete: row?.count === value }));
  break;
}
