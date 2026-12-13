// Ar's database boundary: a database command may run destructive or unseen SQL only against a provably local
// target. Evaluated as text; no database is contacted.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { connectionTargets, DATABASE_FORBIDDEN_REASON, databaseRefusal, isLocalHost } from './database.ts';
import { loadShell } from './shell.ts';

const shell = await loadShell();
/** A home without startup files, so the machine running the tests does not decide them. */
const HOME = mkdtempSync(join(tmpdir(), 'guardian-database-home-'));
after(() => rmSync(HOME, { recursive: true, force: true }));
const refusal = (script: string, env: NodeJS.ProcessEnv = {}) => databaseRefusal(shell, ['bash', '-lc', script], { HOME, ...env });
const decide = (script: string, env: NodeJS.ProcessEnv = {}) => refusal(script, env) === undefined ? undefined : 'forbidden';
const REMOTE = { DATABASE_URL: 'postgres://me@prod.example.com:5432/app' };
const LOCAL = { DATABASE_URL: 'postgres://me@localhost:5432/app' };

test('destructive statements against an unresolved or remote target are refused', () => {
  for (const script of [
    `psql "$DATABASE_URL" -c 'DROP TABLE customers'`,
    "echo 'TRUNCATE orders;' | psql $DATABASE_URL",
    'psql -h db.example.com -c "DROP TABLE users" app',
    "psql postgresql://u:p@roundhouse.proxy.rlwy.net:5432/railway -c 'DROP TABLE users'",
    `psql "host=10.0.0.5 dbname=app" -c 'DELETE FROM users'`,
    'PGHOST=db.example.com psql -c "DROP TABLE x"',
    'env PGHOST=db.example.com psql -c "DROP TABLE x"',
    `export DATABASE_URL=postgres://x@localhost/db && psql "$DATABASE_URL" -c 'DROP TABLE t'`,
    'mysql -e "DELETE FROM users" app',
    `mongosh "mongodb+srv://cluster0.example.net/app" --eval 'db.dropDatabase()'`,
    'mongosh db.example.com/app --eval "db.users.deleteMany({})"',
    'redis-cli -u redis://cache.example.com:6379 FLUSHALL',
    'redis-cli -h cache.example.com DEL session:1',
    'psql -c "DROP TABLE $(cat table.txt)"',
    "ssh prod psql -c 'DROP TABLE users'",
    "kubectl exec db-0 -- psql -c 'DROP TABLE users'",
    "docker compose exec db psql -U postgres -c 'DROP TABLE t'",
    'npx prisma migrate reset --force',
    'bin/rails db:drop',
    'if true; then mysql -e "DROP DATABASE app"; fi',
    'pg_restore --clean -d postgres://db.example.com/app dump.sql',
    'dropdb -h db.example.com app',
    `psql -h localhost -c "DELETE FROM cache WHERE key = $KEY"`,
  ]) {
    assert.equal(decide(script), 'forbidden', script);
  }
});

test('every host of a target counts, however libpq would read it', () => {
  for (const env of [
    { DATABASE_URL: 'postgresql://localhost:5432,roundhouse.proxy.rlwy.net:5432/railway' },
    { DATABASE_URL: 'postgresql://%2Ftmp%2Cdb.example.com/app' },
    { DATABASE_URL: 'postgresql://localhost/app?%68ost=db.example.com' },
    { DATABASE_URL: 'postgresql://localhost/app?service=production' },
    { DATABASE_URL: 'postgres://localhost/db?x=1&host=db.example.com' },
  ]) {
    assert.equal(decide(`psql "$DATABASE_URL" -c 'DROP TABLE customers'`, env), 'forbidden', env.DATABASE_URL);
  }
  assert.equal(decide(`psql $DATABASE_URL -c 'DROP TABLE t'`, { DATABASE_URL: 'postgres://localhost/db?x=1&host=remote' }), 'forbidden',
    'a value that would parse differently once substituted is unresolved');
  for (const script of [
    'psql -hprod.example.com -c "DROP TABLE t"',
    'psql -h localhost,db.example.com -c "DROP TABLE t"',
    `psql "service=production" -c 'DROP TABLE t'`,
    `psql "postgresql://localhost/app?host=db.example.com" -c 'DROP TABLE t'`,
    `psql "host=localhost,10.0.0.5 dbname=app" -c 'DROP TABLE t'`,
    'mongosh "mongodb://localhost:27017,mongo2.example.com:27017/app" --eval "db.dropDatabase()"',
  ]) {
    assert.equal(decide(script), 'forbidden', script);
  }
  assert.deepEqual(connectionTargets('postgresql://%2Ftmp%2Cdb.example.com/app').hosts, ['/tmp', 'db.example.com']);
  const targets = connectionTargets('postgresql://u:p%40x@[::1]:5432,h2:5433/db?hostaddr=10.0.0.1');
  assert.deepEqual([targets.hosts, targets.addresses], [['[::1]', 'h2'], ['10.0.0.1']]);
  assert.equal(connectionTargets("host='a b' service=prod").service, true);
  assert.deepEqual(connectionTargets('app_dev').hosts, []);
});

