# Changelog

## [0.6.0](https://github.com/newstack-cloud/lo1/compare/sdk/v0.5.1...sdk/v0.6.0) (2027-01-02)


### ⚠ BREAKING CHANGES

* **sdk:** `ServiceConfig["plugin"]` can now be a string, the path of a settings module, so code that reads it as an object has to check for one first. Existing `lo1.yaml` files don't need to change.
* contributeCompose, configureContainer, provisionInfra, seedData and watchForChanges are removed from Plugin, with their types. Return `api: 1` and a plan() function instead, use prepare() to provision and seed, and use watch() to restart on changes. A plugin no longer has a name; its type is the key it is declared under in lo1.yaml.

### Features

* let a plugin plan a service's `scheme` and in-memory mounts ([0168d6a](https://github.com/newstack-cloud/lo1/commit/0168d6a08b6cc2f7af39e88e790e76c7a39683da))
* replace the plugin API with one that describes what a service runs ([2ae9b44](https://github.com/newstack-cloud/lo1/commit/2ae9b443f8dfbfe608bd55fc58d0053df3f79d60))
* **sdk:** add `exposeToNetwork` to the proxy's and services' settings ([919aa87](https://github.com/newstack-cloud/lo1/commit/919aa87efcba1eb4a20a5bab853ab1b99645ddf9))
* **sdk:** add an optional `scheme` to services ([6c7e950](https://github.com/newstack-cloud/lo1/commit/6c7e950dce9255eb4f1182eeb0a00f6cc8fe97fe))
* **sdk:** let a service leave out its path and keep its plugin settings in a file ([99ecdfc](https://github.com/newstack-cloud/lo1/commit/99ecdfc0110349b5159a1f8b191fd81db6dd71de))


### Dependencies

* update npm dependencies ([#63](https://github.com/newstack-cloud/lo1/issues/63)) ([bc60b44](https://github.com/newstack-cloud/lo1/commit/bc60b44e092ca6f6228995fbaead7e4264b8e04d))

## [0.5.1](https://github.com/newstack-cloud/lo1/compare/sdk/v0.5.0...sdk/v0.5.1) (2026-11-18)


### Miscellaneous

* **sdk:** Synchronize lo1 versions

## [0.5.0](https://github.com/newstack-cloud/lo1/compare/sdk/v0.4.0...sdk/v0.5.0) (2026-11-17)


### Features

* **cli:** add lo1 restart and follow plugin watchForChanges ([53cccf4](https://github.com/newstack-cloud/lo1/commit/53cccf4bd06f7baa8a51f822b5836d57b02aea67))


### Bug Fixes

* **cli:** stop compose from re-running lo1 services a compose service depends on ([64505ac](https://github.com/newstack-cloud/lo1/commit/64505ac863461182c677f7c1da8c129e8155cef8))


### Dependencies

* **repo:** fix high severity audit findings ([92c4001](https://github.com/newstack-cloud/lo1/commit/92c400143f2c11f536005f8cd58ec6763887bdbf))

## [0.4.0](https://github.com/newstack-cloud/lo1/compare/sdk/v0.3.0...sdk/v0.4.0) (2026-08-24)


### Features

* **cli:** add support for real public tls certs ([6a49c72](https://github.com/newstack-cloud/lo1/commit/6a49c723b6425558195e961e941debeaa67a8b00))

## [0.3.0](https://github.com/newstack-cloud/lo1/compare/sdk/v0.2.3...sdk/v0.3.0) (2026-07-01)


### Features

* **cli:** add support for multiple domains for a single service ([fb89e01](https://github.com/newstack-cloud/lo1/commit/fb89e01069b72fb06b08c612fcad219ccb65e5eb))


### Bug Fixes

* **cli:** add missing licenses and use dynamic version from package manifest ([6468252](https://github.com/newstack-cloud/lo1/commit/6468252db451f5a70ea98741f1583627ea13c23d))

## [0.2.3](https://github.com/newstack-cloud/lo1/compare/sdk/v0.2.2...sdk/v0.2.3) (2026-02-16)


### Miscellaneous

* **sdk:** Synchronize lo1 versions

## [0.2.2](https://github.com/newstack-cloud/lo1/compare/sdk/v0.2.1...sdk/v0.2.2) (2026-02-16)


### Bug Fixes

* **cli:** add missing repository information for provenance ([4e19625](https://github.com/newstack-cloud/lo1/commit/4e1962536d584d82e09c49f26f00b3fbb8d124c0))

## [0.2.1](https://github.com/newstack-cloud/lo1/compare/sdk/v0.2.0...sdk/v0.2.1) (2026-02-16)


### Miscellaneous

* **sdk:** Synchronize lo1 versions

## [0.2.0](https://github.com/newstack-cloud/lo1/compare/sdk/v0.1.0...sdk/v0.2.0) (2026-02-16)


### Features

* **sdk:** add host port support for port remapping for docker services ([a114d2b](https://github.com/newstack-cloud/lo1/commit/a114d2bb369165b4de01d7d84fefe179134c75ea))
* **sdk:** add support for configuring init tasks for services and infra ([243eda3](https://github.com/newstack-cloud/lo1/commit/243eda39557fd065f296f2e843ce5a3b1c1278cf))
* **sdk:** add support for configuring readiness probe for process services ([9d97edf](https://github.com/newstack-cloud/lo1/commit/9d97edf4c96b96c94fe6c9d98eeff413ac4dd9c5))
* **sdk:** add support for path prefix in service proxy config ([410951c](https://github.com/newstack-cloud/lo1/commit/410951c8a8fc2c427f3e2b11c2c2d52412d90ab3))
