export function mountSequencePreview(
  output,
  steps,
  selectedStep,
  lead,
  fetchMail,
) {
  const details = document.createElement("details");
  details.id = "sequence-preview";
  details.className = "draft-tool";
  details.innerHTML =
    '<summary>Вся цепочка для получателя</summary><p role="status"></p><ol></ol>';
  output.before(details);
  const status = details.querySelector("[role=status]");
  const list = details.querySelector("ol");
  let revision = 0;
  let selectedMail;
  async function show() {
    const request = ++revision;
    list.replaceChildren();
    if (!details.open || !selectedMail) return;
    const address = lead.selectedOptions[0].text;
    status.textContent = "Собираем цепочку для " + address + "…";
    for (const [index, letter] of steps.entries()) {
      const item = document.createElement("li");
      const timing = document.createElement("small");
      timing.textContent =
        "Письмо " +
        (index + 1) +
        (index
          ? " · Через " +
            letter.delay +
            " " +
            dayUnit(letter.delay) +
            " после предыдущего"
          : " · Начало цепочки");
      item.append(timing);
      try {
        const mail = await (index === selectedStep
          ? selectedMail
          : fetchMail(lead.value, index));
        const subject = document.createElement("strong");
        const body = document.createElement("p");
        subject.textContent = mail.subject || "Без темы";
        body.textContent = mail.plainText;
        item.append(subject, body);
      } catch (error) {
        const message = document.createElement("p");
        message.textContent = "Не удалось показать письмо. " + error.message;
        item.append(message);
      }
      if (request !== revision || !details.isConnected || !details.open) return;
      list.append(item);
    }
    status.textContent = address + " · Писем в цепочке: " + steps.length;
  }
  details.ontoggle = show;
  return (mail) => {
    selectedMail = mail;
    show();
  };
}

export function bindPreparedLetter(box, bodyEditor) {
  const subject = box.querySelector("#subject");
  const body = box.querySelector("#body");
  const details = document.createElement("details");
  details.id = "prepared-letter";
  details.className = "draft-tool";
  details.innerHTML = `<summary>Вставить письмо целиком</summary><label>Готовое письмо<textarea rows="5" placeholder="Тема: …"></textarea></label>
    <p class="hint">Первая строка станет темой. Остальные строки попадут в текст письма.</p><p role="status"></p><button type="button" disabled>Заполнить тему и текст</button>`;
  subject.closest("label").before(details);
  const note = details.querySelector("textarea");
  const button = details.querySelector("button");
  const status = details.querySelector("[role=status]");
  const syncVisibility = () => {
    details.hidden = Boolean(subject.value || body.value);
  };
  syncVisibility();
  box.addEventListener("input", syncVisibility);
  box.addEventListener("variantchange", syncVisibility);
  function parse() {
    const lines = note.value.trim().split(/\r?\n/);
    const title = lines
      .shift()
      .replace(/^(?:тема|subject)\s*:\s*/iu, "")
      .trim();
    return { title, text: lines.join("\n").trim() };
  }
  note.oninput = () => {
    const { title, text } = parse();
    const valid = title && title.length <= 998 && text && text.length <= 100000;
    button.disabled = !valid;
    status.textContent = !note.value.trim()
      ? ""
      : valid
        ? `Тема: ${title}`
        : title.length > 998
          ? "Сократите тему до 998 символов."
          : text.length > 100000
            ? "Сократите текст до 100 000 символов."
            : "Нужны тема и текст с новой строки.";
  };
  button.onclick = () => {
    if (subject.value || body.value || button.disabled) return;
    const { title, text } = parse();
    subject.value = title;
    subject.dispatchEvent(new Event("input", { bubbles: true }));
    bodyEditor.insertText(text);
    bodyEditor.focus();
    details.open = false;
    note.value = "";
    note.oninput();
  };
}

