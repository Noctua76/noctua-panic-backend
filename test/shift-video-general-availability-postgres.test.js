"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { Pool } = require("pg");

const databaseUrl = process.env.TEST_DATABASE_URL;
const migration = readFileSync(path.join(__dirname,
  "../database/2026-12-16-shift-video-general-availability.sql"), "utf8");

test("video policy rollout grants defaults only to operational companies", { skip: !databaseUrl }, async t => {
  assert.ok(["127.0.0.1", "localhost", "::1"].includes(new URL(databaseUrl).hostname));
  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  const schema = `video_ga_${process.pid}_${Date.now()}`;
  t.after(async () => {
    try { await client.query("ROLLBACK"); }
    finally { client.release(); await pool.end(); }
  });
  await client.query(`
    BEGIN;
    CREATE SCHEMA ${schema};
    SET LOCAL search_path TO ${schema};
    CREATE TABLE companies (id integer PRIMARY KEY, status text NOT NULL);
    CREATE TABLE shift_report_video_policies (
      company_id integer PRIMARY KEY REFERENCES companies(id),
      enabled boolean NOT NULL DEFAULT false,
      live_enabled boolean NOT NULL DEFAULT true,
      audio_enabled boolean NOT NULL DEFAULT false,
      voice_enabled boolean NOT NULL DEFAULT false,
      max_duration_seconds integer NOT NULL DEFAULT 120,
      max_bytes integer NOT NULL DEFAULT 33554432,
      retention_days integer NOT NULL DEFAULT 7,
      reason text NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    INSERT INTO companies VALUES (1,'active'), (2,'pilot'), (3,'inactive'), (4,'active'), (5,'inactive');
    INSERT INTO shift_report_video_policies VALUES
      (1,true,true,true,true,110,16777216,7,'Existing enabled policy','2026-12-01T10:00:00Z'),
      (4,false,false,false,false,80,8388608,5,'Existing scoped limits','2026-12-01T10:00:00Z'),
      (5,false,false,false,false,70,4194304,1,'Inactive policy','2026-12-01T10:00:00Z');
  `);
  const policy = async id => (await client.query(
    "SELECT * FROM shift_report_video_policies WHERE company_id=$1", [id])).rows[0];
  const enabled = row => [row.enabled, row.live_enabled, row.audio_enabled, row.voice_enabled];
  const original = await policy(1);
  const inactive = await policy(5);
  await client.query(migration);

  await t.test("existing active and pilot policies are enabled without changing custom limits or the already enabled policy", async () => {
    assert.deepEqual(await policy(1), original);
    const pilot = await policy(2);
    assert.deepEqual(enabled(pilot), [true, true, true, true]);
    assert.deepEqual([pilot.max_duration_seconds, pilot.max_bytes, pilot.retention_days], [120, 33554432, 1]);
    const previouslyDisabled = await policy(4);
    assert.deepEqual(enabled(previouslyDisabled), [true, true, true, true]);
    assert.deepEqual([previouslyDisabled.max_duration_seconds, previouslyDisabled.max_bytes,
      previouslyDisabled.retention_days, previouslyDisabled.reason], [80, 8388608, 5, "Existing scoped limits"]);
  });

  await t.test("inactive tenants retain their existing policy or lack of a policy", async () => {
    assert.equal(await policy(3), undefined);
    assert.deepEqual(await policy(5), inactive);
  });

  await t.test("new companies get defaults in the creation transaction only when operational", async () => {
    await client.query("SAVEPOINT onboarding");
    await client.query("INSERT INTO companies VALUES (6,'active'), (7,'pilot'), (8,'inactive')");
    assert.deepEqual(enabled(await policy(6)), [true, true, true, true]);
    assert.deepEqual(enabled(await policy(7)), [true, true, true, true]);
    assert.equal(await policy(8), undefined);
    await client.query("ROLLBACK TO SAVEPOINT onboarding");
    assert.equal(await policy(6), undefined);
    assert.equal(await policy(7), undefined);
  });

  await t.test("reactivation provisions a missing policy and preserves a later explicit opt-out", async () => {
    await client.query("UPDATE companies SET status='active' WHERE id IN (3,5)");
    assert.deepEqual(enabled(await policy(3)), [true, true, true, true]);
    assert.deepEqual(await policy(5), inactive);
    await client.query("UPDATE shift_report_video_policies SET enabled=false WHERE company_id=3");
    await client.query("UPDATE companies SET status='pilot' WHERE id=3");
    assert.equal((await policy(3)).enabled, false);
  });
});
