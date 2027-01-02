import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { load as parseYaml, dump as toYaml } from "js-yaml";
import { mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { WorkspaceConfig } from "@lo1/sdk";
import {
  generateCompose,
  discoverExtraComposeServices,
  extraComposeFile,
  extraComposeInitTasks,
  ComposeError,
  networkId,
  proxyServiceId,
  withHostGateway,
  joinWorkspaceNetwork,
  preprocessServiceComposeFiles,
  composeHelperServices,
  readComposeHelpers,
} from "../../src/compose/generate";
import { onEveryAddress, onThisMachine } from "./ports";

function makeConfig(
  services: Record<string, Record<string, unknown>>,
  overrides?: Record<string, unknown>,
): WorkspaceConfig {
  const svcEntries = Object.fromEntries(
    Object.entries(services).map(([name, svc]) => [
      name,
      { type: "service", path: `./${name}`, dependsOn: [], ...svc },
    ]),
  );
  return {
    version: "1",
    name: "test-ws",
    services: svcEntries,
    ...overrides,
  } as unknown as WorkspaceConfig;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseResult(yaml: string): any {
  return parseYaml(yaml);
}

function publishedPorts(service: object, proxy: object) {
  const config = makeConfig(
    { db: { mode: "container", containerImage: "postgres:18", port: 5432, ...service } },
    { proxy: { enabled: true, port: 80, tld: "local", tls: { enabled: true }, ...proxy } } as never,
  );
  const { services } = parseResult(generateCompose(config).yaml);
  return { ports: services.db.ports, proxyPorts: services[proxyServiceId("test-ws")].ports };
}

describe("generateCompose", () => {
  it("should generate compose for a single container-mode service", () => {
    const config = makeConfig({
      api: { mode: "container", containerImage: "my-api:latest", port: 3000 },
    });

    const result = generateCompose(config);
    const doc = parseResult(result.yaml);

    expect(doc.name).toBe("lo1-test-ws");
    expect(doc.services.api.image).toBe("my-api:latest");
    expect(doc.services.api.ports).toContain(onThisMachine("3000:3000"));
    expect(doc.services.api.networks).toEqual([networkId("test-ws")]);
    expect(doc.networks[networkId("test-ws")].driver).toBe("bridge");
    expect(result.projectName).toBe("lo1-test-ws");
  });

  it("should exclude dev-mode services from compose", () => {
    const config = makeConfig({
      api: { mode: "dev", port: 3000 },
      worker: { mode: "container", containerImage: "worker:1", port: 8080 },
    });

    const result = generateCompose(config);
    const doc = parseResult(result.yaml);

    expect(doc.services.api).toBeUndefined();
    expect(doc.services.worker).toBeDefined();
  });

  it("should exclude skip-mode services from compose", () => {
    const config = makeConfig({
      api: { mode: "skip", port: 3000 },
    });

    const result = generateCompose(config);
    const doc = parseResult(result.yaml);

    // Only the proxy service should be present
    expect(doc.services.api).toBeUndefined();
  });

  it("should add Caddy proxy when proxy is enabled", () => {
    const config = makeConfig({
      api: { mode: "container", containerImage: "api:1", port: 3000 },
    });

    const result = generateCompose(config);
    const doc = parseResult(result.yaml);

    expect(doc.services[proxyServiceId("test-ws")]).toBeDefined();
    expect(doc.services[proxyServiceId("test-ws")].image).toBe("caddy:2-alpine");
    expect(doc.services[proxyServiceId("test-ws")].ports).toContain(onThisMachine("80:80"));
    expect(doc.services[proxyServiceId("test-ws")].restart).toBe("unless-stopped");
    expect(doc.volumes.caddy_data).toBeDefined();
  });

  it("should not add Caddy proxy when proxy is disabled", () => {
    const config = makeConfig(
      { api: { mode: "container", containerImage: "api:1", port: 3000 } },
      { proxy: { enabled: false, port: 80, tld: "local" } },
    );

    const result = generateCompose(config);
    const doc = parseResult(result.yaml);

    expect(doc.services[proxyServiceId("test-ws")]).toBeUndefined();
  });

  it("should include TLS port when TLS enabled", () => {
    const config = makeConfig(
      { api: { mode: "container", containerImage: "api:1", port: 3000 } },
      {
        proxy: {
          enabled: true,
          port: 80,
          tld: "local",
          tls: { enabled: true, port: 443 },
        },
      },
    );

    const result = generateCompose(config);
    const doc = parseResult(result.yaml);

    expect(doc.services[proxyServiceId("test-ws")].ports).toContain(onThisMachine("443:443"));
  });

  it("should collect file args from service compose overrides and extraCompose string", () => {
    const config = makeConfig(
      {
        api: {
          mode: "container",
          containerImage: "api:1",
          port: 3000,
          compose: "docker-compose.override.yaml",
          path: "./services/api",
        },
      },
      { extraCompose: "./compose.extra.yaml" },
    );

    const result = generateCompose(config);

    expect(result.fileArgs[0]).toContain("compose.generated.yaml");
    // Per-service compose files are preprocessed into .lo1/<name>.compose.yaml
    const preprocessedPath = result.fileArgs.find((f) => f.includes("api.compose.yaml"));
    expect(preprocessedPath).toBeDefined();
    expect(preprocessedPath).toContain(".lo1/api.compose.yaml");
    expect(result.fileArgs).toContain("./compose.extra.yaml");
  });

  it("should publish hostPort for container-mode services", () => {
    const config = makeConfig({
      db: { mode: "container", containerImage: "postgres:17", port: 5432, hostPort: 15432 },
    });

    const doc = parseResult(generateCompose(config).yaml);

    expect(doc.services.db.ports).toContain(onThisMachine("15432:5432"));
  });

  it("should open nothing to the network by default", () => {
    const { ports, proxyPorts } = publishedPorts({}, {});

    for (const port of [...ports, ...proxyPorts]) {
      expect(port).toMatch(/^(127\.0\.0\.1|\[::1\]):/);
    }
  });

  it("should open only the proxy to the network when the proxy has exposeToNetwork", () => {
    const proxy = { port: 8080, tls: { enabled: true, port: 8443 }, exposeToNetwork: true };
    const { ports, proxyPorts } = publishedPorts({}, proxy);

    expect(proxyPorts).toEqual([onEveryAddress("8080:80"), onEveryAddress("8443:443")]);
    expect(ports).toContain(onThisMachine("5432:5432"));
  });

  it("should open only the service to the network when a service has exposeToNetwork", () => {
    const { ports, proxyPorts } = publishedPorts({ exposeToNetwork: true }, {});

    expect(ports).toEqual([onEveryAddress("5432:5432")]);
    expect(proxyPorts).toContain(onThisMachine("80:80"));
    expect(proxyPorts).toContain(onThisMachine("443:443"));
  });

  it("should ignore per-service compose files unless the service is in container mode", () => {
    const config = makeConfig({
      api: { mode: "dev", command: "npm start", compose: "api.compose.yaml" },
      worker: { mode: "skip", compose: "worker.compose.yaml" },
    });

    const result = generateCompose(config);

    expect(result.fileArgs.some((f) => f.includes("api.compose.yaml"))).toBe(false);
    expect(result.fileArgs.some((f) => f.includes("worker.compose.yaml"))).toBe(false);
    expect(result.appServices).toEqual([]);
  });

  it("should collect file args from extraCompose object form", () => {
    const config = makeConfig(
      { api: { mode: "container", containerImage: "api:1", port: 3000 } },
      {
        extraCompose: {
          file: "./infrastructure.compose.yaml",
          initTaskServices: ["api_migrator"],
        },
      },
    );

    const result = generateCompose(config);

    expect(result.fileArgs).toContain("./infrastructure.compose.yaml");
  });

  it("should throw ComposeError when container-mode service has no containerImage", () => {
    const config = makeConfig({
      api: { mode: "container", port: 3000 },
    });

    expect(() => generateCompose(config)).toThrow(ComposeError);
    expect(() => generateCompose(config)).toThrow(/containerImage or compose file/);
  });

  it("should include env vars from service config", () => {
    const config = makeConfig({
      api: {
        mode: "container",
        containerImage: "api:1",
        port: 3000,
        env: { NODE_ENV: "production", DB_HOST: "localhost" },
      },
    });

    const result = generateCompose(config);
    const doc = parseResult(result.yaml);

    expect(doc.services.api.environment.NODE_ENV).toBe("production");
    expect(doc.services.api.environment.DB_HOST).toBe("localhost");
  });

  it("should give container-mode services discovery env for the rest of the workspace", () => {
    const config = makeConfig({
      api: { mode: "container", containerImage: "api:1", port: 3000 },
      web: { mode: "dev", command: "vite", port: 5173 },
    });

    const doc = parseResult(generateCompose(config).yaml);
    const env = doc.services.api.environment;

    expect(env.LO1_SERVICE_API_URL).toBe("http://api:3000");
    expect(env.LO1_SERVICE_WEB_URL).toBe("http://host.docker.internal:5173");
    expect(env.LO1_SERVICE_NAME).toBe("api");
    expect(env.LO1_WORKSPACE_NAME).toBe("test-ws");
  });

  it("should let a service's own env override discovery env", () => {
    const config = makeConfig({
      api: {
        mode: "container",
        containerImage: "api:1",
        port: 3000,
        env: { LO1_SERVICE_API_URL: "http://custom:1" },
      },
    });

    const doc = parseResult(generateCompose(config).yaml);

    expect(doc.services.api.environment.LO1_SERVICE_API_URL).toBe("http://custom:1");
  });

  it("should categorize proxy as infra service", () => {
    const config = makeConfig({
      api: { mode: "container", containerImage: "api:1", port: 3000 },
    });

    const result = generateCompose(config);

    expect(result.infraServices).toContain(proxyServiceId("test-ws"));
    expect(result.appServices).toContain("api");
    expect(result.infraServices).not.toContain("api");
  });

  it("should categorize compose-file services as app services", () => {
    const config = makeConfig({
      api: {
        mode: "container",
        containerImage: "api:1",
        port: 3000,
        compose: "docker-compose.override.yaml",
        path: "./services/api",
      },
    });

    const result = generateCompose(config);

    // api has compose set, so it appears in appServices (via compose file path)
    // but NOT in addContainerServices (which skips services with compose)
    expect(result.appServices).toContain("api");
  });

  it("should not include proxy in infraServices when proxy is disabled", () => {
    const config = makeConfig(
      { api: { mode: "container", containerImage: "api:1", port: 3000 } },
      { proxy: { enabled: false, port: 80, tld: "local" } },
    );

    const result = generateCompose(config);

    expect(result.infraServices).toEqual([]);
    expect(result.appServices).toContain("api");
  });
});

describe("discoverExtraComposeServices", () => {
  let tempDir: string;

  it("should return service names from a compose YAML file", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "lo1-extra-compose-"));
    const composeContent = toYaml({
      services: {
        postgres: { image: "postgres:18" },
        localstack: { image: "localstack/localstack:4" },
        api_migrator: { build: { context: "../api" } },
      },
    });
    await writeFile(join(tempDir, "infrastructure.compose.yaml"), composeContent);

    const services = await discoverExtraComposeServices("infrastructure.compose.yaml", tempDir);

    expect(services.sort()).toEqual(["api_migrator", "localstack", "postgres"]);
    await rm(tempDir, { recursive: true, force: true });
  });

  it("should return empty array when file has no services", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "lo1-extra-compose-"));
    await writeFile(join(tempDir, "empty.yaml"), "version: '3'\n");

    const services = await discoverExtraComposeServices("empty.yaml", tempDir);

    expect(services).toEqual([]);
    await rm(tempDir, { recursive: true, force: true });
  });
});

