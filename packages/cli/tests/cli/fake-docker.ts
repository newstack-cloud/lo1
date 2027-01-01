import { chmod, mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";

/**
 * Writes a script that stands in for `docker`. It records what it was asked in `docker.log`, and
 * reports the container `db` as running, and a volume for each project. Returns a PATH that finds it first.
 */
export async function installFakeDocker(dir: string): Promise<string> {
  const script = `#!/bin/sh
echo "$@" >> "${dir}/docker.log"
case "$*" in *" ps "*) echo '{"Service":"db","State":"running","Health":""}' ;; esac
case "$*" in "volume ls "*) echo "\${5##*=}_db.data" ;; esac
`;
  const bin = join(dir, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "docker"), script);
  await chmod(join(bin, "docker"), 0o755);
  return `${bin}${delimiter}${process.env.PATH}`;
}
