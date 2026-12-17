import { fixtureAuthBody } from "./owner-fixture.cjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { pbkdf2Sync, createHash } from "node:crypto";
import { loadWorker, fakeDB, executionContext } from "./harness.mjs";

// Public, invented test values only. Never use a real owner password in a test.
const PASSWORD = "amber birch cedar delta ember frost grove hazel ivory juniper kelp lunar maple north ocean pebble";
const OTHER = "other " + PASSWORD.split(" ").slice(1).join(" ");
const LEGACY_PIN = "246810";
const ORIGIN = "https://router.example";
const REMEMBER_MS = 400 * 86400 * 1000;
let env, worker;
beforeEach(async () => {
  env = { DB: fakeDB() };
  worker = await loadWorker();
});
function call(path, { body, cookie = "", headers = {}, method = body === undefined ? "GET" : "POST", raw } = {}) {
  return worker.fetch(new Request(ORIGIN + path, {
    method, headers: { "Content-Type": "application/json", Cookie: cookie, ...headers },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(fixtureAuthBody(env,path,body))),
  }), env, executionContext());
}
const post = (path, body, options = {}) => call(path, { body, ...options });
const cookieOf = response => response.headers.get("Set-Cookie")?.split(";")[0];
const owner = () => env.DB.db.prepare("SELECT * FROM router_auth").get();
const status = async cookie => (await call("/auth/status", { cookie })).json();
const setup = (password = PASSWORD, confirm_password = password) => post("/auth/setup", { password, confirm_password });
const migrate = (cookie, password = PASSWORD) => post("/auth/migrate", { password, confirm_password: password }, { cookie });
function seedLegacy({ expired = false } = {}) {
  env.DB.db.exec(`CREATE TABLE router_auth (
    id INTEGER PRIMARY KEY CHECK(id = 1), salt TEXT NOT NULL, pin_hash TEXT NOT NULL,
    session_hash TEXT, expires_at INTEGER NOT NULL DEFAULT 0,
    failed_attempts INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0)`);
  const salt = "legacy-fixture-salt", token = "a".repeat(64);
  env.DB.db.prepare(`INSERT INTO router_auth (id, salt, pin_hash, session_hash, expires_at)
    VALUES (1, ?, ?, ?, ?)`).run(salt, pbkdf2Sync(LEGACY_PIN, salt, 10000, 32, "sha256").toString("hex"),
      createHash("sha256").update(token).digest("hex"), expired ? 0 : Date.now() + 86400000);
  return "vr_session=" + token;
}
// Deterministically interleave a credential/session change immediately before its conditional write.
function beforeWrite(pattern, effect) {
  const prepare = env.DB.prepare, batch = env.DB.batch;
  let used = false;
  env.DB.prepare = sql => {
    const wrap = statement => ({ ...statement, sql, bind: (...args) => wrap(statement.bind(...args)) });
    return wrap(prepare(sql));
  };
  // Interleave before the atomic batch, not inside an impossible half-committed transaction.
  env.DB.batch = async statements => {
    if (!used && statements.some(statement => pattern.test(statement.sql))) { used = true; await effect(); }
    return batch(statements);
  };
}

test("new installs reject PIN-only setup and require a valid confirmed character-based password", async () => {
  assert.equal((await post("/auth/setup", { pin: LEGACY_PIN, confirm_pin: LEGACY_PIN })).status, 400);
  for (const password of [null, 17, "x".repeat(7), " ".repeat(64), "x".repeat(1025) + " " + Array(15).fill("word").join(" ")]) {
    assert.equal((await setup(password)).status, 400);
  }
  assert.equal((await setup(PASSWORD, OTHER)).status, 400);
  assert.equal((await post("/auth/setup", { password: PASSWORD })).status, 400);
  assert.equal((await status()).configured, false);
  assert.equal((await setup()).status, 200);
});