describe("extraComposeFile", () => {
  it("should return the path when extraCompose is a string", () => {
    const config = makeConfig({}, { extraCompose: "./infra.compose.yaml" });
    expect(extraComposeFile(config)).toBe("./infra.compose.yaml");
  });

  it("should return the file field when extraCompose is an object", () => {
    const config = makeConfig(
      {},
      { extraCompose: { file: "./infra.compose.yaml", initTaskServices: ["migrator"] } },
    );
    expect(extraComposeFile(config)).toBe("./infra.compose.yaml");
  });

  it("should return undefined when extraCompose is not set", () => {
    const config = makeConfig({});
    expect(extraComposeFile(config)).toBeUndefined();
  });
});

describe("extraComposeInitTasks", () => {
  it("should return empty array when extraCompose is a string", () => {
    const config = makeConfig({}, { extraCompose: "./infra.compose.yaml" });
    expect(extraComposeInitTasks(config)).toEqual([]);
  });

  it("should return initTaskServices from object form", () => {
    const config = makeConfig(
      {},
      {
        extraCompose: {
          file: "./infra.compose.yaml",
          initTaskServices: ["api_migrator", "localstack_init"],
        },
      },
    );
    expect(extraComposeInitTasks(config)).toEqual(["api_migrator", "localstack_init"]);
  });

  it("should return empty array when object form has no initTaskServices", () => {
    const config = makeConfig({}, { extraCompose: { file: "./infra.compose.yaml" } });
    expect(extraComposeInitTasks(config)).toEqual([]);
  });

  it("should return empty array when extraCompose is not set", () => {
    const config = makeConfig({});
    expect(extraComposeInitTasks(config)).toEqual([]);
  });
});

