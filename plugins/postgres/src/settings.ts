import { z } from "zod";

const DEFAULT_VERSION = "18";
const MAX_NAME_BYTES = 63;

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
    /** Postgres's own settings, as in `postgresql.conf`. */
    parameters: parametersSchema.default({}),
  })
  .refine(({ version, image }) => version === undefined || image === undefined, {
    error: "Set version or image, not both: the image decides the version",
  })
  .transform(({ version = DEFAULT_VERSION, image = `postgres:${version}`, ...rest }) => ({
    image,
    ...rest,
  }));

export type Settings = z.output<typeof settingsSchema>;
