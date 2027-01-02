import { networkInterfaces } from "node:os";

type PortMapping = { port: number; hostPort: number };

type PublishOptions = {
  /** Whether other machines can connect. Otherwise, only this one can. */
  exposeToNetwork?: boolean | undefined;
  /** This machine's addresses for itself, in Compose's format: IPv6 ones have brackets. */
  loopback?: string[];
};

/**
 * Compose's `ports` for a container. The address in front of a port decides who can connect to it.
 * Without one, Docker uses all of this machine's addresses, so other machines can connect too.
 */
export function publishPorts(
  ports: PortMapping[],
  { exposeToNetwork = false, loopback = findLoopbackAddresses() }: PublishOptions,
): string[] {
  const addresses = exposeToNetwork ? [""] : loopback.map((address) => `${address}:`);
  return ports.flatMap(({ port, hostPort }) =>
    addresses.map((address) => `${address}${hostPort}:${port}`),
  );
}

/**
 * Some programs only try one of the addresses that `localhost` can stand for, so both are needed.
 * On a machine with IPv6 turned off, Docker can't start a container that publishes on `::1`.
 */
export function findLoopbackAddresses(interfaces = networkInterfaces()): string[] {
  const hasIpv6 = Object.values(interfaces).some((addresses) =>
    addresses?.some(({ address }) => address === "::1"),
  );
  return hasIpv6 ? ["127.0.0.1", "[::1]"] : ["127.0.0.1"];
}