describe("generateCompose proxy TLS", () => {
  const acmeProxy = (acme: Record<string, unknown> = {}) => ({
    proxy: {
      enabled: true,
      port: 80,
      tld: "dev",
      tls: {
        enabled: true,
        port: 443,
        mode: "acme",
        acme: {
          provider: "cloudflare",
          tokenEnv: "CF_API_TOKEN",
          ca: "letsencrypt",
          env: [],
          options: {},
          resolvers: [],
          domains: [],
          caddyVersion: "2",
          ...acme,
        },
      },
    },
  });

  it("should build a custom caddy image in acme mode", () => {
    const config = makeConfig({ api: { mode: "dev", port: 3000 } }, acmeProxy());

    const proxy = parseResult(generateCompose(config).yaml).services[proxyServiceId("test-ws")];

    expect(proxy.build).toEqual({ context: ".lo1", dockerfile: "Dockerfile.proxy" });
    expect(proxy.image).toStartWith("lo1-caddy-cloudflare:");
  });

  it("should pass DNS credentials through by interpolation, not by value", () => {
    const config = makeConfig({ api: { mode: "dev", port: 3000 } }, acmeProxy());

    const result = generateCompose(config);
    const proxy = parseResult(result.yaml).services[proxyServiceId("test-ws")];

    expect(proxy.environment).toEqual({ CF_API_TOKEN: "${CF_API_TOKEN}" });
  });

  it("should skip the build when a prebuilt image is configured", () => {
    const config = makeConfig(
      { api: { mode: "dev", port: 3000 } },
      acmeProxy({ image: "ghcr.io/me/caddy:1" }),
    );

    const proxy = parseResult(generateCompose(config).yaml).services[proxyServiceId("test-ws")];

    expect(proxy.build).toBeUndefined();
    expect(proxy.image).toBe("ghcr.io/me/caddy:1");
  });
});

