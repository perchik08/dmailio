export const importTargets = [
  { value: "email", label: "Email" },
  { value: "first_name", label: "Имя" },
  { value: "last_name", label: "Фамилия" },
  { value: "middle_name", label: "Отчество" },
  { value: "full_name", label: "Полное имя" },
  { value: "company", label: "Компания" },
  { value: "position", label: "Должность" },
  { value: "department", label: "Отдел" },
  { value: "phone", label: "Телефон" },
  { value: "website", label: "Сайт" },
  { value: "industry", label: "Отрасль" },
  { value: "region", label: "Регион" },
  { value: "country", label: "Страна" },
  { value: "sequence_subject", label: "Тема цепочки" },
  { value: "custom", label: "Пользовательская переменная" },
  ...Array.from({ length: 20 }, (_, index) => ({
    value: `step:${index + 1}`,
    label: `Письмо ${index + 1}`,
  })),
  { value: "skip", label: "Не импортировать" },
];

function mappingKeys(columns) {
  const occurrences = new Map();
  return columns.map(({ header }) => {
    const name = String(header || "").trim();
    const index = occurrences.get(name) || 0;
    occurrences.set(name, index + 1);
    return JSON.stringify([name, index]);
  });
}

export function mountMappingPreset(wizard, session, apply) {
  const table = wizard.querySelector(".import-map-table");
  if (!table) return;
  const keys = mappingKeys(session.table.columns);
  const storageKey =
    "dmailio.import-mapping.v1." + JSON.stringify([...keys].sort());
  const records = new Map(
    session.mappings.map((mapping) => [mapping.columnId, mapping]),
  );
  const current = keys.map((key, index) => {
    const mapping = records.get(session.table.columns[index].id);
    return [
      key,
      mappingTargetValue(mapping?.target),
      mapping?.target === "custom" ? mapping.variableName : "",
    ];
  });
  let saved;
  try {
    const raw = JSON.parse(localStorage.getItem(storageKey));
    if (Array.isArray(raw) && raw.length === keys.length) {
      const byKey = new Map(raw.map((row) => [row[0], row]));
      if (
        keys.every((key) =>
          importTargets.some((item) => item.value === byKey.get(key)?.[1]),
        )
      )
        saved = keys.map((key) => byKey.get(key));
    }
  } catch {
    /* Storage can be unavailable or cleared between visits. */
  }
  if (!saved && !session.review) return;
  const panel = document.createElement("div");
  panel.className = "mapping-preset row";
  panel.innerHTML = '<span role="status"></span>';
  const note = panel.firstElementChild;
  function button(id, label, action) {
    const control = document.createElement("button");
    control.id = id;
    control.type = "button";
    control.textContent = label;
    control.onclick = action;
    panel.append(control);
  }
  const matches = saved && JSON.stringify(saved) === JSON.stringify(current);
  note.textContent = matches
    ? "Это сопоставление сохранено в браузере."
    : saved
      ? "Для этих заголовков есть сохранённое сопоставление."
      : "";
  if (saved && !matches)
    button("apply-mapping", "Применить сохранённое", () => {
      const mappings = saved.map(([, value, variableName], index) => ({
        columnId: session.table.columns[index].id,
        target: mappingFromTargetValue(value),
        ...(value === "custom" && { variableName }),
      }));
      apply(mappings);
    });
  if (!matches && session.review && !session.reviewStale) {
    button(
      "save-mapping",
      saved ? "Заменить сохранённое" : "Запомнить в этом браузере",
      () => {
        if (!session.review || session.reviewStale) return;
        try {
          localStorage.setItem(storageKey, JSON.stringify(current));
          note.textContent =
            "Сопоставление сохранено для следующих файлов с этими заголовками.";
          panel.querySelector("#save-mapping").disabled = true;
          panel.querySelector("#apply-mapping")?.remove();
        } catch {
          note.textContent = "Браузер не разрешил сохранить сопоставление.";
        }
      },
    );
  }
  table.closest(".table-scroll").before(panel);
}

export function validateImportFile(file) {
  if (!file || typeof file.name !== "string")
    throw new Error("Выберите файл CSV или .xlsx");
  const extension = file.name.split(".").pop().toLowerCase();
  if (extension === "xls")
    throw new Error(
      "Формат .xls не поддерживается. Сохраните файл как .xlsx и загрузите снова.",
    );
  if (!["csv", "xlsx"].includes(extension))
    throw new Error("Поддерживаются файлы CSV и .xlsx");
  if (file.size > 25_000_000)
    throw new Error("Максимальный размер файла — 25 МБ");
  return { format: extension };
}

export async function fileToImportPayload(file) {
  const { format } = validateImportFile(file);
  if (format === "csv") return { format, content: await file.text() };
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return { format, content: btoa(binary) };
}