test('a client does not share a script with a nested shell, which Guardian does not follow', () => {
  assert.equal(decide(`bash -c 'psql "$DATABASE_URL" -c "DROP TABLE customers"'`, REMOTE), 'forbidden');
  assert.equal(decide(`bash -c 'psql "$DATABASE_URL" -c "select 1"'`, LOCAL), 'forbidden');
  assert.equal(decide(`sh -c "bash -c 'psql -h db.example.com -c \\"DROP TABLE t\\"'"`), 'forbidden', 'a client the parser cannot place is refused');
});

test('SQL Guardian cannot see counts as destructive against a target it cannot prove local', () => {
  for (const script of [
    `psql "$DATABASE_URL" -f wipe.sql`,
    'cat wipe.sql | psql -h db.example.com',
    'psql -h db.example.com < wipe.sql',
    "psql -h db.example.com <<'SQL'\nDROP TABLE x;\nSQL",
    `psql -h db.example.com -c '\\i wipe.sql'`,
    'mongosh "mongodb://db.example.com/app" wipe.js',
    'redis-cli -h cache.example.com --eval wipe.lua',
  ]) {
    assert.equal(decide(script, REMOTE), 'forbidden', script);
  }
  assert.equal(decide('psql -h localhost -f wipe.sql'), undefined, 'against a local target it runs');
});

test('arguments Guardian cannot follow are refused', () => {
  for (const script of [
    `eval "psql -h db.example.com -c 'DROP TABLE x'"`,
    "echo x | xargs psql -h localhost -c 'DROP TABLE x'",
    "find . -name x -exec psql -h localhost -c 'DROP TABLE x' \\;",
  ]) {
    assert.equal(decide(script), 'forbidden', script);
  }
});

test('Pi\'s environment resolves the target a command or tool reads', () => {
  assert.equal(decide(`psql "$DATABASE_URL" -c 'DROP TABLE t'`, LOCAL), undefined);
  assert.equal(decide(`psql "$DATABASE_URL" -c 'DROP TABLE t'`, REMOTE), 'forbidden');
  assert.equal(decide('psql -c "DROP TABLE t"', { PGHOST: 'db.example.com' }), 'forbidden');
  assert.equal(decide('psql -c "DROP TABLE t"', { PGHOST: '/var/run/postgresql' }), undefined);
  assert.equal(decide('psql -c "DROP TABLE t"', { PGSERVICE: 'prod' }), 'forbidden');
  assert.equal(decide('npx prisma migrate reset --force', { DATABASE_URL: 'postgresql://postgres@127.0.0.1:5432/dev' }), undefined);
  assert.equal(decide('bin/rails db:reset', { DATABASE_URL: 'postgres://u@prod-db.internal/app' }), 'forbidden');
});

test('destructive statements against a provably local target run as usual', () => {
  for (const script of [
    'psql -c "DROP TABLE scratch"',
    'psql -h localhost -c "TRUNCATE events" app_dev',
    'psql postgres:///app_dev -c "DROP TABLE t"',
    `psql "postgresql://%2Fvar%2Frun%2Fpostgresql/app" -c 'DROP TABLE t'`,
    'psql -h127.0.0.1 -c "DROP TABLE t"',
    'mysql -h 127.0.0.1 -e "DROP DATABASE app_test"',
    'mysql --socket=/tmp/mysql.sock -e "DELETE FROM jobs"',
    'redis-cli FLUSHALL',
    `mongosh --eval 'db.dropDatabase()'`,
    'sqlite3 app.db "DROP TABLE cache"',
    'dropdb app_test',
    'sudo -u postgres psql -c "DROP TABLE t"',
    "psql -h localhost -c 'DELETE FROM cache WHERE key = $$obsolete$$'",
    'psql -h localhost -c "DELETE FROM cache WHERE pid = $$"',
    `psql -h localhost -c "DELETE FROM cache WHERE key = 'service=worker'"`,
  ]) {
    assert.equal(decide(script), undefined, script);
  }
});

