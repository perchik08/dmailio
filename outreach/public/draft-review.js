export function mountSubjectOverview(output, load, openRecipient) {
  const details = document.createElement("details");
  details.id = "subject-overview";
  details.className = "draft-tool";
  details.innerHTML = `<summary>Темы и первые строки у получателей</summary><p role="status"></p><ul></ul>
    <div class="row"><button type="button" data-prev hidden>Назад</button><button type="button" data-next hidden>Далее</button><button type="button" data-retry hidden>Повторить загрузку</button></div>`;
  output.before(details);
  const status = details.querySelector("[role=status]");
  const list = details.querySelector("ul");
  const prev = details.querySelector("[data-prev]");
  const next = details.querySelector("[data-next]");
  const retry = details.querySelector("[data-retry]");
  let offset = 0,
    size = 10,
    revision = 0;
  async function show(start) {
    const request = ++revision;
    offset = start;
    list.replaceChildren();
    prev.hidden = next.hidden = retry.hidden = true;
    if (!details.open) return;
    status.textContent = "Собираем примеры писем…";
    try {
      const page = await load(start);
      if (request !== revision || !details.isConnected || !details.open) return;
      offset = page.offset;
      size = page.size;
      status.textContent = page.total
        ? `Получатели ${offset + 1}–${offset + page.rows.length} из ${page.total}`
        : "В кампании пока нет получателей.";
      for (const row of page.rows) {
        const li = document.createElement("li");
        const button = document.createElement("button");
        button.type = "button";
        const address = document.createElement("small");
        address.textContent = row.email;
        const subject = document.createElement("strong");
        subject.textContent = row.error
          ? "Не удалось собрать письмо"
          : row.subject || "Без темы";
        const snippet = document.createElement("span");
        snippet.textContent = row.error || row.snippet;
        button.append(address, subject, snippet);
        button.onclick = () => {
          if (openRecipient(row.id)) details.open = false;
          else
            status.textContent =
              "Состав изменился. Откройте предпросмотр заново.";
        };
        li.append(button);
        list.append(li);
      }
      prev.hidden = !offset;
      next.hidden = offset + page.rows.length >= page.total;
    } catch (error) {
      if (request !== revision || !details.open) return;
      status.textContent = "Не удалось загрузить сводку. " + error.message;
      retry.hidden = false;
    }
  }
  const changePage = (start) => {
    details.querySelector("summary").focus();
    return show(start);
  };
  prev.onclick = () => changePage(offset - size);
  next.onclick = () => changePage(offset + size);
  retry.onclick = () => changePage(offset);
  details.ontoggle = () => show(0);
  return () => show(0);
}

export function editLeadFields(contact, save, variable) {
  const modal = document.createElement("dialog");
  modal.setAttribute("aria-labelledby", "identity-title");
  modal.innerHTML = `<form><h2 id="identity-title">Данные получателя в черновике</h2><p></p>
    <label>Имя<input id="identity-name" name="Имя" maxlength="1000" autofocus></label>
    <label>Компания<input id="identity-company" name="Компания" maxlength="1000"></label>
    <div role="alert"></div><div class="row"><button id="save-identity" class="primary">Сохранить данные</button>
    <button type="button">Отмена</button></div></form>`;
  document.body.append(modal);
  const form = modal.querySelector("form");
  const fields = variable ? [variable] : ["Имя", "Компания"];
  if (variable) {
    form.querySelector("h2").textContent = "Значение переменной для получателя";
    const label = form.querySelector("label");
    form.querySelector("label:last-of-type").remove();
    const input = label.querySelector("input");
    input.id = "lead-variable-value";
    input.name = "personalValue";
    label.replaceChildren(`Значение «${variable}»`, input);
    form.querySelector("#save-identity").textContent = "Сохранить значение";
  }
  const inputFor = (key) =>
    form.elements.namedItem(variable ? "personalValue" : key);
  const previous = {};
  for (const key of fields) {
    previous[key] = Object.hasOwn(contact.fields, key)
      ? contact.fields[key]
      : "";
    inputFor(key).value = previous[key];
  }
  form.querySelector("p").textContent = contact.email;
  const submit = form.querySelector("#save-identity");
  const cancel = form.querySelector('[type="button"]');
  cancel.onclick = () => modal.close();
  modal.oncancel = (event) => {
    if (submit.disabled) event.preventDefault();
  };
  modal.onclose = () => modal.remove();
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const changes = Object.fromEntries(
      fields
        .filter((key) => inputFor(key).value !== previous[key])
        .map((key) => [key, inputFor(key).value]),
    );
    submit.disabled = cancel.disabled = true;
    for (const key of fields) inputFor(key).readOnly = true;
    try {
      if (Object.keys(changes).length) await save({ previous, changes });
      modal.close();
    } catch (error) {
      form.querySelector('[role="alert"]').textContent = error.message;
    } finally {
      submit.disabled = cancel.disabled = false;
      for (const key of fields) inputFor(key).readOnly = false;
    }
  };
  modal.showModal();
}