test("setup normalizes NFC and whitespace, stores only salted versioned PBKDF2-SHA256", async () => {
  const composed = "café " + PASSWORD.split(" ").slice(1).join(" ");
  const decomposed = "  " + composed.normalize("NFD").split(" ").join("\t \n") + "  ";
  const response = await setup(decomposed, composed);
  assert.equal(response.status, 200);
  const row = owner();
  assert.equal(row.credential_version, 1);
  assert.match(row.salt, /^[0-9a-f]{64}$/);
  assert.equal(row.pin_hash, pbkdf2Sync(composed, row.salt, 10000, 32, "sha256").toString("hex"));
  assert.notEqual(row.session_hash, cookieOf(response).split("=")[1]);
  assert.ok(!JSON.stringify(row).includes(composed));
  assert.ok(!(await response.clone().text()).includes(composed));
  assert.equal((await post("/auth/login", { password: decomposed })).status, 200);
});

test("exact normalized character bounds: 8 and 1024 accepted, 7 and 1025 rejected", async () => {
  const atLength = n => "x".repeat(n);
  assert.equal((await setup(atLength(7))).status, 400);
  assert.equal((await setup(atLength(8))).status, 200);
  env = { DB: fakeDB() };
  assert.equal((await setup(atLength(1025))).status, 400);
  assert.equal((await setup(atLength(1024))).status, 200);
});

test("fresh salts differ across installs and setup never overwrites any owner", async () => {
  await setup();
  const first = owner();
  assert.equal((await setup(OTHER)).status, 409);
  assert.deepEqual(owner(), first);
  env = { DB: fakeDB() };
  await setup();
  assert.notEqual(owner().salt, first.salt);
  assert.notEqual(owner().pin_hash, first.pin_hash);
});

