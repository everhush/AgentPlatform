import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  UnsupportedCapabilityError,
  platformCapabilities,
  requireCapability,
  supports,
} from "../src/chat/capabilities.ts";
import { shouldRespond } from "../src/chat/mention-policy.ts";

test("every platform records every capability with a note", () => {
  for (const set of Object.values(platformCapabilities)) {
    for (const record of Object.values(set)) assert.ok(record.note.length > 0);
  }
});

test("WhatsApp reports groups, edits and mentions as unsupported with an explicit error", () => {
  assert.equal(supports("whatsapp", "groups"), false);
  assert.throws(() => requireCapability("whatsapp", "edits"), UnsupportedCapabilityError);
  assert.throws(() => requireCapability("whatsapp", "outboundInitiation"), /24 hours/);
  assert.doesNotThrow(() => requireCapability("discord", "groups"));
});

test("mention policy", () => {
  const group = { isDirectMessage: false, isMention: false, isReplyToBot: false };
  assert.equal(shouldRespond({ ...group, isDirectMessage: true }, true), true);
  assert.equal(shouldRespond(group, true), false);
  assert.equal(shouldRespond({ ...group, isMention: true }, true), true);
  assert.equal(shouldRespond({ ...group, isReplyToBot: true }, true), true);
  assert.equal(shouldRespond(group, false), true);
});
