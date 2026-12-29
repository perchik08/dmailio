import test from "node:test";
import assert from "node:assert/strict";
import { editDraft, recoveredFields } from "../public/campaign-draft.js";

test("draft edits survive a failed save and reload, including a revert during a pending write", async () => {
  const data = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key) => data.get(key) ?? null,
      setItem: (key, value) => data.set(key, value),
      removeItem: (key) => data.delete(key),
    },
  });
  try {
    const campaign = { id: "example", name: "Начало" };
    const failed = editDraft(
      campaign,
      async () => {
        throw Error("Нет сети");
      },
      () => {},
    );
    campaign.name = "После ввода";
    failed.capture(campaign);
    assert.equal(await failed.flush(), false);
    assert.deepEqual(recoveredFields(campaign.id), { name: campaign.name });

    const reopened = { id: campaign.id, name: "Начало" };
    let acknowledge;
    const writes = [];
    const editor = editDraft(
      reopened,
      async (_id, patch) => {
        writes.push(patch);
        if (writes.length === 1)
          await new Promise((resolve) => {
            acknowledge = resolve;
          });
      },
      () => {},
    );
    assert.equal(reopened.name, campaign.name);
    const pending = editor.flush();
    reopened.name = "Начало";
    editor.capture(reopened);
    assert.deepEqual(recoveredFields(campaign.id), { name: "Начало" });
    acknowledge();
    await pending;
    assert.equal(await editor.flush(), true);
    assert.deepEqual(writes, [{ name: campaign.name }, { name: "Начало" }]);
    assert.equal(data.size, 0);
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
  }
});

test("variant PATCH does not trigger a redundant steps write or swallow later edits", async () => {
  const campaign = {
    id: "ab",
    name: "Draft",
    steps: [
      {
        variants: [
          { id: "A", enabled: true },
          { id: "B", enabled: true },
        ],
      },
    ],
  };
  const writes = [];
  const draft = editDraft(
    campaign,
    async (_, patch) => writes.push(patch),
    () => {},
  );
  campaign.steps[0].variants[1].enabled = false;
  draft.acceptSavedSteps(campaign.steps);
  campaign.name = "Changed";
  draft.capture(campaign);
  await draft.flush();
  assert.deepEqual(writes, [{ name: "Changed" }]);
  campaign.steps[0].variants[0].subject = "New";
  draft.capture(campaign);
  draft.acceptSavedSteps(campaign.steps);
  await draft.flush();
  assert.deepEqual(writes[1], { steps: campaign.steps });
});