test("concurrent first setup yields one owner and one successful session", async () => {
  const responses = await Promise.all([setup(), setup(OTHER)]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  assert.equal((await status(cookieOf(responses.find(r => r.status === 200)))) .authenticated, true);
});

test("remembered secure HttpOnly cookie and session last 400 days, not 30", async () => {
  const now = Date.now(), response = await setup();
  const header = response.headers.get("Set-Cookie"), cookie = cookieOf(response);
  for (const flag of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/", "Max-Age=34560000"])
    assert.ok(header.includes(flag), flag);
  assert.ok(owner().expires_at >= now + REMEMBER_MS && owner().expires_at <= Date.now() + REMEMBER_MS);
  const publicStatus = await status(cookie);
  assert.equal(publicStatus.authenticated, true); assert.equal(publicStatus.legacy_pin, false);
  assert.equal(publicStatus.remembered_device, true); assert.equal(publicStatus.remember_device_days, 400);
  assert.match(publicStatus.device_notice, /five remembered devices/);
  const settings = await (await call("/settings", { cookie })).json();
  assert.equal(settings.session.remember_device_days, 400);
  assert.match(settings.session.device_notice, /400 days/);
});

test("public HTTP cannot downgrade cookie security; loopback HTTP preview remains usable", async () => {
  const setupAt = origin => worker.fetch(new Request(origin + "/auth/setup", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(fixtureAuthBody(env,"/auth/setup",{ password: PASSWORD, confirm_password: PASSWORD })),
  }), env, executionContext());
  assert.match((await setupAt("http://router.example")).headers.get("Set-Cookie"), /; Secure/);
  env = { DB: fakeDB() };
  assert.doesNotMatch((await setupAt("http://localhost")).headers.get("Set-Cookie"), /; Secure/);
});

test("successful login remembers both devices; logout cannot evict another device", async () => {
  const first = cookieOf(await setup());
  const second = cookieOf(await post("/auth/login", { password: PASSWORD }));
  assert.notEqual(first, second);
  assert.equal((await status(first)).authenticated, true);
  assert.equal((await status(second)).authenticated, true);
  await post("/auth/logout", {}, { cookie: first });
  assert.equal((await status(second)).authenticated, true);
  const logout = await post("/auth/logout", {}, { cookie: second });
  assert.match(logout.headers.get("Set-Cookie"), /Max-Age=0/);
  assert.equal((await status(second)).authenticated, false);
  assert.equal((await status()).configured, true);
});

test("failed password checks preserve active session, share lockout and recover", async () => {
  const cookie = cookieOf(await setup());
  for (let i = 0; i < 5; i++) assert.equal((await post("/auth/login", { password: OTHER })).status, 401);
  const locked = await post("/auth/login", { password: PASSWORD });
  assert.equal(locked.status, 429); assert.equal(locked.headers.get("Retry-After"), "60");
  assert.equal((await status(cookie)).authenticated, true);
  assert.equal(owner().failed_attempts, 5);
  env.DB.db.prepare("UPDATE router_auth SET locked_until = ?").run(Date.now() - 1);
  assert.equal((await post("/auth/login", { password: PASSWORD })).status, 200);
  assert.equal(owner().failed_attempts, 0); assert.equal(owner().locked_until, 0);
});

test("parallel password guesses cannot bypass five-attempt limit", async () => {
  await setup();
  const responses = await Promise.all(Array.from({ length: 12 }, () => post("/auth/login", { password: OTHER })));
  assert.equal(responses.filter(r => r.status === 401).length, 5);
  assert.equal(responses.filter(r => r.status === 429).length, 7);
});

test("old schema migrates concurrently without relabeling or destroying legacy owner", async () => {
  const cookie = seedLegacy(), before = owner();
  const statuses = await Promise.all(Array.from({ length: 8 }, () => status(cookie)));
  for (const value of statuses) { assert.equal(value.legacy_pin, true); assert.equal(value.authenticated, true); }
  assert.deepEqual({ ...owner() }, { ...before, credential_version: null, owner_email: null, display_name: null });
  assert.equal((await setup()).status, 409);
  assert.equal((await migrate("")).status, 401);
  assert.deepEqual({ ...owner() }, { ...before, credential_version: null, owner_email: null, display_name: null });
});

test("legacy signed-in owner migrates with confirmation and atomically retires old PIN hash", async () => {
  const cookie = seedLegacy(), before = owner();
  assert.equal((await post("/auth/migrate", { password: PASSWORD, confirm_password: OTHER }, { cookie })).status, 400);
  const response = await migrate(cookie), next = cookieOf(response);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).legacy_pin, false);
  assert.equal(owner().credential_version, 1);
  assert.notEqual(owner().salt, before.salt); assert.notEqual(owner().pin_hash, before.pin_hash);
  assert.equal((await status(cookie)).authenticated, false);
  assert.equal((await status(next)).authenticated, true);
  assert.equal((await post("/auth/login", { legacy_pin: LEGACY_PIN })).status, 400);
  assert.equal((await post("/auth/login", { pin: LEGACY_PIN })).status, 400);
  assert.equal((await post("/auth/login", { password: PASSWORD })).status, 200);
});

test("legacy PIN sign-in uses explicit legacy_pin, rotates session, then permits migration", async () => {
  const original = seedLegacy();
  assert.equal((await post("/auth/login", { pin: LEGACY_PIN })).status, 400);
  assert.equal((await post("/auth/login", { password: PASSWORD })).status, 400);
  assert.equal((await post("/auth/login", { legacy_pin: "000000" })).status, 401);
  const response = await post("/auth/login", { legacy_pin: LEGACY_PIN });
  assert.equal(response.status, 200); assert.equal((await response.json()).legacy_pin, true);
  const cookie = cookieOf(response);
  assert.equal((await status(original)).authenticated, true);
  assert.equal((await status(cookie)).legacy_pin, true);
  assert.equal((await migrate(cookie)).status, 200);
});

test("legacy guesses share existing counter and lockout without evicting signed-in owner", async () => {
  const cookie = seedLegacy();
  env.DB.db.prepare("UPDATE router_auth SET failed_attempts = 4").run();
  assert.equal((await post("/auth/login", { legacy_pin: "000000" })).status, 401);
  assert.equal((await post("/auth/login", { legacy_pin: LEGACY_PIN })).status, 429);
  assert.equal((await status(cookie)).authenticated, true);
});

