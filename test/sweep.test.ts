import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { DavClient } from "../src/dav/client.js";
import { Session } from "../src/dav/discovery.js";
import { createContext, handleCreate, handleGroups, handleList } from "../src/tools/handlers.js";
import { parseContact } from "../src/vcard/contact.js";
import { matchesContact } from "../src/vcard/search.js";
import { FakeICloud, groupCard, vcard } from "./helpers/fake-icloud.js";

function context(fake: FakeICloud, fetch = fake.fetch, maxContacts = 10_000) {
  const ctx = createContext(new Session(new DavClient({ serverUrl: fake.root, username: fake.username, password: fake.password, fetch })), {
    appleId: fake.username, appPassword: fake.password, serverUrl: fake.root,
    readOnly: false, groups: [], defaultLimit: 25, maxContacts,
  });
  ctx.store.opts.minRefreshIntervalMs = 0;
  return ctx;
}

describe("follow-up regressions", () => {
  it.each(["", "---", "CALL-DESK"])("does not match a digitless phone (%j)", (value) => {
    const contact = parseContact(vcard({ uid: "contact", given: "Example", tels: [["other", value]] }), { readOnly: false });
    for (const field of ["phone", "any"] as const) expect(matchesContact(contact, "5550123", field)).toBe(false);
  });

  it("counts distinct resources when refreshing updates at maxContacts", async () => {
    const fake = new FakeICloud();
    fake.seed("one.vcf", vcard({ uid: "one", given: "Before" }));
    const ctx = context(fake, fake.fetch, 1);
    await handleList(ctx, {});
    fake.seed("one.vcf", vcard({ uid: "one", given: "After" }));
    expect((await handleList(ctx, {})).contacts[0].fullName).toBe("After");
    fake.seed("two.vcf", vcard({ uid: "two", given: "Second" }));
    await expect(handleList(ctx, {})).rejects.toMatchObject({ code: "server_error" });
    expect(ctx.store.size).toBe(1);
    await ctx.session.client.delete(fake.cardUrl + "one.vcf");
    expect((await handleList(ctx, {})).contacts.map((c) => c.id)).toEqual(["two"]);
  });

  it.each(["sync-collection", "addressbook-multiget"])("discards a reset refresh delayed at %s", async (stage) => {
    const fake = new FakeICloud();
    fake.seed("one.vcf", vcard({ uid: "one", given: "First" }));
    fake.seed("two.vcf", vcard({ uid: "two", given: "Second" }));
    let delay = false;
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { reached = resolve; });
    const ctx = context(fake, async (url, init) => {
      const response = await fake.fetch(url, init);
      if (delay && init.method === "REPORT" && String(init.body).includes(stage)) {
        delay = false;
        reached();
        await gate;
      }
      return response;
    });
    await handleList(ctx, {});
    fake.seed("one.vcf", vcard({ uid: "one", given: "Changed" }));
    delay = true;
    const pending = ctx.store.refresh(true);
    await started;
    ctx.store.reset();
    release();
    await expect(pending).rejects.toMatchObject({ code: "server_error" });
    expect(ctx.store.size).toBe(0);
    ctx.store.opts.minRefreshIntervalMs = Number.MAX_SAFE_INTEGER;
    expect((await handleList(ctx, {})).contacts.map((c) => c.id).sort()).toEqual(["one", "two"]);
  });

  it.each(["sync-collection", "addressbook-multiget"])("keeps a fresh refresh after reset while an old %s settles", async (stage) => {
    const fake = new FakeICloud();
    fake.seed("one.vcf", vcard({ uid: "one", given: "First" }));
    fake.seed("two.vcf", vcard({ uid: "two", given: "Second" }));
    const releases: (() => void)[] = [];
    const gates = [0, 1].map(() => new Promise<void>((resolve) => { releases.push(resolve); }));
    let delayed = 0;
    let pause = false;
    const ctx = context(fake, async (url, init) => {
      const response = await fake.fetch(url, init);
      if (pause && init.method === "REPORT" && String(init.body).includes(stage)) {
        const index = delayed++;
        if (index < gates.length) await gates[index];
      }
      return response;
    });
    await handleList(ctx, {});
    fake.seed("one.vcf", vcard({ uid: "one", given: "Changed" }));
    pause = true;
    const old = ctx.store.refresh(true).catch((error) => error);
    const reads: Promise<unknown>[] = [];
    try {
      await vi.waitFor(() => expect(delayed).toBe(1));
      ctx.store.reset();
      const fresh = handleList(ctx, {});
      reads.push(fresh.catch((error) => error));
      await vi.waitFor(() => expect(delayed).toBe(2));
      releases[0]();
      expect(await old).toMatchObject({ code: "server_error" });
      const joined = handleList(ctx, {});
      reads.push(joined.catch((error) => error));
      // A cleared newer promise would cause a third REPORT here.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(delayed).toBe(2);
      releases[1]();
      for (const read of [fresh, joined]) {
        expect((await read).contacts.map((c) => c.id).sort()).toEqual(["one", "two"]);
      }
    } finally {
      for (const release of releases) release();
      await Promise.all([old, ...reads]);
    }
  });

  it("drops a deleted group from a tokenless cache after a conflict-retried add", async () => {
    const fake = new FakeICloud();
    const href = fake.seed("group.vcf", groupCard("group", "Example", []));
    fake.seed("target.vcf", vcard({ uid: "target", given: "Target" }));
    const ctx = context(fake);
    await handleList(ctx, {});
    ctx.store.opts.minRefreshIntervalMs = Number.MAX_SAFE_INTEGER;
    // Make the cached ETag stale so add takes its conflict retry path.
    fake.seed("group.vcf", groupCard("group", "Example", ["unrelated"]));
    await handleGroups(ctx, { action: "add", group: "group", contactIds: ["target"] });
    expect(fake.log.filter((r) => r.method === "PUT")).toHaveLength(2);
    expect(ctx.store.byHref(href)?.group?.memberIds).toEqual(["unrelated", "target"]);
    await ctx.session.client.delete(href);
    expect(await handleGroups(ctx, { action: "list" })).toEqual({ count: 0, groups: [] });
    expect(ctx.store.byHref(href)).toBeUndefined();
    expect((await handleList(ctx, {})).contacts.map((c) => c.id)).toEqual(["target"]);
  });

  it("coalesces reads into the full sync after an expired token", async () => {
    const fake = new FakeICloud();
    fake.seed("one.vcf", vcard({ uid: "one", given: "First" }));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let recovering = false;
    let fullListings = 0;
    const ctx = context(fake, async (url, init) => {
      const response = await fake.fetch(url, init);
      if (recovering && init.method === "REPORT" && String(init.body).includes("sync-collection") && response.status === 207) {
        fullListings++;
        await gate;
      }
      return response;
    });
    await handleList(ctx, {});
    fake.seed("two.vcf", vcard({ uid: "two", given: "Second" }));
    fake.expireTokenOnce = true;
    recovering = true;
    const first = ctx.store.refresh(true);
    const settledFirst = first.catch((error) => error);
    let second: Promise<void> | undefined;
    try {
      await vi.waitFor(() => expect(fullListings).toBe(1));
      second = ctx.store.refresh(true);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fullListings).toBe(1);
      release();
      await Promise.all([first, second]);
      expect(ctx.store.contacts().map((e) => e.contact!.id).sort()).toEqual(["one", "two"]);
      expect(fullListings).toBe(1);
    } finally {
      release();
      await Promise.allSettled([settledFirst, second]);
    }
  });

  it.each(["add", "remove"] as const)("confirms the complete membership written by %s, including conflict retries", async (action) => {
    for (const conflict of [false, true]) {
      for (const mismatch of ["missing", "extra"] as const) {
        const fake = new FakeICloud();
        const href = fake.seed("group.vcf", groupCard("group", "Example", ["unrelated", "target"]));
        fake.seed("target.vcf", vcard({ uid: "target", given: "Target" }));
        let writes = 0;
        const ctx = context(fake, async (url, init) => {
          if (init.method === "PUT") {
            writes++;
            if (conflict && writes === 1) {
              fake.seed("group.vcf", groupCard("group", "Example", ["unrelated", "target", "concurrent"]));
              return new Response(null, { status: 412 });
            }
          }
          if (init.method === "GET" && url === href && writes === (conflict ? 2 : 1)) {
            const members = action === "add" ? ["target"] : [];
            if (conflict && mismatch === "missing") members.push("unrelated");
            if (mismatch === "extra") members.push("unrelated", ...(conflict ? ["concurrent"] : []), "unexpected");
            return new Response(groupCard("group", "Example", members));
          }
          return fake.fetch(url, init);
        });
        await expect(handleGroups(ctx, { action, group: "group", contactIds: ["target"] })).rejects.toMatchObject({ code: "write_unconfirmed" });
        expect(writes).toBe(conflict ? 2 : 1);
        expect(ctx.store.size).toBe(0);
      }
    }
  });

  it.each(["contact", "group"] as const)("marks acknowledged %s creates unconfirmed when readback is not trustworthy", async (kind) => {
    for (const result of ["missing", "malformed", "wrong-uid", "wrong-kind"] as const) {
      const fake = new FakeICloud();
      fake.seed("existing.vcf", vcard({ uid: "existing", given: "Existing" }));
      const ctx = context(fake, async (url, init) => {
        if (init.method !== "GET") return fake.fetch(url, init);
        if (result === "missing") return new Response(null, { status: 404 });
        const uid = url.split("/").pop()!.replace(/\.vcf$/, "");
        const text = result === "malformed" ? "invalid" : result === "wrong-kind"
          ? kind === "contact" ? groupCard(uid, "Example", []) : vcard({ uid, given: "Example" })
          : kind === "contact" ? vcard({ uid: "different", given: "Example" }) : groupCard("different", "Example", []);
        return new Response(text, { status: 200 });
      });
      const op = kind === "contact" ? handleCreate(ctx, { givenName: "Example" }) : handleGroups(ctx, { action: "create", name: "Example" });
      const error = await op.catch((e) => e);
      const writes = fake.log.filter((r) => r.method === "PUT");
      expect(writes).toHaveLength(1);
      const uid = writes[0].url.split("/").pop()!.replace(/\.vcf$/, "");
      expect(fake.objects.has(writes[0].url)).toBe(true);
      expect(error).toMatchObject({ code: "write_unconfirmed", message: expect.stringContaining(uid) });
      expect(ctx.store.size).toBe(0);
    }
  });

  it.each(["add", "remove", "delete"] as const)("refreshes unusable group ETags before %s", async (action) => {
    for (const etag of [undefined, 'W/"weak"', "*", '"one", "two"']) {
      const fake = new FakeICloud();
      const href = fake.seed("group.vcf", groupCard("group", "Example", []));
      fake.seed("contact.vcf", vcard({ uid: "contact", given: "Example" }));
      const ctx = context(fake);
      await handleList(ctx, {});
      ctx.store.opts.minRefreshIntervalMs = Number.MAX_SAFE_INTEGER;
      ctx.store.upsertLocal(href, etag, fake.objects.get(href)!.text);
      const expected = fake.objects.get(href)!.etag;
      await handleGroups(ctx, { action, group: "group", contactIds: ["contact"] });
      const mutation = fake.log.find((r) => r.method === (action === "delete" ? "DELETE" : "PUT"));
      expect(mutation?.headers["if-match"]).toBe(expected);
      expect(fake.log.some((r) => r.method === "GET" && r.url === href)).toBe(true);
    }
  });

  it.each(["add", "remove", "delete"] as const)("refuses %s when a fresh group has no usable ETag or changed identity", async (action) => {
    for (const result of ["weak", "missing", "contact", "different"] as const) {
      const fake = new FakeICloud();
      const href = fake.seed("group.vcf", groupCard("group", "Example", []));
      fake.seed("contact.vcf", vcard({ uid: "contact", given: "Example" }));
      const ctx = context(fake, async (url, init) => {
        if (init.method !== "GET" || url !== href) return fake.fetch(url, init);
        return new Response(result === "contact" ? vcard({ uid: "group", given: "Example" }) : groupCard(result === "different" ? "other" : "group", "Example", []), {
          headers: result === "missing" ? {} : { ETag: result === "weak" ? 'W/"weak"' : '"fresh"' },
        });
      });
      await handleList(ctx, {});
      ctx.store.opts.minRefreshIntervalMs = Number.MAX_SAFE_INTEGER;
      ctx.store.upsertLocal(href, undefined, fake.objects.get(href)!.text);
      await expect(handleGroups(ctx, { action, group: "group", contactIds: ["contact"] })).rejects.toMatchObject({ code: "conflict" });
      expect(fake.log.filter((r) => r.method === "PUT" || r.method === "DELETE")).toHaveLength(0);
      expect(ctx.store.size).toBe(0);
    }
  });

  it.each(["add", "remove"] as const)("invalidates group cache after an uncertain initial %s PUT", async (action) => {
    const fake = new FakeICloud();
    const href = fake.seed("group.vcf", groupCard("group", "Example", []));
    fake.seed("contact.vcf", vcard({ uid: "contact", given: "Example" }));
    let writes = 0;
    const ctx = context(fake, async (url, init) => {
      if (init.method === "PUT") {
        writes++;
        await fake.fetch(url, init);
        throw new TypeError("Connection lost");
      }
      return fake.fetch(url, init);
    });
    await expect(handleGroups(ctx, { action, group: "group", contactIds: ["contact"] })).rejects.toMatchObject({ code: "write_unconfirmed" });
    expect(writes).toBe(1);
    expect(fake.objects.has(href)).toBe(true);
    expect(ctx.store.size).toBe(0);
  });

  it.each(["add", "remove"] as const)("rejects untrustworthy group readback after %s", async (action) => {
    for (const result of ["missing", "malformed", "contact", "different", "wrong-membership", "truncated"] as const) {
      const fake = new FakeICloud();
      const href = fake.seed("group.vcf", groupCard("group", "Example", []));
      fake.seed("contact.vcf", vcard({ uid: "contact", given: "Example" }));
      fake.seed("second.vcf", vcard({ uid: "second", given: "Second" }));
      const ctx = context(fake, async (url, init) => {
        if (init.method !== "GET" || url !== href) return fake.fetch(url, init);
        if (result === "missing") return new Response(null, { status: 404 });
        return new Response(result === "truncated" ? groupCard("group", "Example", []).replace("END:VCARD", "") : result === "malformed" ? "invalid" : result === "contact"
          ? vcard({ uid: "group", given: "Example" }) : result === "wrong-membership" ? groupCard("group", "Example", action === "add" ? ["contact"] : ["second"])
          : groupCard("other", "Example", []));
      });
      await expect(handleGroups(ctx, { action, group: "group", contactIds: ["contact", "second"] })).rejects.toMatchObject({ code: "write_unconfirmed" });
      expect(fake.log.filter((r) => r.method === "PUT")).toHaveLength(1);
      expect(ctx.store.size).toBe(0);
    }
  });

  it.each(["weak", "contact", "different"] as const)("does not retry a conflicted group update against a %s readback", async (result) => {
    const fake = new FakeICloud();
    const href = fake.seed("group.vcf", groupCard("group", "Example", []));
    fake.seed("contact.vcf", vcard({ uid: "contact", given: "Example" }));
    let attempts = 0;
    const ctx = context(fake, async (url, init) => {
      if (init.method === "PUT") { attempts++; return new Response(null, { status: 412 }); }
      if (init.method === "GET" && url === href) return new Response(result === "contact" ? vcard({ uid: "group", given: "Example" }) : groupCard(result === "different" ? "other" : "group", "Example", []), { headers: { ETag: result === "weak" ? 'W/"weak"' : '"fresh"' } });
      return fake.fetch(url, init);
    });
    await expect(handleGroups(ctx, { action: "add", group: "group", contactIds: ["contact"] })).rejects.toMatchObject({ code: "conflict" });
    expect(attempts).toBe(1);
    expect(ctx.store.size).toBe(0);
  });

  it.each(["missing-etag", "conflict"] as const)("preserves fresh group members after %s", async (reason) => {
    const fake = new FakeICloud();
    const href = fake.seed("group.vcf", groupCard("group", "Example", []));
    fake.seed("first.vcf", vcard({ uid: "first", given: "First" }));
    fake.seed("second.vcf", vcard({ uid: "second", given: "Second" }));
    const ctx = context(fake);
    await handleList(ctx, {});
    ctx.store.opts.minRefreshIntervalMs = Number.MAX_SAFE_INTEGER;
    if (reason === "missing-etag") ctx.store.upsertLocal(href, undefined, fake.objects.get(href)!.text);
    fake.seed("group.vcf", groupCard("group", "Example", ["first"]));
    await handleGroups(ctx, { action: "add", group: "group", contactIds: ["second"] });
    expect(ctx.store.byHref(href)?.group?.memberIds).toEqual(["first", "second"]);
    const writes = fake.log.filter((r) => r.method === "PUT");
    expect(writes).toHaveLength(reason === "conflict" ? 2 : 1);
    expect(writes.every((r) => r.headers["if-match"]?.startsWith('"'))).toBe(true);
  });
});

