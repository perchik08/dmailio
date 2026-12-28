import { closeEditorPanel, mountEditor } from "./editor.js";

const recipientLabels = { to: "Кому", cc: "Копия", bcc: "Скрытая копия" };
const replyRecoveryKey = (id) => "dmailio.inbox.reply." + id;

function sizeMailFrame(frame, bodyHeight) {
  const height = Math.max(60, Math.ceil(bodyHeight) + 16) + "px";
  if (frame.style.height !== height) frame.style.height = height;
}

async function measureOpeningFrames(thread, target, viewportHeight, isCurrent) {
  const anchor = target.getBoundingClientRect();
  const pending = Array.from(
    thread.querySelectorAll("iframe.full-mail-body"),
  ).filter((frame) => {
    const box = frame.getBoundingClientRect();
    return (
      box.bottom >= anchor.top - viewportHeight &&
      box.top <= anchor.bottom + viewportHeight
    );
  });
  for (const frame of pending) frame.loading = "eager";
  // srcdoc is local. Measure its parsed body without waiting for remote images.
  const deadline = performance.now() + 500;
  while (pending.length && isCurrent() && performance.now() < deadline) {
    for (let i = pending.length - 1; i >= 0; i--) {
      const doc = pending[i].contentDocument;
      if (
        doc?.URL !== "about:srcdoc" ||
        !doc.body ||
        doc.readyState === "loading"
      )
        continue;
      sizeMailFrame(pending[i], doc.body.offsetHeight);
      pending.splice(i, 1);
    }
    if (pending.length) await new Promise(requestAnimationFrame);
  }
}

function recipientRows(draft, escape) {
  const controls = ["cc", "bcc"]
    .map(
      (key) =>
        `<button type="button" data-show-recipient="${key}" aria-controls="recipient-row-${key}" ${draft[key]?.length ? "hidden" : ""}>${recipientLabels[key]}</button>`,
    )
    .join("");
  return Object.entries(recipientLabels)
    .map(
      ([key, label]) =>
        `<div class="reply-row recipient-row" id="recipient-row-${key}" data-recipient="${key}" ${key !== "to" && !draft[key]?.length ? "hidden" : ""}>
      <label for="add-recipient-${key}">${label}</label>
      <div class="reply-addresses">
        <input type="hidden" name="${key}" value="${escape(parseRecipients(draft[key]).join(", "))}">
        <span data-chips></span><input id="add-recipient-${key}" type="email" multiple data-add-address placeholder="Добавить адрес">
      </div>
      ${key === "to" ? `<div class="recipient-options">${controls}</div>` : `<button type="button" class="recipient-close" data-hide-recipient aria-label="Убрать строку «${label}»" title="Убрать строку «${label}» и её адреса"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg></button>`}
    </div>`,
    )
    .join("");
}

function renderCompose(draft, senderOptions, escape) {
  const title = draft.forwardId
    ? "Переслать"
    : draft.replyToId
      ? "Ответить"
      : draft.draftId
        ? "Черновик"
        : "Новое письмо";
  const bodyLabel = draft.forwardId
    ? "Текст пересылки"
    : draft.replyToId
      ? "Текст ответа"
      : "Текст письма";
  return `<form class="panel full-mail-compose" aria-label="${title}">
    <header class="reply-heading"><strong>${title}</strong><button type="button" data-close aria-label="Закрыть редактор" title="Закрыть">×</button></header>
    <label class="reply-row"><span>Отправитель</span><select name="mailboxId" required>${senderOptions}</select></label>
    ${recipientRows(draft, escape)}
    <label class="reply-row"><span>Тема</span><input name="subject" value="${escape(draft.subject)}" maxlength="998"></label>
    <div class="reply-body"><input type="hidden" name="format" value="${escape(draft.format)}"><textarea name="body" aria-label="${bodyLabel}" placeholder="Текст письма">${escape(draft.body)}</textarea></div>
    <aside class="compose-score-dock" data-deliverability aria-live="polite" aria-label="Оценка доставляемости письма"></aside>
    ${draft.forwardFiles?.length ? `<fieldset class="forward-files"><legend>Переслать вложения</legend>${draft.forwardFiles.map((f) => `<label><input type="checkbox" data-forward-file value="${escape(f.id)}" ${draft.forwardAttachmentIds?.includes(f.id) ? "checked" : ""}>${escape(f.name)}</label>`).join("")}</fieldset>` : ""}<div data-attachments></div><div data-send-status role="status"></div>
    <div class="mail-schedule" data-schedule-panel hidden>
      <label>Дата и время отправки<input type="datetime-local" data-send-time disabled></label>
      <div><button type="button" data-tomorrow>Завтра в 09:00</button><button type="button" data-now>Убрать время</button></div>
      <small data-zone></small>
    </div>
    <footer class="reply-actions"><button class="primary" type="submit" data-send>Отправить</button>
      <button type="button" data-clock title="Отложить отправку" aria-label="Отложить отправку" aria-expanded="false"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3.5 2"/></svg></button>
      <input type="file" multiple data-files hidden>
      <button type="button" data-attach title="Прикрепить файл" aria-label="Прикрепить файл"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 15 7-7a2 2 0 0 0-3-3l-8 8a5 5 0 0 0 7 7l9-9M8 14l7-7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></button>
      <button type="button" data-snippets-btn popovertarget="snippet-picker">Шаблоны</button>
      <div popover id="snippet-picker"></div>
      ${draft.replyToId ? '<small class="hint" role="status" data-draft-status></small>' : ""}
      <button type="button" data-save ${draft.replyToId ? "hidden" : ""}>${draft.replyToId ? "Повторить сохранение" : "Сохранить черновик"}</button><button type="button" data-delete ${draft.draftId ? "" : "hidden"}>Удалить черновик</button>
    </footer></form>`;
}

