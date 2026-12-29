const fields = [
  "name",
  "steps",
  "mailboxIds",
  "schedule",
  "dailyLimit",
  "trackOpens",
  "trackClicks",
];
const keyFor = (id) => "dmailio.campaign-draft." + id;

export function recoveredFields(id) {
  try {
    return JSON.parse(localStorage.getItem(keyFor(id))) || {};
  } catch {
    return {};
  }
}

export function editDraft(campaign, send, report) {
  const { id } = campaign;
  const snapshot = (model) =>
    Object.fromEntries(
      fields.map((field) => [field, JSON.stringify(model[field])]),
    );
  let saved = snapshot(campaign);
  const recovered = recoveredFields(id);
  Object.assign(campaign, recovered);
  let latest = snapshot(campaign);
  let timer, running, inFlight;
  let backup = JSON.stringify(recovered);
  let status = "Черновик сохранён";

  function changes(includeInFlight = false) {
    return Object.fromEntries(
      fields
        .filter(
          (field) =>
            latest[field] !== undefined &&
            (latest[field] !== saved[field] ||
              (includeInFlight &&
                inFlight &&
                latest[field] !== inFlight[field])),
        )
        .map((field) => [field, JSON.parse(latest[field])]),
    );
  }
  function inform(message) {
    status = message;
    report(id, message);
  }
  function retain(patch) {
    try {
      if (Object.keys(patch).length) {
        backup = JSON.stringify(patch);
        localStorage.setItem(keyFor(id), backup);
      } else if (localStorage.getItem(keyFor(id)) === backup) {
        localStorage.removeItem(keyFor(id));
      }
      return true;
    } catch {
      return false;
    }
  }
  async function sync() {
    let patch = changes();
    while (Object.keys(patch).length) {
      inFlight = latest;
      try {
        await send(id, patch);
      } catch (error) {
        inFlight = null;
        inform(
          (retain(changes())
            ? "Сохранено в этом браузере. "
            : "Не удалось сохранить. ") + error.message,
        );
        return false;
      }
      saved = inFlight;
      inFlight = null;
      patch = changes();
      retain(patch);
    }
    inform("Черновик сохранён");
    return true;
  }
  function flush() {
    clearTimeout(timer);
    if (!running)
      running = sync().finally(() => {
        running = null;
      });
    return running;
  }
  function schedule() {
    retain(changes(true));
    inform("Сохранение…");
    clearTimeout(timer);
    timer = setTimeout(flush, 650);
  }
  if (Object.keys(changes()).length) schedule();
  else retain({});
  return {
    id,
    flush,
    get status() {
      return status;
    },
    // A variant PATCH persists the change separately from draft autosave.
    acceptSavedSteps(steps) {
      if (latest.steps !== saved.steps || inFlight) return;
      latest.steps = saved.steps = JSON.stringify(steps);
    },
    capture(model) {
      const next = snapshot(model);
      if (fields.every((field) => next[field] === latest[field])) return;
      latest = next;
      schedule();
    },
  };
}
