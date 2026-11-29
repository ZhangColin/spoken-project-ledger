#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
api_dir="$(cd "$script_dir/.." && pwd)"
temp_root="$(mktemp -d /tmp/ledger-sharing-isolated.XXXXXX)"
case "$temp_root" in
  /tmp/ledger-sharing-isolated.*) ;;
  *) printf '%s\n' "Refusing unexpected temporary directory." >&2; exit 1 ;;
esac
data_dir="$temp_root/data"
socket_dir="$temp_root/socket"
mkdir -m 700 "$socket_dir"
port="$((55400 + $$ % 400))"
pg_user="${USER:-runner}"

cleanup() {
  set +e
  if [ -n "${pg_bin_dir:-}" ] && [ -f "$data_dir/postmaster.pid" ]; then
    "$pg_bin_dir/pg_ctl" -D "$data_dir" -m immediate -w stop >/dev/null 2>&1
  fi
  case "$temp_root" in
    /tmp/ledger-sharing-isolated.*) rm -rf -- "$temp_root" ;;
  esac
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

initdb_path="$(command -v initdb 2>/dev/null || find /nix/store -maxdepth 4 -type f -name initdb -perm -u+x -print -quit)"
if [ -z "$initdb_path" ]; then
  printf '%s\n' "PostgreSQL initdb is not available in this environment." >&2
  exit 1
fi
pg_bin_dir="$(dirname "$initdb_path")"
for binary in initdb pg_ctl createdb; do
  if [ ! -x "$pg_bin_dir/$binary" ]; then
    printf '%s\n' "PostgreSQL binary $binary is missing from the local toolchain." >&2
    exit 1
  fi
done

"$pg_bin_dir/initdb" -D "$data_dir" --auth=trust --no-locale --encoding=UTF8 >/dev/null
"$pg_bin_dir/pg_ctl" -D "$data_dir" \
  -l "$temp_root/postgres.log" \
  -o "-F -p $port -k $socket_dir -c listen_addresses=''" \
  -w start >/dev/null
"$pg_bin_dir/createdb" -h "$socket_dir" -p "$port" -U "$pg_user" ledger_sharing_test
encoded_socket="$(node -e 'process.stdout.write(encodeURIComponent(process.argv[1]))' "$socket_dir")"
database_url="postgresql://${pg_user}@localhost:${port}/ledger_sharing_test?host=${encoded_socket}"

cd "$api_dir"
env \
  -u DATABASE_URL \
  -u PGPASSWORD \
  -u PGHOSTADDR \
  -u PGSERVICE \
  -u PGSERVICEFILE \
  DATABASE_URL="$database_url" \
  LEDGER_SHARING_TEST_DATABASE_URL="$database_url" \
  LEDGER_SHARING_TEST_TEMP_ROOT="$temp_root" \
  PGHOST="$socket_dir" \
  PGPORT="$port" \
  PGUSER="$pg_user" \
  PGDATABASE="ledger_sharing_test" \
  PGSSLMODE="disable" \
  pnpm exec tsx --test ./tests/ledger-sharing.integration.test.mjs

printf '%s\n' "Isolated ledger-sharing PostgreSQL/HTTP tests passed; temporary database removed."