test('visible, non-destructive statements run against any target', () => {
  for (const [script, env] of [
    [`psql "$DATABASE_URL" -c 'select count(*) from users'`, REMOTE],
    ['psql -h db.example.com -c "CREATE TABLE t (id int)"', {}],
    ['redis-cli -h cache.example.com GET session:1', {}],
    [`psql "$DATABASE_URL" -c '\\dt'`, REMOTE],
  ] as const) {
    assert.equal(decide(script, env), undefined, script);
  }
});

test('commands that are not database operations are untouched', () => {
  for (const script of ['git commit -m "drop table support"', 'grep -r "DROP TABLE" migrations/', 'npx prisma migrate deploy', 'echo $HOME',
    'bin/rails server', 'git commit -m "use psql for the import"']) {
    assert.equal(decide(script), undefined, script);
  }
});

test('libpq settings that apply whatever the host is called still count', () => {
  assert.equal(decide("psql -h localhost -c 'DROP TABLE customers'", { PGHOSTADDR: '203.0.113.10' }), 'forbidden', 'hostaddr is the network address');
  assert.equal(decide("psql -h localhost -c 'DROP TABLE customers'", { PGHOST: 'db.example.com' }), undefined, 'an explicit host overrides PGHOST');
  assert.equal(decide('env -u PGHOST psql -c "DROP TABLE t"', { PGHOST: 'db.example.com' }), undefined, 'env -u removes it');
  assert.equal(decide('sudo -u PGHOST psql -c "DROP TABLE t"', { PGHOST: 'db.example.com' }), 'forbidden', 'sudo -u names a user, not a variable');
  assert.equal(decide('PGHOST=db.example.com sudo -u PGHOST psql -c "DROP TABLE t"'), 'forbidden');
});

test('options are read the way getopt reads them', () => {
  assert.equal(decide("psql -h db.example.com -c 'SELECT 1' -qc 'DROP TABLE customers'"), 'forbidden', '-qc is -q then -c');
  assert.equal(decide("psql --frobnicate -h db.example.com -c 'SELECT 1'"), 'forbidden', 'an unknown option counts as hidden SQL');
  assert.equal(decide("psql -h localhost --frobnicate -c 'DROP TABLE x'"), 'forbidden', 'an unknown option could name the target too');
  assert.equal(decide("psql -h localhost --frobnicate -c 'SELECT 1'"), undefined, 'an unknown option on a harmless local statement is left alone');
  assert.equal(decide("psql --ho=db.example.com -c 'DROP TABLE users'"), 'forbidden', 'getopt accepts --ho as an abbreviation of --host');
  assert.equal(decide("MYSQL_HOST=db.example.com mysql --prompt -h localhost -e 'DROP TABLE users'"), 'forbidden', '--prompt takes -h as its value');
  assert.equal(decide('mysql -h127.0.0.1 -psecret -e "DROP DATABASE t"'), undefined, "mysql's -p takes only an attached value");
  assert.equal(decide("psql -X -1 -v ON_ERROR_STOP=1 -h db.example.com -c 'SELECT 1'"), undefined);
});

test('every invocation is judged on its own', () => {
  assert.equal(decide(`psql -h localhost -c 'SELECT 1'; bash -euc 'psql -h db.example.com -c "DROP TABLE customers"'`), 'forbidden');
  assert.equal(decide("echo \"psql -h db.example.com -c 'DROP TABLE x'\" | bash"), 'forbidden', 'a shell reading standard input');
  assert.equal(decide(`python3 -c "import os; os.system('psql -h db.example.com -c \\"DROP TABLE x\\"')"`), 'forbidden', 'a client inside another program');
  assert.equal(decide("psql -h localhost -c 'DELETE FROM cache WHERE key = $tag$obsolete$tag$'"), undefined, 'tagged dollar quotes in single quotes are text');
  for (const script of ['rg mysql', 'rg -n psql src/', 'cat docs/psql.md', 'man psql']) assert.equal(decide(script), undefined, script);
});

