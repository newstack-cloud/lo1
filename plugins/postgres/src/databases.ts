import type { PluginService, PrepareContext, StepResult } from "@lo1/sdk";
import { MAX_NAME_BYTES, RESERVED_DATABASES, type Settings } from "./settings";

/** Postgres's own database, which is always there to connect to. */
export const DEFAULT_DATABASE = "postgres";

// psql puts the name in, quoted as text for `:'name'` and as an identifier for `:"name"`.
const DATABASE_SQL = {
  find: `SELECT 1 FROM pg_database WHERE datname = :'name';`,
  // By default, a new database copies `template1`. Postgres refuses that for data that was set up
  // by an image with another version of the system's collations. `template0` has no version
  // recorded, so there's nothing to compare.
  create: `CREATE DATABASE :"name" TEMPLATE template0;`,
};
const EXTENSION_SQL = {
  find: `SELECT 1 FROM pg_extension WHERE extname = :'name';`,
  create: `CREATE EXTENSION :"name" CASCADE;`,
};

/** What Postgres says about an extension that the image doesn't include: from 15, and before. */
const MISSING_EXTENSION = /is not available|could not open extension control file/;

/** Connects from inside the container, which needs no password. */
export function psqlCommand(user: string, database: string): string[] {
  return ["psql", "-h", "127.0.0.1", "-U", user, "-d", database];
}

/** The databases from the settings, or one named after the workspace. */
export function findDatabases({ config, workspace }: PluginService<Settings>): string[] {
  if (config.databases) return config.databases;

  // Keeps the name safe in a URL, and within the length that Postgres would cut it to.
  const name = workspace.name.replaceAll(/[^a-zA-Z0-9_-]/g, "_").slice(0, MAX_NAME_BYTES);
  if (RESERVED_DATABASES.has(name)) {
    throw new Error(
      `Postgres has a database of its own called "${name}", like this workspace. ` +
        "Set databases to choose another name",
    );
  }
  return [name];
}

/** Creates the databases and extensions that aren't there yet. */
export async function createDatabases(context: PrepareContext<Settings>): Promise<void> {
  for (const database of findDatabases(context)) {
    await context.step(`create database ${database}`, () =>
      createIfMissing(context, DEFAULT_DATABASE, DATABASE_SQL, database),
    );
    for (const extension of context.config.extensions) {
      await context.step(`create extension ${extension} (${database})`, () =>
        createExtension(context, database, extension),
      );
    }
  }
}

async function createExtension(
  context: PrepareContext<Settings>,
  database: string,
  extension: string,
): Promise<StepResult> {
  try {
    return await createIfMissing(context, database, EXTENSION_SQL, extension);
  } catch (err) {
    if (!(err instanceof Error) || !MISSING_EXTENSION.test(err.message)) throw err;
    throw new Error(
      `The image ${context.config.image} doesn't include the extension "${extension}", or one ` +
        "that it needs. Set image to one that does",
      { cause: err },
    );
  }
}

async function createIfMissing(
  context: PrepareContext<Settings>,
  database: string,
  sql: { find: string; create: string },
  name: string,
): Promise<StepResult> {
  const found = await runSql(context, database, sql.find, name);
  if (found) return "unchanged";

  await runSql(context, database, sql.create, name);
  return "done";
}

/** Returns the values that the SQL finds, or nothing. */
async function runSql(
  { config, exec }: PrepareContext<Settings>,
  database: string,
  sql: string,
  name: string,
): Promise<string> {
  const options = ["--no-psqlrc", "-qtA", "-v", "ON_ERROR_STOP=1", "-v", `name=${name}`];
  // psql only puts variables into SQL that it reads as input, not into SQL passed with `-c`.
  const command = [...psqlCommand(config.user, database), ...options];
  const { stdout } = await exec("main", command, { input: sql });
  return stdout.trim();
}