export function bindOptionalVariable(box, variables, insert) {
  const panel = document.createElement("details");
  panel.className = "draft-tool";
  panel.id = "optional-variable";
  panel.innerHTML = `<summary>Вставить переменную с запасным текстом</summary><form>
    <label>Переменная получателя<input name="field" list="optional-fields" maxlength="64" required placeholder="Например, Событие"></label><datalist id="optional-fields"></datalist>
    <label>Текст для пустой ячейки<input name="fallback" maxlength="240" required></label>
    <button>Вставить в текст письма</button><p role="status"></p></form>`;
  box.querySelector("[data-variable]").parentElement.after(panel);
  const form = panel.querySelector("form"),
    fields = panel.querySelector("datalist");
  const allowed = (value) =>
    /^[\p{L}\p{N}_][\p{L}\p{N} _.\-]{0,63}$/u.test(value) &&
    !/ Отправителя$/i.test(value);
  for (const name of variables.filter(allowed)) fields.append(new Option(name));
  form.onsubmit = (event) => {
    event.preventDefault();
    const field = form.elements.field.value.trim(),
      value = form.elements.fallback.value.trim();
    if (!allowed(field) || !value || /[{}<>\r\n]/.test(value)) {
      form.querySelector("[role=status]").textContent =
        "Введите название поля получателя и запасной текст без фигурных и угловых скобок.";
      return;
    }
    panel.open = false;
    insert("{{" + field + " ?? " + value + "}}");
    form.reset();
    form.querySelector("[role=status]").textContent = "";
  };
}

export function dayUnit(days) {
  const lastTwo = days % 100;
  if (lastTwo >= 11 && lastTwo <= 14) return "дней";
  if (days % 10 === 1) return "день";
  if (days % 10 >= 2 && days % 10 <= 4) return "дня";
  return "дней";
}

export function updateSequenceDelay(steps, index, rawValue) {
  const days = Number(rawValue);
  if (
    !Number.isInteger(index) ||
    index < 1 ||
    index >= steps.length ||
    !Number.isInteger(days) ||
    days < 0 ||
    days > 365
  )
    return false;
  steps[index].delay = days;
  return true;
}

export function moveSequenceStep(steps, from, to) {
  if (
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    !steps[from] ||
    !steps[to] ||
    from === to
  )
    return steps;
  let inherited = "";
  const letters = steps.map((step) => {
    inherited = step.subject || inherited;
    return { step, subject: inherited };
  });
  const [moved] = letters.splice(from, 1);
  letters.splice(to, 0, moved);
  let previous = "";
  return letters.map(({ step, subject }, index) => {
    // Keep an inherited subject explicit only when the new predecessor would change it.
    const stored = step.subject || (previous === subject ? "" : subject);
    previous = stored || previous;
    const movedStep = {
      ...step,
      subject: stored,
      delay: index ? steps[index].delay : 0,
    };
    if (hasVariants(step)) {
      movedStep.variants = step.variants.map((v) => ({
        ...v,
        subject: v.subject || (stored && !step.subject ? stored : ""),
      }));
      selectVariant(movedStep, selectedLetter(step).id);
      syncLetter(movedStep);
    }
    return movedStep;
  });
}

const MINUTE_MS = 60_000;
const DAY_MS = 1440 * MINUTE_MS;

function parseTimeOfDay(value) {
  if (typeof value !== "string" || !/^\d{2}:\d{2}$/.test(value))
    throw new Error("Проверьте время рабочего окна");
  const [hours, minutes] = value.split(":").map(Number);
  if (hours > 23 || minutes > 59)
    throw new Error("Проверьте время рабочего окна");
  return (60 * hours + minutes) * MINUTE_MS;
}

// Express a real instant on a UTC-shaped axis of the campaign's local clock.
function localClock(zone) {
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  return (instant) => {
    const parts = Object.fromEntries(
      format.formatToParts(instant).map((part) => [part.type, part.value]),
    );
    const wall = new Date(0);
    wall.setUTCFullYear(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
    );
    wall.setUTCHours(Number(parts.hour), Number(parts.minute));
    return wall.getTime();
  };
}