test("migration requires an unexpired current owner session, not any token or knowledge of new password", async () => {
  const cookie = seedLegacy({ expired: true }), before = owner();
  for (const session of ["", cookie, "vr_session=" + "b".repeat(64)])
    assert.equal((await migrate(session)).status, 401);
  assert.deepEqual({ ...owner() }, { ...before, credential_version: null, owner_email: null, display_name: null });
});

test("cross-origin writes and non-JSON writes cannot setup/login/migrate/logout", async () => {
  const cookie = seedLegacy();
  for (const path of ["/auth/setup", "/auth/login", "/auth/migrate", "/auth/logout"]) {
    for (const headers of [{ Origin: "https://evil.example" }, { "Sec-Fetch-Site": "cross-site" }, { "Content-Type": "text/plain" }])
      assert.equal((await post(path, { password: PASSWORD, confirm_password: PASSWORD }, { cookie, headers })).status, 403);
  }
  assert.equal((await status(cookie)).authenticated, true);
});

test("malformed, non-object, oversized and retired PIN payloads fail without echoing secrets", async () => {
  for (const body of [null, [], 42, "password", { password: PASSWORD }, { password: PASSWORD, confirm_password: PASSWORD, pin: LEGACY_PIN }]) {
    const response = await post("/auth/setup", body);
    assert.equal(response.status, 400);
    assert.ok(!(await response.text()).includes(PASSWORD));
  }
  assert.equal((await call("/auth/setup", { method: "POST", raw: "{" })).status, 400);
  assert.equal((await post("/auth/setup", { password: "x".repeat(17000) })).status, 413);
});

test("retired settings PIN-change route never clears, alters or replaces the owner", async () => {
  const cookie = seedLegacy();
  await status(cookie);
  const before = owner();
  const response = await post("/settings", { action: "change_pin", current_pin: LEGACY_PIN, new_pin: "112358", confirm_pin: "112358" }, { cookie });
  assert.equal(response.status, 410);
  assert.deepEqual(owner(), before);
  assert.equal((await status(cookie)).authenticated, true);
});

test("concurrent migration has exactly one winner and no active stale owner session", async () => {
  const cookie = seedLegacy();
  const responses = await Promise.all([migrate(cookie), migrate(cookie, OTHER)]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 401]);
  assert.equal((await status(cookie)).authenticated, false);
  assert.equal((await status(cookieOf(responses.find(r => r.status === 200)))).authenticated, true);
});

test("revoked session during migration hashing cannot replace owner password", async () => {
  const cookie = seedLegacy(), before = owner();
  beforeWrite(/SET salt = /, () => env.DB.db.prepare("UPDATE router_auth SET session_hash = NULL, expires_at = 0").run());
  assert.equal((await migrate(cookie)).status, 401);
  assert.equal(owner().salt, before.salt); assert.equal(owner().pin_hash, before.pin_hash);
  assert.equal(owner().credential_version, null);
});

test("in-flight legacy login cannot resurrect an already migrated credential", async () => {
  const cookie = seedLegacy();
  beforeWrite(/UPDATE router_auth SET session_hash = \?/, async () => {
    assert.equal((await migrate(cookie)).status, 200);
  });
  const response = await post("/auth/login", { legacy_pin: LEGACY_PIN });
  assert.equal(response.status, 401);
  assert.equal(owner().credential_version, 1);
  assert.equal((await post("/auth/login", { password: PASSWORD })).status, 200);
});

test("versioned owner cannot use migration or unknown credential versions as legacy fallback", async () => {
  const cookie = cookieOf(await setup());
  assert.equal((await migrate(cookie)).status, 409);
  env.DB.db.prepare("UPDATE router_auth SET credential_version = 99").run();
  assert.equal((await status()).legacy_pin, false);
  assert.equal((await post("/auth/login", { password: PASSWORD })).status, 409);
  assert.equal((await post("/auth/login", { legacy_pin: LEGACY_PIN })).status, 400);
});