function bindRecipients(form) {
  const readers = {};
  for (const row of form.querySelectorAll("[data-recipient]")) {
    const key = row.dataset.recipient;
    const field = form.elements[key];
    const toggle = form.querySelector(`[data-show-recipient="${key}"]`);
    const add = row.querySelector("[data-add-address]");
    const chips = row.querySelector("[data-chips]");
    const addresses = () => [
      ...new Set(
        parseRecipients([field.value, add.value].join(",")).map((s) =>
          s.toLowerCase(),
        ),
      ),
    ];
    function renderChips() {
      chips.replaceChildren();
      for (const email of parseRecipients(field.value)) {
        const chip = document.createElement("span");
        chip.className = "reply-chip";
        chip.append(email);
        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = "×";
        remove.setAttribute("aria-label", "Убрать " + email);
        remove.onclick = () => {
          field.value = parseRecipients(field.value)
            .filter((s) => s !== email)
            .join(", ");
          field.dispatchEvent(new Event("input", { bubbles: true }));
          add.focus();
        };
        chip.append(remove);
        chips.append(chip);
      }
      if (field.value && row.hidden) reveal();
    }
    function commit() {
      if (!add.value.trim() || !add.checkValidity()) return;
      field.value = addresses().join(", ");
      add.value = "";
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
    function reveal() {
      row.hidden = false;
      if (toggle) toggle.hidden = true;
    }
    if (toggle) {
      let removed = null;
      toggle.onclick = () => {
        reveal();
        if (removed) {
          field.value = removed.value;
          add.value = removed.pending;
          removed = null;
          field.dispatchEvent(new Event("input", { bubbles: true }));
        }
        add.focus();
      };
      row.querySelector("[data-hide-recipient]").onclick = () => {
        removed =
          field.value || add.value.trim()
            ? { value: field.value, pending: add.value }
            : null;
        field.value = "";
        add.value = "";
        field.dispatchEvent(new Event("input", { bubbles: true }));
        row.hidden = true;
        toggle.hidden = false;
        toggle.textContent = removed
          ? key === "cc"
            ? "Вернуть копию"
            : "Вернуть скрытую копию"
          : recipientLabels[key];
        toggle.focus();
      };
    }
    add.onblur = commit;
    add.onkeydown = (event) => {
      if (
        event.key === "Escape" &&
        key !== "to" &&
        !add.value &&
        !field.value
      ) {
        event.preventDefault();
        row.querySelector("[data-hide-recipient]").click();
        return;
      }
      if (!["Enter", ",", ";"].includes(event.key)) return;
      event.preventDefault();
      if (add.reportValidity()) commit();
    };
    field.addEventListener("input", renderChips);
    renderChips();

    readers[key] = addresses;
  }
  return () =>
    Object.fromEntries(
      Object.entries(readers).map(([key, read]) => [key, read()]),
    );
}

function bindCompose(form, { api, notice, recipients, locked, scheduledAt }) {
  const { body, format, mailboxId } = form.elements;
  let imageBusy = false;
  const editor = mountEditor(body, {
    api,
    notify: notice,
    inbox: true,
    onBusy: (busy) => {
      imageBusy = busy;
      form.querySelector("[data-send-status]").textContent = busy
        ? "Загружаем изображение…"
        : "";
      refresh();
    },
    format: format.value,
    onFormat: (v) => {
      format.value = v;
    },
  });
  const attach = form.querySelector("[data-attach]");
  attach.onclick = () => form.querySelector("[data-files]").click();
  const refresh = () => {
    if (!form.isConnected) return;
    time.disabled = locked() || panel.hidden;
    form.querySelector("[data-send]").disabled =
      locked() ||
      imageBusy ||
      !mailboxId.value ||
      !Object.values(recipients()).some((list) => list.length) ||
      !!form.querySelector("[data-add-address]:invalid") ||
      (!body.value.trim() &&
        !form.hasAttribute("data-include-original") &&
        !form.querySelector("[data-remove]"));
    form.querySelector("[data-save]").disabled = locked() || imageBusy;
  };
  const clock = form.querySelector("[data-clock]");
  const panel = form.querySelector("[data-schedule-panel]");
  const time = panel.querySelector("[data-send-time]");
  const local = (d) =>
    new Date(d.getTime() - d.getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 16);
  panel.querySelector("[data-zone]").textContent =
    "Часовой пояс: " + Intl.DateTimeFormat().resolvedOptions().timeZone;
  function schedule(open, focus = true) {
    panel.hidden = !open;
    clock.setAttribute("aria-expanded", String(open));
    time.required = open;
    time.disabled = !open;
    time.min = local(new Date(Date.now() + 60000));
    form.querySelector("[data-send]").textContent = open
      ? "Запланировать"
      : "Отправить";
    if (open) {
      if (!time.value) time.value = local(new Date(Date.now() + 3600000));
      if (focus) time.focus();
    } else {
      time.value = "";
      if (focus) clock.focus();
    }
    time.dispatchEvent(new Event("change", { bubbles: true }));
  }
  if (Number.isFinite(scheduledAt)) {
    time.value = local(new Date(scheduledAt));
    schedule(true, false);
  }
  clock.onclick = () => schedule(panel.hidden);
  panel.querySelector("[data-now]").onclick = () => schedule(false);
  panel.querySelector("[data-tomorrow]").onclick = () => {
    const next = new Date();
    next.setDate(next.getDate() + 1);
    next.setHours(9, 0, 0, 0);
    time.value = local(next);
    time.dispatchEvent(new Event("change", { bubbles: true }));
  };
  form.addEventListener("input", refresh);
  form.addEventListener("change", refresh);
  refresh();
  return {
    refresh,
    editor,
    imageBusy: () => imageBusy,
    scheduledAt: () => (panel.hidden ? null : new Date(time.value).getTime()),
  };
}

const MAX_ATTACHMENTS = 8 * 1024 * 1024;

function recipientTone(r) {
  if (r.blacklistState === "blocked") return "error";
  if (r.status === "dns_unavailable") return "neutral";
  if (r.status === "implicit_mx" || r.blacklistState === "risk") return "warn";
  return r.engaged ? "good" : "neutral";
}

export function renderDeliverabilityWidget(
  result,
  { expanded = false, loading = false, error = "", escape } = {},
) {
  const e =
    escape ||
    ((s) =>
      String(s ?? "")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;"));
  if (error) {
    return `<div class="compose-score-card tone-warn">
      <div class="compose-score-bar">
        <span class="compose-score-pill">!</span>
        <div class="compose-score-summary">
          <strong>Оценка недоступна</strong>
          <small>${e(error)}</small>
        </div>
        <button type="button" data-score-retry>Повторить</button>
      </div>
    </div>`;
  }
  const tone = !result?.ready
    ? "idle"
    : result.level === "high"
      ? "high"
      : result.level === "medium"
        ? "medium"
        : "low";
  const scoreText = result?.ready ? `${result.score}%` : "—";
  const mainTitle =
    loading && !result?.ready
      ? "Проверяем письмо…"
      : result?.ready
        ? `Доставляемость: ${result.label}`
        : "Скоринг доставки";
  const blacklist = result?.blacklistCheck || {
    state: "pending",
    label: "Укажите почту и текст",
    note: "Проверим стоп-лист, прошлые отказы (5.7.x / 5.1.1), MX домена и текст письма.",
  };
  const blacklistTone =
    blacklist.state === "blocked"
      ? "low"
      : blacklist.state === "risk"
        ? "medium"
        : blacklist.state === "engaged"
          ? "high"
          : "neutral";
  const dnsBadge = (name, st) =>
    `<span class="compose-score-tag tag-${st === "ok" ? "good" : st === "missing" || st === "invalid" ? "error" : "neutral"}">${name}: ${st === "ok" ? "OK" : st === "missing" ? "нет" : st === "invalid" ? "ошибка" : "?"}</span>`;
  const recipients = result?.recipients || [];
  const factors = result?.factors || [];
  const sender = result?.sender;

  return `<div class="compose-score-card tone-${e(tone)}">
    <button type="button" class="compose-score-bar" data-score-toggle aria-expanded="${Boolean(expanded)}">
      <span class="compose-score-pill${loading ? " is-loading" : ""}">${e(scoreText)}</span>
      <span class="compose-score-summary">
        <strong>${e(mainTitle)}</strong>
        <small class="status-${e(blacklistTone)}">${e(blacklist.label)}</small>
      </span>
      <svg class="compose-score-chevron" aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="m3 6 5 5 5-5"/></svg>
    </button>
    ${
      expanded
        ? `<div class="compose-score-details" data-score-details>
            ${
              result?.ready
                ? `<div class="compose-score-meter" aria-hidden="true"><span style="width:${Math.max(0, Math.min(100, Number(result.score) || 0))}%"></span></div>`
                : ""
            }
            <section class="compose-score-section">
              <header><strong>ЧС и статус получателя</strong><span class="compose-score-tag tag-${e(blacklistTone)}">${e(blacklist.label)}</span></header>
              ${
                recipients.length
                  ? `<ul class="compose-score-recipients">${recipients
                      .map((r) => {
                        const rTone = recipientTone(r);
                        return `<li><div><span class="compose-score-email">${e(r.email)}</span>${r.provider ? `<small>${e(r.provider)}</small>` : ""}</div><span class="compose-score-tag tag-${rTone}">${e(r.badge)}</span></li>`;
                      })
                      .join("")}</ul>`
                  : ""
              }
              <p class="compose-score-note">${e(blacklist.note)}</p>
            </section>
            ${
              sender
                ? `<section class="compose-score-section">
                    <header><strong>Отправитель</strong><small>Квота: ${e(sender.remainingQuota)}/${e(sender.limit)}</small></header>
                    <div class="compose-score-dns">${dnsBadge("SPF", sender.dns?.spf)}${dnsBadge("DKIM", sender.dns?.dkim)}${dnsBadge("DMARC", sender.dns?.dmarc)}</div>
                  </section>`
                : ""
            }
            <section class="compose-score-section">
              <header><strong>Факторы оценки</strong></header>
              ${
                factors.length
                  ? `<ul class="compose-score-factors">${factors
                      .slice(0, 8)
                      .map(
                        (f) =>
                          `<li class="sev-${e(f.severity)}"><div><strong>${e(f.title)}</strong>${f.detail ? `<small>${e(f.detail)}</small>` : ""}</div>${f.delta ? `<span class="compose-score-delta">${f.delta > 0 ? "+" : ""}${e(f.delta)}</span>` : ""}</li>`,
                      )
                      .join("")}</ul>`
                  : `<p class="compose-score-note">Критичных проблем не обнаружено.</p>`
              }
            </section>
          </div>`
        : ""
    }
  </div>`;
}

export function externalContact(message, contact, mailboxes) {
  const own = new Set(mailboxes.map((m) => m.email?.toLowerCase()));
  const candidates = [
    contact,
    message.direction === "out" ? message.to : message.from,
  ].flat();
  for (const value of candidates) {
    const address = String(value || "")
      .trim()
      .toLowerCase();
    const email = address.match(/<([^>]+)>/)?.[1] || address;
    if (/^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(email) && !own.has(email))
      return email;
  }
  return "";
}
export function parseRecipients(value) {
  return [
    ...new Set(
      String(value || "")
        .split(/[;,\n]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

export function replyRecipients(message, mailboxEmail, all = false) {
  const addresses = (value) =>
    (Array.isArray(value) ? value : [value]).filter(Boolean);
  const own = String(mailboxEmail || "")
    .trim()
    .toLowerCase();
  const key = (s) =>
    String(s)
      .match(/<([^>]+)>/)?.[1]
      ?.trim()
      .toLowerCase() || String(s).trim().toLowerCase();
  const unique = (values) => [
    ...new Set(values.map(key).filter((s) => s && s !== own)),
  ];
  const to =
    message.direction === "out"
      ? unique(addresses(message.to))
      : unique([
          ...addresses(
            message.replyTo?.length ? message.replyTo : message.from,
          ),
          ...(all ? addresses(message.to) : []),
        ]);
  return {
    to,
    cc: all
      ? unique(addresses(message.cc)).filter(
          (s) => !to.some((t) => key(t) === key(s)),
        )
      : [],
  };
}

function addsReplyRecipients(message) {
  const direct = replyRecipients(message, message.mailboxEmail);
  const group = replyRecipients(message, message.mailboxEmail, true);
  return group.cc.length > 0 || group.to.length > direct.to.length;
}

function bindPaneWidths(workspace) {
  const handles = [...workspace.querySelectorAll(".chat-divider")];
  const storageKey = "dmailio.inbox.paneWidths";
  const minFilters = 155;
  const minDirectory = 195;
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  let preference, widths, available;
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    if (Number.isFinite(saved?.filters) && Number.isFinite(saved?.directory))
      preference = saved;
  } catch {
    /* The layout also works without browser storage. */
  }

  function layout() {
    if (getComputedStyle(handles[0]).display === "none") return;
    const width = workspace.clientWidth;
    // Keep room for reading, including on small laptops with the main navigation open.
    available = Math.max(
      minFilters + minDirectory,
      width - Math.min(320, width * 0.42),
    );
    const compact = window.matchMedia("(max-width: 1150px)").matches;
    const filters = clamp(
      preference?.filters ?? (compact ? 155 : 195),
      minFilters,
      available - minDirectory,
    );
    const directory = clamp(
      preference?.directory ?? (compact ? width * 0.23 : 300),
      minDirectory,
      available - filters,
    );
    widths = { filters, directory };
    workspace.style.setProperty("--filters-width", filters + "px");
    workspace.style.setProperty("--directory-width", directory + "px");
    for (const [index, handle] of handles.entries()) {
      const value = Math.round(index === 0 ? filters : directory);
      handle.setAttribute("aria-valuenow", value);
      handle.setAttribute("aria-valuetext", value + " пикселей");
      handle.setAttribute(
        "aria-valuemin",
        index === 0 ? minFilters : minDirectory,
      );
      handle.setAttribute(
        "aria-valuemax",
        Math.round(
          index === 0
            ? filters + directory - minDirectory
            : available - filters,
        ),
      );
    }
  }
  function move(index, start, delta) {
    if (index === 0) {
      const step = clamp(
        delta,
        minFilters - start.filters,
        start.directory - minDirectory,
      );
      preference = {
        filters: start.filters + step,
        directory: start.directory - step,
      };
    } else {
      preference = {
        ...start,
        directory: clamp(
          start.directory + delta,
          minDirectory,
          available - start.filters,
        ),
      };
    }
    layout();
  }
  function save() {
    try {
      localStorage.setItem(storageKey, JSON.stringify(preference));
    } catch {
      /* Storage may be disabled. */
    }
  }
  for (const [index, handle] of handles.entries()) {
    let drag;
    handle.onpointerdown = (event) => {
      if (event.button !== 0 || !event.isPrimary) return;
      event.preventDefault();
      handle.focus({ preventScroll: true });
      handle.setPointerCapture(event.pointerId);
      drag = { id: event.pointerId, x: event.clientX, start: widths };
      workspace.classList.add("resizing-panes");
    };
    handle.onpointermove = (event) => {
      if (drag?.id === event.pointerId)
        move(index, drag.start, event.clientX - drag.x);
    };
    handle.onlostpointercapture = () => {
      if (!drag) return;
      drag = null;
      workspace.classList.remove("resizing-panes");
      if (preference) save();
    };
    handle.onkeydown = (event) => {
      const delta = {
        ArrowLeft: -16,
        ArrowRight: 16,
        Home: -Infinity,
        End: Infinity,
      }[event.key];
      if (typeof delta !== "number") return;
      event.preventDefault();
      move(index, widths, delta);
      save();
    };
  }
  layout();
  const observer = new ResizeObserver(() => {
    if (workspace.isConnected) layout();
    else observer.disconnect();
  });
  observer.observe(workspace);
}

const statuses = {
  new: "Лид",
  interested: "Интересно",
  call: "Созвон",
  later: "Позже",
  closed: "Закрыто",
  not_interested: "Не интересно",
  auto: "Автоответ",
};
const chatViews = {
  all: "Все переписки",
  answers: "Аутрич-ответы",
  other: "Остальные переписки",
};
const folderViews = {
  inbox: "Полученные",
  sent: "Отправленные",
  scheduled: "Отложенные",
  drafts: "Черновики",
};

const fileClip =
  '<svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="m8 13 7-7a3 3 0 0 1 4 4L9 20a5 5 0 0 1-7-7L13 2"/></svg>';
const noteMarker = `<svg class="note-marker" role="img" aria-label="Есть заметка" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2 2h12v8l-4 4H2zM10 14v-4h4M5 6h6M5 9h3"/></svg>`;
export function mailListRow(
  m,
  { chat, selected, labels, campaigns, escape: e },
) {
  const address =
    m.participant || m.from || m.to?.join(", ") || m.contact || "";
  const name =
    address.replace(/\s*<[^<>]+>\s*$/, "").replace(/^"(.*)"$/, "$1") ||
    m.contact ||
    address;
  const files =
    m.fileNames ||
    (Array.isArray(m.attachments)
      ? m.attachments.map((file) => file.name)
      : []);
  const date = new Date(m.created || m.updated);
  const today = new Date();
  const stamp =
    date.toDateString() === today.toDateString()
      ? date.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })
      : date.toLocaleDateString(
          "ru-RU",
          date.getFullYear() === today.getFullYear()
            ? { day: "numeric", month: "short" }
            : { day: "2-digit", month: "2-digit", year: "numeric" },
        );
  const unread = !m.read && m.status !== "draft";
  const snippet =
    m.snippet || (m.status === "draft" && m.format === "plain" ? m.body : "");
  // A chat opens at its latest incoming message. A later preview is our reply.
  const ownReply = chat && m.previewMessageId && m.previewMessageId !== m.id;
  const metadata = chat
    ? ""
    : [
        m.mailboxEmail,
        labels[m.kind] || m.kind,
        labels[m.status] || m.status,
        ...(m.folders || []),
        campaigns.find((c) => c.id === m.campaignId)?.name,
      ]
        .filter(Boolean)
        .join(" · ");
  return `<button type="button" class="thread-button chat-card mail-list-row ${unread ? "full-mail-unread" : ""}" data-message="${e(m.id)}" aria-current="${selected}">
    <span class="mail-list-sender" title="${e(address)}">${chat && m.hasNote ? noteMarker : ""}${e(name || "Без адреса")}</span>
    <time class="mail-list-date" title="${e(date.toLocaleString("ru-RU"))}">${e(stamp)}</time>
    <span class="mail-list-copy"><strong>${m.starred ? "★ " : ""}${e(m.subject || "Без темы")}</strong>${snippet ? `<span class="mail-list-snippet">${ownReply ? "Вы: " : ""}${e(snippet)}</span>` : ""}</span>
    ${m.unreadCount ? `<span class="chat-unread-count" aria-label="Непрочитанных сообщений: ${e(m.unreadCount)}">${e(m.unreadCount)}</span>` : ""}
    ${files.length ? `<span class="mail-list-files" title="${e(files.join(", "))}">${fileClip}<span>${e(files[0])}</span>${files.length > 1 ? `<b>+${files.length - 1}</b>` : ""}</span>` : ""}
    ${chat && m.status !== "new" ? `<small class="chat-row-status"><i class="chat-dot tone-${e(m.status)}"></i>${e(statuses[m.status] || m.status)}</small>` : ""}
    ${metadata ? `<small class="mail-list-meta" title="${e(metadata)}">${e(metadata)}</small>` : ""}
    ${m.status === "scheduled" && m.error ? `<small class="mail-list-warning" title="${e(m.error)}">${e(m.error)}</small>` : ""}
  </button>`;
}

function inboxFrame(e, opts, mailboxes, campaigns, view) {
  const chatFilter = (name, title, items) =>
    `<details class="chat-choice" data-choice="${name}"><summary>${title}<span data-choice-count></span></summary><input type="search" aria-label="Поиск в фильтре «${title}»" placeholder="Поиск"><div>${items.map(([id, text]) => `<label><input type="checkbox" value="${e(id)}"><span>${e(text)}</span></label>`).join("")}</div><p hidden>Ничего не найдено</p></details>`;
  const viewButton = ([key, title]) =>
    `<button type="button" data-view="${key}" aria-pressed="${key === view}">${title}${Object.hasOwn(chatViews, key) ? ` <span data-count="${key}" title="Непрочитанные диалоги">0</span>` : ""}</button>`;
  return `<div class="full-inbox chat-workspace">
    <aside class="chat-filters" id="inbox-filters">
      <div class="chat-scope"><h1>Инбокс</h1>
        <label class="mailbox-scope"><span>Почтовый ящик</span><select data-filter="mailboxId" aria-label="Почтовый ящик">${opts([["", "Все ящики"], ...mailboxes.map((m) => [m.id, m.email])], "")}</select></label>
      </div>
      <button class="primary" data-new>Написать письмо</button>
      <button type="button" class="chat-disclosure" data-view-toggle aria-expanded="false" aria-controls="inbox-views" title="Выбрать раздел инбокса"><span data-view-label>${chatViews[view] || folderViews[view]}</span></button>
      <button type="button" class="chat-disclosure" data-filters-toggle aria-expanded="false" aria-controls="inbox-secondary">Фильтры<span data-filter-count></span></button>
      <nav class="chat-folders inbox-navigation" id="inbox-views" aria-label="Разделы инбокса">
        <div class="inbox-view-group">${Object.entries(chatViews).map(viewButton).join("")}</div>
        <div class="inbox-view-group">${Object.entries(folderViews).map(viewButton).join("")}</div>
      </nav>
      <div id="inbox-secondary">
      <section class="chat-status-filters" aria-label="Фильтр по статусу"><h2>Статус</h2>
      ${["interested", "call", "later", "closed", "not_interested", "auto", "unread"].map((key) => `<button data-status-filter="${key}" aria-pressed="false"><i class="chat-dot tone-${key}" aria-hidden="true"></i>${statuses[key] || "Непрочитанные"}</button>`).join("")}</section>
      <div data-chat-choices>${chatFilter(
        "chatCampaign",
        "Кампания",
        campaigns.map((c) => [c.id, c.name]),
      )}</div>
      <div data-archive-choices hidden><label>Кампания<select data-filter="campaign">${opts([["", "Все кампании"], ...campaigns.map((c) => [c.id, c.name])], "")}</select></label>
      </div><div data-extra-filters hidden><label>Папка<select data-filter="folder"><option value="">Все папки</option></select></label><label>Тип<select data-filter="kind">${opts(
        [
          ["", "Все типы"],
          ["mail", "Обычные"],
          ["campaign", "Кампании"],
          ["reply", "Ответы"],
          ["warmup", "Прогрев"],
          ["bounce", "Недоставка"],
        ],
        "",
      )}</select></label></div>
      </div><div data-warnings role="status"></div></aside>
    <div class="chat-divider" tabindex="0" role="separator" aria-orientation="vertical" aria-controls="inbox-filters" aria-label="Ширина панели фильтров" title="Изменить ширину панели фильтров"></div>
    <section id="inbox-directory" class="full-mail-list chat-directory" aria-label="Список переписок"><div class="chat-tools"><div class="chat-switch"><h2 data-list-title>Все переписки</h2><button data-refresh class="chat-refresh" title="Обновить" aria-label="Обновить"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M20 7v5h-5M20 12a8 8 0 1 0-2 5M20 12a8 8 0 0 0-2-5"/></svg></button></div>
      <div data-warm hidden>Все тёплые сейчас <a href="#inbox">Сбросить фильтр</a></div>
      <form data-search role="search"><input name="search" type="search" aria-label="Поиск по перепискам" placeholder="Поиск"></form></div>
      <div data-list></div><div class="chat-pages" data-pages></div></section>
    <div class="chat-divider" tabindex="0" role="separator" aria-orientation="vertical" aria-controls="inbox-directory" aria-label="Ширина списка переписок" title="Изменить ширину списка переписок"></div>
    <section class="chat-reading"><section data-compose></section><section data-detail aria-label="Переписка"><div class="empty">Выберите переписку</div></section></section></div>`;
}

export function renderInboxSkeleton(host) {
  host.setAttribute("aria-label", "Загрузка почты");
  const shape = (width) =>
    `<i class="inbox-placeholder" style="width:${width}">&nbsp;</i>`;
  const rows = (archive) =>
    Array.from(
      { length: 8 },
      () =>
        `<div class="thread-button chat-card mail-list-row"><span class="mail-list-sender">${shape("7em")}</span><time class="mail-list-date">${shape("3em")}</time><span class="mail-list-copy"><strong>${shape("9em")}</strong><span class="mail-list-snippet">${shape("12em")}</span></span>${archive ? `<small class="mail-list-meta">${shape("8em")}</small>` : ""}</div>`,
    ).join("");
  const layout = host.getAttribute("layout");
  if (layout === "inbox") {
    host.innerHTML = inboxFrame(
      String,
      (items) => `<option>${items[0][1]}</option>`,
      [],
      [],
      "all",
    );
    const workspace = host.firstElementChild;
    workspace.inert = true;
    workspace.setAttribute("aria-hidden", "true");
    for (const selector of ["[data-archive-choices]", "[data-extra-filters]"])
      workspace.querySelector(selector).hidden = true;
    workspace.querySelector("[data-list]").innerHTML = rows(false);
    workspace.querySelector("[data-pages]").innerHTML =
      '<button>‹</button><span class="inbox-placeholder">0 – 0 из 0</span><button>›</button>';
    bindPaneWidths(workspace);
  } else if (layout === "inbox-messages") {
    host.innerHTML = rows(host.parentElement?.dataset.archive === "true");
  } else {
    host.innerHTML = `<article class="panel chat-thread">
      <button class="full-mail-back">К списку писем</button>
      <header class="chat-header"><span class="chat-avatar"></span><div class="chat-person"><strong>${shape("10em")}</strong></div><label class="chat-label"><select><option>&nbsp;</option></select></label><div class="chat-more">•••</div></header>
      <div class="full-mail-conversation-turns"><section class="full-mail-turn">
        <header><strong>${shape("10em")}</strong><time>${shape("5em")}</time></header>
        <div class="chat-envelope">${shape("48%")}<br>${shape("34%")}</div>
        <div class="full-mail-text">${shape("32%")}<br><br>${shape("82%")}<br>${shape("60%")}</div>
        <div class="full-mail-files"></div>
        <div class="actions full-mail-turn-actions"><button>Ответить</button><button>Переслать</button></div>
      </section></div></article>`;
    host.firstElementChild.inert = true;
    host.firstElementChild.setAttribute("aria-hidden", "true");
  }
}

function bindSnippets(form, editor, api, e, notice) {
  const trigger = form.querySelector("[data-snippets-btn]");
  const picker = form.querySelector("#snippet-picker");
  const score = form.querySelector("[data-deliverability]");
  let revision = 0;
  picker.onkeydown = (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      picker.hidePopover();
      trigger.focus({ preventScroll: true });
    } else if (
      event.key === "Enter" &&
      event.target.matches("input") &&
      !event.isComposing
    ) {
      event.preventDefault();
      picker.querySelector("[data-insert-snippet]")?.click();
    }
  };
  picker.ontoggle = async (event) => {
    const request = ++revision;
    if (event.newState === "closed") return;
    picker.innerHTML = '<p role="status">Загружаем шаблоны…</p>';
    const place = () => {
      const rect = trigger.getBoundingClientRect();
      const above = score.getBoundingClientRect().top - 8;
      const below = innerHeight - rect.bottom - 8;
      const up = above >= Math.min(330, below);
      Object.assign(picker.style, {
        left:
          Math.max(
            8,
            Math.min(innerWidth - picker.offsetWidth - 8, rect.left),
          ) + "px",
        top: up ? "auto" : rect.bottom + 6 + "px",
        bottom: up ? innerHeight - above + "px" : "auto",
        maxHeight: Math.max(100, (up ? above : below) - 10) + "px",
      });
    };
    place();
    const controller = new AbortController();
    const options = { signal: controller.signal };
    window.addEventListener("resize", place, options);
    document.addEventListener("scroll", place, { ...options, capture: true });
    picker.addEventListener("beforetoggle", () => controller.abort(), {
      once: true,
    });
    try {
      const { items } = await api("/snippets");
      if (
        request !== revision ||
        !form.isConnected ||
        !picker.matches(":popover-open")
      )
        return;
      picker.innerHTML = `<input type="search" aria-label="Поиск шаблонов" placeholder="Название, метка или текст">
        <div class="snippet-items"></div>
        <button type="button" data-manage>${items.length ? "Управление шаблонами" : "+ Создать первый шаблон"}</button>`;
      const search = picker.querySelector("input");
      const list = picker.querySelector(".snippet-items");
      search.oninput = () => {
        const query = search.value.trim().toLowerCase();
        const matches = items.filter((item) =>
          [item.title, item.shortcut, item.body]
            .join(" ")
            .toLowerCase()
            .includes(query),
        );
        list.innerHTML =
          matches
            .map(
              (item, i) =>
                `<button type="button" data-insert-snippet="${i}"><strong>${e(item.title)}</strong><small>${e(item.body.slice(0, 120))}</small></button>`,
            )
            .join("") ||
          `<p class="hint">${items.length ? "Шаблоны не найдены" : "Пока нет шаблонов"}</p>`;
        list.onclick = (event) => {
          const button = event.target.closest("[data-insert-snippet]");
          if (!button || trigger.disabled) return;
          picker.hidePopover();
          editor.insertText(matches[button.dataset.insertSnippet].body);
          editor.focus();
        };
      };
      search.oninput();
      search.focus({ preventScroll: true });
      picker.querySelector("[data-manage]").onclick = () => {
        picker.hidePopover();
        trigger.focus({ preventScroll: true });
        manageSnippets(form, items, api, e);
      };
    } catch (error) {
      if (request === revision && form.isConnected) {
        picker.hidePopover();
        notice(error.message, "error");
      }
    }
  };
}

function manageSnippets(compose, items, api, e) {
  const dialog = document.createElement("dialog");
  dialog.className = "snippet-dialog";
  dialog.setAttribute("aria-labelledby", "snippet-heading");
  dialog.setAttribute("closedby", "any");
  dialog.innerHTML = `<header><h2 id="snippet-heading">Управление шаблонами</h2><button type="button" aria-label="Закрыть">×</button></header>
  <div class="snippet-items"></div>
  <form>
    <h3>Новый шаблон</h3>
    <label>Название<input name="title" required autofocus></label>
    <label>Короткая метка (необязательно)<input name="shortcut"></label>
    <label>Текст шаблона<textarea name="body" required rows="4"></textarea></label>
    <p role="status"></p>
    <button class="primary">Сохранить</button> <button type="button" hidden>Отмена</button>
  </form>`;
  compose.after(dialog);
  const form = dialog.querySelector("form");
  const list = dialog.querySelector(".snippet-items");
  const cancel = form.querySelector('[type="button"]');
  const status = form.querySelector('[role="status"]');
  const fields = form.elements;
  let editing = null;
  function edit(item) {
    editing = item;
    status.textContent = "";
    form.querySelector("h3").textContent = item
      ? "Изменить шаблон"
      : "Новый шаблон";
    cancel.hidden = !item;
    for (const key of ["title", "shortcut", "body"])
      fields[key].value = item?.[key] ?? "";
    fields.title.focus();
  }
  function draw() {
    list.innerHTML = items
      .map(
        (item, i) =>
          `<div data-index="${i}"><strong>${e(item.title)}</strong><button type="button">Изменить</button><button type="button" class="danger">Удалить</button></div>`,
      )
      .join("");
  }
  async function submit(action) {
    if (dialog.inert) return;
    dialog.inert = true;
    status.textContent = "Сохраняем…";
    try {
      const message = await action();
      draw();
      dialog.inert = false;
      edit(null);
      status.textContent = message;
    } catch (error) {
      dialog.inert = false;
      status.textContent = error.message;
    }
  }
  const path = (item) => "/snippets/" + encodeURIComponent(item.id);
  list.onclick = (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    const item = items[button.parentElement.dataset.index];
    if (!button.matches(".danger")) return edit(item);
    if (confirm(`Удалить шаблон «${item.title}»?`))
      submit(async () => {
        const result = await api(path(item), undefined, "DELETE");
        if (!result.removed) throw new Error("Не удалось удалить шаблон");
        items.splice(items.indexOf(item), 1);
        return "Шаблон удалён";
      });
  };
  form.onsubmit = (event) => {
    event.preventDefault();
    const data = {
      title: fields.title.value.trim(),
      shortcut: fields.shortcut.value.trim(),
      body: fields.body.value,
    };
    if (!data.title || !data.body.trim()) {
      status.textContent = "Введите название и текст шаблона";
      return;
    }
    submit(async () => {
      const { item } = editing
        ? await api(path(editing), data, "PUT")
        : await api("/snippets", data);
      if (editing) items.splice(items.indexOf(editing), 1, item);
      else items.unshift(item);
      return "Шаблон сохранён";
    });
  };
  cancel.onclick = () => edit(null);
  dialog.querySelector("header button").onclick = () => dialog.close();
  dialog.onkeydown = (event) => {
    if (event.key === "Escape" && !event.isComposing) {
      event.preventDefault();
      dialog.close();
    }
  };
  dialog.onclose = () => dialog.remove();
  draw();
  dialog.showModal();
}

function bindNote(host, conversation, path, api, notice, escape, updated) {
  let note = conversation.note ?? conversation.chat?.note ?? "";
  function show(focus = false) {
    host.innerHTML = `${note ? `<span>${escape(note)}</span>` : ""}<button type="button">${note ? "Изменить" : "+ Добавить заметку"}</button>`;
    const button = host.querySelector("button");
    button.onclick = edit;
    if (focus) button.focus();
  }
  function edit() {
    host.innerHTML = `<form><textarea rows="2" aria-label="Заметка по переписке">${escape(note)}</textarea><button class="primary">Сохранить</button><button type="button">Отмена</button></form>`;
    const form = host.querySelector("form");
    const area = form.querySelector("textarea");
    area.focus();
    form.querySelector('[type="button"]').onclick = () => show(true);
    form.onkeydown = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (!area.disabled) show(true);
      }
    };
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (area.disabled) return;
      for (const control of form.elements) control.disabled = true;
      try {
        const result = await api(
          path + "/note",
          { note: area.value.trim() },
          "PUT",
        );
        if (!result.ok) throw new Error("Не удалось сохранить заметку");
        note = result.note;
        updated(Boolean(note));
        if (host.isConnected) {
          show(true);
          notice(note ? "Заметка сохранена" : "Заметка удалена");
        }
      } catch (error) {
        for (const control of form.elements) control.disabled = false;
        if (host.isConnected) notice(error.message, "error");
      }
    };
  }
  show();
}

