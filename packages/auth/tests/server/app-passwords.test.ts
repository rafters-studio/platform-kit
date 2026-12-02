import type { DatabaseSync } from "node:sqlite";
import type { BrandConfigInput } from "@rafters/platform-contracts";
import { describe, expect, it } from "vite-plus/test";
import { apiKeys, IMAP_PERMISSION, SMTP_PERMISSION } from "../../src/server/app-passwords.ts";
import { brandAuth, type BrandFetch } from "../helpers/brand-auth.ts";

const brand: BrandConfigInput = {
  id: "bandz",
  rootDomain: "bandz.app",
  sending: { from: "hello@bandz.app" },
  permissions: { budget: ["read"] },
};

async function create(fetch: BrandFetch, name: string) {
  const made = await fetch("/api-key/create", { name });
  expect(made.status).toBe(200);
  return made.json as { id: string; key: string; name: string; permissions: unknown };
}

/**
 * The server grants permissions at creation: the api-key plugin refuses them on a request, so the call
 * goes to the plugin's endpoint with the auth context, as the server's own code would.
 */
async function createWith(
  harness: Awaited<ReturnType<typeof setup>>,
  email: string,
  permissions: Record<string, string[]>,
) {
  const owner = harness.db.prepare(`select id from "user" where email = ?`).get(email) as {
    id: string;
  };
  return (await apiKeys().endpoints.createApiKey({
    body: { name: "mail", userId: owner.id, permissions },
    context: await harness.auth.$context,
  } as never)) as { id: string; key: string };
}

async function setup() {
  const harness = brandAuth(brand);
  const pat = harness.browser();
  await harness.signIn(pat, "pat@example.com");
  // authOptions returns plain options, so better-auth's inferred api type does not list plugin endpoints.
  const api = harness.auth.api as unknown as {
    verifyAppPassword(input: {
      body: { email: string; password: string };
      headers: Headers;
    }): Promise<{ user: { email: string }; key: { id: string; permissions: unknown } }>;
  };
  const verify = (email: string, password: string) =>
    api.verifyAppPassword({
      body: { email, password },
      headers: new Headers({ host: "bandz.app", "x-forwarded-proto": "https" }),
    });
  const check = (email: string, password: string) =>
    verify(email, password).then(
      (result) => result.user,
      () => null,
    );
  return { ...harness, pat, check, verify };
}