describe("release and installation regressions", () => {
  it("keeps host compatibility metadata aligned with the npm peer range", () => {
    const manifest = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
    const peerRange = manifest.peerDependencies.openclaw;
    expect(peerRange).toBe("^2026.6.5");
    const minimum = peerRange.slice(1);
    const nextMajor = Number(minimum.split(".")[0]) + 1;
    const supportedRange = `>=${minimum} <${nextMajor}.0.0`;
    expect(manifest.openclaw.compat.pluginApi).toBe(supportedRange);
    expect(manifest.openclaw.compat.minGatewayVersion).toBe(minimum);
    // The installer accepts a single floor; compat.pluginApi carries the upper bound.
    expect(manifest.openclaw.install.minHostVersion).toBe(`>=${minimum}`);
  });

  function fixture() {
    const root = mkdtempSync(join(tmpdir(), "contacts-version-test-"));
    mkdirSync(join(root, "scripts"));
    copyFileSync(resolve("scripts/check-versions.sh"), join(root, "scripts/check-versions.sh"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ version: "1.2.3" }));
    writeFileSync(join(root, "marketplace.json"), JSON.stringify({ plugins: [{ version: "1.2.3" }] }));
    writeFileSync(join(root, "openclaw.plugin.json"), JSON.stringify({ version: "1.2.3" }));
    return root;
  }
  const check = (root: string, ...args: string[]) => spawnSync("bash", [join(root, "scripts/check-versions.sh"), ...args], { encoding: "utf8" });

  it.each([undefined, null, "", 123, {}, []])("rejects invalid version fields (%j)", (version) => {
    const root = fixture();
    for (const file of ["package.json", "marketplace.json", "openclaw.plugin.json"]) {
      writeFileSync(join(root, file), JSON.stringify(file === "marketplace.json" ? { plugins: [{ version }] } : { version }));
    }
    expect(check(root).status).not.toBe(0);
    expect(check(root).stderr).toContain("package.json");
  });

  it.each(["package.json", "marketplace.json", "openclaw.plugin.json"])("identifies the invalid version source %s", (file) => {
    const root = fixture();
    writeFileSync(join(root, file), "{}");
    expect(check(root).status).not.toBe(0);
    expect(check(root).stderr).toContain(file);
  });

  it("checks tags against committed versions without modifying manifests", () => {
    const root = fixture();
    expect(check(root, "v1.2.3").status).toBe(0);
    const mismatch = check(root, "v9.9.9");
    expect(mismatch.status).not.toBe(0);
    expect(mismatch.stderr).toMatch(/tag.*match/i);
    expect(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version).toBe("1.2.3");
    const workflow = readFileSync(resolve(".github/workflows/publish-clawhub.yml"), "utf8");
    expect(workflow).toContain('scripts/check-versions.sh "$GITHUB_REF_NAME"');
    expect(workflow.indexOf("scripts/check-versions.sh")).toBeLessThan(workflow.indexOf("npm run build"));
    expect(workflow).not.toContain("writeFileSync");
    const install = workflow.indexOf("npm ci");
    const build = workflow.indexOf("npm run build");
    const login = workflow.indexOf("clawhub login");
    for (const step of [install, build, login]) expect(step).toBeGreaterThanOrEqual(0);
    expect(install).toBeLessThan(build);
    expect(build).toBeLessThan(login);
  });

  it("uses the tested Node major for the ClawHub publishing build", () => {
    const workflowMajor = (file: string) => readFileSync(resolve(".github/workflows", file), "utf8").match(/node-version:\s*(\d+)/)?.[1];
    const ciMajor = workflowMajor("ci.yml");
    expect(ciMajor).toBeDefined();
    expect(workflowMajor("publish-clawhub.yml")).toBe(ciMajor);
  });

  it.each(["ci.yml", "plugin-inspector.yml"])("requires reproducible dependency installation in %s", (file) => {
    expect(readFileSync(resolve(".github/workflows", file), "utf8")).toContain("run: npm ci");
    expect(readFileSync(resolve(".gitignore"), "utf8").split("\n")).not.toContain("package-lock.json");
    const manifest = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
    const lock = JSON.parse(readFileSync(resolve("package-lock.json"), "utf8"));
    for (const key of ["dependencies", "devDependencies", "peerDependencies"]) expect(lock.packages[""][key]).toEqual(manifest[key]);
  });
});