export function scheduleCalendar(steps, schedule, date) {
  if (!Array.isArray(schedule?.days) || !schedule.days.length)
    throw new Error("Выберите хотя бы один рабочий день в настройках");
  const start = parseTimeOfDay(schedule.start);
  const end = parseTimeOfDay(schedule.end);
  if (end <= start)
    throw new Error("Конец окна отправки должен быть позже начала");
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date))
    throw new Error("Выберите дату начала");
  const firstDay = Date.parse(date + "T00:00:00Z");
  if (
    !Number.isFinite(firstDay) ||
    new Date(firstDay).toISOString().slice(0, 10) !== date
  )
    throw new Error("Проверьте дату начала");
  const clock = localClock(schedule.timezone);
  const interval = Math.max(1, Number(schedule.interval) || 1);
  function nextWindow(from) {
    let time = from;
    while (time <= from + 16 * DAY_MS) {
      const wall = clock(time);
      let midnight = Math.max(firstDay, Math.floor(wall / DAY_MS) * DAY_MS);
      if (wall >= midnight + end) midnight += DAY_MS;
      while (!schedule.days.includes(new Date(midnight).getUTCDay()))
        midnight += DAY_MS;
      const wait = Math.max(0, midnight + start - wall);
      if (!wait) return time;
      // Do not jump over a repeated or missing local hour when advancing to opening time.
      let high = time + Math.min(wait, 6 * 60 * MINUTE_MS);
      if (clock(high) - wall !== high - time) {
        let low = time;
        while (high - low > MINUTE_MS) {
          const mid =
            low + Math.floor((high - low) / (2 * MINUTE_MS)) * MINUTE_MS;
          if (clock(mid) - wall === mid - time) low = mid;
          else high = mid;
        }
      }
      time = high;
    }
    throw new Error("Не удалось найти рабочее окно для выбранной даты");
  }
  let previous;
  const entries = steps.map((step, index) => {
    const delayDays = Math.max(0, Number(step.delay) || 0);
    const due = index
      ? previous + Math.max(delayDays * DAY_MS, interval * MINUTE_MS)
      : firstDay - DAY_MS;
    const instant = nextWindow(due);
    const moved = index
      ? instant > due
      : Math.floor(clock(instant) / DAY_MS) * DAY_MS > firstDay;
    previous = instant;
    return { step: index + 1, at: new Date(instant).toISOString(), moved };
  });
  return {
    entries,
    timezone: schedule.timezone,
    start: schedule.start,
    end: schedule.end,
  };
}

export function mountScheduleCalendar(box, getSteps, schedule) {
  const panel = document.createElement("details");
  panel.id = "sequence-calendar";
  panel.className = "draft-disclosure";
  panel.innerHTML = `<summary>Календарь касаний</summary><div class="disclosure-body">
    <label>Предполагаемая дата старта<input type="date" required></label>
    <p role="status" class="hint"></p><ol></ol>
    <p class="hint">Расчёт для одного контакта. Очередь и лимиты ящика могут сдвинуть фактическую отправку.</p></div>`;
  box.querySelector(".steps aside").append(panel);
  const date = panel.querySelector("input");
  const list = panel.querySelector("ol");
  const note = panel.querySelector("[role=status]");
  try {
    date.value = new Intl.DateTimeFormat("sv-SE", {
      timeZone: schedule.timezone,
    }).format(new Date());
  } catch {
    date.value = new Date().toISOString().slice(0, 10);
  }
  function render() {
    if (!panel.open) return;
    list.replaceChildren();
    if (!date.value) {
      note.textContent = "Выберите дату начала.";
      return;
    }
    try {
      const result = scheduleCalendar(getSteps(), schedule, date.value);
      const format = new Intl.DateTimeFormat("ru-RU", {
        timeZone: result.timezone,
        weekday: "short",
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      });
      for (const entry of result.entries) {
        const row = document.createElement("li");
        const name = document.createElement("strong");
        const time = document.createElement("time");
        name.textContent = "Письмо " + entry.step;
        time.dateTime = entry.at;
        time.textContent = format.format(new Date(entry.at));
        row.append(name, time);
        if (entry.moved) {
          const shifted = document.createElement("span");
          shifted.textContent = "Перенос к рабочему окну";
          row.append(shifted);
        }
        list.append(row);
      }
      note.textContent =
        result.timezone + " · " + result.start + "–" + result.end;
    } catch (error) {
      note.textContent = error.message;
    }
  }
  panel.ontoggle = render;
  date.oninput = date.onchange = render;
  box.querySelectorAll("[data-step-delay]").forEach((input) => {
    input.addEventListener("input", render);
    input.addEventListener("change", render);
  });
}

