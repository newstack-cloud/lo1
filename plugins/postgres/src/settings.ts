import { z } from "zod";

const DEFAULT_VERSION = "18";
/** Postgres cuts longer names. */
export const MAX_NAME_BYTES = 63;
/** Postgres creates these itself. `postgres` is kept for lo1's own use. */
export const RESERVED_DATABASES = new Set(["postgres", "template0", "template1"]);

const VERSION_RULE =
  'Expected a Postgres version, such as 18 or "18.1", with quotes if it has a dot';

const versionSchema = z.union(
  [z.int().positive(VERSION_RULE), z.string().regex(/^\d+(\.\d+)?$/, VERSION_RULE)],
  {
    error: VERSION_RULE,
  },
);

/** Postgres only reads the first line of a password when it sets up its data. */
const lineSchema = z
  .string()
  .regex(/^[^\r\n]+$/, "Expected one line of text")
  .refine((text) => !text.includes("${{"), { error: "This can't refer to another service" });

const userSchema = lineSchema
  .refine((user) => Buffer.byteLength(user) <= MAX_NAME_BYTES, {
    error: `Postgres cuts names longer than ${MAX_NAME_BYTES} bytes`,
  })
  .refine((user) => !/^(?:pg_.*|public|none)$/.test(user), {
    error: "Postgres keeps this name for itself",
  });

const databaseSchema = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,63}$/, "Expected up to 63 letters, digits, - and _")
  .refine((name) => !RESERVED_DATABASES.has(name), {
    error: "Postgres has a database of its own with this name",
  });

const databasesSchema = z
  .array(databaseSchema)
  .min(1, "Expected at least one database")
  .refine((names) => new Set(names).size === names.length, { error: "A database is listed twice" });

/** Changing one of these would stop the plugin from setting up Postgres, or lo1 from reaching it. */
const FIXED_PARAMETERS = new Set([
  "config_file",
  "data_directory",
  "hba_file",
  "listen_addresses",
  "port",
  "unix_socket_directories",
]);

const parameterNameSchema = z
  .string()
  .regex(/^[a-z_][a-z0-9_.]*$/i, "Expected a Postgres parameter, such as max_connections")
  .refine((name) => !FIXED_PARAMETERS.has(name.toLowerCase()), {
    error: "This parameter can't be changed, as the plugin relies on it",
  });

const parametersSchema = z.record(
  parameterNameSchema,
  z.union([z.string(), z.number(), z.boolean()]),
  {
    // Zod would only say "Invalid key in record".
    error: (issue) => (issue.code === "invalid_key" ? issue.issues[0]?.message : undefined),
  },
);

const adminerSchema = z.strictObject(
  { hostPort: z.number().int().min(1).max(65535).default(8081) },
  {
    error: ({ code }) =>
      code === "invalid_type" ? "Expected true, false or { hostPort: <port> }" : undefined,
  },
);

/** A service's `plugin` settings in `lo1.yaml`. */
export const settingsSchema = z
  .strictObject({
    /** The official image's version. */
    version: versionSchema.optional(),
    /** An image to use instead, such as one with more extensions. */
    image: z.string().min(1).optional(),
    /** Whether the data outlives the container. */
    persist: z.boolean().default(true),
    /** The superuser that services connect as. */
    user: userSchema.default("postgres"),
    password: lineSchema.default("postgres"),
    /** Created if missing. Without any, there's one named after the workspace. */
    databases: databasesSchema.optional(),
    /** Created in each database if missing, with any that they need. */
    extensions: z.array(lineSchema).default([]),
    /** Postgres's own settings, as in `postgresql.conf`. */
    parameters: parametersSchema.default({}),
    /** Whether to run Adminer, and its port on the user's machine. */
    adminer: z.preprocess(expandSwitch, adminerSchema.optional()),
  })
  .refine(({ version, image }) => version === undefined || image === undefined, {
    error: "Set version or image, not both: the image decides the version",
  })
  .transform(({ version = DEFAULT_VERSION, image = `postgres:${version}`, ...rest }) => ({
    image,
    ...rest,
  }));

/** Reads `true` as an object with the defaults, and `false` as if it wasn't set. */
function expandSwitch(value: unknown): unknown {
  if (value === true) return {};
  return value === false ? undefined : value;
}

export type Settings = z.output<typeof settingsSchema>;