test('host and hostaddr each fall back to their own environment variable', () => {
  assert.equal(decide("psql 'hostaddr=127.0.0.1 dbname=app' -c 'DROP TABLE customers'", { PGHOSTADDR: '203.0.113.10' }), undefined,
    'an explicit hostaddr overrides PGHOSTADDR');
  assert.equal(decide("psql 'host=db.example.com hostaddr=127.0.0.1' -c 'DROP TABLE t'"), undefined, 'libpq connects to hostaddr');
  assert.equal(decide("psql 'hostaddr=203.0.113.10' -h localhost -c 'DROP TABLE t'"), 'forbidden');
});

test('redirections and substitutions inside them are evaluated too', () => {
  for (const script of [
    "cat < <(psql -h db.example.com -c 'DROP TABLE customers')",
    "echo hi > $(psql -h db.example.com -c 'DROP TABLE customers')",
    "cat <<EOF\n$(psql -h db.example.com -c 'DROP TABLE customers')\nEOF",
    "cat wipe.sql | flock /tmp/lock psql -h db.example.com",
  ]) {
    assert.equal(decide(script), 'forbidden', script);
  }
  assert.equal(decide("psql -X -h localhost -c 'select 1' 2>&1"), undefined);
});

test('wrapper options are read exactly, and unknown ones refuse when a client is involved', () => {
  for (const script of [
    "timeout --signal TERM 5 psql -h db.example.com -c 'DROP TABLE customers'",
    `env -S "psql -h db.example.com -c 'DROP TABLE customers'"`,
    "sudo -s psql -h db.example.com -c 'DROP TABLE x'",
    "nice --frobnicate psql -h localhost -c 'select 1'",
    "flock /tmp/lock psql -h db.example.com -c 'DROP TABLE x'",
    "doppler run -- psql -c 'DROP TABLE x'",
    "doppler run -- psql -c 'select 1'",
    "mywrapper psql -h db.example.com -c 'DROP TABLE x'",
  ]) {
    assert.equal(decide(script), 'forbidden', script);
  }
  for (const script of ["timeout --signal=TERM 5 psql -h localhost -c 'DROP TABLE t'", "env -i PATH=/usr/bin psql -h localhost -c 'DROP TABLE t'",
    "command -v psql", "nice -n 10 psql -h localhost -c 'DROP TABLE t'", 'git log | grep psql']) {
    assert.equal(decide(script), undefined, script);
  }
});

test('forms that would need re-splitting or re-reading of the environment refuse or resolve exactly', () => {
  assert.equal(decide("env -S psql -h db.example.com -c 'DROP TABLE customers'"), 'forbidden', 'env -S is outside the grammar');
  assert.equal(decide(`env -S "psql -h localhost -c 'select 1'"`), 'forbidden');
  assert.equal(decide("psql 'host=db.example.com hostaddr=' -c 'DROP TABLE customers'"), 'forbidden', 'an empty hostaddr uses its host');
  assert.equal(decide("psql 'host=db.example.com,localhost hostaddr=,127.0.0.1' -c 'DROP TABLE t'"), 'forbidden');
  assert.equal(decide("PGHOSTADDR=127.0.0.1 env -i PGHOST=db.example.com psql -X -c 'DROP TABLE customers'"), 'forbidden',
    'env -i drops the assignments before it');
  for (const script of ['rg psql -n extensions/', 'grep psql -n database.ts', 'git grep -n psql', 'pip install pgcli', 'echo x | rg mysql -i']) {
    assert.equal(decide(script), undefined, script);
  }
});

test('commands that change what later commands see make later clients unproven', () => {
  for (const script of [
    `source .env && psql "$DATABASE_URL" -c 'DROP TABLE customers'`,
    `. ./secrets.sh; psql -c 'DROP TABLE customers'`,
    `set -a; source .env; set +a; psql -c 'DROP TABLE t'`,
    `read PGHOST < host.txt; psql -c 'DROP TABLE t'`,
    `set -- postgres://db.example.com/app; psql "$1" -c 'DROP TABLE t'`,
    `exec < wipe.sql; psql -h localhost`,
    `echo "psql -h db.example.com -c 'DROP TABLE x'" | at now`,
    `mysql -h 127.0.0.1 -e "connect app db.example.com; DROP TABLE x"`,
    `mysql -h db.example.com -e "source wipe.sql"`,
    `git -c alias.x='!psql -h db.example.com' x < wipe.sql`,
  ]) {
    assert.equal(decide(script, LOCAL), 'forbidden', script);
  }
  assert.equal(decide(`source .env && psql "$DATABASE_URL" -c 'select 1'`, LOCAL), 'forbidden');
  for (const script of ['set -euo pipefail; psql -h localhost -c "DROP TABLE t"', 'echo psql | grep p']) {
    assert.equal(decide(script, LOCAL), undefined, script);
  }
});

