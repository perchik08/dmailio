import { mountEditor } from "./editor.js";

function renderReply(draft, senderOptions, escape) {
  const title = draft.forwardId ? "Переслать" : "Ответить";
  const addressList = (addresses) => escape([addresses].flat().join(", "));
  return `<form class="panel full-mail-compose" aria-label="${draft.forwardId ? "Пересылка письма" : "Ответ на письмо"}">
    <header class="reply-heading"><strong>${title}</strong><button type="button" data-close aria-label="${draft.forwardId ? "Закрыть пересылку" : "Закрыть ответ"}" title="Закрыть">×</button></header>
    <label class="reply-row"><span>Отправитель</span><select name="mailboxId" required>${senderOptions}</select></label>
    <div class="reply-row"><label for="reply-add-address">Кому</label><div class="reply-addresses">
      <input type="hidden" name="to" value="${addressList(draft.to)}"><span data-chips></span>
      <input id="reply-add-address" type="email" multiple data-add-address aria-label="Добавить получателя" placeholder="Добавить адрес">
    </div></div>
    ${[
      ["cc", "Копия"],
      ["bcc", "Скрытая копия"],
    ]
      .map(
        ([key, label]) =>
          `<label class="reply-row" ${draft[key]?.length ? "" : "hidden"}><span>${label}</span><input name="${key}" value="${addressList(draft[key])}"></label>`,
      )
      .join("")}
    <label class="reply-row"><span>Тема</span><input name="subject" value="${escape(draft.subject)}" maxlength="998"></label>
    <div class="reply-body"><input type="hidden" name="format" value="${escape(draft.format)}"><textarea name="body" aria-label="${draft.forwardId ? "Текст пересылки" : "Текст ответа"}" placeholder="Текст письма">${escape(draft.body)}</textarea></div>
    ${draft.forwardFiles?.length ? `<fieldset class="forward-files"><legend>Переслать вложения</legend>${draft.forwardFiles.map((f) => `<label><input type="checkbox" data-forward-file value="${escape(f.id)}" ${draft.forwardAttachmentIds?.includes(f.id) ? "checked" : ""}>${escape(f.name)}</label>`).join("")}</fieldset>` : ""}<div data-attachments></div><div data-send-status role="status"></div>
    <footer class="reply-actions"><button class="primary" type="submit" data-send>Отправить</button>
      <input type="file" multiple data-files hidden>
      <button type="button" data-attach title="Прикрепить файл" aria-label="Прикрепить файл"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 15 7-7a2 2 0 0 0-3-3l-8 8a5 5 0 0 0 7 7l9-9M8 14l7-7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></button>
      <button type="button" data-save>Сохранить черновик</button>${draft.draftId ? '<button type="button" data-delete>Удалить черновик</button>' : ""}
    </footer></form>`;
}

function bindReply(form, { api, notice, parseRecipients, locked }) {
  const { to, cc, body, format, mailboxId } = form.elements;
  const add = form.querySelector("[data-add-address]");
  const chips = form.querySelector("[data-chips]");
  const addresses = () => [
    ...new Set(
      parseRecipients([to.value, add.value].join(",")).map((s) =>
        s.toLowerCase(),
      ),
    ),
  ];
  function renderChips() {
    chips.replaceChildren();
    for (const email of parseRecipients(to.value)) {
      const chip = document.createElement("span");
      chip.className = "reply-chip";
      chip.append(email);
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "×";
      remove.setAttribute("aria-label", "Убрать " + email);
      remove.onclick = () => {
        to.value = parseRecipients(to.value)
          .filter((s) => s !== email)
          .join(", ");
        to.dispatchEvent(new Event("input", { bubbles: true }));
        add.focus();
      };
      chip.append(remove);
      chips.append(chip);
    }
    cc.closest("label").hidden = !cc.value;
  }
  function commit() {
    if (!add.value.trim() || !add.checkValidity()) return;
    to.value = addresses().join(", ");
    add.value = "";
    to.dispatchEvent(new Event("input", { bubbles: true }));
  }
  add.onblur = commit;
  add.onkeydown = (event) => {
    if (!["Enter", ",", ";"].includes(event.key)) return;
    event.preventDefault();
    if (add.reportValidity()) commit();
  };
  to.addEventListener("input", renderChips);
  renderChips();
  const editor = mountEditor(body, {
    api,
    notify: notice,
    compact: true,
    format: format.value,
    onFormat: (v) => {
      format.value = v;
    },
  });
  const attach = form.querySelector("[data-attach]");
  attach.after(form.querySelector(".compose-toolbar"));
  attach.onclick = () => form.querySelector("[data-files]").click();
  const refresh = () => {
    form.querySelector("[data-send]").disabled =
      locked() ||
      !mailboxId.value ||
      !addresses().length ||
      !add.validity.valid ||
      !body.value.trim();
  };
  form.addEventListener("input", refresh);
  form.addEventListener("change", refresh);
  refresh();
  return { addresses, refresh, editor };
}