describe("withHostGateway", () => {
  const gateway = "host.docker.internal:host-gateway";

  it("adds the mapping on Linux when there are no extra_hosts", () => {
    expect(withHostGateway(undefined, "linux")).toEqual([gateway]);
  });

  it("keeps unrelated list entries and appends the mapping", () => {
    expect(withHostGateway(["db.local:10.0.0.5"], "linux")).toEqual(["db.local:10.0.0.5", gateway]);
  });

  it("keeps unrelated map entries and adds the mapping", () => {
    expect(withHostGateway({ "db.local": "10.0.0.5" }, "linux")).toEqual({
      "db.local": "10.0.0.5",
      "host.docker.internal": "host-gateway",
    });
  });

  it("leaves a mapping of host.docker.internal the file declares alone", () => {
    expect(withHostGateway(["host.docker.internal=172.17.0.1"], "linux")).toEqual([
      "host.docker.internal=172.17.0.1",
    ]);
    expect(withHostGateway({ "host.docker.internal": "172.17.0.1" }, "linux")).toEqual({
      "host.docker.internal": "172.17.0.1",
    });
  });

  it("changes nothing outside Linux", () => {
    expect(withHostGateway(undefined, "darwin")).toBeUndefined();
    expect(withHostGateway(["db.local:10.0.0.5"], "win32")).toEqual(["db.local:10.0.0.5"]);
  });
});