export function sidebarSubject(step, index, input) {
  const first = hasVariants(step) && step.variants.find((v) => v.enabled);
  const subject =
    first && first !== selectedLetter(step)
      ? first.subject
      : (input ?? (first || step).subject);
  const fallback = index ? "Тема предыдущего письма" : "Без темы";
  return (first ? first.id + ": " : "") + (subject || fallback);
}

export function renderSequenceSidebar(steps, selectedIndex, editable, escape) {
  return steps
    .map((step, index) => {
      const delay = Number(step.delay) || 0;
      const selected = index === selectedIndex;
      const number = index + 1;
      const title = sidebarSubject(step, index);
      const delayRow = index
        ? `<label class="step-delay"><span>Отправить через</span><input data-step-delay="${index}" aria-label="Задержка перед письмом ${number}, в днях" type="number" min="0" max="365" step="1" value="${escape(delay)}" ${editable ? "" : "disabled"}><span data-day-unit>${dayUnit(delay)}</span></label>`
        : "";
      const connector = index
        ? '<svg class="sequence-connector" aria-hidden="true" viewBox="0 0 22 26"><path d="M11 0 C11 9 17 15 11 26" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="4 3" stroke-linecap="round"/></svg>'
        : "";
      const move =
        selected && editable && steps.length > 1
          ? `<div class="step-move" role="group" aria-label="Порядок письма">
            <button type="button" data-move-step="-1" ${index ? "" : "disabled"}>Раньше</button>
            <button type="button" data-move-step="1" ${index < steps.length - 1 ? "" : "disabled"}>Позже</button></div><span class="step-move-status" role="status"></span>`
          : "";
      return `${connector}<div class="sequence-card${selected ? " selected" : ""}">${delayRow}
        <button type="button" class="sequence-open" data-step="${index}" aria-label="Письмо ${number}" aria-controls="sequence-editor" aria-pressed="${selected}">
          <span class="sequence-card-title"><span class="ui-icon ui-icon-envelope" aria-hidden="true"></span>Письмо ${number}${variantBadge(step)}<span class="sequence-arrow" aria-hidden="true">›</span></span>
          <span class="sequence-subject" title="${escape(title)}">${escape(title)}</span>
        </button>${move}</div>`;
    })
    .join("");
}

const selectedVariants = new WeakMap();

export function hasVariants(step) {
  return Array.isArray(step?.variants) && step.variants.length >= 2;
}

function variantBadge(step) {
  return hasVariants(step) ? '<span class="ab-badge">A/B</span>' : "";
}

export function selectVariant(step, id) {
  if (hasVariants(step) && step.variants.some((v) => v.id === id))
    selectedVariants.set(step, id);
}

export function selectedLetter(step) {
  if (!hasVariants(step)) return step;
  return (
    step.variants.find((v) => v.id === selectedVariants.get(step)) ||
    step.variants.find((v) => v.enabled) ||
    step.variants[0]
  );
}

function content({ subject, body, format }) {
  return { subject, body, format: format || "markdown" };
}

export function syncLetter(step) {
  const first = step.variants?.find((v) => v.enabled);
  if (first) Object.assign(step, content(first));
}