export function bindPersonalizationCheck({
  output,
  lead,
  sender,
  check,
  step,
  stepCount,
  openStep,
}) {
  const tools = document.createElement("div");
  tools.className = "row preview-review-tools";
  output.before(tools);
  const button = document.createElement("button");
  button.type = "button";
  button.id = "scan-leads";
  button.textContent = "Проверить подстановки у всех";
  let scope;
  if (stepCount > 1) {
    const label = document.createElement("label");
    label.className = "scan-scope";
    label.textContent = "Проверять у всех получателей";
    scope = document.createElement("select");
    scope.id = "scan-scope";
    scope.add(new Option("Всю цепочку · " + stepCount, "sequence"));
    scope.add(new Option("Только письмо " + (step + 1), "step"));
    label.append(scope);
    tools.append(label);
    button.textContent = "Проверить подстановки";
  }
  tools.append(button);
  const result = document.createElement("div");
  result.className = "scan-result";
  result.hidden = true;
  result.innerHTML =
    '<p id="scan-status" role="status"></p><ul id="scan-issues"></ul><button type="button" hidden>Ещё ошибки</button>';
  tools.after(result);
  const status = result.querySelector("p");
  const list = result.querySelector("ul");
  const more = result.querySelector("button");
  let version = 0,
    issues = [],
    shown = 0;
  function reset() {
    ++version;
    issues = [];
    shown = 0;
    list.replaceChildren();
    result.hidden = more.hidden = true;
    button.removeAttribute("aria-disabled");
  }
  function showIssues() {
    for (const issue of issues.slice(shown, shown + 25)) {
      const item = document.createElement("li");
      const open = document.createElement("button");
      open.type = "button";
      open.textContent =
        issue.step === undefined
          ? issue.email
          : "Письмо " + (issue.step + 1) + " · " + issue.email;
      open.onclick = () => {
        if (issue.step !== undefined && issue.step !== step) {
          openStep(issue);
          return;
        }
        lead.value = issue.id;
        lead.dispatchEvent(new Event("change"));
        lead.focus();
      };
      item.append(open, " ", issue.reason);
      list.append(item);
      shown++;
    }
    more.hidden = shown >= issues.length;
  }
  more.onclick = showIssues;
  sender.addEventListener("change", reset);
  scope?.addEventListener("change", reset);
  button.onclick = async () => {
    if (button.getAttribute("aria-disabled") === "true") return;
    reset();
    const request = version;
    const ids = Array.from(lead.options, (option) => option.value);
    const entire = scope?.value === "sequence";
    const total = ids.length * (entire ? stepCount : 1);
    const size = entire ? Math.min(25, Math.floor(100 / stepCount)) : 25;
    button.setAttribute("aria-disabled", "true");
    result.hidden = false;
    let checked = 0,
      revision;
    try {
      for (let start = 0; start < ids.length; start += size) {
        status.textContent = `Проверяем подстановки… ${checked} из ${total}`;
        const batch = await check(
          ids.slice(start, start + size),
          entire
            ? {
                scope: "sequence",
                audienceSize: ids.length,
                stepCount,
                revision,
              }
            : {},
        );
        if (version !== request || !button.isConnected) return;
        revision = batch.revision;
        checked += batch.checked;
        issues.push(...batch.issues);
      }
      status.textContent =
        (entire ? `Получателей: ${ids.length} · Шагов: ${stepCount}. ` : "") +
        `Без ошибок: ${checked - issues.length}. С ошибкой: ${issues.length}. Проверено: ${checked}.`;
      showIssues();
    } catch (error) {
      if (version === request)
        status.textContent = `Проверка не завершена. ${error.message}`;
    } finally {
      if (version === request) button.removeAttribute("aria-disabled");
    }
  };
  return reset;
}