describe("app passwords", () => {
  it("are created by a signed-in user with a name, and the value is shown only at creation", async () => {
    const { pat } = await setup();
    const made = await create(pat, "mail on my phone");
    expect(made.name).toBe("mail on my phone");
    expect(made.key.length).toBeGreaterThan(20);

    const listed = await pat("/api-key/list");
    expect(listed.status).toBe(200);
    const keys = (listed.json as unknown as { apiKeys: Record<string, unknown>[] }).apiKeys;
    expect(keys).toHaveLength(1);
    expect(JSON.stringify(keys)).not.toContain(made.key);
    expect(keys[0]).not.toHaveProperty("key");
  });

  it("need a name and a signed-in user", async () => {
    const { pat, browser } = await setup();
    expect((await pat("/api-key/create", {})).status).toBe(400);
    expect((await browser()("/api-key/create", { name: "mail" })).status).toBe(401);
  });

  it("are stored in a form that does not reveal them", async () => {
    const { pat, db } = await setup();
    const made = await create(pat, "mail");
    const rows = db.prepare(`select * from "apikey"`).all();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(made.key);
    expect(rows[0]?.key).not.toBe(made.key);
  });

  it("verify with the user's email, and carry the IMAP permission", async () => {
    const { pat, check } = await setup();
    const made = await create(pat, "mail");
    expect(made.permissions).toEqual({ imap: ["connect"] });
    expect(await check("pat@example.com", made.key)).toMatchObject({ email: "pat@example.com" });
    expect(await check("PAT@example.com", made.key)).toMatchObject({ email: "pat@example.com" });
  });

  it("do not verify for another user's email, an unknown email, or a wrong value", async () => {
    const { pat, signIn, browser, check } = await setup();
    await signIn(browser(), "sam@example.com");
    const made = await create(pat, "mail");
    expect(await check("sam@example.com", made.key)).toBeNull();
    expect(await check("nobody@example.com", made.key)).toBeNull();
    expect(await check("pat@example.com", `${made.key}x`)).toBeNull();
  });

  it("log a mail app in and say what the key may do", async () => {
    const harness = await setup();
    const { verify } = harness;
    const both = await createWith(harness, "pat@example.com", {
      ...IMAP_PERMISSION,
      ...SMTP_PERMISSION,
    });
    const result = await verify("pat@example.com", both.key);
    expect(result.user.email).toBe("pat@example.com");
    expect(result.key).toEqual({ id: both.id, permissions: { imap: ["connect"], smtp: ["send"] } });
  });

  it("made for reading only carry no send permission", async () => {
    const { pat, verify } = await setup();
    const reading = await create(pat, "reading");
    const result = await verify("pat@example.com", reading.key);
    expect(result.key.permissions).toEqual(IMAP_PERMISSION);
    expect(result.key.permissions).not.toMatchObject(SMTP_PERMISSION);
  });

  it("verify whatever permissions they carry, and report them", async () => {
    const harness = await setup();
    const { verify } = harness;
    const sending = await createWith(harness, "pat@example.com", SMTP_PERMISSION);
    expect((await verify("pat@example.com", sending.key)).key.permissions).toEqual(SMTP_PERMISSION);
  });

  it("refused for another user's email write nothing", async () => {
    const { pat, signIn, browser, db, verify } = await setup();
    await signIn(browser(), "sam@example.com");
    const made = await create(pat, "mail");
    const rows = () => db.prepare(`select * from "apikey"`).all();
    const before = rows();
    await expect(verify("sam@example.com", made.key)).rejects.toMatchObject({
      body: { code: "INVALID_APP_PASSWORD" },
    });
    expect(rows()).toEqual(before);
    // The owner's own login does record use, so the comparison above can tell.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await verify("pat@example.com", made.key);
    expect(rows()).not.toEqual(before);
  });

  it("refuse an unknown email and a wrong password with one code, after the same number of reads", async () => {
    const { pat, db, verify } = await setup();
    const made = await create(pat, "mail");
    const reads = async (email: string, password: string) => {
      const counted = countReads(db);
      const error = await verify(email, password).then(
        () => null,
        (e: unknown) => e,
      );
      counted.stop();
      expect(error).toMatchObject({ body: { code: "INVALID_APP_PASSWORD" } });
      return counted.count();
    };
    const unknown = await reads("nobody@example.com", made.key);
    const wrong = await reads("pat@example.com", `${made.key}x`);
    expect(unknown).toBeGreaterThan(0);
    expect(unknown).toBe(wrong);
  });

  it("throw when the store fails, and never report an invalid app password", async () => {
    const { pat, db, verify } = await setup();
    const made = await create(pat, "mail");
    db.exec(`drop table "apikey"`);
    const error = await verify("pat@example.com", made.key).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/no such table/i);
    expect(error).not.toMatchObject({ body: { code: "INVALID_APP_PASSWORD" } });
  });

  it("throw when recording use fails for the owner's valid key, and never report an invalid app password", async () => {
    const { pat, db, verify } = await setup();
    const made = await create(pat, "mail");
    db.exec(
      `create trigger refuse_use before update on "apikey" begin select raise(abort, 'store down'); end`,
    );
    const error = await verify("pat@example.com", made.key).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("AppPasswordStoreError");
    expect(error).not.toMatchObject({ body: { code: "INVALID_APP_PASSWORD" } });
  });

  it.each([
    ["disabled", `"enabled" = 0`],
    ["expired", `"expiresAt" = '${new Date(0).toISOString()}'`],
    ["of another configuration", `"configId" = 'other'`],
  ])("refuse a key that is %s, and write nothing", async (_name, change) => {
    const { pat, db, verify } = await setup();
    const made = await create(pat, "mail");
    db.exec(`update "apikey" set ${change} where "id" = '${made.id}'`);
    const rows = () => db.prepare(`select * from "apikey"`).all();
    const before = rows();
    await expect(verify("pat@example.com", made.key)).rejects.toMatchObject({
      body: { code: "INVALID_APP_PASSWORD" },
    });
    expect(rows()).toEqual(before);
  });

  it("revoke one at a time, leaving the user's others working", async () => {
    const { pat, check } = await setup();
    const phone = await create(pat, "phone");
    const laptop = await create(pat, "laptop");
    expect((await pat("/api-key/delete", { keyId: phone.id })).status).toBe(200);
    expect(await check("pat@example.com", phone.key)).toBeNull();
    expect(await check("pat@example.com", laptop.key)).toMatchObject({ email: "pat@example.com" });
    const listed = await pat("/api-key/list");
    expect(
      (listed.json as unknown as { apiKeys: { id: string }[] }).apiKeys.map((k) => k.id),
    ).toEqual([laptop.id]);
  });

  it("verify as often as a mail app logs in", async () => {
    const { pat, check } = await setup();
    const made = await create(pat, "mail");
    for (let i = 0; i < 25; i++) {
      expect(await check("pat@example.com", made.key)).not.toBeNull();
    }
  });

  it("cannot be checked over HTTP", async () => {
    const { pat, browser } = await setup();
    const made = await create(pat, "mail");
    const over = await browser()("/app-password/verify", {
      email: "pat@example.com",
      password: made.key,
    });
    expect(over.status).toBe(404);
  });

  it("never sign in to the brand", async () => {
    const { pat, auth, browser } = await setup();
    const made = await create(pat, "mail");
    const headers = new Headers({
      "x-api-key": made.key,
      host: "bandz.app",
      "x-forwarded-proto": "https",
    });
    expect(await auth.api.getSession({ headers })).toBeNull();
    const bearerHeaders = new Headers({
      authorization: `Bearer ${made.key}`,
      host: "bandz.app",
      "x-forwarded-proto": "https",
    });
    expect(await auth.api.getSession({ headers: bearerHeaders })).toBeNull();
    const web = browser();
    expect(
      (await web("/sign-in/email-otp", { email: "pat@example.com", otp: made.key })).status,
    ).not.toBe(200);
    expect((await web("/get-session")).json).toBeNull();
  });
});

