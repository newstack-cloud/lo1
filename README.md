![lo1](/resources/logo.svg)

Your whole system, running locally

- [Contributing](./CONTRIBUTING.md)
- [Docs Site](https://lo1.dev)

[![CI](https://github.com/newstack-cloud/lo1/actions/workflows/ci.yml/badge.svg)](https://github.com/newstack-cloud/lo1/actions/workflows/ci.yml)
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=newstack-cloud_lo1&metric=coverage)](https://sonarcloud.io/summary/new_code?id=newstack-cloud_lo1)
[![Security Rating](https://sonarcloud.io/api/project_badges/measure?project=newstack-cloud_lo1&metric=security_rating)](https://sonarcloud.io/summary/new_code?id=newstack-cloud_lo1)
[![Maintainability Rating](https://sonarcloud.io/api/project_badges/measure?project=newstack-cloud_lo1&metric=sqale_rating)](https://sonarcloud.io/summary/new_code?id=newstack-cloud_lo1)
[![NPM Version](https://img.shields.io/npm/v/%40lo1%2Fcli)](https://www.npmjs.com/package/@lo1/cli)

Multi-service local development environment. Orchestrate services, infrastructure, and reverse proxying with a single `lo1 up`.

> `lo` = loopback interface, `1` from `::1` (IPv6 loopback)

https://github.com/user-attachments/assets/18325dca-ee9c-4f96-ae31-9b5c759e6f2b

## Packages

| Package                      | Description                                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------------- |
| [`@lo1/cli`](./packages/cli) | The `lo1` command: `init`, `up`, `down`, `restart`, `status`, `logs`, `doctor`, `hosts` and `tls-setup` |
| [`@lo1/sdk`](./packages/sdk) | Plugin SDK: types, config schemas and utilities for plugin authors, and the JSON Schema for `lo1.yaml`  |

## Plugins

The core runs services, infrastructure and the proxy. Plugins add service types that bring their own infrastructure, seed data and containers.

NewStack is building two plugins, neither released yet: one emulates AWS services on your machine, and one runs Postgres, with migrations and seed data to follow. You can also write your own with [`@lo1/sdk`](./packages/sdk). See [plugins](https://lo1.dev/docs/plugins).

## Prerequisites

| Dependency                                    | Version | Purpose                                           |
| --------------------------------------------- | ------- | ------------------------------------------------- |
| [Node.js](https://nodejs.org/)                | 24+     | CLI runtime                                       |
| [Docker](https://docs.docker.com/get-docker/) | 20.10+  | Container services, infrastructure, reverse proxy |
| [Git](https://git-scm.com/)                   | 2.x     | Repository cloning (`lo1 init`)                   |

Docker Compose v2 is included with Docker Desktop (macOS/Windows) and modern Docker Engine (Linux).

lo1 runs on macOS, Linux and Windows. On Windows, run it from PowerShell with Docker Desktop. Inside WSL 2, lo1 sets up the hosts file and certificate authority in Linux only, so browsers on Windows won't reach or trust the workspace.

On Linux with TLS enabled, also install `certutil`, which lo1 uses to add its certificate authority to Chrome and Firefox. Those browsers don't read the system store:

```bash
sudo apt install libnss3-tools   # Debian, Ubuntu
sudo dnf install nss-tools       # Fedora
sudo pacman -S nss               # Arch
```

## Quick Start

lo1 runs on Node.js 24 or later. You can install it with npm, pnpm, Yarn or Bun, but Node.js is still needed: the `lo1` command runs on Node whichever package manager installed it.

```bash
# Install globally (pick your package manager)
npm install -g @lo1/cli    # npm
pnpm add -g @lo1/cli       # pnpm
yarn global add @lo1/cli   # Yarn
bun install -g @lo1/cli    # Bun

# Initialize a workspace (clones repositories, sets up infrastructure)
lo1 init

# Start all services
lo1 up

# Check service status
lo1 status

# Stop everything
lo1 down
```

## Configuration

Define your workspace in `lo1.yaml`:

```yaml
version: "1"
name: my-project

services:
  api:
    type: service
    path: ./services/api
    port: 3000
    command: bun run dev

  frontend:
    type: app
    path: ./services/web
    port: 5173
    command: bun run dev

proxy:
  tld: local
  tls:
    enabled: true
```

The `@lo1/sdk` package publishes a [JSON Schema](./packages/sdk/schemas/lo1.v1.schema.json) for IDE autocompletion and validation.

## Network access

Only your own machine can reach the proxy, and the ports of the containers that
lo1 runs. To open them to other devices on your network, such as a phone for mobile testing:

```yaml
proxy:
  exposeToNetwork: true # every service with a domain

services:
  db:
    exposeToNetwork: true # this service's own ports
```

lo1 doesn't change who can reach a service that runs as a process, such as a dev
server, or the ports in your own Compose files. Those decide for themselves.

- **Other devices need to find your domains too.** See
  [Reaching the domains from other devices](#reaching-the-domains-from-other-devices).
- **Docker Desktop for Mac 4.97 and later** only opens ports below 1024, such as
  80 and 443, if you also turn on "Allow privileged port forwarding to external
  machines" in Settings > Advanced.
- **Docker Desktop for Mac 4.88 and earlier** needs privileged port mapping turned
  on in Settings > Advanced for the proxy to use ports 80 and 443. Or set
  `proxy.port` and `proxy.tls.port` to ports above 1023.
- **Docker Engine before 28.0** on Linux has a bug that lets machines on the same
  local network reach these ports anyway. Update it if that matters to you.
- **Containers on Linux** can't reach these ports through `host.docker.internal`.
  Use the service's name instead, such as `db:5432`.

## TLS

`proxy.tls.mode` picks how the proxy gets its certificates.

### `internal` (default)

Caddy's built-in CA issues the certificates, and `lo1 up` installs the root into
the host trust store. Only the machine running lo1 trusts them, so other devices
on the LAN will see certificate warnings.

- macOS: your login keychain, which may show a password dialog the first time.
- Linux: the system store (needs `sudo`), plus Chrome's and Firefox's stores when
  `certutil` is installed.
- Windows: your user's certificate store, after Windows asks you to confirm the
  "Caddy Local Authority" certificate.

On Windows, writing the hosts file needs administrator rights, so unless
PowerShell is running as Administrator, `lo1 up` shows a UAC prompt.

### `acme`

Caddy obtains and renews publicly trusted certificates itself over the DNS-01
challenge, so every device on the network accepts them with nothing to install.
Because the stock Caddy image cannot solve DNS challenges, lo1 rebuilds the
proxy image with the matching [`caddy-dns`](https://github.com/caddy-dns)
provider module.

```yaml
proxy:
  tld: dev # a real domain you control, e.g. my-project.dev
  tls:
    enabled: true
    mode: acme
    acme:
      provider: cloudflare # any caddy-dns provider name
      tokenEnv: CF_API_TOKEN # host env var holding the DNS API credential
      email: me@example.com # ACME account email
      domains: ["*.my-project.dev"] # names ACME should cover
      ca: letsencrypt # or "staging" while you are testing
      resolvers: ["1.1.1.1"]
      propagationTimeout: 5m
```

The credential is passed to the container by name (`${CF_API_TOKEN}`), so the
secret never lands in a generated file. Export it in the shell you run `lo1 up`
from. A `.env` file is not enough on its own, because lo1 checks the process
environment and fails before Docker Compose would interpolate one.

`domains` declares which names ACME issues for. Hosts covered by a wildcard are
folded into a single site block, so Caddy orders one certificate for the whole
set rather than one per service, and adding a service needs no new issuance.

Anything that does not match `domains` falls back to the internal CA, which is
what lets a workspace mix the two. A service given
`proxy.domain: api.local.example.com` gets a publicly trusted certificate, while
the default `api.<workspace>.local` host keeps using Caddy's local CA, since no
public CA can issue for a `.local` name. Leaving `domains` empty lets ACME cover
every site, which only works if every host is a public name.

Renewal is entirely Caddy's job. It renews in the background and reloads itself,
so there is no external ACME client to run and no reload hook to wire up.

Other providers work the same way. Set `provider` to `route53`, `digitalocean`,
`azure`, or any other name matching a module in the
[`caddy-dns`](https://github.com/caddy-dns) org. Providers needing more than a
single credential take extra environment variables through `env: [...]` and
nested directive options through `options: {...}`. Use `module` to override the
Go module path when you need a specific version.

### Reaching the domains from other devices

Real certificates are only part of what is needed. Set
`proxy.exposeToNetwork: true`, as [Network access](#network-access) describes.
The other devices also have to resolve those names to this machine. Point A
records for the domain, or for the wildcard, at this machine's LAN IP in the DNS
zone you already control, or add the hosts to your router's DNS. lo1's
`/etc/hosts` management only covers the machine running it.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for development setup, commands, and commit conventions.

## License

[Apache-2.0](./LICENSE)