describe("joinWorkspaceNetwork", () => {
  const net = "lo1-test-ws-network";

  it("keeps a service with no networks on default and adds the workspace network", () => {
    const svc: Parameters<typeof joinWorkspaceNetwork>[0] = {};
    joinWorkspaceNetwork(svc, net);
    expect(svc.networks).toEqual(["default", net]);
  });

  it("appends to a list of networks the file declares", () => {
    const svc = { networks: ["backend"] };
    joinWorkspaceNetwork(svc, net);
    expect(svc.networks).toEqual(["backend", net]);
  });

  it("adds to a map of networks and keeps their settings", () => {
    const svc = { networks: { backend: { aliases: ["web"] } } };
    joinWorkspaceNetwork(svc, net);
    expect(svc.networks).toEqual({ backend: { aliases: ["web"] }, [net]: null });
  });

  it("changes nothing when the service is already on the workspace network", () => {
    const svc = { networks: { [net]: { aliases: ["web"] } } };
    joinWorkspaceNetwork(svc, net);
    expect(svc.networks).toEqual({ [net]: { aliases: ["web"] } });
  });

  it("leaves a service that sets network_mode alone", () => {
    const svc: Parameters<typeof joinWorkspaceNetwork>[0] = { network_mode: "host" };
    joinWorkspaceNetwork(svc, net);
    expect(svc.networks).toBeUndefined();
  });
});

