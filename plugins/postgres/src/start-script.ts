/**
 * Runs in the container before the image's own entrypoint. Its first argument is the service's
 * name, and the rest is the command that starts Postgres.
 *
 * Postgres only uses some settings when it first sets up its data. If they have changed since, or
 * the data is another major version's, this stops with an explanation. Without it, Postgres would
 * fail with an obscure error, or start and then refuse connections.
 *
 * It also sets the data up again if that didn't finish last time, such as when Postgres refused
 * one of its parameters. The image would take what's there as complete, without the database.
 * Images from before late 2023 have no script for only setting up, so this can't tell whether
 * theirs finished, and leaves the data alone.
 */
export const START_SCRIPT = `
name=$1
shift
unfinished="$PGDATA-unfinished"
saved_user="$PGDATA-user"
saved_password="$PGDATA-password"

refuse() {
  printf '%s\\n%s to keep it, or run \`lo1 down --clean\` to delete it and start again. ' "$1" "$2" >&2
  printf 'That deletes every volume in this workspace.\\n' >&2
  exit 1
}

hash_password() {
  printf '%s' "$POSTGRES_PASSWORD" | sha256sum
}

set_up() {
  printf '%s' "$POSTGRES_USER" > "$saved_user"
  hash_password > "$saved_password"
  if command -v docker-ensure-initdb.sh > /dev/null; then
    touch "$unfinished"
    # The shell only acts on a request to stop while it waits for something in the background.
    trap 'exit 1' INT TERM
    docker-ensure-initdb.sh "$@" &
    wait "$!" || exit 1
    rm "$unfinished"
  fi
}

check_data() {
  version=$(cat "$PGDATA/PG_VERSION")
  if [ -n "$PG_MAJOR" ] && [ "$version" != "$PG_MAJOR" ]; then
    refuse "This data is from Postgres $version, but $name now runs version $PG_MAJOR." \\
      "Go back to version $version"
  fi
  user=$(cat "$saved_user")
  if [ "$user" != "$POSTGRES_USER" ]; then
    refuse "This data was set up with the user $user, but $name now has the user $POSTGRES_USER." \\
      "Go back to the user $user"
  fi
  if [ "$(cat "$saved_password")" != "$(hash_password)" ]; then
    refuse "This data was set up with a different password from the one $name has now." \\
      "Go back to the earlier password"
  fi
}

# Fails if the directory can't be read, as it could hold data.
has_no_data() {
  [ ! -e "$PGDATA" ] || { files=$(ls -A "$PGDATA") && [ -z "$files" ]; }
}

if [ -e "$unfinished" ]; then
  rm -rf "$PGDATA"
  rm "$unfinished"
fi
if [ -s "$PGDATA/PG_VERSION" ]; then
  check_data
elif has_no_data; then
  set_up "$@"
fi
# Postgres refuses a directory that it can't read, or that has files but no version, so existing
# data is never replaced.
exec docker-entrypoint.sh "$@"
`;
