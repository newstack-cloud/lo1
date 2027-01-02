import { describe, expect, it } from "bun:test";
import type { NetworkInterfaceInfo } from "node:os";
import { findLoopbackAddresses, publishPorts } from "../../src/compose/publish";

const PORTS = [
  { port: 80, hostPort: 8080 },
  { port: 443, hostPort: 8443 },
];

function withAddresses(...addresses: string[]) {
  return { lo: addresses.map((address) => ({ address }) as NetworkInterfaceInfo) };
}

describe("publishPorts", () => {
  it("should publish each port only on this machine's own addresses by default", () => {
    expect(publishPorts(PORTS, { loopback: ["127.0.0.1", "[::1]"] })).toEqual([
      "127.0.0.1:8080:80",
      "[::1]:8080:80",
      "127.0.0.1:8443:443",
      "[::1]:8443:443",
    ]);
  });

  it("should publish each port on every address when it's exposed to the network", () => {
    expect(publishPorts(PORTS, { exposeToNetwork: true })).toEqual(["8080:80", "8443:443"]);
  });
});

describe("findLoopbackAddresses", () => {
  it("should find both the IPv4 and the IPv6 address", () => {
    expect(findLoopbackAddresses(withAddresses("127.0.0.1", "::1"))).toEqual([
      "127.0.0.1",
      "[::1]",
    ]);
  });

  it("should leave out IPv6 when this machine has it turned off", () => {
    expect(findLoopbackAddresses(withAddresses("127.0.0.1"))).toEqual(["127.0.0.1"]);
  });
});
