import { describe, it, expect } from "bun:test";
import type { WorkspaceConfig } from "@lo1/sdk";
import { collectDomains, findProxyUrl, serviceUrl } from "../../src/proxy/domains";

function makeConfig(
  services: Record<string, Record<string, unknown>>,
  overrides?: Record<string, unknown>,
): WorkspaceConfig {
  const svcEntries = Object.fromEntries(
    Object.entries(services).map(([name, svc]) => [
      name,
      { type: "service", path: `./${name}`, mode: "dev", dependsOn: [], ...svc },
    ]),
  );
  return {
    version: "1",
    name: "my-app",
    services: svcEntries,
    ...overrides,
  } as unknown as WorkspaceConfig;
}

describe("collectDomains", () => {
  it("should return no domains when the proxy is disabled, so lo1 leaves the hosts file alone", () => {
    const config = {
      version: "1",
      name: "shop",
      proxy: { enabled: false, port: 80, tld: "local" },
      services: {
        api: { type: "service", path: "./api", port: 3000, mode: "dev", dependsOn: [], initTask: false },
      },
    } as unknown as Parameters<typeof collectDomains>[0];

    expect(collectDomains(config)).toEqual([]);
  });

  it("should return subdomain for each service with a port", () => {
    const config = makeConfig({
      api: { port: 3000 },
      web: { port: 8080 },
    });

    const domains = collectDomains(config);

    expect(domains).toContain("api.my-app.local");
    expect(domains).toContain("web.my-app.local");
    expect(domains).toHaveLength(2);
  });

  it("should add base domain when pathPrefix is used", () => {
    const config = makeConfig({
      api: { port: 3000, proxy: { pathPrefix: "/api" } },
    });

    const domains = collectDomains(config);

    expect(domains).toContain("api.my-app.local");
    expect(domains).toContain("my-app.local");
    expect(domains).toHaveLength(2);
  });

  it("should include custom domain", () => {
    const config = makeConfig({
      web: { port: 3000, proxy: { domain: "myapp.dev" } },
    });

    const domains = collectDomains(config);

    expect(domains).toContain("web.my-app.local");
    expect(domains).toContain("myapp.dev");
    expect(domains).toHaveLength(2);
  });

  it("should deduplicate and exclude skip-mode and portless services", () => {
    const config = makeConfig({
      api: { port: 3000, proxy: { pathPrefix: "/api" } },
      web: { port: 8080, proxy: { pathPrefix: "/app" } },
      worker: { mode: "skip", port: 9000 },
      logger: {},
    });

    const domains = collectDomains(config);

    expect(domains).toContain("api.my-app.local");
    expect(domains).toContain("web.my-app.local");
    expect(domains).toContain("my-app.local");
    expect(domains).not.toContain("worker.my-app.local");
    expect(domains).not.toContain("logger.my-app.local");
    // api subdomain, web subdomain, base domain (deduped from two pathPrefixes)
    expect(domains).toHaveLength(3);
  });

  it("should leave out a service that isn't HTTP, along with its own domain and path", () => {
    const config = makeConfig({
      cache: { port: 6379, scheme: "redis", proxy: { domain: "cache.dev", pathPrefix: "/cache" } },
    });

    expect(collectDomains(config)).toEqual([]);
  });

  it.each(["http", "HTTPS", "ws", "wss"])("should include a service whose scheme is %s", (scheme) => {
    expect(collectDomains(makeConfig({ api: { port: 3000, scheme } }))).toEqual([
      "api.my-app.local",
    ]);
  });

  it("should use custom tld from proxy config", () => {
    const config = makeConfig(
      { api: { port: 3000 } },
      { proxy: { enabled: true, tld: "test", port: 80 } },
    );

    const domains = collectDomains(config);

    expect(domains).toContain("api.my-app.test");
  });
});

describe("serviceUrl", () => {
  const base = {
    version: "1" as const,
    name: "shop",
    services: {
      api: { type: "service", path: "./api", port: 3000, mode: "dev" as const, dependsOn: [], initTask: false },
      db: {
        type: "service",
        path: "./db",
        port: 5432,
        hostPort: 15432,
        mode: "container" as const,
        dependsOn: [],
        initTask: false,
      },
      worker: { type: "service", path: "./w", mode: "dev" as const, dependsOn: [], initTask: false },
    },
  };

  it("should use the proxy domain, with a non-default proxy port", () => {
    expect(serviceUrl(base, "api")).toBe("http://api.shop.local");
    expect(serviceUrl({ ...base, proxy: { enabled: true, port: 8080, tld: "test" } }, "api")).toBe(
      "http://api.shop.test:8080",
    );
  });

  it("should go straight to the host port when the proxy is disabled", () => {
    const noProxy = { ...base, proxy: { enabled: false, port: 80, tld: "local" } };
    expect(serviceUrl(noProxy, "api")).toBe("http://localhost:3000");
    expect(serviceUrl(noProxy, "db")).toBe("http://localhost:15432");

    const db = { ...base.services.db, scheme: "postgres" };
    const withScheme = { ...noProxy, services: { ...base.services, db } };
    expect(serviceUrl(withScheme, "db")).toBe("postgres://localhost:15432");
  });

  it("should go straight to the host port of a service that isn't HTTP", () => {
    const db = { ...base.services.db, scheme: "postgres" };

    expect(serviceUrl({ ...base, services: { db } }, "db")).toBe("postgres://localhost:15432");
  });

  it("should use the scheme a plugin planned, and the proxy when it planned none", () => {
    const urlFor = (scheme?: string) => {
      const ports = { main: { container: "db", port: 5432, hostPort: 15432 } };
      return serviceUrl(base, "db", { db: { kind: "containers", containers: ["db"], ports, scheme } });
    };

    expect(urlFor("postgres")).toBe("postgres://localhost:15432");
    expect(urlFor()).toBe("http://db.shop.local");
  });

  it("should use a service's first custom domain, over TLS when it's on", () => {
    const api = { ...base.services.api, proxy: { domain: ["shop.dev", "other.dev"] } };
    const tls = { enabled: true, port: 8443 };
    const proxy = { enabled: true, port: 80, tld: "local", tls } as WorkspaceConfig["proxy"];

    expect(serviceUrl({ ...base, proxy, services: { api } }, "api")).toBe("https://shop.dev:8443");
  });

  it("should have no URL for an init task, through the proxy or directly", () => {
    const config = { ...base, services: { api: { ...base.services.api, initTask: true } } };

    expect(findProxyUrl(config, "api")).toBeUndefined();
    expect(serviceUrl(config, "api")).toBeUndefined();
  });

  it("should have no URL for a service without a port", () => {
    expect(serviceUrl(base, "worker")).toBeUndefined();
  });
});