describe("email and password", () => {
  it("is not exposed for sign-up or sign-in", async () => {
    const { browser } = brandAuth(brand);
    const fetch = browser();
    const up = await fetch("/sign-up/email", {
      email: "pat@example.com",
      password: "correct horse battery",
      name: "Pat",
    });
    const inn = await fetch("/sign-in/email", {
      email: "pat@example.com",
      password: "correct horse battery",
    });
    expect([up.status, inn.status]).toEqual([400, 400]);
    expect(up.json?.message).toMatch(/not enabled/i);
  });

  it("are removed with their user on hard delete, and no other user's are", async () => {
    const { auth, db, pat, harnessOther } = await setupWithOther();
    await create(pat, "phone");
    await create(pat, "laptop");
    await create(harnessOther, "other phone");
    const patId = (
      db.prepare(`select id from "user" where email = ?`).get("pat@example.com") as { id: string }
    ).id;
    const owned = () => db.prepare(`select id from "apikey" where referenceId = ?`).all(patId);
    expect(owned()).toHaveLength(2);
    await (await auth.$context).internalAdapter.deleteUser(patId);
    expect(owned()).toHaveLength(0);
    expect(db.prepare(`select id from "apikey"`).all()).toHaveLength(1);
  });
});

/** Count the select statements a database runs until stopped. */
function countReads(db: DatabaseSync) {
  const original = db.prepare.bind(db);
  let n = 0;
  db.prepare = (sql: string) => {
    if (/^\s*select/i.test(sql)) n += 1;
    return original(sql);
  };
  return {
    count: () => n,
    stop: () => {
      db.prepare = original;
    },
  };
}

async function setupWithOther() {
  const base = await setup();
  const harnessOther = base.browser();
  await base.signIn(harnessOther, "sam@example.com");
  return { ...base, harnessOther };
}
