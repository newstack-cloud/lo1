import { describe, expect, it } from "bun:test";
import { settingsSchema } from "../src/settings";

function messagesFor(settings: unknown): string[] {
  const { error } = settingsSchema.safeParse(settings);
  return (error?.issues ?? []).map(({ message }) => message);
}

describe("a Postgres service's settings", () => {
  it("should have a default for everything", () => {
    expect(settingsSchema.parse({})).toEqual({
      image: "postgres:18",
      persist: true,
      user: "postgres",
      password: "postgres",
      extensions: [],
      parameters: {},
    });
  });

  it.each([
    [true, { hostPort: 8081 }],
    [{}, { hostPort: 8081 }],
    [{ hostPort: 9000 }, { hostPort: 9000 }],
    [false, undefined],
  ])("should read adminer: %p as %p", (adminer, expected) => {
    expect(settingsSchema.parse({ adminer }).adminer).toEqual(expected);
  });

  it.each(["yes", 9000])("should say what adminer can be, when it's %p", (adminer) => {
    expect(messagesFor({ adminer })).toEqual(["Expected true, false or { hostPort: <port> }"]);
  });

  it.each([{ hostPort: 0 }, { hostPort: 65536 }, { hostPort: 80.5 }, { port: 9000 }])(
    "should refuse %p as Adminer's settings",
    (adminer) => {
      expect(messagesFor({ adminer })).toHaveLength(1);
    },
  );

  it.each([
    [17, "postgres:17"],
    ["17", "postgres:17"],
    ["17.10", "postgres:17.10"],
  ])("should use the official image for version %p", (version, image) => {
    expect(settingsSchema.parse({ version }).image).toBe(image);
  });

  it("should use another image when one is set", () => {
    const { image } = settingsSchema.parse({ image: "pgvector/pgvector:pg18" });

    expect(image).toBe("pgvector/pgvector:pg18");
  });

  // YAML reads 17.10 without quotes as the number 17.1, which is another version.
  it.each([17.1, 0, -1, "latest", "18-alpine"])("should refuse %p as a version", (version) => {
    expect(messagesFor({ version })).toEqual([
      'Expected a Postgres version, such as 18 or "18.1", with quotes if it has a dot',
    ]);
  });

  it("should refuse a version alongside an image, as only one can decide the version", () => {
    expect(messagesFor({ version: 17, image: "pgvector/pgvector:pg18" })).toEqual([
      "Set version or image, not both: the image decides the version",
    ]);
  });

  it.each([
    ["an empty user", { user: "" }],
    ["an empty password", { password: "" }],
    ["a password that ends in a line break", { password: "secret\n" }],
  ])("should refuse %s", (_, settings) => {
    expect(messagesFor(settings)).toEqual(["Expected one line of text"]);
  });

  it("should refuse a password that refers to another service", () => {
    expect(messagesFor({ password: "${{ vault.password }}" })).toEqual([
      "This can't refer to another service",
    ]);
  });

  it("should refuse a user that is over 63 bytes, even with fewer characters", () => {
    expect(messagesFor({ user: "é".repeat(32) })).toEqual([
      "Postgres cuts names longer than 63 bytes",
    ]);
    expect(messagesFor({ user: "a".repeat(63) })).toEqual([]);
  });

  it.each(["pg_shop", "public", "none"])("should refuse the user %p", (user) => {
    expect(messagesFor({ user })).toEqual(["Postgres keeps this name for itself"]);
  });

  it("should accept a list of databases and of extensions", () => {
    const settings = { databases: ["shop", "audit-log_2"], extensions: ["vector", "uuid-ossp"] };

    expect(settingsSchema.parse(settings)).toMatchObject(settings);
  });

  it.each(["postgres", "template0", "template1"])(
    "should refuse the database %p, which Postgres has already",
    (name) => {
      expect(messagesFor({ databases: [name] })).toEqual([
        "Postgres has a database of its own with this name",
      ]);
    },
  );

  it.each(["", "my shop", "a.b", "a".repeat(64)])("should refuse the database name %p", (name) => {
    expect(messagesFor({ databases: [name] })).toEqual([
      "Expected up to 63 letters, digits, - and _",
    ]);
  });

  it("should refuse an empty list of databases, and one with a name twice", () => {
    expect(messagesFor({ databases: [] })).toEqual(["Expected at least one database"]);
    expect(messagesFor({ databases: ["shop", "shop"] })).toEqual(["A database is listed twice"]);
  });

  it("should accept text, numbers and booleans for Postgres's own parameters", () => {
    const parameters = { max_connections: 200, log_statement: "all", jit: false, TimeZone: "UTC" };

    expect(settingsSchema.parse({ parameters }).parameters).toEqual(parameters);
  });

  it.each([
    "config_file",
    "data_directory",
    "hba_file",
    "listen_addresses",
    "port",
    "Port",
    "unix_socket_directories",
  ])("should refuse the parameter %p, which the plugin relies on", (name) => {
    expect(messagesFor({ parameters: { [name]: "1" } })).toEqual([
      "This parameter can't be changed, as the plugin relies on it",
    ]);
  });

  it("should refuse a parameter name that Postgres couldn't have", () => {
    expect(messagesFor({ parameters: { "max connections": 1 } })).toEqual([
      "Expected a Postgres parameter, such as max_connections",
    ]);
  });

  it("should refuse a setting it doesn't have, such as a misspelt one", () => {
    expect(messagesFor({ persistent: false })).toEqual(['Unrecognized key: "persistent"']);
  });
});