describe("preprocessServiceComposeFiles", () => {
  it("puts the lo1 service on the workspace network and gives it discovery env", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lo1-preprocess-"));
    const webDir = join(dir, "web");
    await mkdir(webDir);
    await writeFile(
      join(webDir, "compose.yaml"),
      toYaml({ services: { web: { build: { context: "." } }, cache: { image: "redis:8" } } }),
    );
    const config = makeConfig({
      web: { path: webDir, mode: "container", compose: "compose.yaml" },
      api: { mode: "container", containerImage: "api:dev", port: 4100 },
    });

    await preprocessServiceComposeFiles(config, dir);

    const doc = parseResult(await readFile(join(dir, ".lo1", "web.compose.yaml"), "utf-8"));
    expect(doc.services.web.networks).toEqual(["default", networkId("test-ws")]);
    expect(doc.services.web.environment.LO1_SERVICE_API_URL).toBe("http://api:4100");
    expect(doc.services.cache.networks).toBeUndefined();
    await rm(dir, { recursive: true, force: true });
  });

  it("resolves relative host paths against the service directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lo1-preprocess-"));
    const webDir = join(dir, "web");
    await mkdir(webDir);
    await writeFile(
      join(webDir, "compose.yaml"),
      toYaml({
        services: {
          web: {
            build: { context: "." },
            volumes: ["./src:/app/src", "node_modules_cache:/app/node_modules", "/app/tmp"],
            env_file: [".env", "/etc/lo1/shared.env"],
          },
        },
      }),
    );
    const config = makeConfig({
      web: { path: webDir, mode: "container", compose: "compose.yaml" },
    });

    await preprocessServiceComposeFiles(config, dir);

    const doc = parseResult(await readFile(join(dir, ".lo1", "web.compose.yaml"), "utf-8"));
    expect(doc.services.web.build.context).toBe(webDir);
    expect(doc.services.web.volumes).toEqual([
      `${join(webDir, "src")}:/app/src`,
      "node_modules_cache:/app/node_modules",
      "/app/tmp",
    ]);
    expect(doc.services.web.env_file).toEqual([join(webDir, ".env"), "/etc/lo1/shared.env"]);
    await rm(dir, { recursive: true, force: true });
  });

  it("leaves a mount that starts with ~ or a variable for Compose to expand", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lo1-preprocess-"));
    const volumes = ["~/.aws:/root/.aws:ro", "$HOME/.aws:/root/.aws", "${HOME}/.aws:/root/.aws"];
    await writeFile(join(dir, "compose.yaml"), toYaml({ services: { web: { volumes } } }));
    const config = makeConfig({ web: { path: dir, mode: "container", compose: "compose.yaml" } });

    await preprocessServiceComposeFiles(config, dir);

    const doc = parseResult(await readFile(join(dir, ".lo1", "web.compose.yaml"), "utf-8"));
    expect(doc.services.web.volumes).toEqual(volumes);
    await rm(dir, { recursive: true, force: true });
  });

  it("resolves the source of long-form bind mounts against the service directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lo1-preprocess-"));
    const webDir = join(dir, "web");
    await mkdir(webDir);
    const bind = (source: string) => ({
      type: "bind",
      source,
      target: "/app/src",
      read_only: true,
    });
    const unchanged = [
      bind("/etc/lo1"),
      bind("C:\\proj\\src"),
      bind("~/.aws"),
      bind("${HOME}/.aws"),
      { type: "volume", source: "node_modules_cache", target: "/app/node_modules" },
      { type: "tmpfs", target: "/app/tmp" },
    ];
    // Compose takes a bind mount's source as a path even without the "./".
    const volumes = [bind("./src"), bind("src"), bind("../shared"), ...unchanged];
    await writeFile(join(webDir, "compose.yaml"), toYaml({ services: { web: { volumes } } }));
    const config = makeConfig({
      web: { path: webDir, mode: "container", compose: "compose.yaml" },
    });

    await preprocessServiceComposeFiles(config, dir);

    const doc = parseResult(await readFile(join(dir, ".lo1", "web.compose.yaml"), "utf-8"));
    expect(doc.services.web.volumes).toEqual([
      bind(join(webDir, "src")),
      bind(join(webDir, "src")),
      bind(join(dir, "shared")),
      ...unchanged,
    ]);
    await rm(dir, { recursive: true, force: true });
  });

  describe("paths that start with a variable", () => {
    const variables = {
      LO1_TEST_RELATIVE: "./code",
      LO1_TEST_BARE: "code",
      LO1_TEST_ABSOLUTE: "/srv/code",
      LO1_TEST_WINDOWS: "C:\\Users\\me",
      LO1_TEST_HOME: "~/code",
      LO1_TEST_EMPTY: "",
      LO1_TEST_REPO: "https://github.com/example/app.git",
    };
    let dir: string;
    let webDir: string;

    beforeEach(async () => {
      Object.assign(process.env, variables);
      delete process.env.LO1_TEST_UNSET;
      dir = await mkdtemp(join(tmpdir(), "lo1-preprocess-"));
      webDir = join(dir, "web");
      await mkdir(webDir);
    });

    afterEach(async () => {
      for (const name of Object.keys(variables)) delete process.env[name];
      await rm(dir, { recursive: true, force: true });
    });

    async function preprocess(service: Record<string, unknown>) {
      await writeFile(join(webDir, "compose.yaml"), toYaml({ services: { web: service } }));
      const config = makeConfig({
        web: { path: webDir, mode: "container", compose: "compose.yaml" },
      });
      await preprocessServiceComposeFiles(config, dir);
      const doc = parseResult(await readFile(join(dir, ".lo1", "web.compose.yaml"), "utf-8"));
      return doc.services.web;
    }

    it.each([
      "$LO1_TEST_RELATIVE",
      "${LO1_TEST_RELATIVE}/app",
      "${LO1_TEST_BARE}/app",
      "${LO1_TEST_RELATIVE:?set this}",
      "${LO1_TEST_UNSET-./src}",
      "${LO1_TEST_UNSET:-../shared}",
      "${LO1_TEST_EMPTY:-./src}",
      "./src/${LO1_TEST_UNSET:-app}",
      "${LO1_TEST_UNSET:-${LO1_TEST_UNSET:-./src}}",
      "${LO1_TEST_UNSET:-${LO1_TEST_UNSET:-${LO1_TEST_UNSET:-./src}}}/app",
      "${LO1_TEST_UNSET:-$LO1_TEST_RELATIVE}",
      "${LO1_TEST_RELATIVE:-${LO1_TEST_ABSOLUTE}}",
      "${LO1_TEST_ABSOLUTE:+./src}",
      "${LO1_TEST_UNSET:+/srv}./src",
      "${LO1_TEST_EMPTY}${LO1_TEST_RELATIVE}",
      "$$code/app",
    ])("finds %s in the service's folder and leaves the variable in it", async (path) => {
      const web = await preprocess({
        build: path,
        volumes: [`${path}:/app:ro`, { type: "bind", source: path, target: "/data" }],
        env_file: [path],
      });

      const inServiceDir = `${webDir}/${path}`;
      expect(web.build).toBe(inServiceDir);
      expect(web.volumes).toEqual([
        `${inServiceDir}:/app:ro`,
        { type: "bind", source: inServiceDir, target: "/data" },
      ]);
      expect(web.env_file).toEqual([inServiceDir]);
    });

    it.each([
      "${LO1_TEST_ABSOLUTE}/app",
      "${LO1_TEST_WINDOWS}/.aws",
      "${LO1_TEST_WINDOWS}\\.aws",
      "${LO1_TEST_HOME}/app",
      "${LO1_TEST_UNSET:-/srv/code}",
      "${LO1_TEST_UNSET:-$LO1_TEST_ABSOLUTE}",
      "${LO1_TEST_UNSET:-${LO1_TEST_UNSET:-${LO1_TEST_UNSET:-/srv/code}}}",
      "${LO1_TEST_EMPTY-./src}/app",
      "${LO1_TEST_RELATIVE:+/srv/code}",
    ])("leaves %s as it is", async (path) => {
      const service = {
        build: path,
        volumes: [`${path}:/app:ro`, { type: "bind", source: path, target: "/data" }],
        env_file: [path],
      };

      const web = await preprocess(service);

      expect(web.build).toBe(path);
      expect(web.volumes).toEqual(service.volumes);
      expect(web.env_file).toEqual([path]);
    });

    it("leaves a variable that holds a volume's name or a Git URL", async () => {
      const volumes = [
        "${LO1_TEST_BARE}:/data",
        "${LO1_TEST_UNSET:-cache}:/cache",
        "${LO1_TEST_BARE:-${LO1_TEST_UNSET:-./src}/app}:/nested",
      ];
      const web = await preprocess({
        build: "$LO1_TEST_REPO",
        volumes,
      });

      expect(web.build).toBe("$LO1_TEST_REPO");
      expect(web.volumes).toEqual(volumes);
    });
  });

  it("resolves string builds and env_file entries with options", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lo1-preprocess-"));
    const webDir = join(dir, "web");
    await mkdir(webDir);
    const services = {
      web: {
        build: "./docker",
        env_file: [".env", { path: ".env.local", required: false }, { path: "~/shared.env" }],
      },
    };
    await writeFile(join(webDir, "compose.yaml"), toYaml({ services }));
    const config = makeConfig({
      web: { path: webDir, mode: "container", compose: "compose.yaml" },
    });

    await preprocessServiceComposeFiles(config, dir);

    const doc = parseResult(await readFile(join(dir, ".lo1", "web.compose.yaml"), "utf-8"));
    expect(doc.services.web.build).toBe(join(webDir, "docker"));
    expect(doc.services.web.env_file).toEqual([
      join(webDir, ".env"),
      { path: join(webDir, ".env.local"), required: false },
      { path: "~/shared.env" },
    ]);
    await rm(dir, { recursive: true, force: true });
  });

  it("builds from the service directory when a build has no context", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lo1-preprocess-"));
    const webDir = join(dir, "web");
    await mkdir(webDir);
    const services = {
      web: { build: { dockerfile: "Dockerfile.dev" } },
      base: { build: { context: "./docker" } },
      worker: { extends: { service: "base" }, build: { target: "dev" } },
    };
    await writeFile(join(webDir, "compose.yaml"), toYaml({ services }));
    const config = makeConfig({
      web: { path: webDir, mode: "container", compose: "compose.yaml" },
    });

    await preprocessServiceComposeFiles(config, dir);

    const doc = parseResult(await readFile(join(dir, ".lo1", "web.compose.yaml"), "utf-8"));
    expect(doc.services.web.build).toEqual({ context: webDir, dockerfile: "Dockerfile.dev" });
    expect(doc.services.worker.build).toEqual({ target: "dev" });
    await rm(dir, { recursive: true, force: true });
  });

  it.each([
    "https://github.com/example/app.git#main:docker",
    "git@github.com:example/app.git",
    "ssh://git@github.com/example/app.git",
    "github.com/example/app",
    "docker-image://alpine",
  ])("leaves the remote build context %s as it is", async (context) => {
    const dir = await mkdtemp(join(tmpdir(), "lo1-preprocess-"));
    const services = { web: { build: context }, worker: { build: { context } } };
    await writeFile(join(dir, "compose.yaml"), toYaml({ services }));
    const config = makeConfig({ web: { path: dir, mode: "container", compose: "compose.yaml" } });

    await preprocessServiceComposeFiles(config, dir);

    const doc = parseResult(await readFile(join(dir, ".lo1", "web.compose.yaml"), "utf-8"));
    expect(doc.services.web.build).toBe(context);
    expect(doc.services.worker.build.context).toBe(context);
    await rm(dir, { recursive: true, force: true });
  });

  it("adds lo1's variables to a list-form environment without overriding the file's", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lo1-preprocess-"));
    const webDir = join(dir, "web");
    await mkdir(webDir);
    await writeFile(
      join(webDir, "compose.yaml"),
      toYaml({
        services: { web: { image: "web:dev", environment: ["LO1_SERVICE_API_URL=http://x"] } },
      }),
    );
    const config = makeConfig({
      web: { path: webDir, mode: "container", compose: "compose.yaml", env: { DEBUG: "1" } },
      api: { mode: "container", containerImage: "api:dev", port: 4100 },
    });

    await preprocessServiceComposeFiles(config, dir);

    const doc = parseResult(await readFile(join(dir, ".lo1", "web.compose.yaml"), "utf-8"));
    const env: string[] = doc.services.web.environment;
    expect(env).toContain("LO1_SERVICE_API_URL=http://x");
    expect(env).not.toContain("LO1_SERVICE_API_URL=http://api:4100");
    expect(env).toContain("DEBUG=1");
    expect(env).toContain("LO1_SERVICE_NAME=web");
    await rm(dir, { recursive: true, force: true });
  });
});