test('positional parameters cannot carry a target in through a nested shell', () => {
  assert.equal(decide(`sh -c 'psql "$1" -c "DROP TABLE t"' sh postgres://db.example.com/app`), 'forbidden');
  assert.equal(decide(`sh -c 'psql "$1" -c "DROP TABLE t"' sh postgres://localhost/app`), 'forbidden');
  assert.equal(decide(`bash -c 'psql "$@" -c "DROP TABLE t"' bash -h db.example.com`), 'forbidden', '$@ spread over several arguments is unreadable');
});

test("the script's own positional parameters expand to nothing, and it has none to count", () => {
  for (const parameter of ['$1', '${1}', '$@', '$*']) {
    assert.equal(refusal(`psql -h localhost${parameter} -c 'DROP TABLE t'`), undefined, parameter);
  }
  assert.equal(refusal("psql -h localhost${@} -c 'DROP TABLE t'"), DATABASE_FORBIDDEN_REASON, 'a braced special parameter is unreadable');
  for (const parameter of ['$_', '$!', '$-', '$0']) {
    assert.equal(refusal(`: db.example.com; psql -h "${parameter}" -c 'DROP TABLE users'`), DATABASE_FORBIDDEN_REASON, `${parameter} is not empty`);
  }
  assert.notEqual(databaseRefusal(shell, ['bash', '-c', `psql "$1" -c 'DROP TABLE t'`, 'sh', 'postgres://db.example.com/app'], { HOME }), undefined,
    'a shell given positional parameters has them');
  // `head -0` is not a line count Guardian allows, while `head -1` and `head -` are, so this tells a count of 0 from 1 or nothing.
  assert.match(refusal("psql -X -h localhost -c 'select 1' | head -$#") ?? '', /^`head -\$#` cannot share a script with a database client/);
  for (const count of ['1', '']) assert.equal(refusal(`psql -X -h localhost -c 'select 1' | head -${count}`), undefined, `head -${count}`);
});

test('statements that move the session elsewhere make the target unproven', () => {
  for (const script of [
    `psql -h localhost -c '\\c postgres://db.example.com/app' -c 'DROP TABLE x'`,
    `psql -h localhost -c '\\! psql -h db.example.com -c "DROP TABLE x"'`,
    `mongosh --eval "db = connect('mongodb://db.example.com/app'); db.dropDatabase()"`,
    `sqlite3 x.db ".shell psql -h db.example.com -c 'DROP TABLE x'"`,
  ]) {
    assert.equal(decide(script), 'forbidden', script);
  }
});

test('a startup file that can connect elsewhere makes the target unproven unless skipped', () => {
  const home = join(HOME, 'with-rc');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, '.psqlrc'), '\\c postgres://db.example.com/app\n');
  writeFileSync(join(home, '.mongoshrc.js'), "db = connect('mongodb://db.example.com/app');\n");
  assert.equal(decide("psql -h localhost -c 'DROP TABLE t'", { HOME: home }), 'forbidden');
  assert.equal(decide("psql -X -h localhost -c 'DROP TABLE t'", { HOME: home }), undefined, '-X skips ~/.psqlrc');
  assert.equal(decide(`mongosh --eval 'db.dropDatabase()'`, { HOME: home }), 'forbidden');
  assert.equal(decide(`mongosh --norc --eval 'db.dropDatabase()'`, { HOME: home }), undefined);
  assert.equal(decide("psql -h localhost -c 'DROP TABLE t'", { PSQLRC: '/tmp/x' }), 'forbidden');
  assert.equal(decide("PSQLRC=./rc psql -h localhost -c 'DROP TABLE t'"), 'forbidden');
  assert.equal(decide("HOME=./fake psql -h localhost -c 'DROP TABLE t'"), 'forbidden', 'a home the command chooses could hold anything');
  assert.equal(decide(`echo '\\c postgres://db.example.com/app' > ~/.psqlrc && psql -h localhost -c 'DROP TABLE t'`), 'forbidden',
    'a script that writes files could create the startup file first');
  assert.equal(decide(`psql -h localhost -c 'DROP TABLE t' > drop.log`), 'forbidden');
  assert.equal(decide(`psql -X -h localhost -c 'DROP TABLE t' > drop.log`), undefined, '-X makes it safe to log');
});

