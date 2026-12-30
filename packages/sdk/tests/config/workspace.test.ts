import { describe, expect, test } from "bun:test";
import { workspaceSchema } from "../../src/config/workspace";

describe("workspaceSchema", () => {
  test("parses a minimal valid config", () => {
    const config = {
      version: "1",
      name: "my-project",
      services: {
        api: { type: "service", path: "./services/api", port: 3000 },
      },
    };

    const result = workspaceSchema.safeParse(config);
    expect(result.success).toBe(true);
  });

  test("rejects missing version", () => {
    const config = {
      name: "my-project",
      services: {},
    };

    const result = workspaceSchema.safeParse(config);
    expect(result.success).toBe(false);
  });

  test("rejects invalid version", () => {
    const config = {
      version: "2",
      name: "my-project",
      services: {},
    };

    const result = workspaceSchema.safeParse(config);
    expect(result.success).toBe(false);
  });

  test("parses a full config with all optional fields", () => {
    const config = {
      version: "1",
      name: "my-project",
      plugins: { custom: "@acme/lo1-plugin-custom" },
      repositories: {
        api: { url: "git@github.com:org/api.git", path: "./services/api" },
      },
      proxy: { enabled: true, tld: "test" },
      services: {
        api: {
          type: "service",
          path: "./services/api",
          port: 8080,
          command: "npm run dev",
          mode: "dev",
          env: { NODE_ENV: "development" },
          dependsOn: ["db"],
        },
      },
      extraCompose: "./docker-compose.extra.yml",
      hooks: {
        postInfrastructure: "echo done",
      },
    };

    const result = workspaceSchema.safeParse(config);
    expect(result.success).toBe(true);
  });

  test("parses extraCompose as object with initTaskServices", () => {
    const config = {
      version: "1",
      name: "my-project",
      services: {
        api: { type: "service", path: "./services/api", port: 3000 },
      },
      extraCompose: {
        file: "./infrastructure.compose.yaml",
        initTaskServices: ["api_migrator", "localstack_init"],
      },
    };

    const result = workspaceSchema.safeParse(config);
    expect(result.success).toBe(true);
    if (result.success) {
      const extra = result.data.extraCompose as { file: string; initTaskServices?: string[] };
      expect(extra.file).toBe("./infrastructure.compose.yaml");
      expect(extra.initTaskServices).toEqual(["api_migrator", "localstack_init"]);
    }
  });

  test("parses service with initTask flag", () => {
    const config = {
      version: "1",
      name: "my-project",
      services: {
        migrator: {
          type: "service",
          path: "./services/migrator",
          mode: "container",
          containerImage: "migrator:latest",
          initTask: true,
        },
      },
    };

    const result = workspaceSchema.safeParse(config);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.services.migrator.initTask).toBe(true);
    }
  });

  test("defaults a service's path to the workspace root", () => {
    const config = { version: "1", name: "my-project", services: { db: { type: "postgres" } } };

    expect(workspaceSchema.parse(config).services.db.path).toBe(".");
  });

  test("accepts plugin settings as an object or a module's path", () => {
    const config = {
      version: "1",
      name: "my-project",
      services: {
        db: { type: "postgres", plugin: { databases: ["shop"] } },
        aws: { type: "aws", plugin: "./aws.config.ts" },
      },
    };

    const { services } = workspaceSchema.parse(config);

    expect(services.db.plugin).toEqual({ databases: ["shop"] });
    expect(services.aws.plugin).toBe("./aws.config.ts");
  });

  test("says what plugin settings can be when they're something else", () => {
    const services = { db: { type: "postgres", plugin: ["shop"] } };

    const result = workspaceSchema.safeParse({ version: "1", name: "my-project", services });

    expect(result.error?.issues[0].message).toContain("Expected the plugin's settings");
  });

  test.each([
    ["redis", true],
    ["postgresql+psycopg", true],
    ["redis://", false],
    ["", false],
    ["1http", false],
  ])("checks that a service's scheme can start a URL: %p", (scheme, valid) => {
    const services = { cache: { type: "service", path: ".", port: 6379, scheme } };

    const result = workspaceSchema.safeParse({ version: "1", name: "my-project", services });

    expect(result.success).toBe(valid);
  });
});