export function variantToggle(variants, variant, escape) {
  const last =
    variant.enabled && variants.filter((v) => v.enabled).length === 1;
  return `<button type="button" data-toggle-variant="${escape(variant.id)}" ${last ? 'disabled title="Оставьте хотя бы один активный вариант"' : ""}>${variant.enabled ? "Выключить" : "Включить"}</button>`;
}

export function mountVariants(
  box,
  step,
  editable,
  editor,
  readEditor,
  escape,
  notify,
) {
  if (!editable && !hasVariants(step)) return;
  const bar = box.querySelector(".ab-variants-bar");
  const subject = box.querySelector("#subject");
  const fieldset = box.querySelector("#sequence-editor fieldset");
  const title = box.querySelector(
    ".sequence-card.selected .sequence-card-title",
  );
  function draw() {
    title.querySelector(".ab-badge")?.remove();
    title
      .querySelector(".sequence-arrow")
      .insertAdjacentHTML("beforebegin", variantBadge(step));
    if (!hasVariants(step)) {
      bar.innerHTML =
        '<button type="button" data-add>+ Добавить вариант B (A/B-тест)</button>';
      return;
    }
    const letter = selectedLetter(step);
    selectedVariants.set(step, letter.id);
    bar.innerHTML = `<div class="ab-options" role="group" aria-label="Вариант письма">${step.variants
      .map(
        (v) =>
          `<button type="button" data-variant="${escape(v.id)}" data-enabled="${v.enabled === true}" aria-pressed="${letter === v}">${escape(v.label)}${v.enabled ? "" : " · Выкл"}</button>`,
      )
      .join(
        "",
      )}${editable && step.variants.length < 4 ? '<button type="button" data-add>+ Вариант</button>' : ""}</div>
    ${editable ? `<div class="ab-options">${variantToggle(step.variants, letter, escape)}<button type="button" data-remove>Удалить вариант</button></div>` : ""}`;
  }
  draw();
  bar.onclick = async (event) => {
    const button = event.target.closest("button");
    if (!button || button.disabled || bar.inert) return;
    readEditor();
    const letter = selectedLetter(step);
    let variants = step.variants || [];
    let next = letter;
    if (button.hasAttribute("data-add")) {
      const create = (id) => ({
        id,
        label: "Вариант " + id,
        ...content(letter),
        enabled: true,
      });
      if (!hasVariants(step)) variants = [create("A")];
      next = create(
        [..."ABCD"].find((id) => !variants.some((v) => v.id === id)),
      );
      variants = [...variants, next];
    } else if (button.hasAttribute("data-remove")) {
      variants = variants.filter((v) => v !== letter);
      next = variants.find((v) => v.enabled) || variants[0];
      if (variants.length > 1 && !variants.some((v) => v.enabled)) {
        notify("Сначала включите другой вариант.", "error");
        return;
      }
    } else if (button.hasAttribute("data-toggle-variant")) {
      letter.enabled = !letter.enabled;
    } else {
      next = variants.find((v) => v.id === button.dataset.variant);
      if (next === letter) return;
    }
    if (letter !== next) {
      bar.inert = fieldset.inert = true;
      bar.setAttribute("aria-busy", "true");
      try {
        await editor.switchDocument(letter, next);
        if (!box.isConnected) return;
      } catch (error) {
        notify(error.message, "error");
        return;
      } finally {
        bar.inert = fieldset.inert = false;
        bar.removeAttribute("aria-busy");
      }
      subject.value = next.subject;
    }
    if (variants.length === 1) {
      Object.assign(step, content(next));
      delete step.variants;
      selectedVariants.delete(step);
    } else {
      step.variants = variants;
      selectedVariants.set(step, next.id);
      syncLetter(step);
    }
    draw();
    if (button.hasAttribute("data-variant"))
      box.dispatchEvent(new Event("variantchange"));
    else subject.dispatchEvent(new Event("input", { bubbles: true }));
    bar
      .querySelector('[aria-pressed="true"], [data-add]')
      ?.focus({ preventScroll: true });
  };
}