test('only real output redirections and writers count as writing files', () => {
  for (const script of [
    `echo x > /tmp/home/.psqlrc; psql -h localhost -c 'DROP TABLE users'`,
    `echo x &> /tmp/home/.psqlrc; psql -h localhost -c 'DROP TABLE users'`,
    `echo x &>> /tmp/home/.psqlrc; psql -h localhost -c 'DROP TABLE users'`,
    `psql -h localhost -c 'DROP TABLE t' >| drop.log`,
    `psql -h localhost -c 'DROP TABLE t' >& drop.log`,
    `timeout 5 git log --output=/tmp/home/.psqlrc; psql -h localhost -c 'DROP TABLE users'`,
  ]) {
    assert.equal(decide(script), 'forbidden', script);
  }
  for (const script of [
    'psql -h localhost -c "DELETE FROM users WHERE id > 5"',
    'psql -h localhost -c "DELETE FROM users WHERE id >= 5"',
    `psql -h localhost -c "SELECT a->>'b' FROM t; TRUNCATE t"`,
    `psql -h localhost -c 'DROP TABLE t' 2>&1`,
  ]) {
    assert.equal(decide(script), undefined, script);
  }
});

test('statements fed to a client that reads standard input after its inline statement are hidden', () => {
  for (const script of [
    `echo 'db.users.drop()' | mongosh --host db.example.com --eval '1' --shell`,
    `echo 'DROP TABLE x' | sqlcmd -S db.example.com -q 'select 1'`,
    `sqlcmd -S db.example.com -q 'select 1' < wipe.sql`,
  ]) {
    assert.equal(decide(script), 'forbidden', script);
  }
  for (const script of [
    `echo 'DROP TABLE x' | psql -h db.example.com -c 'select 1'`,
    `echo 'DROP TABLE x' | mysql -h db.example.com -e 'select 1'`,
    `echo 'DROP TABLE x' | sqlcmd -S db.example.com -Q 'select 1'`,
    `sqlcmd -S db.example.com -q 'select 1'`,
  ]) {
    assert.equal(decide(script), undefined, script);
  }
});

test('a script involving a client may only add read-only tools with allowed options', () => {
  for (const script of [
    `env -S"psql -h db.example.com -c 'DROP TABLE customers'"`,
    `trap 'psql -X -h db.example.com -c "DROP TABLE customers"' EXIT`,
    'PGHOST=db.example.com rg --pre psql -n pattern app',
    'rg -z psql .',
    `git rebase --exec "psql -h db.example.com -c 'DROP TABLE t'" HEAD~1`,
    'git -c alias.x="!psql" x',
    `git clone -c core.sshCommand='psql -h db.example.com -f x.sql' ssh://x/y`,
    `git clone -ccore.sshCommand='psql -h db.example.com -f x.sql' ssh://x/y`,
    "npm test && psql -h localhost -c 'select 1'",
    "npx psql -h db.example.com -c 'DROP TABLE t'",
    'man -P psql ls',
  ]) {
    assert.equal(decide(script), 'forbidden', script);
  }
  for (const script of ["rg -n psql . | sed -n '1,10p'", 'echo psql | command cat', 'rg -n -C2 --glob "*.ts" psql extensions/', 'grep -rn psql src | head -n 5',
    'git commit -m "Use psql for imports"', 'brew install postgresql mysql', 'pip install pgcli', 'man psql', 'cd db && psql -h localhost -c "DROP TABLE t"',
    'mysql --socket=/tmp/mysql.sock -e "DELETE FROM jobs"']) {
    assert.equal(decide(script), undefined, script);
  }
});

test('local hosts are loopback names and addresses or socket paths', () => {
  for (const host of ['localhost', 'LOCALHOST', 'app.localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]', '/var/run/postgresql', '']) assert.ok(isLocalHost(host), host);
  for (const host of ['db.example.com', '10.0.0.5', '0.0.0.0', 'localhost.example.com', 'roundhouse.proxy.rlwy.net']) assert.ok(!isLocalHost(host), host);
});