// Chrome's default suggested password is 15 characters; no word, letter-only or exact-length rule.
test("Google-shaped 15-character and 16-character passwords work for setup, login and PIN migration", async () => {
  for (const password of ["aB7dE9gH2jK4mN6", "aB7dE9gH2jK4mN6!", "é".repeat(16), "☀".repeat(16)]) {
    env = { DB: fakeDB() };
    assert.equal((await setup(password)).status, 200);
    assert.equal((await post("/auth/login", { password })).status, 200);
    env = { DB: fakeDB() };
    const cookie = seedLegacy();
    assert.equal((await migrate(cookie, password)).status, 200);
    assert.equal((await post("/auth/login", { password })).status, 200);
  }
});

test("already-saved 16-word credential hashes stay valid without resetting owner", async () => {
  await setup();
  const before = owner();
  assert.equal((await post("/auth/login", { password: PASSWORD })).status, 200);
  assert.equal(owner().salt, before.salt);
  assert.equal(owner().pin_hash, before.pin_hash);
});

const change = (cookie, password = OTHER, current_password = PASSWORD, confirm_password = password) =>
  post("/auth/change-password", { current_password, password, confirm_password }, { cookie });

test("sixth device evicts only oldest; archived cookies expire and stored tokens stay hashed", async () => {
  const cookies = [cookieOf(await setup())];
  for (let i = 0; i < 5; i++) cookies.push(cookieOf(await post("/auth/login", { password: PASSWORD })));
  assert.equal((await status(cookies[0])).authenticated, false);
  for (const cookie of cookies.slice(1)) assert.equal((await status(cookie)).authenticated, true);
  const data = await (await call("/settings", { cookie: cookies[1] })).json();
  assert.equal(data.session.active_sessions, 5);
  assert.equal(data.session.max_devices, 5);
  const saved = env.DB.db.prepare("SELECT * FROM router_sessions").all();
  for (const row of saved) assert.ok(!cookies.some(cookie => cookie.includes(row.session_hash)));
  env.DB.db.prepare("UPDATE router_sessions SET expires_at = 0").run();
  assert.equal((await status(cookies[1])).authenticated, false);
  assert.equal((await status(cookies[5])).authenticated, true);
});

test("parallel logins enforce five-device cap and revoke-all invalidates all tokens", async () => {
  const original = cookieOf(await setup());
  const responses = [];
  // Credential checks deliberately rate-limit more than five simultaneous attempts.
  for (let wave=0;wave<2;wave++) responses.push(...await Promise.all(Array.from({ length: 4 }, () => post("/auth/login", { password: PASSWORD }))));
  const cookies = [original, ...responses.map(cookieOf)];
  assert.equal(responses.filter(r => r.status === 200).length, 8);
  const active = await Promise.all(cookies.map(status));
  assert.equal(active.filter(value => value.authenticated).length, 5);
  const latest = cookies[active.findIndex(value => value.authenticated)];
  assert.equal((await post("/settings", { action: "revoke_sessions" }, { cookie: latest })).status, 200);
  for (const cookie of cookies) assert.equal((await status(cookie)).authenticated, false);
});

test("signed-in password change requires current proof and confirmation, rotates this session and revokes others", async () => {
  const first = cookieOf(await setup()), second = cookieOf(await post("/auth/login", { password: PASSWORD }));
  assert.equal((await change("")).status, 401);
  assert.equal((await change(first, OTHER, PASSWORD, PASSWORD)).status, 400);
  assert.equal((await change(first, OTHER, OTHER)).status, 401);
  assert.equal((await status(second)).authenticated, true);
  const old = owner(), response = await change(first), current = cookieOf(response);
  assert.equal(response.status, 200); assert.notEqual(owner().salt, old.salt);
  assert.equal((await status(first)).authenticated, false);
  assert.equal((await status(second)).authenticated, false);
  assert.equal((await status(current)).authenticated, true);
  assert.equal((await post("/auth/login", { password: PASSWORD })).status, 401);
  assert.equal((await post("/auth/login", { password: OTHER })).status, 200);
  assert.equal((await call("/settings", { cookie: current })).status, 200);
  for (const secret of [PASSWORD, OTHER, "pin_hash", "session_hash"])
    assert.ok(!(await response.clone().text()).includes(secret));
});

