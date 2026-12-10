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