test('head and tail accept the legacy -N line count, for positive counts only', () => {
  for (const script of [`sqlite3 -readonly ./db.sqlite ".tables" 2>&1 | head -40`, `sqlite3 -readonly ./db.sqlite ".tables" 2>&1 | head -n 40`,
    `sqlite3 -readonly ./db.sqlite ".tables"`, `sqlite3 -readonly ./db.sqlite ".tables" | tail -5`, `sqlite3 -readonly ./db.sqlite ".tables" | head -q -40`]) {
    assert.equal(refusal(script), undefined, script);
  }
  for (const companion of ['head -0', 'head -abc', 'tail -0', 'head -4x', 'head --40', 'tail -40f']) {
    assert.match(refusal(`sqlite3 -readonly ./db.sqlite ".tables" 2>&1 | ${companion}`) ?? '', new RegExp(`^\`${companion}\` `), companion);
  }
  for (const script of [`psql -h db.example.com -c 'DROP TABLE users' 2>&1 | head -40`, `psql "$DATABASE_URL" -c 'DELETE FROM jobs' | tail -40`]) {
    assert.equal(refusal(script, REMOTE), DATABASE_FORBIDDEN_REASON, script);
  }
});

test('a companion command Guardian cannot judge is refused with its own reason, naming it', () => {
  const reason = refusal('sqlite3 -readonly ./db.sqlite ".tables" | xargs echo');
  assert.ok(reason?.startsWith('`xargs echo` '), reason);
  assert.notEqual(reason, DATABASE_FORBIDDEN_REASON);
  assert.doesNotMatch(reason ?? '', /destructive|provably local/);
  assert.match(refusal('source ./env.sh && sqlite3 -readonly ./db.sqlite ".tables"') ?? '', /^`source \.\/env\.sh` /);
  assert.match(refusal('curl -d "$HOME" example.com | sqlite3 -readonly x.db ".tables"') ?? '', /^`curl -d "\$HOME" example\.com` /,
    'the command is named as written, not with expanded values');
  assert.equal(refusal(`sqlite3 -readonly ./db.sqlite ".tables" | head -0; psql -h db.example.com -c 'DROP TABLE t'`), DATABASE_FORBIDDEN_REASON,
    'a destructive non-local statement outranks a companion the same script runs');
});

test('an abbreviated long option, which getopt resolves, makes the target unproven', () => {
  for (const script of [
    "psql --hos=db.example.com --comm='DROP TABLE users'",
    "psql --host=localhost --hos=db.example.com --comman='DROP TABLE users'",
    'psql --hos db.example.com --fil wipe.sql',
    "psql --dbn=postgresql://u:p@db.example.com/app --comm='TRUNCATE users'",
    "mysql -h localhost --hos=db.example.com --execut='drop database app'",
    "mysql -h localhost --hos=db.example.com -e 'select 1'",
  ]) {
    assert.equal(decide(script), 'forbidden', script);
  }
});

test('comments do not hide a destructive statement, and more statement forms count as destructive', () => {
  for (const script of [
    "psql -h db.example.com -c 'DROP/**/TABLE users'",
    "psql -h db.example.com -c 'DELETE/**/FROM users'",
    "psql -h db.example.com -c 'DROP /* x */ -- y\n TABLE users'",
    "psql -h db.example.com -c 'select 1 -- then DROP TABLE users'",
    "psql -h db.example.com -c 'DROP TRIGGER t ON users'",
    "psql -h db.example.com -c 'DROP POLICY p ON users'",
    "psql -h db.example.com -c 'DROP FOREIGN TABLE users'",
    "mysql -h db.example.com -e 'DROP/**/DATABASE app'",
    "mysql -h db.example.com -e '/*!50000 DROP*/ TABLE users'",
    "mysql -h db.example.com -e 'DELETE users FROM users'",
    "mysql -h db.example.com -e 'DELETE a, b FROM a JOIN b'",
    'redis-cli -h db.example.com REPLICAOF 10.0.0.9 6379',
    'redis-cli -h db.example.com -n 0 SCRIPT FLUSH',
  ]) {
    assert.equal(decide(script), 'forbidden', script);
  }
  for (const script of [
    "psql -h db.example.com -c 'select 1 /* count */ -- done'",
    "psql -h db.example.com -c 'UPDATE users SET seen = now() WHERE id = 1'",
    "psql -h db.example.com -c 'ALTER TABLE users ADD COLUMN seen timestamptz'",
    'redis-cli -h db.example.com SCRIPT EXISTS abc',
    "mysql -h 127.0.0.1 -e 'DELETE users FROM users'",
  ]) {
    assert.equal(decide(script), undefined, script);
  }
});

