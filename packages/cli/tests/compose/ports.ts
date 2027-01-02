/** A port in a Compose file that only this machine can connect to, over IPv4. */
export function onThisMachine(mapping: string): string {
  return `127.0.0.1:${mapping}`;
}

/** One that other machines can connect to, as Docker uses every address when none is given. */
export function onEveryAddress(mapping: string): string {
  return mapping;
}