export function mappingTargetValue(target) {
  if (target?.kind === "sequence_step") return `step:${target.step}`;
  return String(target || "skip");
}

export function chooseImportRecipients(contacts, previous, apply) {
  const selected = new Set(
    contacts
      .filter((contact) => !previous || previous.has(contact.email))
      .map((contact) => contact.email),
  );
  const modal = document.createElement("dialog");
  modal.id = "choose-recipients";
  modal.setAttribute("aria-labelledby", "choose-title");
  modal.innerHTML = `<h2 id="choose-title">Получатели для импорта</h2><label>Найти по email, имени или компании<input type="search" autofocus></label>
    <div class="row"><button data-all>Выбрать найденных</button><button data-none>Снять выбор у найденных</button></div>
    <div class="candidate-list" role="group" aria-label="Подходящие контакты"></div>
    <div class="row" data-pages><button data-prev>Назад</button><span></span><button data-next>Далее</button></div>
    <p role="status"></p><div class="row"><button class="primary" data-apply>Применить выбор</button><button data-close>Отмена</button></div>`;
  document.body.append(modal);
  const list = modal.querySelector(".candidate-list");
  const search = modal.querySelector("input");
  const pages = modal.querySelector("[data-pages]");
  const confirm = modal.querySelector("[data-apply]");
  const identity = (item) =>
    [item.fields?.["Имя"], item.fields?.["Компания"]]
      .filter(Boolean)
      .join(" · ");
  let matches = contacts,
    offset = 0;
  const pageSize = 25;
  function report() {
    modal.querySelector("[role=status]").textContent =
      `Выбрано: ${selected.size} из ${contacts.length}`;
    confirm.disabled = !selected.size;
  }
  function render() {
    list.replaceChildren(
      ...matches.slice(offset, offset + pageSize).map((item) => {
        const label = document.createElement("label");
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.value = item.email;
        checkbox.checked = selected.has(item.email);
        const text = document.createElement("span");
        text.textContent = item.email;
        const detail = document.createElement("small");
        detail.textContent = identity(item);
        text.append(detail);
        label.append(checkbox, text);
        return label;
      }),
    );
    if (!matches.length) list.textContent = "Совпадений нет";
    pages.hidden = matches.length <= pageSize;
    pages.querySelector("span").textContent =
      `${offset + 1}–${Math.min(matches.length, offset + pageSize)} из ${matches.length}`;
    pages.querySelector("[data-prev]").disabled = !offset;
    pages.querySelector("[data-next]").disabled =
      offset + pageSize >= matches.length;
    modal.querySelector("[data-all]").disabled = modal.querySelector(
      "[data-none]",
    ).disabled = !matches.length;
    report();
  }
  search.oninput = () => {
    const query = search.value.trim().toLocaleLowerCase();
    matches = contacts.filter((item) =>
      (item.email + " " + identity(item)).toLocaleLowerCase().includes(query),
    );
    offset = 0;
    render();
  };
  list.onchange = ({ target }) => {
    if (target.checked) selected.add(target.value);
    else selected.delete(target.value);
    report();
  };
  modal.querySelector("[data-all]").onclick = () => {
    matches.forEach((item) => selected.add(item.email));
    render();
  };
  modal.querySelector("[data-none]").onclick = () => {
    matches.forEach((item) => selected.delete(item.email));
    render();
  };
  pages.querySelector("[data-prev]").onclick = () => {
    offset -= pageSize;
    render();
  };
  pages.querySelector("[data-next]").onclick = () => {
    offset += pageSize;
    render();
  };
  confirm.onclick = () => {
    modal.close();
    apply(selected);
  };
  modal.querySelector("[data-close]").onclick = () => modal.close();
  modal.addEventListener("close", () => modal.remove(), { once: true });
  render();
  modal.showModal();
}

