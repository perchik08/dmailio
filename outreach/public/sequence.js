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

export function renderSequenceSidebar(steps, selectedIndex, editable, escape) {
  return steps
    .map((step, index) => {
      const delay = Number(step.delay) || 0;
      const selected = index === selectedIndex;
      const number = index + 1;
      const title =
        step.subject || (index ? "Тема предыдущего письма" : "Без темы");
      const delayRow = index
        ? `<label class="step-delay"><span>Отправить через</span><input data-step-delay="${index}" aria-label="Задержка перед письмом ${number}, в днях" type="number" min="0" max="365" step="1" value="${escape(delay)}" ${editable ? "" : "disabled"}><span data-day-unit>${dayUnit(delay)}</span></label>`
        : "";
      const connector = index
        ? '<svg class="sequence-connector" aria-hidden="true" viewBox="0 0 22 26"><path d="M11 0 C11 9 17 15 11 26" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="4 3" stroke-linecap="round"/></svg>'
        : "";
      return `${connector}<div class="sequence-card${selected ? " selected" : ""}">${delayRow}
        <button type="button" class="sequence-open" data-step="${index}" aria-label="Письмо ${number}" aria-controls="sequence-editor" aria-pressed="${selected}">
          <span class="sequence-card-title"><span class="ui-icon ui-icon-envelope" aria-hidden="true"></span>Письмо ${number}<span class="sequence-arrow" aria-hidden="true">›</span></span>
          <span class="sequence-subject" title="${escape(title)}">${escape(title)}</span>
        </button></div>`;
    })
    .join("");
}