test("password change enforces same-origin JSON, bounds, shared lockout and unknown version rejection", async () => {
  const cookie = cookieOf(await setup());
  for (const headers of [{Origin:"https://evil.example"}, {"Sec-Fetch-Site":"cross-site"}, {"Content-Type":"text/plain"}])
    assert.equal((await post("/auth/change-password", { current_password: PASSWORD, password: OTHER, confirm_password: OTHER }, {cookie,headers})).status, 403);
  assert.equal((await change(cookie, "short")).status, 400);
  for (let i=0;i<5;i++) assert.equal((await change(cookie, OTHER, OTHER)).status, 401);
  assert.equal((await change(cookie)).status, 429);
  assert.equal((await status(cookie)).authenticated, true);
  env.DB.db.prepare("UPDATE router_auth SET credential_version = 99").run();
  assert.equal((await change(cookie)).status, 409);
});

test("revocation during password hashing cannot change password or clear other devices", async () => {
  const cookie = cookieOf(await setup()), before = owner();
  const other = cookieOf(await post("/auth/login", { password: PASSWORD }));
  beforeWrite(/SET salt = /, () => env.DB.db.prepare("DELETE FROM router_sessions").run());
  assert.equal((await change(cookie)).status, 401);
  assert.equal(owner().pin_hash, before.pin_hash);
  assert.equal((await status(other)).authenticated, true);
});

test("concurrent password changes have one winner and superseded login cannot revive old password", async () => {
  const cookie = cookieOf(await setup());
  const responses = await Promise.all([change(cookie), change(cookie, "different-password-16")]);
  assert.deepEqual(responses.map(r=>r.status).sort(), [200,401]);
  assert.equal((await status(cookieOf(responses.find(r=>r.status===200)))).authenticated, true);
});


test("pre-update versioned owner cookie survives new session schema and gets Lax without sliding expiry", async () => {
  const cookie = cookieOf(await setup()), before = owner();
  env.DB.db.exec("DROP TABLE router_sessions");
  const response = await call("/auth/status", {cookie}), value = await response.json();
  assert.equal(value.authenticated, true);
  assert.equal(owner().expires_at, before.expires_at);
  assert.equal(owner().pin_hash, before.pin_hash);
  assert.match(response.headers.get("Set-Cookie"), /SameSite=Lax/);
  assert.ok(response.headers.get("Set-Cookie").startsWith(cookie+";"));
});


test("in-flight password login cannot revive a credential replaced in Settings", async () => {
  const cookie = cookieOf(await setup());
  let replacement;
  beforeWrite(/UPDATE router_auth SET session_hash = \\?/, async () => {
    replacement = await change(cookie);
    assert.equal(replacement.status, 200);
  });
  assert.equal((await post("/auth/login", {password:PASSWORD})).status, 401);
  assert.equal((await status(cookieOf(replacement))).authenticated, true);
  assert.equal((await post("/auth/login", {password:OTHER})).status, 200);
});


test("new owner setup clears orphaned remembered devices after an owner-record wipe", async () => {
  const oldCookie = cookieOf(await setup());
  await post("/auth/login", {password:PASSWORD});
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) AS n FROM router_sessions").get().n, 1);
  env.DB.db.prepare("DELETE FROM router_auth WHERE id = 1").run();
  assert.equal((await status(oldCookie)).authenticated, false);
  const response = await setup(OTHER);
  assert.equal(response.status, 200);
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) AS n FROM router_sessions").get().n, 0);
  assert.equal((await status(oldCookie)).authenticated, false);
  assert.equal((await call("/credits", {cookie:oldCookie})).status, 401);
  assert.equal((await status(cookieOf(response))).authenticated, true);
});