describe("composeHelperServices", () => {
  const managed = new Set(["web", "migrate", "api"]);

  it("follows depends_on through the file's own services, in both forms", () => {
    const doc = {
      services: {
        web: { depends_on: { cache: { condition: "service_started" }, migrate: {} } },
        cache: { depends_on: ["cache-init"] },
        "cache-init": {},
      },
    };

    expect(composeHelperServices(doc, "web", managed)).toEqual(["cache", "cache-init"]);
  });

  it("leaves out lo1 services and services defined in other files", () => {
    const doc = { services: { web: { depends_on: ["api", "migrate", "postgres"] }, api: {} } };

    expect(composeHelperServices(doc, "web", managed)).toEqual([]);
  });

  it("stops at dependency cycles", () => {
    const doc = {
      services: { web: { depends_on: ["a"] }, a: { depends_on: ["b"] }, b: { depends_on: ["a"] } },
    };

    expect(composeHelperServices(doc, "web", managed)).toEqual(["a", "b"]);
  });
});

describe("readComposeHelpers", () => {
  it("reads helpers from the preprocessed compose file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lo1-helpers-"));
    const webDir = join(dir, "web");
    await mkdir(webDir);
    await writeFile(
      join(webDir, "compose.yaml"),
      toYaml({
        services: { web: { image: "web:dev", depends_on: ["cache", "migrate"] }, cache: {} },
      }),
    );
    const config = makeConfig({
      web: { path: webDir, mode: "container", compose: "compose.yaml" },
      migrate: { mode: "container", containerImage: "migrate:dev", initTask: true },
    });
    await preprocessServiceComposeFiles(config, dir);

    expect(await readComposeHelpers(config, dir, "web")).toEqual(["cache"]);
    expect(await readComposeHelpers(config, dir, "migrate")).toEqual([]);
    await rm(dir, { recursive: true, force: true });
  });
});