export function bindEmailCorrections(wizard, session, apply) {
  const edits = session.source.emailEdits || [];
  if (edits.length) {
    const details = document.createElement("details");
    details.className = "draft-tool";
    details.innerHTML = "<summary></summary><ul></ul>";
    details.querySelector("summary").textContent =
      `Исправленные адреса · ${edits.length}`;
    for (const edit of edits) {
      const item = document.createElement("li");
      const change = document.createElement("button");
      change.type = "button";
      change.dataset.repairRow = edit.sourceRow;
      change.textContent = "Изменить правку";
      item.append(
        `Строка ${edit.sourceRow} · ${edit.original || "Пустая ячейка"} → ${edit.value} `,
        change,
      );
      details.querySelector("ul").append(item);
    }
    wizard.querySelector(".import-outcomes").after(details);
  }
  wizard.addEventListener("click", (event) => {
    const trigger = event.target.closest("[data-repair-row]");
    if (!trigger) return;
    const sourceRow = Number(trigger.dataset.repairRow);
    const previous = edits.find((edit) => edit.sourceRow === sourceRow);
    const original =
      previous?.original ??
      session.review.errors.find((row) => row.sourceRow === sourceRow)?.email;
    if (original === undefined) return;
    const modal = document.createElement("dialog");
    modal.setAttribute("aria-labelledby", "repair-title");
    modal.innerHTML = `<form id="repair-address"><h2 id="repair-title">Исправить email в строке ${sourceRow}</h2><p></p><label>Новый email<input name="address" type="email" required maxlength="254" autofocus></label><p role="status"></p><div class="row"><button class="primary">Проверить адрес</button><button type="button" data-cancel>Отмена</button></div></form>`;
    document.body.append(modal);
    const form = modal.querySelector("form");
    const field = form.elements.address;
    const status = form.querySelector("[role=status]");
    form.querySelector("p").textContent =
      `В таблице: ${original || "пустая ячейка"}`;
    field.value = previous?.value ?? original;
    if (previous) {
      const undo = document.createElement("button");
      undo.name = "undo";
      undo.formNoValidate = true;
      undo.textContent = "Вернуть исходный адрес";
      form.querySelector(".row").append(undo);
    }
    let pending = false;
    modal.addEventListener("cancel", (e) => {
      if (pending) e.preventDefault();
    });
    modal.addEventListener("close", () => modal.remove(), { once: true });
    form.querySelector("[data-cancel]").onclick = () => modal.close();
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (pending) return;
      pending = true;
      form.querySelectorAll("button").forEach((button) => {
        button.disabled = true;
      });
      field.readOnly = true;
      status.textContent = "Проверяем состав получателей…";
      const next = edits.filter((edit) => edit.sourceRow !== sourceRow);
      if (e.submitter?.name !== "undo")
        next.push({
          sourceRow,
          original,
          columnId: session.mappings.find((item) => item.target === "email")
            .columnId,
          value: field.value.trim(),
        });
      try {
        await apply(next);
        modal.close();
        document.getElementById("import-result-title")?.focus();
      } catch (error) {
        status.textContent = error.message;
        form.querySelectorAll("button").forEach((button) => {
          button.disabled = false;
        });
        field.readOnly = false;
        field.focus();
      } finally {
        pending = false;
      }
    };
    modal.showModal();
    field.select();
  });
}

export function bindImportOverlaps(wizard, addresses, labels, load) {
  if (!addresses?.length) return;
  const panel = document.createElement("details");
  panel.id = "import-overlaps";
  panel.className = "draft-disclosure";
  panel.innerHTML =
    '<summary>Совпадения в других кампаниях</summary><div class="disclosure-body"><label>Адрес в таблице<select></select></label><ul class="overlap-list"></ul><p role="status" class="hint"></p><button type="button" hidden></button></div>';
  const select = panel.querySelector("select"),
    list = panel.querySelector("ul");
  const note = panel.querySelector("[role=status]"),
    more = panel.querySelector("button");
  addresses.forEach((address) => select.add(new Option(address, address)));
  let revision = 0,
    loaded = false;
  async function show(append = false) {
    const request = ++revision;
    if (!append) list.replaceChildren();
    note.textContent = "Ищем кампании…";
    more.hidden = true;
    try {
      const result = await load(select.value, list.children.length);
      if (request !== revision || !panel.isConnected) return;
      for (const campaign of result.campaigns) {
        const row = document.createElement("li"),
          name = document.createElement("strong"),
          detail = document.createElement("span");
        name.textContent = campaign.name;
        detail.textContent =
          (labels[campaign.status] || campaign.status) +
          " · Подтверждённых отправок: " +
          campaign.sent;
        row.append(name, detail);
        list.append(row);
      }
      note.textContent = list.children.length
        ? ""
        : "Адрес больше не входит в другие кампании.";
      more.textContent = "Ещё кампании";
      more.hidden = !result.more;
      loaded = true;
    } catch (error) {
      if (request !== revision) return;
      note.textContent = error.message;
      more.textContent = "Повторить поиск";
      more.hidden = false;
    }
  }
  select.onchange = () => show();
  more.onclick = () => show(true);
  panel.ontoggle = () => {
    if (panel.open && !loaded) show();
  };
  wizard.querySelector(".import-counts").after(panel);
}

export function mappingTargetLabel(target) {
  const value = mappingTargetValue(target);
  return (
    importTargets.find((item) => item.value === value)?.label ||
    "Не импортировать"
  );
}

export function mappingFromTargetValue(value) {
  if (value.startsWith("step:"))
    return { kind: "sequence_step", step: Number(value.slice(5)) };
  return value;
}