export async function mountFullInbox({
  api,
  root,
  mailboxes = [],
  campaigns = [],
  openCampaign,
  restoreMessage,
  initialThreadId,
  initialStatus = "",
  escape,
  date,
  notice,
}) {
  const e = escape;
  const state = {
    view: "all",
    status: "",
    unread: "",
    mailboxId: "",
    folder: "",
    campaign: "",
    kind: "",
    search: "",
    page: 1,
    pageSize: 50,
  };
  let legacyChats = false;
  async function loadChats(query) {
    if (!legacyChats) {
      try {
        return await api("/mailbox/conversations?" + query);
      } catch (error) {
        if (error.status !== 404) throw error;
        legacyChats = true;
      }
    }
    return api("/mailbox/chats?" + query);
  }
  let folders = [],
    loadVersion = 0,
    detailVersion = 0,
    compose = null;
  const label = {
    draft: "Черновик",
    scheduled: "Запланировано",
    sent: "Отправлено",
    unknown: "Результат отправки неизвестен",
    pending: "В очереди",
    sending: "Отправляется",
    failed: "Ошибка отправки",
    received: "Получено",
    mail: "Обычное",
    warmup: "Прогрев",
    campaign: "Кампания",
    reply: "Ответ",
    bounce: "Недоставка",
  };
  const opts = (items, selected) =>
    items
      .map(
        ([value, text]) =>
          `<option value="${e(value)}" ${String(value) === String(selected) ? "selected" : ""}>${e(text)}</option>`,
      )
      .join("");
  const error = (err) => notice(err.message || String(err));
  const run = (fn) => async (event) => {
    try {
      await fn(event);
    } catch (err) {
      error(err);
    }
  };
  const isChat = () => Object.hasOwn(chatViews, state.view);
  root.innerHTML = inboxFrame(e, opts, mailboxes, campaigns, state.view);
  const find = (s) => root.querySelector(s);
  bindPaneWidths(find(".chat-workspace"));
  const list = find("[data-list]"),
    detail = find("[data-detail]");
  const viewToggle = find("[data-view-toggle]");
  const filtersToggle = find("[data-filters-toggle]");
  function togglePanel(open) {
    for (const button of [viewToggle, filtersToggle])
      button.setAttribute("aria-expanded", String(button === open));
  }
  for (const button of [viewToggle, filtersToggle]) {
    button.onclick = () =>
      togglePanel(
        button.getAttribute("aria-expanded") === "true" ? null : button,
      );
  }
  function updateFilterCount() {
    const count = isChat()
      ? root.querySelectorAll(
          '[data-status-filter][aria-pressed="true"], [data-choice] input:checked',
        ).length
      : [
          state.campaign,
          state.kind,
          state.view === "inbox" && state.folder,
        ].filter(Boolean).length;
    filtersToggle.hidden = ["drafts", "scheduled"].includes(state.view);
    find("[data-filter-count]").textContent = count ? String(count) : "";
  }

  let loadingList = false;
  let previousChats = "",
    displayedQuery = "";
  function waitForPane(pane, layout, isCurrent) {
    pane.inert = true;
    pane.setAttribute("aria-busy", "true");
    const showPlaceholder = () => {
      if (root.isConnected && isCurrent()) {
        pane.innerHTML = `<screen-skeleton layout="${layout}"></screen-skeleton>`;
        if (pane === detail) find(".chat-workspace").classList.add("chat-open");
      }
    };
    let timer;
    if (pane.firstElementChild) timer = setTimeout(showPlaceholder, 150);
    else showPlaceholder();
    return () => {
      clearTimeout(timer);
      if (isCurrent()) {
        pane.inert = false;
        pane.removeAttribute("aria-busy");
      }
    };
  }
  async function reload({ background = false } = {}) {
    if (background && loadingList) return;
    loadingList = true;
    const version = ++loadVersion;
    const chatMode = isChat();
    list.dataset.archive = String(!chatMode);
    const title = (chatMode ? chatViews : folderViews)[state.view];
    find("[data-warm]").hidden =
      !initialStatus ||
      !chatMode ||
      state.status !== "interested,call" ||
      !!state.unread;
    find("[data-list-title]").textContent = title;
    find("[data-view-label]").textContent = title;
    updateFilterCount();
    find(".chat-status-filters").hidden = !chatMode;
    find("[data-chat-choices]").hidden = !chatMode;
    find("[data-archive-choices]").hidden =
      chatMode || ["drafts", "scheduled"].includes(state.view);
    find("[data-extra-filters]").hidden = !["sent", "inbox"].includes(
      state.view,
    );
    const params = new URLSearchParams(state);
    if (state.view === "scheduled") {
      params.delete("campaign");
      params.delete("kind");
    }
    const query = params.toString();
    const changing = !background && (displayedQuery !== query || list.inert);
    const ready = changing
      ? waitForPane(list, "inbox-messages", () => version === loadVersion)
      : null;
    if (!background) {
      find("[data-pages]").inert = true;
      find("[data-refresh]").setAttribute("aria-busy", "true");
    }
    try {
      const result = isChat()
        ? await loadChats(query)
        : await api("/mailbox/messages?" + query);
      if (version !== loadVersion || !root.isConnected) return;
      const snapshot = JSON.stringify(result);
      if (!changing && displayedQuery === query && snapshot === previousChats)
        return;
      previousChats = snapshot;
      displayedQuery = query;
      const focusedMessage =
        !changing && document.activeElement?.dataset.message;
      const items = Array.isArray(result)
        ? result
        : result.items || result.drafts || [];
      folders = result.folders || folders;
      find('[data-filter="folder"]').innerHTML = opts(
        [
          ["", "Все папки"],
          ...folders.map((f) =>
            typeof f === "string"
              ? [f, f]
              : [f.folder || f.name, f.folder || f.name],
          ),
        ],
        state.folder,
      );
      const warnings = result.warnings || [];
      find("[data-warnings]").innerHTML = warnings.length
        ? `<details class="full-mail-sync"><summary>Состояние синхронизации · ${warnings.length}</summary>${warnings.map((w) => `<p>${e(typeof w === "string" ? w : w.error || w.message || JSON.stringify(w))}</p>`).join("")}</details>`
        : "";
      state.page = result.page || 1;
      if (result.counts) {
        const { answers, other } = result.counts;
        for (const [key, count] of Object.entries({
          answers,
          other,
          all: answers + other,
        })) {
          const badge = find(`[data-count="${key}"]`);
          badge.textContent = count;
          badge.hidden = false;
        }
      } else
        for (const badge of root.querySelectorAll("[data-count]"))
          badge.hidden = true;
      find('[data-filter="folder"]').disabled = state.view === "sent";
      find('[data-filter="campaign"]').disabled = state.view === "drafts";
      for (const filter of root.querySelectorAll("[data-status-filter]"))
        filter.disabled = !isChat();
      const entries = items.length
        ? items
            .map((m) =>
              mailListRow(m, {
                chat: chatMode,
                selected: m.id === selectedMessageId,
                labels: label,
                campaigns,
                escape: e,
              }),
            )
            .join("")
        : '<p class="chat-empty">По этим условиям ничего не найдено</p>';
      list.innerHTML = `<div class="chat-results${changing ? " chat-results-enter" : ""}">${entries}</div>`;
      const total = result.total ?? items.length,
        pageSize = result.pageSize || state.pageSize;
      find("[data-pages]").innerHTML =
        `<button data-prev title="Предыдущая страница" aria-label="Предыдущая страница" ${state.page <= 1 ? "disabled" : ""}>‹</button><span>${total ? (state.page - 1) * pageSize + 1 : 0} – ${Math.min(state.page * pageSize, total)} из ${total}</span><button data-next title="Следующая страница" aria-label="Следующая страница" ${state.page * pageSize >= total ? "disabled" : ""}>›</button>`;
      list.querySelectorAll("[data-message]").forEach(
        (button) =>
          (button.onclick = run(async () => {
            if (state.view === "drafts") {
              const draft = items.find(
                (m) => String(m.id) === button.dataset.message,
              );
              if (draft.replyToId || draft.forwardId)
                await showMessage(
                  draft.replyToId || draft.forwardId,
                  false,
                  draft,
                );
              else openCompose({ ...draft, draftId: draft.id });
            } else await showMessage(button.dataset.message);
          })),
      );
      if (changing && !matchMedia("(prefers-reduced-motion: reduce)").matches)
        list.animate([{ opacity: 0.6 }, { opacity: 1 }], {
          duration: 140,
          easing: "ease-out",
        });
      if (focusedMessage)
        list
          .querySelector(`[data-message="${CSS.escape(focusedMessage)}"]`)
          ?.focus({ preventScroll: true });
      const prev = find("[data-prev]"),
        next = find("[data-next]");
      if (prev)
        prev.onclick = run(async () => {
          state.page--;
          await reload();
        });
      if (next)
        next.onclick = run(async () => {
          state.page++;
          await reload();
        });
    } catch (err) {
      if (!background && version === loadVersion) {
        previousChats = "";
        displayedQuery = "";
        list.innerHTML = `<div class="alert">${e(err.message)}</div>`;
        find("[data-pages]").innerHTML = "";
      }
    } finally {
      ready?.();
      if (version === loadVersion) {
        loadingList = false;
        find("[data-pages]").inert = false;
        find("[data-refresh]").removeAttribute("aria-busy");
      }
    }
  }

  let composeInline = false;
  let closeCurrentCompose = () => {};
  let saveBeforeLeaving = async () => true;
  let selectedMessageId = null;
  function unavailableThread() {
    find(".chat-workspace").classList.add("chat-open");
    detail.innerHTML =
      '<div class="empty"><h2 role="alert">Переписка недоступна</h2><a href="#inbox">Вернуться к списку</a></div>';
  }
  async function showMessage(
    id,
    autoMarkRead = true,
    draft = null,
    linked = false,
  ) {
    const version = ++detailVersion;
    const threadPath = "/mailbox/conversations/" + encodeURIComponent(id);
    const legacyPath =
      "/mailbox/messages/" + encodeURIComponent(id) + "/conversation";
    if (composeInline && compose) {
      if (compose.locked) {
        notice("Дождитесь завершения отправки или сохранения.");
        return;
      }
      if (compose.replyToId) {
        if (!(await saveBeforeLeaving()) || version !== detailVersion) return;
      } else if (
        hasUnsavedCompose() &&
        !confirm(
          "Перейти без сохранения ответа? Сохраните черновик, чтобы вернуться к нему позже.",
        )
      )
        return;
      closeCurrentCompose();
    }
    const ready = waitForPane(
      detail,
      "inbox-thread",
      () => version === detailVersion,
    );
    selectedMessageId = id;
    root
      .querySelectorAll("[data-message]")
      .forEach((button) =>
        button.setAttribute(
          "aria-current",
          String(button.dataset.message === id),
        ),
      );
    let conversation;
    try {
      if (state.view === "scheduled") {
        const m = await api(`/mailbox/messages/${encodeURIComponent(id)}`);
        if (version !== detailVersion || !root.isConnected) return;
        if (m.status !== "scheduled") {
          leaveSelection();
          await reload();
          notice("Письмо уже вышло из очереди");
          return;
        }
        find(".chat-workspace").classList.add("chat-open");
        detail.innerHTML = `<article class="panel scheduled-letter"><button type="button" class="full-mail-back" data-back>К списку писем</button>
          <h2>${e(m.subject || "Без темы")}</h2><p>От: ${e(m.mailboxEmail)}${Object.keys(
            recipientLabels,
          )
            .filter((key) => m[key]?.length)
            .map(
              (key) => `<br>${recipientLabels[key]}: ${e(m[key].join(", "))}`,
            )
            .join("")}</p>
          <p><strong>Запланировано на ${e(date(m.scheduledAt))}</strong></p>
          ${
            m.error
              ? `<p class="alert" role="alert">${e(m.error)}</p>`
              : m.scheduledAt <= Date.now()
                ? "<p>Ожидает обработки. Отправка учитывает подключение и лимит ящика.</p>"
                : ""
          }
          <div data-preview></div><div class="full-mail-files">${(m.attachments || []).map((f) => `<a href="/api/mailbox/attachments/${encodeURIComponent(f.id)}" download>${e(f.name)}</a>`).join(" ")}</div>
          <button type="button" data-cancel-schedule>Отменить и вернуть в черновики</button></article>`;
        renderMessageBody(detail.querySelector("[data-preview]"), m);
        detail.querySelector("[data-back]").onclick = leaveSelection;
        detail.querySelector("[data-cancel-schedule]").onclick = run(
          async (event) => {
            event.currentTarget.disabled = true;
            try {
              await api(
                `/mailbox/scheduled/${encodeURIComponent(id)}/cancel`,
                {},
              );
              await selectView(find('[data-view="drafts"]'));
              notice("Отправка отменена. Письмо в черновиках.");
            } finally {
              const button = detail.querySelector("[data-cancel-schedule]");
              if (button) button.disabled = false;
            }
          },
        );
        return;
      }
      conversation = await api(
        `${legacyChats ? legacyPath : threadPath}${state.mailboxId && !draft ? "?mailboxId=" + encodeURIComponent(state.mailboxId) : ""}`,
      );
      // Older servers expose drafts through the standalone collection.
      if (!conversation.replyDrafts) {
        const ids = new Set(conversation.items.map((item) => item.id));
        conversation.replyDrafts = (await api("/mailbox/drafts")).filter(
          (item) => ids.has(item.replyToId),
        );
      }
    } catch (err) {
      if (version !== detailVersion || !root.isConnected) return;
      find(".chat-workspace").classList.add("chat-open");
      if (linked) return unavailableThread();
      detail.innerHTML =
        '<p role="alert">Не удалось загрузить переписку.</p><button data-retry-thread>Повторить</button>';
      detail.querySelector("[data-retry-thread]").onclick = run(() =>
        showMessage(id),
      );
      throw err;
    } finally {
      ready();
    }
    if (version !== detailVersion || !root.isConnected) return;
    const turns = conversation.items || [];
    const replyDrafts = new Map();
    for (const item of conversation.replyDrafts) {
      if (!replyDrafts.has(item.replyToId))
        replyDrafts.set(item.replyToId, item);
    }
    for (const turn of turns) {
      try {
        const recovery = JSON.parse(
          sessionStorage.getItem(replyRecoveryKey(turn.id)),
        );
        if (recovery?.replyToId === turn.id) {
          const previous = replyDrafts.get(turn.id);
          if (!previous || recovery.updated >= previous.updated)
            replyDrafts.set(turn.id, {
              ...previous,
              ...recovery,
              id: recovery.draftId || previous?.id,
              recovered: true,
            });
        }
      } catch {
        /* Server drafts still work when browser storage is unavailable. */
      }
    }
    const m = turns.find((item) => item.id === id);
    if (!m) {
      if (linked) return unavailableThread();
      find(".chat-workspace").classList.add("chat-open");
      detail.textContent = "Письмо не найдено";
      return;
    }
    const outgoing = m.direction === "out";
    const detached = mailboxes.find((b) => b.id === m.mailboxId)?.detached;
    const chat = conversation.chat;
    const contact = externalContact(m, chat?.contact, mailboxes);
    const domain = contact.slice(contact.lastIndexOf("@"));
    const suppression = contact
      ? `<button class="stop-trigger" popovertarget="stop-menu" ${chat?.blocked ? "disabled" : ""}>${chat?.blocked ? "В стоп-листе" : "В стоп-лист"}</button><div popover id="stop-menu"><button value="${e(contact)}">Заблокировать адрес (${e(contact)})</button><button value="${e(domain)}">Заблокировать весь домен (${e(domain)})</button></div>`
      : "";
    const campaign = campaigns.find((c) => c.id === chat?.campaignId);
    detail.querySelector(".thread-measuring")?.remove();
    detail.insertAdjacentHTML(
      "beforeend",
      `<article class="panel chat-thread thread-measuring" inert><button type="button" class="full-mail-back" data-list-back>К списку писем</button><header class="chat-header"><span class="chat-avatar" aria-hidden="true">${e((chat?.contact || m.from || "П").slice(0, 2).toUpperCase())}</span><div class="chat-person"><strong>${e(chat?.contact || m.from || m.subject)}</strong>${campaign ? `<button data-open-campaign>${e(campaign.name)}</button>` : ""}</div><label class="chat-label"><select data-chat-label aria-label="Статус диалога">${opts(Object.entries(statuses), chat?.status || "new")}</select></label>${suppression}<details class="chat-more"><summary title="Действия с перепиской" aria-label="Действия с перепиской">•••</summary><div><button data-chat-unread>Пометить как непрочитанное</button></div></details></header><section class="chat-note"></section><details class="full-mail-message-actions" ${isChat() ? "hidden" : ""}><summary>Действия с выбранным письмом</summary><div class="actions"><button data-mail-action="${m.read ? "unread" : "read"}">${m.read ? "Отметить непрочитанным" : "Отметить прочитанным"}</button><button data-mail-action="${m.starred ? "unstar" : "star"}">${m.starred ? "Убрать звезду" : "Отметить звездой"}</button>${!outgoing ? '<button data-mail-action="archive">В архив</button><button data-mail-action="spam">В спам</button><button data-mail-action="trash">В корзину</button>' : ""}</div></details><div data-body></div></article>`,
    );
    const thread = detail.lastElementChild;
    if (!legacyChats)
      bindNote(
        thread.querySelector(".chat-note"),
        conversation,
        threadPath,
        api,
        notice,
        e,
        (present) => {
          const sender = list.querySelector(
            `[data-message="${CSS.escape(chat?.id || id)}"] .mail-list-sender`,
          );
          sender?.querySelector(".note-marker")?.remove();
          if (present && isChat())
            sender?.insertAdjacentHTML("afterbegin", noteMarker);
        },
      );
    thread.querySelector("[data-list-back]").onclick = () => {
      find(".chat-workspace").classList.remove("chat-open");
      find(".full-mail-list").scrollIntoView({ block: "start" });
      find("[data-list] button")?.focus({ preventScroll: true });
    };
    if (detached) {
      thread
        .querySelectorAll(
          '[data-reply], [data-reply-all], [data-mail-action="archive"], [data-mail-action="spam"], [data-mail-action="trash"]',
        )
        .forEach((b) => (b.disabled = true));
      const hint = document.createElement("p");
      hint.className = "hint";
      hint.textContent =
        "Почта отключена. История доступна, действия у провайдера остановлены.";
      thread.prepend(hint);
    }
    const body = thread.querySelector("[data-body]");
    const renderTurnDiagnostic = (diag) => {
      if (!diag) return "";
      const sev =
        diag.severity === "critical"
          ? "critical"
          : diag.severity === "warning"
            ? "warning"
            : "info";
      const contactTag = diag.recipient
        ? `<span class="inbox-diag-tag ${diag.suppressedLead ? "bad" : "ok"}">${e(diag.recipient)}: ${diag.suppressedLead ? "в стоп-листе" : "контакт не заблокирован"}</span>`
        : "";
      const ipTag = diag.senderIp
        ? `<span class="inbox-diag-tag">IP: ${e(diag.senderIp)}</span>`
        : "";
      const rblTag = diag.rblName
        ? `<span class="inbox-diag-tag bad">RBL: ${e(diag.rblName)}</span>`
        : "";
      const auth = diag.authSummary;
      const authTags = auth
        ? [
            ["SPF", auth.spf],
            ["DKIM", auth.dkim],
            ["DMARC", auth.dmarc],
          ]
            .filter(([, v]) => v && v !== "unknown")
            .map(
              ([k, v]) =>
                `<span class="inbox-diag-tag ${v === "pass" || v === "bestguesspass" ? "ok" : "bad"}">${k}: ${e(v)}</span>`,
            )
            .join("")
        : "";
      const findings = (diag.findings || [])
        .slice(0, 3)
        .map(
          (f) =>
            `<div class="inbox-diag-item"><strong>${e(f.title)}</strong>${f.fix ? `<p>${e(f.fix)}</p>` : ""}${f.url && String(f.url).startsWith("https://") ? `<a href="${e(f.url)}" target="_blank" rel="noopener noreferrer">Проверить / снять блокировку ↗</a>` : ""}</div>`,
        )
        .join("");
      return `<div class="inbox-diag ${sev}"><strong>${e(diag.summaryRu)}</strong><div class="inbox-diag-tags">${contactTag}${ipTag}${rblTag}${authTags}</div>${findings}${diag.rawExcerpt ? `<details class="inbox-diag-raw"><summary>Технические детали</summary><pre>${e(diag.rawExcerpt)}</pre></details>` : ""}</div>`;
    };
    body.classList.add("full-mail-conversation-turns");
    body.innerHTML = turns
      .map(
        (item, i) =>
          `<section class="full-mail-turn ${item.direction === "out" ? "outgoing" : "incoming"}"><header><strong>${e(item.subject || "Без темы")}</strong><time>${e(date(item.created))}</time></header><div class="chat-envelope">От: ${e(item.from || item.mailboxEmail || "")}<br>Кому: ${e((item.to || []).join(", "))}${item.cc?.length ? "<br>Копия: " + e(item.cc.join(", ")) : ""}</div>${renderTurnDiagnostic(item.diagnostic)}${item.status === "unknown" ? '<p role="alert">Результат SMTP неизвестен. Проверьте журнал провайдера. Повторная отправка отключена.</p>' : ""}${item.sentCopyError ? '<p role="alert">Копия отправленного письма не сохранена: ' + e(item.sentCopyError) + "</p>" : ""}${item.deliveryWarning ? '<p role="alert">Частичная отправка: ' + e(item.deliveryWarning) + "</p>" : ""}<div data-turn-body="${i}"></div><div class="full-mail-files">${(item.attachments || []).map((file) => `<a href="/api/mailbox/attachments/${encodeURIComponent(file.id)}" download="${e(file.name)}">${e(file.name)} (${Math.ceil(file.size / 1024)} КБ)</a>`).join(" ")}</div><div class="actions full-mail-turn-actions"><button data-turn-reply="${i}" ${detached ? "disabled" : ""}>Ответить</button>${addsReplyRecipients(item) ? `<button data-turn-reply-all="${i}" ${detached ? "disabled" : ""}>Ответить всем</button>` : ""}<button data-turn-forward="${i}">Переслать</button></div></section>`,
      )
      .join("");
    const composeHost = document.createElement("div");
    composeHost.className = "thread-compose-slot";
    body.append(composeHost);
    const messageBodies = body.querySelectorAll("[data-turn-body]");
    turns.forEach((item, i) =>
      renderMessageBody(messageBodies[i], item, item.id !== id),
    );
    function renderMessageBody(host, item, lazy = false) {
      if (item.html) {
        const frame = document.createElement("iframe");
        if (lazy) frame.loading = "lazy";
        frame.setAttribute(
          "sandbox",
          "allow-same-origin allow-popups allow-popups-to-escape-sandbox",
        );
        frame.onload = () => {
          const doc = frame.contentDocument;
          if (!doc?.body) return;
          new ResizeObserver(([entry]) => {
            const height =
              entry.borderBoxSize?.[0]?.blockSize ?? doc.body.offsetHeight;
            sizeMailFrame(frame, height);
          }).observe(doc.body);
        };
        frame.title = "Текст письма";
        frame.className = "full-mail-body";
        frame.srcdoc =
          `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src ${item.direction === "out" ? "'self' https:" : "data:"}; form-action 'none'; base-uri 'none'"><style>body{display:flow-root;margin:0;padding:8px 0;font:14px/1.55 system-ui;overflow-wrap:anywhere;color:#20242b}a{color:#4543a9}img{max-width:100%}</style>` +
          item.html;
        host.append(frame);
      } else
        host.innerHTML = `<div class="full-mail-text">${e(item.text || "Письмо без текста")}</div>`;
    }
    thread.querySelectorAll("[data-mail-action]").forEach(
      (button) =>
        (button.onclick = run(async () => {
          button.disabled = true;
          try {
            await api(`/mailbox/messages/${encodeURIComponent(id)}/action`, {
              action: button.dataset.mailAction,
            });
            await reload();
            await showMessage(id, false);
          } finally {
            button.disabled = false;
          }
        })),
    );
    const respond = (index, all, saved = null, focus = true) => {
      const target = turns[index];
      const trigger = body.querySelector(
        `[data-turn-${all ? "reply-all" : "reply"}="${index}"]`,
      );
      const host = composeHost;
      const recipients = replyRecipients(target, target.mailboxEmail, all);
      if (composeInline && compose?.replyToId === target.id && !saved) {
        if (compose.locked) return;
        const form = host.querySelector("form");
        if (compose.replyAll !== all) {
          compose.replyAll = all;
          form.elements.to.value = recipients.to.join(", ");
          form.elements.cc.value = recipients.cc.join(", ");
          for (const field of [form.elements.to, form.elements.cc])
            field.dispatchEvent(new Event("input", { bubbles: true }));
        }
        form.querySelector(".ql-editor").focus();
        return;
      }
      saved ||= replyDrafts.get(target.id);
      return openCompose(
        saved
          ? { ...saved, draftId: saved.id }
          : {
              mailboxId: target.mailboxId,
              ...recipients,
              subject: `Re: ${target.subject || ""}`,
              replyToId: target.id,
              replyAll: all,
            },
        {
          host,
          inline: true,
          trigger,
          focus,
          saved: (item) => replyDrafts.set(target.id, item),
          deleted: () => replyDrafts.delete(target.id),
        },
      );
    };
    for (const button of body.querySelectorAll(
      "[data-turn-reply], [data-turn-reply-all]",
    )) {
      const all = button.hasAttribute("data-turn-reply-all");
      const index = Number(
        all ? button.dataset.turnReplyAll : button.dataset.turnReply,
      );
      button.onclick = run(() => respond(index, all));
    }
    const forward = (index, saved = null, focus = true) => {
      const target = turns[index];
      return openCompose(
        saved
          ? {
              ...saved,
              draftId: saved.id,
              forwardFiles: saved.forwardAttachmentIds
                ? target.attachments
                : [],
              forwardAttachmentIds: saved.forwardAttachmentIds || [],
            }
          : {
              mailboxId: target.mailboxId,
              forwardId: target.id,
              forwardFiles: target.attachments,
              forwardAttachmentIds: target.attachments.map((f) => f.id),
              subject: "Fwd: " + (target.subject || ""),
              includeOriginal: true,
            },
        {
          inline: true,
          host: composeHost,
          focus,
          trigger: body.querySelector(`[data-turn-forward="${index}"]`),
        },
      );
    };
    for (const button of body.querySelectorAll("[data-turn-forward]"))
      button.onclick = run(() => forward(Number(button.dataset.turnForward)));
    if (!draft && !compose) {
      draft = [...replyDrafts.values()].sort(
        (a, b) => b.updated - a.updated,
      )[0];
    } else if (draft?.replyToId) {
      const recovered = replyDrafts.get(draft.replyToId);
      draft =
        recovered?.recovered && recovered.id === draft.id
          ? recovered
          : conversation.replyDrafts.find((item) => item.id === draft.id);
    }
    const mobile = matchMedia("(max-width: 800px)").matches;
    const reader = detail.closest(".chat-reading");
    const turnIndex = draft
      ? turns.findIndex(
          (turn) => turn.id === (draft.replyToId || draft.forwardId),
        )
      : isChat() && !linked
        ? turns.length - 1
        : turns.indexOf(m);
    const target =
      messageBodies[Math.max(0, turnIndex)].closest(".full-mail-turn");
    const isCurrent = () => version === detailVersion && thread.isConnected;
    detail.inert = true;
    await measureOpeningFrames(
      thread,
      target,
      mobile ? window.innerHeight : reader.clientHeight,
      isCurrent,
    );
    if (!isCurrent()) {
      thread.remove();
      return;
    }
    for (const old of Array.from(detail.children))
      if (old !== thread) old.remove();
    find(".chat-workspace").classList.add("chat-open");
    thread.classList.remove("thread-measuring");
    thread.inert = detail.inert = false;
    if (draft?.forwardId) await forward(turns.indexOf(m), draft, false);
    else if (draft?.replyToId && !detached) {
      const index = turns.findIndex((turn) => turn.id === draft.replyToId);
      if (index >= 0) await respond(index, !!draft.replyAll, draft, false);
    }
    if (!isCurrent()) return;
    const editor = composeHost.querySelector(".ql-editor");
    const anchor = editor || target;
    const headerHeight = thread.querySelector(".chat-header").offsetHeight;
    const box = anchor.getBoundingClientRect();
    if (mobile) {
      if (!editor && turnIndex === 0)
        detail.scrollIntoView({ block: "start", behavior: "instant" });
      else
        anchor.scrollIntoView({
          block:
            box.height + headerHeight > window.innerHeight ? "start" : "end",
          behavior: "instant",
        });
      (editor || thread.querySelector("[data-list-back]")).focus({
        preventScroll: true,
      });
    } else {
      const pane = reader.getBoundingClientRect();
      reader.scrollTop +=
        box.height + headerHeight > reader.clientHeight
          ? box.top - pane.top - headerHeight
          : box.bottom - pane.bottom;
      editor?.focus({ preventScroll: true });
    }
    const select = detail.querySelector("[data-chat-label]");
    select.onchange = run(async () => {
      select.disabled = true;
      try {
        await api(legacyChats ? legacyPath : threadPath, {
          action: "status",
          status: select.value,
        });
        if (chat) chat.status = select.value;
        if (root.isConnected && version === detailVersion) await reload();
      } catch (err) {
        select.value = chat?.status || "new";
        throw err;
      } finally {
        select.disabled = false;
      }
    });

    const menu = detail.querySelector("#stop-menu");
    if (menu) {
      const trigger = detail.querySelector(".stop-trigger");
      menu.onbeforetoggle = (event) => {
        if (event.newState !== "open") return;
        const rect = trigger.getBoundingClientRect();
        menu.style.top =
          Math.min(rect.bottom + 6, window.innerHeight / 2) + "px";
        menu.style.right = Math.max(12, window.innerWidth - rect.right) + "px";
      };
      menu.onclick = run(async (event) => {
        const entry = event.target.closest("button")?.value;
        if (!entry) return;
        menu.hidePopover();
        trigger.disabled = true;
        try {
          const result = await api("/suppressions", {
            entry,
            reason: "manual",
          });
          if (!result.ok || result.invalid.length)
            throw new Error("Не удалось добавить " + entry);
          trigger.textContent = "В стоп-листе";
          notice(entry + " в стоп-листе", "success");
        } catch (err) {
          trigger.disabled = false;
          throw err;
        }
      });
    }
    const unreadButton = detail.querySelector("[data-chat-unread]");
    const latestIncoming = turns.filter((t) => t.direction === "in").at(-1);
    unreadButton.disabled = !latestIncoming;
    unreadButton.onclick = run(async () => {
      await api(
        "/mailbox/messages/" +
          encodeURIComponent(latestIncoming.id) +
          "/action",
        { action: "unread" },
      );
      unreadButton.closest("details").open = false;
      await reload();
      notice("Диалог помечен как непрочитанный");
    });
    const campaignButton = detail.querySelector("[data-open-campaign]");
    if (campaignButton)
      campaignButton.onclick = run(async () => {
        if (!(await root.prepareInboxExit())) return;
        await openCampaign(campaign.id, id);
      });
    if (
      autoMarkRead &&
      (isChat()
        ? turns.some((t) => t.direction === "in" && !t.read)
        : !m.read && !outgoing)
    ) {
      let changed = false;
      try {
        const unread = isChat()
          ? turns.filter((t) => t.direction === "in" && !t.read)
          : [m];
        for (const item of unread) {
          await api(`/mailbox/messages/${encodeURIComponent(item.id)}/action`, {
            action: "read",
          });
          changed = true;
        }
        const readButton = detail.querySelector('[data-mail-action="read"]');
        if (version === detailVersion && readButton) {
          readButton.dataset.mailAction = "unread";
          readButton.textContent = "Отметить непрочитанным";
        }
      } catch (err) {
        error(err);
      } finally {
        if (changed && root.isConnected) await reload();
      }
    }
  }

  let hasUnsavedCompose = () => false;
  root.prepareInboxExit = async () => {
    if (!compose) return true;
    if (compose.replyToId) {
      const previous = compose;
      if (!(await saveBeforeLeaving())) return false;
      if (previous === compose) closeCurrentCompose();
      return true;
    }
    if (compose.locked) {
      notice("Дождитесь завершения операции.");
      return false;
    }
    return (
      !hasUnsavedCompose() ||
      confirm("В письме есть несохранённые изменения. Покинуть инбокс?")
    );
  };
  async function openCompose(initial = {}, placement = {}) {
    if (composeInline && compose && !compose.locked) {
      const previous = compose;
      if (compose.replyToId && !(await saveBeforeLeaving())) return;
      if (previous === compose && !hasUnsavedCompose()) closeCurrentCompose();
    }
    if (placement.host && !placement.host.isConnected) return;
    if (compose) {
      notice(
        "Сохраните или закройте открытое письмо перед созданием следующего.",
      );
      return;
    }
    compose = {
      mailboxId: "",
      to: [],
      cc: [],
      bcc: [],
      subject: "",
      body: "",
      format: "plain",
      attachments: [],
      ...initial,
      requestId: null,
      locked: false,
    };
    composeInline = !!placement.inline;
    const host = placement.host || find("[data-compose]");
    if (placement.inline)
      placement.trigger?.closest(".full-mail-turn")?.after(host);
    const senderOptions = opts(
      [
        ["", "Выберите ящик"],
        ...mailboxes
          .filter((m) => !m.detached && m.enabled)
          .map((m) => [m.id, m.email]),
      ],
      compose.mailboxId,
    );
    host.classList.toggle("full-mail-inline-reply", !!placement.inline);
    host.innerHTML = renderCompose(compose, senderOptions, e);
    const form = host.querySelector("form"),
      status = form.querySelector("[data-send-status]");
    if (placement.focus === false) form.classList.add("restored-reply");
    form.toggleAttribute(
      "data-include-original",
      compose.includeOriginal === true && !!compose.forwardId,
    );
    const editing = compose;
    const autosave = Boolean(editing.replyToId);
    const recipients = bindRecipients(form);
    const reply = bindCompose(form, {
      api,
      notice,
      recipients,
      locked: () => editing.locked,
      scheduledAt: editing.scheduledAt,
    });
    bindSnippets(form, reply.editor, api, e, notice);
    const read = () => {
      for (const name of ["mailboxId", "subject", "body", "format"])
        editing[name] = form.elements[name].value;
      Object.assign(editing, recipients());
      if (editing.forwardFiles?.length)
        editing.forwardAttachmentIds = Array.from(
          form.querySelectorAll("[data-forward-file]:checked"),
        ).map((input) => input.value);
      const { forwardFiles, recovered, ...payload } = editing;
      payload.scheduledAt = reply.scheduledAt();
      return payload;
    };
    const snapshot = () => {
      const payload = read();
      return JSON.stringify([
        payload.mailboxId,
        payload.to,
        payload.cc,
        payload.bcc,
        payload.subject,
        payload.body,
        payload.format,
        payload.attachments,
        payload.forwardAttachmentIds,
        payload.replyAll,
        payload.scheduledAt,
      ]);
    };
    let savedSnapshot = initial.recovered ? null : snapshot();
    let saveTimer, pendingSave;
    const draftStatus = form.querySelector("[data-draft-status]");
    const createId = initial.createId || crypto.randomUUID();
    const setDraftStatus = (text) => {
      if (draftStatus && draftStatus.textContent !== text)
        draftStatus.textContent = text;
    };
    hasUnsavedCompose = () =>
      editing === compose && snapshot() !== savedSnapshot;
    async function persist(force) {
      let next = snapshot();
      while (next !== savedSnapshot || (force && !editing.draftId)) {
        setDraftStatus("Сохранение…");
        const payload = { ...read(), id: editing.draftId, createId };
        const draft = await api("/mailbox/drafts", payload);
        editing.draftId = draft.id;
        savedSnapshot = next;
        placement.saved?.(draft);
        form.querySelector("[data-delete]").hidden = false;
        next = snapshot();
      }
      setDraftStatus(editing.draftId ? "Черновик сохранён" : "");
      if (autosave) {
        form.querySelector("[data-save]").hidden = true;
        try {
          sessionStorage.removeItem(replyRecoveryKey(editing.replyToId));
        } catch {}
      }
    }
    function flush(force = false) {
      clearTimeout(saveTimer);
      pendingSave ??= persist(force)
        .catch((err) => {
          setDraftStatus("Не удалось сохранить: " + err.message);
          form.querySelector("[data-save]").hidden = false;
          throw err;
        })
        .finally(() => {
          pendingSave = null;
        });
      return pendingSave;
    }
    function scheduleSave() {
      if (!autosave || editing !== compose || editing.locked) return;
      clearTimeout(saveTimer);
      setDraftStatus("Сохранение…");
      saveTimer = setTimeout(() => {
        if (editing === compose && !editing.locked) flush().catch(() => {});
      }, 550);
    }
    saveBeforeLeaving = async () => {
      if (editing.locked || reply.imageBusy()) {
        notice("Дождитесь завершения операции.");
        return false;
      }
      try {
        await flush();
        return editing === compose && !editing.locked && !reply.imageBusy();
      } catch (err) {
        notice("Черновик не сохранён. " + err.message, "error");
        return false;
      }
    };
    const lifecycle = new AbortController();
    if (autosave) {
      form.addEventListener("input", scheduleSave);
      form.addEventListener("change", scheduleSave);
      document.addEventListener(
        "visibilitychange",
        () => {
          if (document.hidden && !editing.locked && hasUnsavedCompose())
            flush().catch(() => {});
        },
        { signal: lifecycle.signal },
      );
      window.addEventListener(
        "pagehide",
        () => {
          if (editing !== compose || !hasUnsavedCompose()) return;
          try {
            sessionStorage.setItem(
              replyRecoveryKey(editing.replyToId),
              JSON.stringify({ ...read(), createId, updated: Date.now() }),
            );
          } catch {
            /* Large attachments may exceed the tab's recovery quota. */
          }
        },
        { signal: lifecycle.signal },
      );
      if (initial.recovered) scheduleSave();
      else if (editing.draftId) setDraftStatus("Черновик сохранён");
    }
    let scoreTimer = null;
    let scoreSeq = 0;
    let scoreExpanded = false;
    let scoreLoading = false;
    let scoreResult = null;
    let scoreError = "";
    const scoreHost = form.querySelector("[data-deliverability]");
    const drawScore = () => {
      if (!scoreHost) return;
      const restoreFocus = scoreHost.contains(document.activeElement);
      scoreHost.innerHTML = renderDeliverabilityWidget(scoreResult, {
        expanded: scoreExpanded,
        loading: scoreLoading,
        error: scoreError,
        escape: e,
      });
      const button = scoreHost.querySelector("button");
      button.disabled = editing.locked;
      if (restoreFocus) button.focus({ preventScroll: true });
    };
    const scorePayload = () => {
      const payload = read();
      return {
        mailboxId: payload.mailboxId,
        to: payload.to,
        cc: payload.cc,
        bcc: payload.bcc,
        subject: payload.subject,
        body: payload.body,
        format: payload.format,
        attachments: (payload.attachments || []).map((a) => ({
          name: a.name,
          type: a.type,
          size: Math.floor(((a.data || "").length * 3) / 4),
        })),
      };
    };
    const runScore = async () => {
      if (!scoreHost || !compose || !form.isConnected) return;
      clearTimeout(scoreTimer);
      const seq = ++scoreSeq;
      scoreLoading = true;
      scoreError = "";
      drawScore();
      try {
        const res = await api("/mailbox/deliverability", scorePayload());
        if (seq !== scoreSeq || !compose || !form.isConnected) return;
        scoreResult = res;
        scoreLoading = false;
        drawScore();
      } catch (err) {
        if (seq !== scoreSeq || !compose || !form.isConnected) return;
        scoreLoading = false;
        scoreError = err?.status
          ? err.message
          : "Проверьте подключение к сети.";
        drawScore();
      }
    };
    const scheduleScore = (delay = 350) => {
      if (!scoreHost) return;
      scoreSeq++;
      clearTimeout(scoreTimer);
      scoreTimer = setTimeout(runScore, delay);
    };
    if (scoreHost) {
      drawScore();
      scoreHost.onclick = (event) => {
        if (event.target.closest("[data-score-retry]")) return runScore();
        if (event.target.closest("[data-score-toggle]")) {
          scoreExpanded = !scoreExpanded;
          drawScore();
        }
      };
      form.addEventListener("input", (event) => {
        const name = event.target?.name;
        if (
          event.target.matches("[data-add-address]") ||
          ["to", "cc", "bcc", "subject", "body"].includes(name)
        ) {
          scheduleScore(name === "body" ? 380 : 280);
        }
      });
      form.addEventListener("change", (event) => {
        const name = event.target?.name;
        if (["mailboxId", "format", "to", "cc", "bcc"].includes(name)) {
          scheduleScore(120);
        }
      });
      scheduleScore(100);
    }
    const renderAttachments = () => {
      form.querySelector("[data-attachments]").innerHTML = compose.attachments
        .map(
          (a, i) =>
            `<span>${e(a.name)} <button type="button" data-remove="${i}" ${compose.locked ? "disabled" : ""}>Убрать</button></span>`,
        )
        .join(" ");
      form.querySelectorAll("[data-remove]").forEach(
        (b) =>
          (b.onclick = () => {
            compose.attachments.splice(Number(b.dataset.remove), 1);
            renderAttachments();
            reply.refresh();
            scheduleSave();
            scheduleScore(120);
          }),
      );
    };
    renderAttachments();
    let uploading = false;
    form.querySelector("[data-files]").onchange = run(async (event) => {
      const files = Array.from(event.target.files || []);
      const existing = compose.attachments.reduce(
        (sum, a) => sum + Math.floor(((a.data || "").length * 3) / 4),
        0,
      );
      if (
        compose.attachments.length + files.length > 20 ||
        existing + files.reduce((n, f) => n + f.size, 0) > MAX_ATTACHMENTS
      ) {
        event.target.value = "";
        throw new Error("Вложения превышают лимит: 8 МБ суммарно и 20 файлов.");
      }
      uploading = true;
      setComposeLocked(true);
      try {
        const added = await Promise.all(
          files.map(
            (file) =>
              new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () =>
                  resolve({
                    name: file.name,
                    type: file.type || "application/octet-stream",
                    data: String(reader.result).split(",")[1],
                  });
                reader.onerror = () =>
                  reject(new Error(`Не удалось прочитать ${file.name}`));
                reader.readAsDataURL(file);
              }),
          ),
        );
        compose.attachments.push(...added);
        renderAttachments();
        scheduleScore(120);
      } finally {
        uploading = false;
        event.target.value = "";
        setComposeLocked(false);
        scheduleSave();
      }
    });
    const close = () => {
      clearTimeout(saveTimer);
      lifecycle.abort();
      clearTimeout(scoreTimer);
      scoreSeq++;
      compose = null;
      composeInline = false;
      host.innerHTML = "";
      host.classList.remove("full-mail-inline-reply");
    };
    closeCurrentCompose = close;
    function setComposeLocked(locked) {
      editing.locked = locked;
      reply.editor.setDisabled(locked);
      for (const element of form.elements) element.disabled = locked;
      if (!locked) reply.refresh();
    }
    form.querySelector("[data-close]").onclick = run(async () => {
      if (autosave && !compose.locked) {
        if (!(await saveBeforeLeaving()) || compose !== editing) return;
      } else if (
        hasUnsavedCompose() &&
        !confirm(
          "Закрыть письмо без сохранения изменений? Чтобы сохранить текст, нажмите «Сохранить черновик».",
        )
      )
        return;
      close();
      placement.trigger?.focus({ preventScroll: true });
    });
    form.querySelector("[data-save]").onclick = run(async () => {
      if (compose.locked || uploading) return;
      if (autosave) {
        await flush(true);
        notice("Черновик сохранён");
        return;
      }
      const payload = { ...read(), id: compose.draftId };
      setComposeLocked(true);
      try {
        const draft = await api("/mailbox/drafts", payload);
        compose.draftId = draft.id || draft.draft?.id || compose.draftId;
        savedSnapshot = snapshot();
        notice("Черновик сохранён");
        await reload();
      } finally {
        setComposeLocked(false);
      }
    });
    form.querySelector("[data-delete]").onclick = run(async () => {
      if (compose.locked || uploading) return;
      if (!confirm("Удалить этот черновик? Восстановить его будет нельзя."))
        return;
      const draftId = compose.draftId;
      setComposeLocked(true);
      try {
        clearTimeout(saveTimer);
        if (pendingSave) await pendingSave.catch(() => {});
        await api(`/mailbox/drafts/${encodeURIComponent(draftId)}/delete`, {});
        placement.deleted?.();
        close();
        await reload();
      } finally {
        if (host.contains(form)) setComposeLocked(false);
      }
    });
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (
        compose.locked ||
        uploading ||
        reply.imageBusy() ||
        !form.reportValidity()
      )
        return;
      const payload = read();
      payload.scheduledAt = reply.scheduledAt();
      if (payload.scheduledAt !== null && !(payload.scheduledAt > Date.now())) {
        notice("Выберите дату и время в будущем");
        form.querySelector("[data-send-time]").focus();
        return;
      }
      if (!(payload.to.length || payload.cc.length || payload.bcc.length)) {
        notice("Добавьте хотя бы одного получателя");
        form.querySelector("[data-add-address]").focus();
        return;
      }
      setComposeLocked(true);
      if (autosave) {
        try {
          await flush();
          payload.draftId = editing.draftId;
        } catch (err) {
          setComposeLocked(false);
          notice("Черновик не сохранён. " + err.message, "error");
          return;
        }
      }
      compose.requestId ||= crypto.randomUUID();
      payload.requestId = compose.requestId;
      status.textContent = payload.scheduledAt
        ? "Планируем отправку…"
        : "Отправляется…";
      try {
        const result = await api(
            payload.scheduledAt ? "/mailbox/schedule" : "/mailbox/send",
            payload,
          ),
          message = result.message || result;
        if (message.status === "scheduled") {
          close();
          if (state.mailboxId) {
            state.mailboxId = payload.mailboxId;
            find('[data-filter="mailboxId"]').value = state.mailboxId;
          }
          state.folder = state.kind = state.campaign = state.search = "";
          for (const key of ["folder", "kind", "campaign"])
            find(`[data-filter="${key}"]`).value = "";
          search.reset();
          await selectView(find('[data-view="scheduled"]'));
          notice("Отправка запланирована на " + date(message.created));
        } else if (message.status === "sent") {
          notice(
            result.deliveryWarning || message.deliveryWarning
              ? "Письмо отправлено частично. Откройте его в отправленных, чтобы проверить отклонённых получателей."
              : result.sentCopyError || message.sentCopyError
                ? "Письмо отправлено. Копия в папке отправленных не сохранена."
                : "Письмо отправлено",
          );
          const inlineSent = composeInline;
          close();
          if (inlineSent) {
            await reload();
            await showMessage(selectedMessageId, false);
            return;
          }
          state.view = "sent";
          if (state.mailboxId) {
            state.mailboxId = payload.mailboxId;
            find('[data-filter="mailboxId"]').value = payload.mailboxId;
          }
          state.folder = "";
          state.page = 1;
          root
            .querySelectorAll("[data-view]")
            .forEach((button) =>
              button.setAttribute(
                "aria-pressed",
                String(button.dataset.view === "sent"),
              ),
            );
          await reload();
        } else
          status.innerHTML = `<div class="alert">${e(label[message.status] || message.status || "Результат отправки неизвестен")}. Повторная отправка отключена. Проверьте журнал отправленных и почтового провайдера.</div>`;
      } catch (err) {
        if (payload.scheduledAt && host.contains(form)) {
          status.textContent =
            err.message +
            (err.status >= 400 && err.status < 500
              ? ""
              : ". Проверьте папку «Отложенные» или повторите запрос.");
          setComposeLocked(false);
        } else if (host.contains(form))
          status.innerHTML = `<div class="alert">${e(err.message)}. Результат отправки может быть неизвестен. Повторная отправка отключена; проверьте отправленные письма у провайдера. Код запроса: ${e(payload.requestId)}</div>`;
      } finally {
        if (host.contains(form))
          form.querySelector("[data-close]").disabled = false;
      }
    };
    if (placement.focus !== false) {
      const input = form.querySelector(
        placement.inline
          ? ".ql-editor"
          : initial.mailboxId
            ? "#add-recipient-to"
            : '[name="mailboxId"]',
      );
      input.focus({ preventScroll: true });
      input.scrollIntoView({
        block: "nearest",
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "instant"
          : "smooth",
      });
    }
  }

  find("[data-new]").onclick = run(() =>
    openCompose({ mailboxId: state.mailboxId }),
  );
  find("[data-refresh]").onclick = run(reload);
  for (const group of root.querySelectorAll("[data-choice]")) {
    const labels = Array.from(group.querySelectorAll("label"));
    group.querySelector("input[type=search]").oninput = (event) => {
      const needle = event.target.value.trim().toLowerCase();
      labels.forEach(
        (label) =>
          (label.hidden = !label.textContent.toLowerCase().includes(needle)),
      );
      group.querySelector("p").hidden = labels.some((label) => !label.hidden);
    };
    group.onchange = run(async (event) => {
      if (event.target.type !== "checkbox") return;
      const checked = Array.from(group.querySelectorAll("input:checked")).map(
        (i) => i.value,
      );
      state[group.dataset.choice] = checked.join(",");
      group.querySelector("[data-choice-count]").textContent = checked.length
        ? " · " + checked.length
        : "";
      state.page = 1;
      await reload();
    });
  }
  let timer;
  const search = find("[data-search]");
  search.oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (root.isConnected) search.requestSubmit();
    }, 220);
  };
  function readStatusFilters() {
    const selected = Array.from(
      root.querySelectorAll('[data-status-filter][aria-pressed="true"]'),
      (b) => b.dataset.statusFilter,
    );
    state.status = selected.filter((s) => s !== "unread").join(",");
    state.unread = selected.includes("unread") ? "1" : "";
  }
  const requested = new Set(initialStatus.split(","));
  for (const button of root.querySelectorAll("[data-status-filter]")) {
    button.setAttribute(
      "aria-pressed",
      String(requested.has(button.dataset.statusFilter)),
    );
    button.onclick = run(async () => {
      const active = button.getAttribute("aria-pressed") === "true";
      button.setAttribute("aria-pressed", String(!active));
      readStatusFilters();
      state.page = 1;
      await reload();
    });
  }
  readStatusFilters();
  find("[data-search]").onsubmit = run(async (event) => {
    event.preventDefault();
    clearTimeout(timer);
    state.search = new FormData(event.target).get("search");
    state.page = 1;
    await reload();
  });
  root.querySelectorAll("[data-filter]").forEach(
    (input) =>
      (input.onchange = run(async () => {
        if (input.dataset.filter === "mailboxId") {
          if (!(await leaveSelection())) {
            input.value = state.mailboxId;
            return;
          }
          state.folder = "";
        }
        state[input.dataset.filter] = input.value;
        state.page = 1;
        await reload();
      })),
  );
  async function leaveSelection() {
    const version = ++detailVersion;
    if (compose) {
      if (compose.replyToId) {
        if (!(await saveBeforeLeaving()) || version !== detailVersion)
          return false;
      } else if (compose.locked || hasUnsavedCompose()) {
        notice("Сохраните или закройте письмо перед переходом.");
        return false;
      }
      closeCurrentCompose();
    }
    selectedMessageId = null;
    detail.inert = false;
    detail.removeAttribute("aria-busy");
    find(".chat-workspace").classList.remove("chat-open");
    detail.innerHTML = '<div class="empty">Выберите переписку</div>';
    return true;
  }
  const previousViews = [];
  async function selectView(button, back = false) {
    if (!(await leaveSelection())) return;
    togglePanel(null);
    if (viewToggle.getClientRects().length)
      viewToggle.focus({ preventScroll: true });
    if (back) previousViews.pop();
    else if (state.view !== button.dataset.view) previousViews.push(state.view);
    state.view = button.dataset.view;
    state.page = 1;
    if (state.view === "all") {
      clearTimeout(timer);
      state.search = state.status = state.unread = state.chatCampaign = "";
      search.reset();
      for (const filter of root.querySelectorAll("[data-status-filter]"))
        filter.setAttribute("aria-pressed", "false");
      for (const checkbox of root.querySelectorAll(
        "[data-choice] input:checked",
      ))
        checkbox.checked = false;
      find("[data-choice-count]").textContent = "";
    }
    root
      .querySelectorAll("[data-view]")
      .forEach((b) => b.setAttribute("aria-pressed", String(b === button)));
    await reload();
  }
  root.querySelectorAll("[data-view]").forEach((button) => {
    button.onclick = run(() => selectView(button));
  });
  root.escapeInbox = async () => {
    const openPanel = find('.chat-disclosure[aria-expanded="true"]');
    if (openPanel?.getClientRects().length) {
      togglePanel(null);
      openPanel.focus();
      return true;
    }
    if (compose) {
      const panel = find(".full-mail-compose [data-insert-panel]");
      if (closeEditorPanel(panel)) return true;
      const schedulePanel = find(".full-mail-compose [data-schedule-panel]");
      if (schedulePanel && !schedulePanel.hidden && !compose.locked) {
        schedulePanel.querySelector("[data-now]").click();
        return true;
      }
      if (compose.locked)
        notice("Дождитесь завершения отправки или сохранения.");
      else find("[data-close]")?.click();
      if (!compose && !selectedMessageId) find("[data-new]").focus();
      return true;
    }
    if (selectedMessageId || !detail.querySelector(".empty")) {
      const selected = find('[data-message][aria-current="true"]');
      await leaveSelection();
      selected?.setAttribute("aria-current", "false");
      (selected || find("[data-search] input"))?.focus({ preventScroll: true });
      return true;
    }
    const previous = previousViews.at(-1);
    if (!previous) return false;
    const button = find(`[data-view="${previous}"]`);
    await selectView(button, true);
    if (button.getClientRects().length) button.focus();
    return true;
  };
  await Promise.all([
    reload(),
    initialThreadId ? showMessage(initialThreadId, false, null, true) : null,
  ]);
  if (!initialThreadId && restoreMessage)
    await showMessage(restoreMessage, false);
  const refreshChats = setInterval(() => {
    if (!root.isConnected) clearInterval(refreshChats);
    else if (!document.hidden && isChat()) void reload({ background: true });
  }, 30000);
  return { reload };
}
