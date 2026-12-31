import type { WorkspaceConfig } from "@lo1/sdk";
import { canProxy, serviceAddress, type PlannedServices } from "../discovery/ports";

/**
 * Collects all proxy domains from workspace config.
 * Used by Caddyfile generation, hosts management, and TLS setup. With the
 * proxy disabled there are none, so lo1 leaves the hosts file alone and
 * needs no sudo for it.
 */
export function collectDomains(config: WorkspaceConfig, planned: PlannedServices = {}): string[] {
  if (config.proxy?.enabled === false) return [];
  const tld = config.proxy?.tld ?? "local";
  const baseDomain = `${config.name}.${tld}`;
  const domains = new Set<string>();

  for (const [name, service] of Object.entries(config.services)) {
    const address = serviceAddress(name, service, planned);
    if (!address || !canProxy(address)) continue;

    domains.add(`${name}.${baseDomain}`);

    if (service.proxy?.pathPrefix) {
      domains.add(baseDomain);
    }

    if (service.proxy?.domain) {
      const serviceDomains = Array.isArray(service.proxy.domain)
        ? service.proxy.domain
        : [service.proxy.domain];
      for (const domain of serviceDomains) {
        domains.add(domain);
      }
    }
  }

  return [...domains];
}

function portSuffix(port: number, defaultPort: number): string {
  return port === defaultPort ? "" : `:${port}`;
}

function proxyOrigin(proxy: WorkspaceConfig["proxy"], domain: string): string {
  if (proxy?.tls?.enabled === true) {
    return `https://${domain}${portSuffix(proxy.tls.port ?? 443, 443)}`;
  }

  return `http://${domain}${portSuffix(proxy?.port ?? 80, 80)}`;
}

/**
 * A service's URL through the proxy, on its first domain. Undefined when the proxy is disabled
 * or doesn't serve it, and for services with no port, skip-mode services and init tasks.
 */
export function findProxyUrl(
  config: WorkspaceConfig,
  name: string,
  planned: PlannedServices = {},
): string | undefined {
  const { proxy } = config;
  const service = config.services[name];
  const address = service && serviceAddress(name, service, planned);
  if (proxy?.enabled === false || !address || service.initTask || !canProxy(address)) {
    return undefined;
  }

  const domain =
    [service.proxy?.domain].flat()[0] ?? `${name}.${config.name}.${proxy?.tld ?? "local"}`;
  return proxyOrigin(proxy, domain);
}

/**
 * The URL to reach a service at from this machine: through the proxy, or straight to its host
 * port when the proxy doesn't serve it. Undefined for services with no port, skip-mode services
 * and init tasks.
 */
export function serviceUrl(
  config: WorkspaceConfig,
  name: string,
  planned: PlannedServices = {},
): string | undefined {
  const service = config.services[name];
  const address = service && serviceAddress(name, service, planned);
  if (!address || service.initTask) return undefined;

  return findProxyUrl(config, name, planned) ?? `${address.scheme}://localhost:${address.hostPort}`;
}