const MAX_ATTACHMENTS = 8 * 1024 * 1024;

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

export async function mountFullInbox({
  api,
  root,
  mailboxes = [],
  campaigns = [],
  openCampaign,
  escape,
  date,
  notice,
}) {
  const e = escape;
  const state = {
    view: "answers",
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
  let folders = [],
    loadVersion = 0,
    detailVersion = 0,
    compose = null;
  const label = {
    draft: "Черновик",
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
  const statuses = {
    new: "Лид",
    interested: "Интересно",
    closed: "Закрыто",
    not_interested: "Не интересно",
    auto: "Автоответ",
  };
  const isChat = () => ["answers", "other"].includes(state.view);
  const chatFilter = (name, title, items) =>
    `<details class="chat-choice" data-choice="${name}"><summary>${title}<span data-choice-count></span></summary><input type="search" aria-label="Поиск в фильтре «${title}»" placeholder="Поиск"><div>${items.map(([id, text]) => `<label><input type="checkbox" value="${e(id)}"><span>${e(text)}</span></label>`).join("")}</div><p hidden>Ничего не найдено</p></details>`;
  const viewButton = ([key, title]) =>
    `<button type="button" data-view="${key}" aria-pressed="${key === state.view}">${title}${["answers", "other"].includes(key) ? ` <span data-count="${key}" title="Непрочитанные диалоги">0</span>` : ""}</button>`;
  root.innerHTML = `<div class="full-inbox chat-workspace">
    <aside class="chat-filters"><h1>Инбокс</h1>
      <section class="chat-status-filters" aria-label="Фильтр по статусу"><h2>Статус</h2>
      ${["interested", "closed", "not_interested", "auto", "unread"].map((key) => `<button data-status-filter="${key}" aria-pressed="false"><i class="chat-dot tone-${key}" aria-hidden="true"></i>${statuses[key] || "Непрочитанные"}</button>`).join("")}</section>
      <div data-chat-choices>${chatFilter(
        "chatCampaign",
        "Рассылка",
        campaigns.map((c) => [c.id, c.name]),
      )}${chatFilter(
        "chatMailbox",
        "Отправитель",
        mailboxes.map((m) => [m.id, m.email]),
      )}</div>
      <div data-archive-choices hidden><label>Рассылка<select data-filter="campaign">${opts([["", "Все кампании"], ...campaigns.map((c) => [c.id, c.name])], "")}</select></label>
      <label>Отправитель<select data-filter="mailboxId">${opts([["", "Все ящики"], ...mailboxes.map((m) => [m.id, m.email])], "")}</select></label>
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
      <nav class="chat-folders" aria-label="Почтовые папки">${[
        ["inbox", "Полученные"],
        ["sent", "Отправленные"],
        ["drafts", "Черновики"],
      ]
        .map(viewButton)
        .join("")}</nav>
      <button class="primary" data-new>Написать письмо</button><div data-warnings role="status"></div></aside>
    <section class="full-mail-list chat-directory" aria-label="Список переписок"><div class="chat-tools"><div class="chat-switch">${[
      ["answers", "Ответы"],
      ["other", "Остальное"],
    ]
      .map(viewButton)
      .join(
        "",
      )}<button data-refresh class="chat-refresh" title="Обновить" aria-label="Обновить"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M20 7v5h-5M20 12a8 8 0 1 0-2 5M20 12a8 8 0 0 0-2-5"/></svg></button></div>
      <form data-search role="search"><input name="search" type="search" aria-label="Поиск по перепискам" placeholder="Поиск"></form></div>
      <div data-list></div><div class="chat-pages" data-pages></div></section>
    <section class="chat-reading"><section data-compose></section><section data-detail aria-label="Переписка"><div class="empty">Выберите переписку</div></section></section></div>`;
  const find = (s) => root.querySelector(s);
  const list = find("[data-list]"),
    detail = find("[data-detail]");

  async function reload() {
    const version = ++loadVersion;
    list.textContent = "Загрузка…";
    try {
      const result = await api(
        (isChat() ? "/mailbox/chats?" : "/mailbox/messages?") +
          new URLSearchParams(state),
      );
      if (version !== loadVersion || !root.isConnected) return;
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
      for (const [key, count] of Object.entries(result.counts || {}))
        find(`[data-count="${key}"]`).textContent = count;
      find("[data-chat-choices]").hidden = !isChat();
      find("[data-archive-choices]").hidden = isChat();
      find("[data-extra-filters]").hidden = !["sent", "inbox"].includes(
        state.view,
      );
      find('[data-filter="folder"]').disabled = state.view === "sent";
      find('[data-filter="campaign"]').disabled = state.view === "drafts";
      for (const filter of root.querySelectorAll("[data-status-filter]"))
        filter.disabled = !isChat();
      list.innerHTML = items.length
        ? items
            .map((m) =>
              isChat()
                ? `<button class="thread-button chat-card ${m.read ? "" : "full-mail-unread"}" data-message="${e(m.id)}" aria-current="${m.id === selectedMessageId}"><span><strong>${e(m.contact || "Неизвестный адрес")}</strong><time>${e(new Date(m.created).toLocaleDateString("ru-RU"))}</time></span><small>${e(m.subject || "Без темы")}</small>${m.status !== "new" ? `<small class="chat-row-status"><i class="chat-dot tone-${e(m.status)}"></i>${e(statuses[m.status])}</small>` : ""}</button>`
                : `<button class="thread-button ${m.read || state.view === "drafts" ? "" : "full-mail-unread"}" data-message="${e(m.id)}"><strong>${m.starred ? "★ " : ""}${e(m.subject || "Без темы")}</strong><small>${e(m.from || m.to?.join(", ") || "")} · ${e(m.mailboxEmail || mailboxes.find((b) => b.id === m.mailboxId)?.email || "")}</small><small>${e(date(m.created || m.updated))} · ${e(label[m.kind] || m.kind || "")}${m.status ? ` · ${e(label[m.status] || m.status)}` : ""}${(Array.isArray(m.attachments) ? m.attachments.length : m.attachments) ? " · 📎" : ""}</small><small>${(m.folders || []).map((f) => `<span class="badge">${e(f)}</span>`).join(" ")}${m.campaignId ? ` <span class="badge">${e(campaigns.find((c) => c.id === m.campaignId)?.name || m.campaignId)}</span>` : ""}</small></button>`,
            )
            .join("")
        : '<p class="chat-empty">По этим условиям ничего не найдено</p>';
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
      if (version === loadVersion) {
        list.innerHTML = `<div class="alert">${e(err.message)}</div>`;
        find("[data-pages]").innerHTML = "";
      }
    }
  }

  let composeInline = false;
  let closeCurrentCompose = () => {};
  let selectedMessageId = null;
  async function showMessage(id, autoMarkRead = true, draft = null) {
    if (composeInline && compose) {
      if (compose.locked) {
        notice("Дождитесь завершения отправки или сохранения.");
        return;
      }
      if (
        hasUnsavedCompose() &&
        !confirm(
          "Перейти без сохранения ответа? Сохраните черновик, чтобы вернуться к нему позже.",
        )
      )
        return;
      closeCurrentCompose();
    }
    const version = ++detailVersion;
    detail.textContent = "Загрузка письма…";
    let conversation;
    try {
      conversation = await api(
        `/mailbox/messages/${encodeURIComponent(id)}/conversation`,
      );
    } catch (err) {
      if (version !== detailVersion) return;
      detail.innerHTML =
        '<p role="alert">Не удалось загрузить переписку.</p><button data-retry-thread>Повторить</button>';
      detail.querySelector("[data-retry-thread]").onclick = run(() =>
        showMessage(id),
      );
      throw err;
    }
    const turns = conversation.items || [];
    const m = turns.find((item) => item.id === id);
    if (!m) {
      detail.textContent = "Письмо не найдено";
      return;
    }
    if (version !== detailVersion) return;
    selectedMessageId = id;
    root
      .querySelectorAll("[data-message]")
      .forEach((button) =>
        button.setAttribute(
          "aria-current",
          String(button.dataset.message === id),
        ),
      );
    const outgoing = m.direction === "out";
    const detached = mailboxes.find((b) => b.id === m.mailboxId)?.detached;
    find(".chat-workspace").classList.add("chat-open");
    const chat = conversation.chat;
    const campaign = campaigns.find((c) => c.id === chat?.campaignId);
    detail.innerHTML = `<article class="panel chat-thread"><button type="button" class="full-mail-back" data-list-back>К списку писем</button><header class="chat-header"><span class="chat-avatar" aria-hidden="true">${e((chat?.contact || m.from || "П").slice(0, 2).toUpperCase())}</span><div class="chat-person"><strong>${e(chat?.contact || m.from || m.subject)}</strong>${campaign ? `<button data-open-campaign>${e(campaign.name)}</button>` : ""}</div><label class="chat-label"><select data-chat-label aria-label="Статус диалога">${opts(Object.entries(statuses), chat?.status || "new")}</select></label><details class="chat-more"><summary title="Действия с перепиской" aria-label="Действия с перепиской">•••</summary><div><button data-chat-unread>Пометить как непрочитанное</button><button data-block ${chat?.blocked ? "disabled" : ""}>${chat?.blocked ? "В чёрном списке" : "Добавить в чёрный список"}</button></div></details></header>${m.status === "unknown" ? '<div class="alert">Результат SMTP неизвестен. Проверьте отправку у почтового провайдера. Автоматического повтора нет.</div>' : ""}${m.sentCopyError ? `<div class="alert">Письмо отправлено, но копия в папке отправленных не сохранена: ${e(m.sentCopyError)}</div>` : ""}<details class="full-mail-message-actions" ${isChat() ? "hidden" : ""}><summary>Действия с выбранным письмом</summary><div class="actions"><button data-mail-action="${m.read ? "unread" : "read"}">${m.read ? "Отметить непрочитанным" : "Отметить прочитанным"}</button><button data-mail-action="${m.starred ? "unstar" : "star"}">${m.starred ? "Убрать звезду" : "Отметить звездой"}</button>${!outgoing ? '<button data-mail-action="archive">В архив</button><button data-mail-action="spam">В спам</button><button data-mail-action="trash">В корзину</button>' : ""}</div></details><div data-body></div></article>`;
    detail.querySelector("[data-list-back]").onclick = () => {
      find(".chat-workspace").classList.remove("chat-open");
      find(".full-mail-list").scrollIntoView({ block: "start" });
      find("[data-list] button")?.focus({ preventScroll: true });
    };
    if (globalThis.matchMedia?.("(max-width: 800px)").matches) {
      detail.scrollIntoView({ block: "start" });
      detail.querySelector("[data-list-back]").focus({ preventScroll: true });
    }
    if (detached) {
      detail
        .querySelectorAll(
          '[data-reply], [data-reply-all], [data-mail-action="archive"], [data-mail-action="spam"], [data-mail-action="trash"]',
        )
        .forEach((b) => (b.disabled = true));
      const hint = document.createElement("p");
      hint.className = "hint";
      hint.textContent =
        "Почта отключена. История доступна, действия у провайдера остановлены.";
      detail.querySelector("article").prepend(hint);
    }
    const body = detail.querySelector("[data-body]");
    if (m.deliveryWarning) {
      const warning = document.createElement("div");
      warning.className = "alert";
      warning.textContent = "Частичная отправка: " + m.deliveryWarning;
      body.before(warning);
    }
    body.classList.add("full-mail-conversation-turns");
    body.innerHTML = turns
      .map(
        (item, i) =>
          `<section class="full-mail-turn ${item.direction === "out" ? "outgoing" : "incoming"}"><header><strong>${e(item.subject || "Без темы")}</strong><time>${e(date(item.created))}</time></header><div class="chat-envelope">От: ${e(item.from || item.mailboxEmail || "")}<br>Кому: ${e((item.to || []).join(", "))}${item.cc?.length ? "<br>Копия: " + e(item.cc.join(", ")) : ""}</div>${item.status === "unknown" ? '<p role="alert">Результат SMTP неизвестен. Проверьте журнал провайдера. Повторная отправка отключена.</p>' : ""}${item.sentCopyError ? '<p role="alert">Копия отправленного письма не сохранена: ' + e(item.sentCopyError) + "</p>" : ""}${item.deliveryWarning ? '<p role="alert">Частичная отправка: ' + e(item.deliveryWarning) + "</p>" : ""}<div data-turn-body="${i}"></div><div class="full-mail-files">${(item.attachments || []).map((file) => `<a href="/api/mailbox/attachments/${encodeURIComponent(file.id)}" download="${e(file.name)}">${e(file.name)} (${Math.ceil(file.size / 1024)} КБ)</a>`).join(" ")}</div><div class="actions full-mail-turn-actions"><button data-turn-reply="${i}" ${detached ? "disabled" : ""}>Ответить</button><button data-turn-reply-all="${i}" ${detached ? "disabled" : ""}>Ответить всем</button><button data-turn-forward="${i}">Переслать</button></div><div data-inline-reply="${i}"></div></section>`,
      )
      .join("");
    turns.forEach((item, i) => {
      const host = body.querySelector(`[data-turn-body="${i}"]`);
      if (item.html) {
        const frame = document.createElement("iframe");
        frame.setAttribute(
          "sandbox",
          "allow-same-origin allow-popups allow-popups-to-escape-sandbox",
        );
        frame.onload = () => {
          const doc = frame.contentDocument;
          if (!doc?.body) return;
          const resize = () => {
            frame.style.height =
              Math.max(60, doc.body.offsetHeight + 16) + "px";
          };
          new ResizeObserver(resize).observe(doc.body);
          resize();
        };
        frame.title = "Текст письма";
        frame.className = "full-mail-body";
        frame.srcdoc =
          "<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'\"><style>body{display:flow-root;margin:0;padding:8px 0;font:14px/1.55 system-ui;overflow-wrap:anywhere;color:#20242b}a{color:#4543a9}img{max-width:100%}</style>" +
          item.html;
        host.append(frame);
      } else
        host.innerHTML = `<div class="full-mail-text">${e(item.text || "Письмо без текста")}</div>`;
    });
    detail.querySelectorAll("[data-mail-action]").forEach(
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
    const respond = (index, all, saved = null) => {
      const target = turns[index];
      const trigger = body.querySelector(
        `[data-turn-${all ? "reply-all" : "reply"}="${index}"]`,
      );
      const host = body.querySelector(`[data-inline-reply="${index}"]`);
      const recipients = replyRecipients(target, target.mailboxEmail, all);
      if (composeInline && compose?.replyToId === target.id && !saved) {
        if (compose.locked) return;
        const form = host.querySelector("form");
        if (compose.replyAll !== all) {
          compose.replyAll = all;
          form.elements.to.value = recipients.to.join(", ");
          form.elements.cc.value = recipients.cc.join(", ");
          form.elements.to.dispatchEvent(new Event("input", { bubbles: true }));
        }
        form.querySelector(".ql-editor").focus();
        return;
      }
      openCompose(
        saved
          ? { ...saved, draftId: saved.id }
          : {
              mailboxId: target.mailboxId,
              ...recipients,
              subject: /^re:/i.test(target.subject || "")
                ? target.subject
                : `Re: ${target.subject || ""}`,
              replyToId: target.id,
              replyAll: all,
            },
        { host, inline: true, trigger },
      );
    };
    for (const button of body.querySelectorAll(
      "[data-turn-reply], [data-turn-reply-all]",
    )) {
      const all = button.hasAttribute("data-turn-reply-all");
      const index = Number(
        all ? button.dataset.turnReplyAll : button.dataset.turnReply,
      );
      button.onclick = () => respond(index, all);
    }
    const forward = (index, saved = null) => {
      const target = turns[index];
      openCompose(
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
              subject: /^fwd:/i.test(target.subject || "")
                ? target.subject
                : "Fwd: " + (target.subject || ""),
              body:
                "---------- Пересылаемое письмо ----------\nОт: " +
                (target.from || "") +
                "\nТема: " +
                (target.subject || "") +
                "\n\n" +
                (target.text || ""),
            },
        {
          inline: true,
          host: body.querySelector(`[data-inline-reply="${index}"]`),
          trigger: body.querySelector(`[data-turn-forward="${index}"]`),
        },
      );
    };
    for (const button of body.querySelectorAll("[data-turn-forward]"))
      button.onclick = () => forward(Number(button.dataset.turnForward));
    if (draft?.forwardId) forward(turns.indexOf(m), draft);
    else if (draft && !detached)
      respond(turns.indexOf(m), !!draft.replyAll, draft);
    const threadPath =
      "/mailbox/messages/" + encodeURIComponent(id) + "/conversation";
    const select = detail.querySelector("[data-chat-label]");
    select.onchange = run(async () => {
      select.disabled = true;
      try {
        await api(threadPath, { action: "status", status: select.value });
        chat.status = select.value;
        await reload();
      } catch (err) {
        select.value = chat.status;
        throw err;
      } finally {
        select.disabled = false;
      }
    });
    const block = detail.querySelector("[data-block]");
    block.onclick = run(async () => {
      if (
        !confirm(
          `Добавить ${chat.contact} в чёрный список? Кампании прекратят отправку на этот адрес.`,
        )
      )
        return;
      await api(threadPath, { action: "block" });
      block.disabled = true;
      block.textContent = "В чёрном списке";
      block.closest("details").open = false;
      notice("Адрес добавлен в чёрный список");
    });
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
        if (compose?.locked || hasUnsavedCompose()) {
          notice("Сохраните или закройте письмо перед переходом.");
          return;
        }
        await openCampaign(campaign.id);
      });
    if (!draft && isChat())
      body
        .querySelector(".full-mail-turn:last-child")
        ?.scrollIntoView({ block: "nearest" });
    if (
      autoMarkRead &&
      (isChat()
        ? turns.some((t) => t.direction === "in" && !t.read)
        : !m.read && !outgoing)
    ) {
      try {
        const unread = isChat()
          ? turns.filter((t) => t.direction === "in" && !t.read)
          : [m];
        for (const item of unread)
          await api(`/mailbox/messages/${encodeURIComponent(item.id)}/action`, {
            action: "read",
          });
        const readButton = detail.querySelector('[data-mail-action="read"]');
        if (version === detailVersion && readButton) {
          readButton.dataset.mailAction = "unread";
          readButton.textContent = "Отметить непрочитанным";
        }
        await reload();
      } catch (err) {
        error(err);
      }
    }
  }

  let hasUnsavedCompose = () => false;
  root.isDirtyFullInbox = () => hasUnsavedCompose();
  function openCompose(initial = {}, placement = {}) {
    if (composeInline && compose && !compose.locked && !hasUnsavedCompose())
      closeCurrentCompose();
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
    host.innerHTML = placement.inline
      ? renderReply(compose, senderOptions, e)
      : `<form class="panel full-mail-compose"><h2>${initial.draftId ? "Черновик" : "Новое письмо"}</h2><label>Отправитель<select name="mailboxId" required>${senderOptions}</select></label>${["to", "cc", "bcc"].map((name) => `<label>${{ to: "Кому", cc: "Копия", bcc: "Скрытая копия" }[name]}<input name="${name}" value="${e((Array.isArray(compose[name]) ? compose[name] : parseRecipients(compose[name])).join(", "))}" ${name === "to" ? "required" : ""} placeholder="email@example.com, второй адрес"></label>`).join("")}<label>Тема<input name="subject" value="${e(compose.subject)}" maxlength="998"></label><label>Формат<select name="format">${opts(
          [
            ["plain", "Обычный текст"],
            ["markdown", "Markdown"],
          ],
          compose.format,
        )}</select></label><label>Письмо<textarea name="body" rows="12" required maxlength="200000">${e(compose.body)}</textarea></label><label>Вложения (до 8 МБ суммарно, до 20 файлов)<input type="file" multiple data-files></label><div data-attachments></div><div data-send-status role="status"></div><div class="actions"><button class="primary" type="submit" data-send>Отправить</button><button type="button" data-save>Сохранить черновик</button>${compose.draftId ? '<button type="button" data-delete>Удалить черновик</button>' : ""}<button type="button" data-close>Закрыть</button></div></form>`;
    const form = host.querySelector("form"),
      status = form.querySelector("[data-send-status]");
    const reply = placement.inline
      ? bindReply(form, {
          api,
          notice,
          parseRecipients,
          locked: () => compose.locked,
        })
      : null;
    const read = () => {
      for (const name of ["mailboxId", "subject", "body", "format"])
        compose[name] = form.elements[name].value;
      for (const name of ["to", "cc", "bcc"])
        compose[name] = parseRecipients(form.elements[name].value);
      if (reply) compose.to = reply.addresses();
      if (compose.forwardFiles?.length)
        compose.forwardAttachmentIds = Array.from(
          form.querySelectorAll("[data-forward-file]:checked"),
        ).map((input) => input.value);
      const { forwardFiles, ...payload } = compose;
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
      ]);
    };
    let savedSnapshot = snapshot();
    hasUnsavedCompose = () => !!compose && snapshot() !== savedSnapshot;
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
      compose.locked = true;
      for (const element of form.querySelectorAll(
        "[data-send],[data-save],[data-close],[data-files],[data-delete]",
      ))
        element.disabled = true;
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
      } finally {
        uploading = false;
        compose.locked = false;
        event.target.value = "";
        for (const element of form.querySelectorAll(
          "[data-send],[data-save],[data-close],[data-files],[data-delete]",
        ))
          element.disabled = false;
        reply?.refresh();
      }
    });
    const close = () => {
      compose = null;
      composeInline = false;
      host.innerHTML = "";
      host.classList.remove("full-mail-inline-reply");
    };
    closeCurrentCompose = close;
    form.querySelector("[data-close]").onclick = () => {
      if (
        hasUnsavedCompose() &&
        !confirm(
          "Закрыть письмо без сохранения изменений? Чтобы сохранить текст, нажмите «Сохранить черновик».",
        )
      )
        return;
      close();
      placement.trigger?.focus({ preventScroll: true });
    };
    form.querySelector("[data-save]").onclick = run(async () => {
      if (compose.locked || uploading) return;
      const payload = { ...read(), id: compose.draftId };
      compose.locked = true;
      reply?.editor.setDisabled(true);
      Array.from(form.elements).forEach((element) => {
        element.disabled = true;
      });
      try {
        const draft = await api("/mailbox/drafts", payload);
        compose.draftId = draft.id || draft.draft?.id || compose.draftId;
        savedSnapshot = snapshot();
        notice("Черновик сохранён");
        await reload();
      } finally {
        compose.locked = false;
        Array.from(form.elements).forEach((element) => {
          element.disabled = false;
        });
        reply?.editor.setDisabled(false);
        reply?.refresh();
      }
    });
    if (compose.draftId)
      form.querySelector("[data-delete]").onclick = run(async () => {
        if (compose.locked || uploading) return;
        if (!confirm("Удалить этот черновик? Восстановить его будет нельзя."))
          return;
        const draftId = compose.draftId;
        compose.locked = true;
        Array.from(form.elements).forEach((element) => {
          element.disabled = true;
        });
        try {
          await api(
            `/mailbox/drafts/${encodeURIComponent(draftId)}/delete`,
            {},
          );
          close();
          await reload();
        } finally {
          if (host.contains(form)) {
            compose.locked = false;
            Array.from(form.elements).forEach((element) => {
              element.disabled = false;
            });
          }
        }
      });
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (compose.locked || uploading || !form.reportValidity()) return;
      const payload = read();
      compose.requestId ||= crypto.randomUUID();
      payload.requestId = compose.requestId;
      compose.locked = true;
      reply?.editor.setDisabled(true);
      Array.from(form.elements).forEach((element) => {
        element.disabled = true;
      });
      status.textContent = "Отправляется…";
      try {
        const result = await api("/mailbox/send", payload),
          message = result.message || result;
        if (message.status === "sent") {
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
        status.innerHTML = `<div class="alert">${e(err.message)}. Результат отправки может быть неизвестен. Повторная отправка отключена; проверьте отправленные письма у провайдера. Код запроса: ${e(compose.requestId)}</div>`;
      } finally {
        if (host.contains(form))
          form.querySelector("[data-close]").disabled = false;
      }
    };
    if (placement.focus !== false) {
      if (!placement.inline) host.scrollIntoView({ block: "nearest" });
      form
        .querySelector(
          placement.inline
            ? ".ql-editor"
            : initial.mailboxId
              ? '[name="to"]'
              : '[name="mailboxId"]',
        )
        .focus({ preventScroll: !placement.inline });
    }
  }

  find("[data-new]").onclick = () => openCompose();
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
  for (const button of root.querySelectorAll("[data-status-filter]"))
    button.onclick = run(async () => {
      const active = button.getAttribute("aria-pressed") === "true";
      button.setAttribute("aria-pressed", String(!active));
      const selected = Array.from(
        root.querySelectorAll('[data-status-filter][aria-pressed="true"]'),
      ).map((b) => b.dataset.statusFilter);
      state.status = selected.filter((s) => s !== "unread").join(",");
      state.unread = selected.includes("unread") ? "1" : "";
      state.page = 1;
      await reload();
    });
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
        state[input.dataset.filter] = input.value;
        if (input.dataset.filter === "mailboxId") state.folder = "";
        state.page = 1;
        await reload();
      })),
  );
  root.querySelectorAll("[data-view]").forEach(
    (button) =>
      (button.onclick = run(async () => {
        if (composeInline && compose) {
          if (compose.locked || hasUnsavedCompose()) {
            notice("Сохраните или закройте ответ перед сменой папки.");
            return;
          }
          closeCurrentCompose();
        }
        state.view = button.dataset.view;
        selectedMessageId = null;
        find(".chat-workspace").classList.remove("chat-open");
        state.page = 1;
        detailVersion++;
        detail.innerHTML = '<div class="empty">Выберите письмо</div>';
        root
          .querySelectorAll("[data-view]")
          .forEach((b) => b.setAttribute("aria-pressed", String(b === button)));
        await reload();
      })),
  );
  await reload();
  return { reload };
}