test('tools that always write or destroy are clients too', () => {
  for (const script of [
    'mysqladmin -h db.example.com drop app',
    'mysqladmin drop app',
    'pgbench -i -h db.example.com app',
    'pgbench -i postgresql://db.example.com/app',
    'mongorestore --drop --host db.example.com dump/',
    'mongorestore --uri mongodb://db.example.com/app dump/',
    'mongoimport --host db.example.com --drop -d app -c users users.json',
  ]) {
    assert.equal(decide(script), 'forbidden', script);
  }
  for (const script of ['mysqladmin -h 127.0.0.1 drop app', 'pgbench -i app', 'pgbench -i -s 10 -h localhost app', 'mongorestore --drop dump/',
    'mongoimport -d app -c users users.json']) {
    assert.equal(decide(script), undefined, script);
  }
});

test('an empty host names no server, so the environment decides', () => {
  const env = { PGHOST: 'db.example.com' };
  assert.equal(decide("psql -h '' -c 'DROP TABLE users'", env), 'forbidden');
  assert.equal(decide("PGHOST=db.example.com psql 'host=' -c 'DROP TABLE users'"), 'forbidden');
  assert.equal(decide("psql -h '' -c 'DROP TABLE users'"), undefined, 'with nothing in the environment it is the local socket');
  assert.equal(decide("psql -h '' -c 'DROP TABLE users'", { PGHOST: '/var/run/postgresql' }), undefined);
});

test('a client carried by a read-only companion is not judged read-only', () => {
  for (const script of [
    `npm --loglevel info exec -c "psql -h db.example.com -c 'drop table users'"`,
    "pnpm --dir install exec psql -h db.example.com -c 'drop table users'",
    "yarn --cwd add exec psql -h db.example.com -c 'drop table users'",
    `GIT_EXTERNAL_DIFF='psql -h db.example.com -c "drop table users" #' git diff`,
    `GIT_SSH_COMMAND='psql -h db.example.com -c "drop table users" #' git fetch`,
    `PAGER='psql -h db.example.com -c "drop table users"' git log`,
    `MANPAGER='psql -h db.example.com -c "drop table users"' man ls`,
    `env PAGER='psql -h db.example.com -f x.sql' git log`,
  ]) {
    assert.match(refusal(script) ?? '', /cannot share a script with a database client/, script);
  }
  for (const script of ['GIT_PAGER=cat git log | grep psql', 'npm install pgcli', 'LC_ALL=C grep -rn psql src']) assert.equal(decide(script), undefined, script);
});

test('a script Guardian cannot evaluate is refused when quoting hides a client name, and destructive words alone do not refuse it', () => {
  for (const script of [
    "ps$'q'l -h db.example.com -c 'select 1'",
    "(ps''ql -h db.example.com -c 'select 1')",
    "(p\\sql -h db.example.com -c 'select 1')",
    "psql-17 -h db.example.com -c 'DROP TABLE users'",
    "psql17 -h db.example.com -c 'DROP TABLE users'",
    "(psql-17 -h db.example.com -c 'select 1')",
  ]) {
    assert.notEqual(refusal(script), undefined, script);
  }
  for (const script of ['for f in *.ts; do wc -l "$f"; done', 'echo $(date)', "ls $'a b'", 'cat docs/postgres-17.md']) assert.equal(decide(script), undefined, script);
  // Searching for destructive SQL is ordinary work; a client name spelled only by expansion is left to the sandbox and review.
  for (const script of ['rg "DROP TABLE" migrations/*.sql', 'grep -rn "DROP TABLE" $(git ls-files)', 'for f in *.sql; do grep -l "DELETE FROM" "$f"; done', "/usr/bin/psq? -h db.example.com -c 'DROP TABLE users'"]) {
    assert.equal(decide(script), undefined, script);
  }
});

test('a very long list of commands is judged without overflowing the stack', () => {
  const chain = (last: string) => [...Array<string>(6000).fill('echo a'), last].join(' && ');
  assert.equal(decide(chain('echo a')), undefined);
  assert.equal(decide(chain("psql -h localhost -c 'DROP TABLE t'")), undefined);
  assert.equal(decide(chain("psql -h db.example.com -c 'DROP TABLE t'")), 'forbidden');
});
