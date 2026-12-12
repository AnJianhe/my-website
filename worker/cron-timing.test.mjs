import { test } from "node:test";
import assert from "node:assert/strict";
import { isFourHourSlot } from "./cron-timing.js";
test("runs exactly once per four-hour slot", () => {
 const start = Date.UTC(2026,11,12);
 assert.deepEqual(Array.from({length:96},(_,i)=>start+i*900000).filter(isFourHourSlot).map(t=>new Date(t).getUTCHours()),[0,4,8,12,16,20]);
 assert.equal(isFourHourSlot(undefined),false);
});