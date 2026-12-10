import { mountEditor, variableRange } from "/editor.js";
import { editDraft, recoveredFields } from "/campaign-draft.js";
import { mountFullInbox } from "/full-inbox.js";
import { mountMarketing } from "/marketing/index.js";
import { mountLeads } from "/leads.js";
import {
  bindPersonalizationCheck,
  editLeadFields,
  mountSubjectOverview,
} from "/draft-review.js";
import {
  dayUnit,
  bindOptionalVariable,
  bindPreparedLetter,
  mountScheduleCalendar,
  mountSequencePreview,
  moveSequenceStep,
  renderSequenceSidebar,
  updateSequenceDelay,
} from "/sequence.js";
import {
  fileToImportPayload,
  mountMappingPreset,
  bindEmailCorrections,
  bindImportOverlaps,
  chooseImportRecipients,
  importTargets,
  mappingFromTargetValue,
  mappingTargetValue,
} from "/importer.js";
const root = document.querySelector("#app");
const escape = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const icon = (name) =>
  `<span class="ui-icon ui-icon-${name}" aria-hidden="true"></span>`;
const labels = {
  detached: "Отключена",
  connected: "Подключён",
  unverified: "Не проверен",
  stopped: "Остановлен",
  cancelled: "Остановлено",
  draft: "Черновик",
  active: "Активна",
  paused: "На паузе",
  completed: "Завершена",
  pending: "В очереди",
  sending: "Отправляется",
  sent: "Отправлено",
  received: "Получено",
  replied: "Ответил",
  bounced: "Недоставка",
  warming: "Прогревается",
  waiting: "Ожидает второй ящик",
  error: "Ошибка подключения",
  unsubscribed: "Отписан",
  invalid: "Ошибка переменных",
  uncertain: "Нужна проверка",
  unknown: "Нужна проверка",
  failed: "Ошибка",
  new: "Новый",
  interested: "Интересно",
  closed: "Закрыто",
  not_interested: "Не интересно",
  campaign: "Цепочка",
  reply: "Ответ",
  manual: "Ручное письмо",
  auto: "Автоответ",
  bounce: "Недоставка",
};
const badge = (s) =>
  `<span class="badge ${escape(s)}">${escape(labels[s] || s)}</span>`;
const campaignBadge = (status) => {
  const campaignLabels = {
    draft: "Черновик",
    active: "Активна",
    paused: "Остановлена",
    completed: "Закончена",
  };
  return `<span class="badge campaign-status ${escape(status)}">${escape(campaignLabels[status] || labels[status] || status)}</span>`;
};
const date = (t) => (t ? new Date(t).toLocaleString("ru-RU") : "—");
const deliveryNote = (delivery) => {
  if (!delivery) return "";
  const smtp = delivery.legacy
    ? "Ответ SMTP для этой старой отправки не сохранён"
    : delivery.acceptedAt
      ? `SMTP принял письмо: ${delivery.smtpResponse || "Ответ без текста"}`
      : `SMTP: ${delivery.smtpResponse || delivery.smtpError || "Нет подтверждения принятия"}`;
  const copy =
    delivery.copyStatus === "copied"
      ? "Копия сохранена в «Отправленных»"
      : delivery.copyStatus === "error"
        ? `Копия в «Отправленных» не сохранена: ${delivery.copyError}`
        : "Копия в «Отправленных» ещё не сохранена";
  return `<p class="hint">${escape(smtp)}<br>${escape(copy)}</p>`;
};
const mailWord = (n) => {
  const lastTwo = n % 100;
  if (lastTwo >= 11 && lastTwo <= 14) return "писем";
  if (n % 10 === 1) return "письмо";
  if (n % 10 >= 2 && n % 10 <= 4) return "письма";
  return "писем";
};
let state = { mailboxes: [], campaigns: [] },
  page = "campaigns",
  current = null,
  activeTab = "sequence",
  stepIndex = 0,
  editorPreviewRecipient = "",
  importCSV = "",
  parsed = null,
  importSession = null,
  openedLeadList = null,
  inboxCampaign = "",
  threadId = "",
  analyticsCampaign = "",
  analyticsDays = 30,
  selectedMailboxes = new Set(),
  mailboxDetailId = "",
  mailboxDetailTab = "stats";
let progressRevision = 0;
let draftEditor;
function beginDraft() {
  editorPreviewRecipient = "";
  draftEditor =
    current.status === "draft"
      ? editDraft(
          current,
          (id, patch) => api("/campaigns/" + id + "/autosave", patch),
          (id, message) => {
            const hint = root.querySelector("#draft-save-status");
            if (current?.id === id && hint) hint.textContent = message;
          },
        )
      : null;
}
function captureDraft() {
  if (current?.status !== "draft" || current.id !== draftEditor?.id) return;
  readEditor();
  draftEditor.capture(current);
}
window.addEventListener("pagehide", () => {
  if (current?.status === "draft") draftEditor?.flush();
});
window.addEventListener("online", () => {
  if (current?.status === "draft") draftEditor?.flush();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden && current?.status === "draft") draftEditor?.flush();
});
async function api(path, data) {
  if (data !== undefined) progressRevision++;
  const r = await fetch("/api" + path, {
    method: data === undefined ? "GET" : "POST",
    headers: data === undefined ? {} : { "Content-Type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const out = await r.json();
  if (r.status === 401) {
    login();
    throw new Error(out.error);
  }
  if (!r.ok)
    throw Object.assign(new Error(out.error || "Ошибка запроса"), {
      code: out.code,
      missingVariable: out.missingVariable,
      editableVariable: out.editableVariable,
      status: r.status,
    });
  return out;
}
let noticeTimer;
const campaignActionsPending = new Set();
function notice(text, kind = "info") {
  const el = document.querySelector("#notice");
  clearTimeout(noticeTimer);
  el.dataset.kind = kind;
  el.setAttribute("role", kind === "error" ? "alert" : "status");
  el.setAttribute("aria-live", kind === "error" ? "assertive" : "polite");
  el.setAttribute("aria-atomic", "true");
  el.textContent = text;
  noticeTimer = setTimeout(() => {
    el.textContent = "";
  }, 6000);
}
function action(fn) {
  return async (e) => {
    try {
      await fn(e);
    } catch (err) {
      notice(err.message, "error");
    }
  };
}
function click(id, fn) {
  document.getElementById(id)?.addEventListener("click", action(fn));
}
function options(items, value, key = "id", label = "name") {
  return items
    .map(
      (i) =>
        `<option value="${escape(i[key])}" ${i[key] === value ? "selected" : ""}>${escape(i[label])}</option>`,
    )
    .join("");
}
function campaignFilter(id, value) {
  const choices = [{ id: "", name: "Все кампании" }, ...state.campaigns];
  const selected = choices.find((choice) => choice.id === value) || choices[0];
  return `<div class="campaign-filter" id="${id}"><button type="button" class="campaign-filter-trigger" aria-haspopup="listbox" aria-expanded="false" aria-controls="${id}-options" aria-label="Кампания: ${escape(selected.name)}"><span>${escape(selected.name)}</span><span class="filter-chevron" aria-hidden="true"></span></button><div class="campaign-filter-options" id="${id}-options" role="listbox" aria-label="Кампании" hidden>${choices.map((choice) => `<button type="button" class="campaign-filter-option" role="option" data-filter-value="${escape(choice.id)}" aria-selected="${choice.id === selected.id}" tabindex="-1">${escape(choice.name)}</button>`).join("")}</div></div>`;
}
function bindCampaignFilter(id, onChange) {
  const filter = document.getElementById(id);
  const trigger = filter.querySelector(".campaign-filter-trigger");
  const menu = filter.querySelector(".campaign-filter-options");
  const choices = [...menu.querySelectorAll(".campaign-filter-option")];
  const close = (focusTrigger = false) => {
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    if (focusTrigger) trigger.focus();
  };
  const open = (direction = 0) => {
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    const selected = choices.findIndex(
      (choice) => choice.getAttribute("aria-selected") === "true",
    );
    choices[
      direction < 0 ? choices.length - 1 : Math.max(0, selected)
    ]?.focus();
  };
  trigger.onclick = () => (menu.hidden ? open() : close());
  trigger.onkeydown = (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      open(event.key === "ArrowUp" ? -1 : 1);
    } else if (event.key === "Escape") {
      close();
    }
  };
  menu.onkeydown = (event) => {
    const index = choices.indexOf(document.activeElement);
    const next = {
      ArrowDown: (index + 1) % choices.length,
      ArrowUp: (index - 1 + choices.length) % choices.length,
      Home: 0,
      End: choices.length - 1,
    }[event.key];
    if (next !== undefined) {
      event.preventDefault();
      choices[next].focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      close(true);
    } else if (event.key === "Tab") {
      close();
    }
  };
  choices.forEach((choice) => {
    choice.onclick = action(async () => {
      close();
      await onChange(choice.dataset.filterValue);
    });
  });
}
document.addEventListener("pointerdown", (event) => {
  document.querySelectorAll(".campaign-filter").forEach((filter) => {
    if (!filter.contains(event.target)) {
      filter.querySelector(".campaign-filter-options").hidden = true;
      filter
        .querySelector(".campaign-filter-trigger")
        .setAttribute("aria-expanded", "false");
    }
  });
});
function shell(body) {
  root.querySelector("#marketing-root")?.disposeLetter?.();
  const outreach = !page.startsWith("marketing-");
  root.innerHTML = `<div class="shell ${outreach ? "outreach-workspace" : ""}"><aside class="sidebar"><div class="logo">dmailio</div>${outreach ? '<button class="outreach-menu" type="button" aria-expanded="false" aria-controls="workspace-nav">Меню</button>' : '<div class="subtle">Аутрич для вашей команды</div>'}<nav id="workspace-nav">${[
    ["campaigns", "Кампании", "bullhorn"],
    ["lead-lists", "Списки", "file-table"],
    ["inbox", "Инбокс", "inbox"],
    ["analytics", "Аналитика", "chart-bar"],
    ["mailboxes", "Почты", "envelope"],
    ["marketing-contacts", "Контакты", "address-book"],
    ["marketing-lists", "Списки рассылки", "list-ul"],
    ["marketing-letters", "Письма рассылок", "file-lines"],
    ["marketing-senders", "Отправители рассылок", "paper-plane"],
  ]
    .map(
      ([id, name, glyph]) =>
        `${outreach && id === "marketing-contacts" ? '<details class="marketing-switch"><summary>Массовые рассылки</summary>' : ""}<button data-nav="${id}" ${page === id ? 'aria-current="page"' : ""} class="${page === id ? "active" : ""}">${icon(glyph)}${name}</button>`,
    )
    .join(
      "",
    )}${outreach ? "</details>" : ""}</nav><footer>${outreach ? "" : "<p>Письма, которые становятся диалогами.</p>"}<button id="logout">${icon("right-from-bracket")}Выйти</button></footer></aside><main class="content">${body}</main></div>`;
  const menu = root.querySelector(".outreach-menu");
  if (menu)
    menu.onclick = () =>
      menu.setAttribute(
        "aria-expanded",
        String(menu.getAttribute("aria-expanded") !== "true"),
      );
  document.querySelectorAll("[data-nav]").forEach(
    (b) =>
      (b.onclick = action(async () => {
        if (
          root.querySelector("#marketing-root")?.isDirtyLetter?.() &&
          !confirm(
            "Есть несохранённые изменения. Перейти? Черновик останется на этом устройстве.",
          )
        )
          return;
        if (
          root.querySelector("#full-mail-root")?.isDirtyFullInbox?.() &&
          !confirm("В письме есть несохранённые изменения. Покинуть инбокс?")
        )
          return;
        if (current?.status === "draft") await draftEditor?.flush();
        page = b.dataset.nav;
        openedLeadList = null;
        importSession = null;
        current = null;
        mailboxDetailId = "";
        const hash = page.startsWith("marketing-")
          ? `#marketing/${page.slice("marketing-".length)}`
          : page === "lead-lists"
            ? "#lists"
            : page === "inbox"
              ? "#inbox"
              : "";
        history.pushState(null, "", location.pathname + location.search + hash);
        await refresh();
      })),
  );
  click("logout", async () => {
    if (current?.status === "draft") await draftEditor?.flush();
    await api("/logout", {});
    login();
  });
}
function login() {
  progressRevision++;
  root.querySelector("#marketing-root")?.disposeLetter?.();
  root.innerHTML =
    '<form class="login"><div class="logo">dmailio</div><h1>Войти в команду</h1><p class="hint">Введите пароль администратора вашей установки.</p><label>Пароль<input name="password" type="password" autocomplete="current-password" required></label><button class="primary">Войти</button></form>';
  root.querySelector("form").onsubmit = action(async (e) => {
    e.preventDefault();
    await api("/login", { password: new FormData(e.target).get("password") });
    await refresh();
  });
}
async function refresh() {
  progressRevision++;
  state = await api("/state");
  if (location.hash === "#inbox") {
    page = "inbox";
    current = null;
  }
  if (location.hash.startsWith("#marketing/")) {
    current = null;
    page = location.hash.startsWith("#marketing/senders")
      ? "marketing-senders"
      : location.hash.startsWith("#marketing/letters")
        ? "marketing-letters"
        : location.hash.startsWith("#marketing/contacts")
          ? "marketing-contacts"
          : "marketing-lists";
    shell('<section id="marketing-root"></section>');
    return mountMarketing(root.querySelector("#marketing-root"), refresh);
  }
  if (page.startsWith("marketing-")) page = "campaigns";
  if (location.hash === "#lists") {
    if (page !== "lead-lists") {
      openedLeadList = null;
      importSession = null;
      current = null;
    }
    page = "lead-lists";
  } else if (page === "lead-lists") {
    page = "campaigns";
    openedLeadList = null;
    importSession = null;
  }
  if (current) return renderCampaign();
  if (page === "campaigns") campaigns();
  if (page === "lead-lists") renderLeadLists();
  if (page === "mailboxes") {
    if (mailboxDetailId) return renderMailboxDetail();
    mailboxes();
  }
  if (page === "inbox") await inbox();
  if (page === "analytics") await analytics();
}
window.addEventListener("hashchange", action(refresh));
let progressBusy = false;
const progressFields = [
  "totalContacts",
  "sentMessages",
  "contactedContacts",
  "repliedContacts",
  "attentionContacts",
];
function refreshStatsButton() {
  return `<button type="button" id="refresh-progress" class="refresh-stats" aria-label="Обновить статистику" title="Обновить статистику"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 7v5h-5"/><path d="M19.7 11a8 8 0 1 0-2.1 6.4"/></svg></button>`;
}
function campaignActionLabel(status) {
  return (
    { active: "Пауза", paused: "Продолжить", completed: "Закончена" }[status] ||
    "Запустить"
  );
}
function progressSummary() {
  const stats = state.campaigns.find((c) => c.id === current.id) || {};
  return `<div id="campaign-progress" data-progress-id="${escape(current.id)}" class="row"><span>Отправлено писем: <strong data-live-metric="sentMessages">${stats.sentMessages ?? 0}</strong></span><span>Контактов с отправкой: <strong data-live-metric="contactedContacts">${stats.contactedContacts ?? 0}</strong></span>${refreshStatsButton()}<span class="hint" data-progress-hint>Автообновление каждые 30 с</span></div>`;
}
async function updateCampaignProgress(manual = false) {
  const scope = root.querySelector("#campaign-progress");
  if (
    progressBusy ||
    !scope ||
    page !== "campaigns" ||
    document.visibilityState === "hidden"
  )
    return;
  progressBusy = true;
  const revision = progressRevision;
  const button = root.querySelector("#refresh-progress");
  if (button) {
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
  }
  try {
    const response = await fetch("/api/campaigns/progress", {
      cache: "no-store",
      signal: AbortSignal.timeout(10000),
    });
    if (
      !scope.isConnected ||
      revision !== progressRevision ||
      document.visibilityState === "hidden"
    )
      return;
    if (response.status === 401) {
      login();
      return;
    }
    if (!response.ok) throw Error("Не удалось обновить статистику");
    const data = await response.json();
    if (
      !scope.isConnected ||
      revision !== progressRevision ||
      document.visibilityState === "hidden"
    )
      return;
    let regroup = false;
    for (const stats of data.campaigns) {
      const model = state.campaigns.find((c) => c.id === stats.id);
      if (model && (model.status === "draft") !== (stats.status === "draft"))
        regroup = true;
      if (model)
        Object.assign(model, {
          status: stats.status,
          sentMessages: stats.sentMessages,
          contactedContacts: stats.contactedContacts,
        });
      for (const node of root.querySelectorAll("[data-progress-id]")) {
        if (node.dataset.progressId !== stats.id) continue;
        for (const field of progressFields) {
          const cell = node.querySelector(`[data-live-metric="${field}"]`);
          if (cell && cell.textContent !== String(stats[field]))
            cell.textContent = stats[field];
        }
        const coverage = node.querySelector(".coverage");
        if (coverage) {
          coverage.max = Math.max(1, stats.totalContacts);
          coverage.value = stats.contactedContacts;
        }
        const badge = node.querySelector(".campaign-status");
        if (badge && !campaignActionsPending.has(stats.id)) {
          badge.outerHTML = campaignBadge(stats.status);
        }
      }
      if (
        current?.id === stats.id &&
        current.status !== "draft" &&
        !campaignActionsPending.has(stats.id)
      ) {
        current.status = stats.status;
        const badge = root.querySelector(".top .campaign-status");
        if (badge) badge.outerHTML = campaignBadge(stats.status);
        const toggle = root.querySelector("#toggle");
        if (toggle) {
          toggle.disabled = stats.status === "completed";
          toggle.textContent = campaignActionLabel(stats.status);
        }
      }
    }
    if (regroup && root.querySelector("#campaign-search")) {
      const query = root.querySelector("#campaign-search").value;
      const status = root.querySelector("#campaign-status-filter").value;
      state = await api("/state");
      if (!scope.isConnected) return;
      campaigns();
      root.querySelector("#campaign-search").value = query;
      root.querySelector("#campaign-status-filter").value = status;
    }
    filterCampaignRows();
    const hint = root.querySelector("[data-progress-hint]");
    if (hint)
      hint.textContent = `Обновлено ${new Date().toLocaleTimeString("ru-RU")} · каждые 30 с`;
  } catch {
    if (scope.isConnected && revision === progressRevision) {
      const hint = root.querySelector("[data-progress-hint]");
      if (hint) hint.textContent = "Нет обновления. Повторим автоматически";
      if (manual)
        notice("Не удалось обновить статистику. Попробуйте ещё раз.", "error");
    }
  } finally {
    progressBusy = false;
    if (button?.isConnected) {
      button.disabled = false;
      button.removeAttribute("aria-busy");
    }
  }
}
setInterval(() => updateCampaignProgress(), 30000);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") updateCampaignProgress();
});
function campaignMetric(label, key, value) {
  return `<td class="num" data-caption="${label}"><span data-live-metric="${key}">${value}</span></td>`;
}
function campaignRow(campaign) {
  const total = campaign.counts.reduce((sum, item) => sum + item.count, 0);
  const contacted = campaign.contactedContacts ?? 0;
  const replies =
    campaign.counts.find((item) => item.status === "replied")?.count || 0;
  const attention = campaign.counts
    .filter((item) => ["failed", "invalid", "uncertain"].includes(item.status))
    .reduce((sum, item) => sum + item.count, 0);
  return `<tr data-progress-id="${escape(campaign.id)}" data-subject="${escape(campaign.steps?.[0]?.subject)}">
    <td><button class="campaign-link" data-campaign="${escape(campaign.id)}">${escape(campaign.name)}</button></td>
    <td>${campaignBadge(campaign.status)}</td>
    ${campaignMetric("Контакты", "totalContacts", total)}
    ${campaignMetric("Отправлено писем", "sentMessages", campaign.sentMessages ?? 0)}
    <td class="num" data-caption="Контактов с отправкой"><span data-live-metric="contactedContacts">${contacted}</span><progress class="coverage" aria-label="Охват контактов" max="${Math.max(1, total)}" value="${contacted}"></progress></td>
    ${campaignMetric("Ответили", "repliedContacts", replies)}
    ${campaignMetric("Требуют внимания", "attentionContacts", attention)}
  </tr>`;
}
function draftCard(campaign) {
  const recovered = recoveredFields(campaign.id);
  const title = recovered.name || campaign.name;
  const subject = (recovered.steps || campaign.steps)?.[0]?.subject || "";
  const count = campaign.counts.reduce((sum, item) => sum + item.count, 0);
  return `<button type="button" class="campaign-draft-card" data-campaign="${escape(campaign.id)}" data-progress-id="${escape(campaign.id)}" data-subject="${escape(subject)}">
    <span class="draft-card-title">${escape(title)}</span>
    ${subject ? `<span class="draft-card-subject">Тема: ${escape(subject)}</span>` : ""}
    <span class="hint">Шагов: ${campaign.steps.length} · Контактов: <span data-live-metric="totalContacts">${count}</span></span>
    <span class="draft-arrow" aria-hidden="true">›</span></button>`;
}
function filterCampaignRows() {
  const search = root.querySelector("#campaign-search");
  if (!search) return;
  const query = search.value.trim().toLocaleLowerCase("ru");
  const status = root.querySelector("#campaign-status-filter").value;
  let visible = 0;
  let drafts = 0;
  for (const row of root.querySelectorAll(
    ".outreach-campaigns tbody tr, .campaign-draft-card",
  )) {
    const isDraft = row.classList.contains("campaign-draft-card");
    const title = row.querySelector(
      ".campaign-link, .draft-card-title",
    ).textContent;
    const matchesText = [title, row.dataset.subject || ""].some((text) =>
      text.toLocaleLowerCase("ru").includes(query),
    );
    row.hidden =
      !matchesText ||
      Boolean(
        status &&
        !(isDraft
          ? status === "draft"
          : row.querySelector(".campaign-status").classList.contains(status)),
      );
    if (!row.hidden) {
      visible++;
      if (isDraft) drafts++;
    }
  }
  root.querySelector("#campaign-drafts").hidden = drafts === 0;
  root.querySelector("#draft-count").textContent = drafts;
  root.querySelector("#launched-campaigns").hidden = visible === drafts;
  root.querySelector("#campaign-no-matches").hidden = visible !== 0;
  root.querySelector("#campaign-result-count").textContent = visible;
}
function campaigns() {
  shell(`<div class="top"><h1>Кампании</h1><button id="new" class="primary icon-button">${icon("plus")}Создать кампанию</button></div>
    ${state.workerError ? `<div class="alert">${escape(state.workerError)}</div>` : ""}
    ${
      state.campaigns.length
        ? `<section class="panel outreach-campaigns" id="campaign-progress">
      <header><h2>Кампании <small id="campaign-result-count">${state.campaigns.length}</small></h2><div class="row"><span class="hint" data-progress-hint>Автообновление каждые 30 с</span>${refreshStatsButton()}</div></header>
      <div class="campaign-query"><input type="search" id="campaign-search" aria-label="Поиск по названию кампании или теме первого письма" placeholder="Название или тема первого письма"><select id="campaign-status-filter" aria-label="Статус кампании"><option value="">Все статусы</option><option value="active">Активна</option><option value="paused">Остановлена</option><option value="draft">Черновик</option><option value="completed">Закончена</option></select></div>
      <section id="campaign-drafts" aria-labelledby="draft-heading"><h3 id="draft-heading">Черновики <small id="draft-count"></small></h3><div class="campaign-draft-list">${state.campaigns
        .filter((c) => c.status === "draft")
        .map(draftCard)
        .join("")}</div></section>
      <div class="table-scroll" id="launched-campaigns"><table aria-label="Запущенные кампании"><thead><tr><th>Кампания</th><th>Статус</th><th class="num">Контакты</th><th class="num" title="Письма, принятые SMTP">Отправлено писем</th><th class="num" title="Уникальные контакты с успешной отправкой">Контактов с отправкой</th><th class="num">Ответили</th><th class="num">Требуют внимания</th></tr></thead><tbody>${state.campaigns
        .filter((c) => c.status !== "draft")
        .map(campaignRow)
        .join(
          "",
        )}</tbody></table></div><p class="campaign-no-matches" id="campaign-no-matches" role="status" hidden>Кампаний с такими параметрами нет.</p></section>`
        : '<div class="empty"><h2>Начните с первой кампании</h2><p>Загрузите таблицу с контактами и выберите отправителей.</p><a href="/api/template.csv">Скачать шаблон CSV</a></div>'
    }`);
  filterCampaignRows();
  root
    .querySelector("#launched-campaigns")
    ?.addEventListener("click", (event) => {
      if (
        event.target.closest("button, a") ||
        window.getSelection()?.toString()
      )
        return;
      event.target.closest("tr")?.querySelector("[data-campaign]")?.click();
    });
  click("refresh-progress", () => updateCampaignProgress(true));
  root
    .querySelector("#campaign-search")
    ?.addEventListener("input", filterCampaignRows);
  root
    .querySelector("#campaign-status-filter")
    ?.addEventListener("change", filterCampaignRows);
  click("new", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      current = await api("/campaigns/draft", { name: "Новая кампания" });
      beginDraft();
      state = await api("/state");
      activeTab = "leads";
      stepIndex = 0;
      importCSV = "";
      parsed = null;
      importSession = null;
      renderCampaign();
      notice("Черновик кампании создан", "success");
    } catch (error) {
      button.disabled = false;
      throw error;
    }
  });
  document.querySelectorAll("[data-campaign]").forEach(
    (b) =>
      (b.onclick = action(async () => {
        await openInboxCampaign(b.dataset.campaign);
      })),
  );
}
function readEditor() {
  if (!current) return;
  const title = document.querySelector("#campaign-name");
  if (title) current.name = title.value;
  if (document.querySelector("#subject")) {
    current.steps[stepIndex].subject = document.querySelector("#subject").value;
    current.steps[stepIndex].body = document.querySelector("#body").value;
  }
  document.querySelectorAll("[data-step-delay]").forEach((input) => {
    if (input.value !== "")
      updateSequenceDelay(
        current.steps,
        Number(input.dataset.stepDelay),
        input.value,
      );
  });
  if (document.querySelector("#schedule-start")) {
    current.mailboxIds = [
      ...document.querySelectorAll("[name=sender]:checked"),
    ].map((e) => e.value);
    current.schedule = {
      start: document.querySelector("#schedule-start").value,
      end: document.querySelector("#schedule-end").value,
      timezone: document.querySelector("#timezone").value,
      interval: Number(document.querySelector("#interval").value),
      days: [...document.querySelectorAll("[name=weekday]:checked")].map((e) =>
        Number(e.value),
      ),
    };
    current.dailyLimit = Number(document.querySelector("#daily-limit").value);
    current.trackOpens = document.querySelector("#track").checked;
    current.trackClicks = document.querySelector("#track-clicks").checked;
  }
}
async function saveCampaign() {
  if (campaignActionsPending.has(current.id)) return;
  readEditor();
  const target = current;
  campaignActionsPending.add(target.id);
  renderCampaign();
  try {
    if (target.status === "draft") await draftEditor?.flush();
    const saved = await api("/campaigns", target);
    if (current?.id === target.id) current = saved;
    state = await api("/state");
    notice("Кампания сохранена", "success");
  } finally {
    campaignActionsPending.delete(target.id);
    if (current?.id === target.id && page === "campaigns") renderCampaign();
  }
}
function bindCampaignTitle() {
  const button = document.querySelector("#campaign-title");
  button?.addEventListener("click", () => {
    const originalName = current.name;
    const input = document.createElement("input");
    input.type = "text";
    input.id = "campaign-title-input";
    input.className = "campaign-title-input";
    input.maxLength = 150;
    input.value = originalName;
    input.setAttribute("aria-label", "Название кампании");
    button.replaceWith(input);
    input.focus();
    input.select();
    let finished = false;
    if (current.status === "draft") {
      const setName = (name) => {
        current.name = name;
        const settings = document.querySelector("#campaign-name");
        if (settings) settings.value = name;
        draftEditor?.capture(current);
      };
      input.oninput = () => setName(input.value.trim() || originalName);
      input.onkeydown = (event) => {
        if (event.key === "Escape") input.value = originalName;
        if (["Escape", "Enter"].includes(event.key)) {
          event.preventDefault();
          input.blur();
        }
      };
      input.onblur = () => {
        setName(input.value.trim() || originalName);
        button.textContent = current.name;
        input.replaceWith(button);
      };
      return;
    }
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        input.blur();
      } else if (event.key === "Escape") {
        finished = true;
        renderCampaign();
      }
    });
    input.addEventListener(
      "blur",
      action(async () => {
        if (finished) return;
        finished = true;
        const name = input.value.trim();
        if (!name) {
          notice("Введите название кампании");
          renderCampaign();
          return;
        }
        if (name === originalName) {
          renderCampaign();
          return;
        }
        const editedCampaign = current;
        const settingsName = document.querySelector("#campaign-name");
        current.name = name;
        if (settingsName) settingsName.value = name;
        try {
          const saved = await api(`/campaigns/${editedCampaign.id}/name`, {
            name,
          });
          editedCampaign.name = saved.name;
          state = await api("/state");
          notice("Название кампании сохранено");
          if (current === editedCampaign) renderCampaign();
          else if (!current && page === "campaigns") campaigns();
        } catch (error) {
          if (current === editedCampaign) {
            current.name = originalName;
            if (settingsName) settingsName.value = originalName;
            renderCampaign();
          }
          throw error;
        }
      }),
    );
  });
}
async function openLeadList(id, offset = 0) {
  const list = await api("/lead-lists/" + id + "?offset=" + offset);
  if (page !== "lead-lists") return;
  openedLeadList = list;
  renderLeadLists();
}
function renderLeadLists() {
  const list = openedLeadList;
  if (!list) {
    const lists = state.leadLists || [];
    shell(`<div class="top"><h1>Списки</h1></div>
      <section class="panel"><form id="new-lead-list" class="row"><label>Название списка<input name="name" required maxlength="150" placeholder="Например, участники вебинара"></label><button class="primary">Создать список</button></form></section>
      <section class="panel"><h2>Сохранённые списки</h2>${lists.length ? `<div class="campaign-draft-list">${lists.map((item) => `<button class="campaign-draft-card" data-open-list="${escape(item.id)}"><span class="draft-card-title">${escape(item.name)}</span><span class="hint">Контактов: ${item.count}</span><span class="draft-arrow" aria-hidden="true">›</span></button>`).join("")}</div>` : '<p class="hint">Создайте список и загрузите контакты из Excel или CSV. Список можно использовать в нескольких кампаниях.</p>'}</section>`);
    const form = root.querySelector("#new-lead-list");
    form.onsubmit = action(async (event) => {
      event.preventDefault();
      const button = form.querySelector("button");
      button.disabled = true;
      try {
        const { id } = await api("/lead-lists", {
          name: form.elements.name.value,
        });
        state = await api("/state");
        await openLeadList(id);
      } finally {
        button.disabled = false;
      }
    });
    root
      .querySelectorAll("[data-open-list]")
      .forEach(
        (button) =>
          (button.onclick = action(() =>
            openLeadList(button.dataset.openList),
          )),
      );
    return;
  }
  shell(`<div class="top"><div class="row"><button id="back-to-lists">← Списки</button><h1>${escape(list.name)}</h1></div></div>
    <section class="panel"><h2>Добавить контакты</h2><p class="hint">Загрузите CSV или Excel (.xlsx) до 25 МБ. <a href="/api/template.csv">Скачать шаблон CSV</a></p>${importControls(false)}</section>
    <section class="panel"><h2>Контакты · ${list.count}</h2>${
      list.contacts.length
        ? `<p class="hint">Переменные: ${list.variables.map(escape).join(", ")}</p>${list.contacts
            .map(
              (contact) =>
                `<details class="list-contact"><summary>${escape(contact.email)}</summary><dl>${Object.entries(
                  contact.fields,
                )
                  .filter(([k]) => k !== "email")
                  .map(([k, v]) => `<dt>${escape(k)}</dt><dd>${escape(v)}</dd>`)
                  .join("")}</dl></details>`,
            )
            .join("")}`
        : '<p class="hint">После импорта здесь появятся адреса и значения их переменных.</p>'
    }
    ${list.count > 50 ? `<div class="actions"><button id="list-prev" ${list.offset === 0 ? "disabled" : ""}>Назад</button><span>${list.offset + 1}–${list.offset + list.contacts.length} из ${list.count}</span><button id="list-next" ${list.offset + 50 >= list.count ? "disabled" : ""}>Далее</button></div>` : ""}</section>`);
  click("back-to-lists", () => {
    importSession = null;
    openedLeadList = null;
    renderLeadLists();
  });
  click("list-prev", () => openLeadList(list.id, list.offset - 50));
  click("list-next", () => openLeadList(list.id, list.offset + 50));
  bindImportControls();
}
function importControls(withLists) {
  const lists = (state.leadLists || []).filter((list) => list.count);
  const selection =
    withLists && lists.length
      ? `<label>Добавить из списка<select id="import-list"><option value="">Выберите список</option>${options(
          lists.map((l) => ({ ...l, name: l.name + " · " + l.count })),
          importSession?.sourceListId,
        )}</select></label>`
      : "";
  const file = !importSession?.source.format
    ? '<label>Выберите таблицу<input id="import-file" type="file" accept=".csv,.xlsx,.xls,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"></label>'
    : `<p>Файл: <strong>${escape(importSession.filename)}</strong></p>`;
  const paste = !importSession?.source.format
    ? `<details id="paste-contacts"><summary>Вставить строки из таблицы</summary>
       <label>Строки с заголовками<textarea id="paste-table" rows="5" spellcheck="false" placeholder="Скопируйте диапазон из таблицы или вставьте текст CSV"></textarea></label>
       <p id="paste-error" role="alert"></p><button id="parse-paste" type="button" disabled>Сопоставить колонки</button></details>`
    : "";
  return `<div class="lead-import-sources">${file}${selection}</div>${paste}<div id="import-wizard">${importSession ? renderImportWizard(importSession) : ""}</div>`;
}
function renderImportPage() {
  if (page === "lead-lists") renderLeadLists();
  else renderCampaign();
}
function bindImportControls() {
  const input = document.querySelector("#import-file");
  let revision = 0;
  async function openTable(source, filename, request) {
    const table = await api("/import/preview", source);
    if (!input?.isConnected || revision !== request) return;
    importSession = {
      source,
      filename,
      table,
      mappings: table.suggestedMappings,
      sourceListId: importSession?.sourceListId,
      skipExisting: true,
      replaceSteps: false,
    };
    renderImportPage();
    document
      .querySelector(
        "#import-wizard :is(#import-sheet, [data-import-map], #import-preview)",
      )
      ?.focus();
  }
  const paste = document.querySelector("#paste-table");
  if (paste) {
    const parse = document.querySelector("#parse-paste");
    const error = document.querySelector("#paste-error");
    paste.oninput = () => {
      revision++;
      parse.disabled = !paste.value.trim();
      error.textContent = "";
    };
    parse.onclick = async () => {
      const request = ++revision;
      parse.disabled = true;
      try {
        await openTable(
          { format: "csv", content: paste.value },
          "Вставка из таблицы",
          request,
        );
      } catch (e) {
        if (paste.isConnected && revision === request) {
          error.textContent = e.message;
          paste.focus();
        }
      } finally {
        if (parse.isConnected && revision === request)
          parse.disabled = !paste.value.trim();
      }
    };
  }
  input?.addEventListener(
    "change",
    action(async () => {
      const file = input.files[0];
      if (!file) return;
      const request = ++revision;
      await openTable(await fileToImportPayload(file), file.name, request);
    }),
  );
  const select = document.querySelector("#import-list");
  if (select)
    select.onchange = () => {
      if (!importSession)
        importSession = {
          source: {},
          table: { columns: [], total: 0 },
          mappings: [],
          skipExisting: true,
        };
      importSession.sourceListId = select.value;
      importSession.review = null;
      if (!select.value && !importSession.source.format) importSession = null;
      renderImportPage();
    };
  if (importSession) wireImportWizard();
}
function offerSequenceCopy(box) {
  const sources = state.campaigns.filter(
    (item) =>
      item.id !== current.id &&
      item.steps?.some((step) => step.subject.trim() || step.body.trim()),
  );
  if (!sources.length || current.steps.length !== 1) return;
  const trigger = document.createElement("button");
  trigger.id = "copy-sequence";
  trigger.type = "button";
  trigger.textContent = "Взять письма из кампании";
  box.querySelector("#add-step").after(trigger);
  const update = () => {
    trigger.hidden = Boolean(
      box.querySelector("#subject").value || box.querySelector("#body").value,
    );
  };
  update();
  box.addEventListener("input", update);
  trigger.onclick = () => {
    readEditor();
    if (current.steps[0].body || current.steps[0].subject) return;
    dialog(
      `<h2>Взять письма из кампании</h2><label>Исходная кампания<select id="copy-source">${options(sources, "", "id", "name")}</select></label><ol id="copy-subjects"></ol><p class="hint">Скопируются темы, текст и интервалы между письмами. Получатели и настройки останутся у каждой кампании свои.</p><button type="button" class="primary" id="apply-copy">Скопировать письма</button>`,
    );
    const select = document.getElementById("copy-source");
    const selected = () => sources.find((item) => item.id === select.value);
    const list = document.getElementById("copy-subjects");
    const show = () =>
      list.replaceChildren(
        ...selected().steps.map((step, index) => {
          const row = document.createElement("li");
          row.textContent =
            step.subject || (index ? "Тема предыдущего письма" : "Без темы");
          return row;
        }),
      );
    select.onchange = show;
    show();
    select.focus();
    click("apply-copy", async () => {
      current.steps = structuredClone(selected().steps);
      draftEditor.capture(current);
      select.closest("dialog").close();
      renderCampaign();
      document.getElementById("subject").focus();
      if (await draftEditor.flush())
        notice("Письма скопированы в черновик", "success");
    });
  };
}
function mountAudienceList(container, campaign) {
  const details = document.createElement("details");
  details.className = "draft-tool";
  details.id = "save-audience";
  details.innerHTML = `<summary>Сохранить получателей в список</summary><form><label>Название списка<input name="name" required maxlength="150"></label><label data-scope hidden>Кого сохранить<select name="scope"><option value="filtered">Текущий отбор</option><option value="all">Вся кампания</option></select></label><p class="hint" aria-live="polite"></p><button disabled>Сохранить список</button></form><p role="status" hidden></p>`;
  container.append(details);
  const form = details.querySelector("form");
  const status = details.querySelector("[role=status]");
  form.elements.name.value = campaign.name;
  const scope = form.elements.scope;
  const button = form.querySelector("button");
  const hint = form.querySelector(".hint");
  let selection = { loading: true },
    lastVersion,
    saving = false;
  function showScope() {
    const filtered = Boolean(selection.version) && scope.value === "filtered";
    scope.closest("label").hidden = !selection.version;
    button.disabled =
      saving ||
      Boolean(selection.loading || selection.error) ||
      (filtered && !selection.total);
    hint.textContent = selection.loading
      ? "Обновляем состав получателей…"
      : selection.error ||
        (filtered
          ? "Совпадений на всех страницах: " +
            selection.total +
            " из " +
            selection.campaignTotal +
            "."
          : "В список попадут все получатели кампании и их текущие данные. Всего: " +
            selection.campaignTotal +
            ".");
  }
  container.addEventListener("audience-filter", (event) => {
    selection = event.detail;
    if (selection.version !== undefined) {
      if (selection.version !== lastVersion)
        scope.value = selection.version ? "filtered" : "all";
      lastVersion = selection.version;
      scope.options[0].text = "Текущий отбор · " + selection.total;
      scope.options[1].text = "Вся кампания · " + selection.campaignTotal;
    }
    showScope();
  });
  scope.onchange = showScope;
  showScope();
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (button.disabled) return;
    saving = true;
    showScope();
    status.hidden = false;
    status.textContent = "Сохраняем список…";
    try {
      const selected =
        selection.version && scope.value === "filtered"
          ? { filters: selection.filters, version: selection.version }
          : undefined;
      const list = await api(`/campaigns/${campaign.id}/audience-list`, {
        name: form.elements.name.value,
        selection: selected,
      });
      state.leadLists = [
        list,
        ...(state.leadLists || []).filter((item) => item.id !== list.id),
      ];
      form.hidden = true;
      details.querySelector("summary").focus();
      status.textContent = `Список «${list.name}» сохранён в разделе «Списки». Контактов: ${list.count}.`;
    } catch (error) {
      status.textContent = error.message;
    } finally {
      saving = false;
      showScope();
    }
  };
}
function importReviewRows(review, selected) {
  const rows = [
    ...review.contacts.slice(0, 5).map((item) => {
      const detail = Object.entries(item.fields || {})
        .filter(([, value]) => {
          const text = String(value).trim();
          return text && text.toLowerCase() !== item.email.toLowerCase();
        })
        .slice(0, 6)
        .map(([field, value]) => `${field}: ${String(value).slice(0, 100)}`)
        .join(" · ");
      return {
        ...item,
        outcome: selected && !selected.has(item.email) ? "Отложим" : "Добавим",
        detail,
      };
    }),
    ...review.skipped.slice(0, 20).map((item) => ({
      ...item,
      outcome: "Пропустим",
      detail: item.reason,
    })),
    ...review.errors.slice(0, 20).map((item) => ({
      ...item,
      outcome: "Исключим",
      detail: item.reason,
    })),
  ].sort((a, b) => (a.sourceRow ?? Infinity) - (b.sourceRow ?? Infinity));
  const summary =
    rows.length < review.total
      ? `<p class="hint">Показаны примеры: до 5 добавлений, 20 пропусков и 20 ошибок. Счётчики учитывают все строки.</p>`
      : "";
  return `${summary}<ol class="import-outcomes">${rows
    .map(
      (row) =>
        `<li><span class="import-origin">${row.sourceRow ? `Строка ${Number(row.sourceRow)}` : "Из списка"}</span><b>${row.outcome}</b><div><strong>${escape(row.email || "Email не указан")}</strong>${row.detail ? `<small>${escape(row.detail)}</small>` : ""}${row.field === "email" ? `<button type="button" class="link-button" data-repair-row="${Number(row.sourceRow)}">Исправить email</button>` : ""}</div></li>`,
    )
    .join("")}</ol>`;
}
function renderImportWizard(session) {
  const { table, mappings, selectedEmails } = session;
  const review =
    selectedEmails && session.review
      ? {
          ...session.review,
          importable: session.review.contacts.filter((contact) =>
            selectedEmails.has(contact.email),
          ).length,
        }
      : session.review;
  const deferred = review ? review.contacts.length - review.importable : 0;
  const selectedSheet = table.sheetId || session.source.sheetId || "";
  const sheetPicker =
    session.source.format === "xlsx" && table.sheets?.length > 1
      ? `<label>Лист Excel<select id="import-sheet">${table.sheets.map((sheet) => `<option value="${escape(sheet.id)}" ${sheet.id === selectedSheet ? "selected" : ""}>${escape(sheet.name)}</option>`).join("")}</select></label>`
      : "";
  const emailCount = mappings.filter(
    (mapping) => mapping.target === "email",
  ).length;
  const emailError =
    session.source.format && emailCount !== 1
      ? emailCount === 0
        ? "Выберите Email для колонки с адресами получателей."
        : `Оставьте Email у одной колонки. Сейчас выбрано: ${emailCount}.`
      : "";
  const emailHint = emailError
    ? `<p class="alert" role="status" id="mapping-email-error">${emailError}</p>`
    : "";
  const mappingRows = table.columns
    .map((column) => {
      const mapping = mappings.find((item) => item.columnId === column.id) || {
        columnId: column.id,
        target: "skip",
      };
      const targetValue = mappingTargetValue(mapping.target);
      const selected = importTargets.some(
        (target) => target.value === targetValue,
      )
        ? targetValue
        : "skip";
      const name = escape(column.header || `Колонка ${column.position + 1}`);
      const emailAttributes =
        emailError && (!emailCount || selected === "email")
          ? `aria-describedby="mapping-email-error" ${emailCount ? 'aria-invalid="true"' : ""}`
          : "";
      return `<tr><td>${name}<small class="hint">№ ${column.position + 1}</small></td><td><span class="map-mobile-label" aria-hidden="true">Импортировать как</span><select ${emailAttributes} aria-label="Импортировать «${name}» (№ ${column.position + 1}) как" data-import-map="${escape(column.id)}">${importTargets.map((target) => `<option value="${escape(target.value)}" ${target.value === selected ? "selected" : ""}>${escape(target.label)}</option>`).join("")}</select>${selected === "custom" ? `<input aria-label="Название переменной для «${name}»" data-variable-name="${escape(column.id)}" maxlength="64" value="${escape(mapping.variableName || column.header)}" placeholder="Например: Направление">` : ""}</td><td><span class="map-mobile-label" aria-hidden="true">Примеры</span>${column.samples.map((sample) => `<span class="sample-value">${escape(sample.slice(0, 160))}</span>`).join("<br>") || "—"}</td></tr>`;
    })
    .join("");
  const existingSequence =
    current?.id && current.steps?.length
      ? `<div class="alert"><strong>Текущая цепочка останется без изменений</strong><ol>${current.steps
          .map(
            (step, index) =>
              `<li>Письмо ${index + 1}: ${escape(step.subject || "тема предыдущего письма")}</li>`,
          )
          .join("")}</ol></div>`
      : "";
  const reviewBox = review
    ? `<section class="import-review"><h3 id="import-result-title" tabindex="-1">Результат проверки</h3><div class="import-counts"><strong>К импорту: ${review.importable}</strong><span>Пропусков: ${review.skippedCount}</span><span>Ошибок: ${review.errorCount}</span>${deferred ? `<span>Отложено вручную: ${deferred}</span>` : ""}${current && review.contacts.length ? `<button type="button" id="import-choose" ${session.reviewStale ? "disabled" : ""}>Выбрать получателей</button>` : ""}</div>${importReviewRows(review, selectedEmails)}${current && review.steps.length ? `<p class="hint">Найдены колонки для ${review.steps.length} писем:</p><ol>${review.steps.map((step, index) => `<li>Письмо ${index + 1}: ${escape(step.body)}</li>`).join("")}</ol>` : ""}${current ? `<label class="check"><input id="skip-existing" type="checkbox" ${session.skipExisting ? "checked" : ""}>Пропускать контакты, уже загруженные в любую кампанию. В текущей кампании повторы пропускаются всегда.</label>` : ""}${existingSequence}${current && review.steps.length ? `<label class="check"><input id="replace-steps" type="checkbox" ${session.replaceSteps ? "checked" : ""}>Заменить текущую цепочку письмами из таблицы</label>` : ""}<p id="review-stale" class="alert" role="status" ${session.reviewStale ? "" : "hidden"}>Настройки импорта изменились. Обновите проверку перед подтверждением.</p><div class="actions"><button id="import-check">Обновить проверку</button><button id="import-confirm" class="primary" ${review.importable && !session.reviewStale ? "" : "disabled"}>Импортировать ${review.importable} ${{ one: "контакт", few: "контакта", many: "контактов", other: "контактов" }[new Intl.PluralRules("ru").select(review.importable)]}</button></div></section>`
    : "";
  return `${session.sourceListId && session.source.format ? '<p class="hint">При совпадении email контакт добавится один раз. Поля из файла имеют приоритет, недостающие значения берутся из списка.</p>' : ""}${sheetPicker}${session.source.format ? `<h3>Сопоставление колонок</h3><p class="hint">Строк в листе: ${table.total}. Проверьте назначение полей по примерам из файла.</p>${emailHint}<div class="table-scroll"><table class="import-map-table"><thead><tr><th>Колонка в файле</th><th>Импортировать как</th><th>Примеры</th></tr></thead><tbody>${mappingRows}</tbody></table></div>` : ""}<div class="actions"><button id="import-preview" class="primary" ${emailError ? "disabled" : ""}>Проверить и показать результат</button><button id="import-cancel">Отменить</button></div>${reviewBox}`;
}

function wireImportWizard() {
  const wizard = document.querySelector("#import-wizard");
  if (current && !importSession.reviewStale) {
    const campaignId = current.id;
    bindImportOverlaps(
      wizard,
      importSession.review?.overlapEmails,
      labels,
      (address, offset) =>
        api(
          "/campaigns/" +
            campaignId +
            "/recipient-campaigns?" +
            new URLSearchParams({ email: address, offset }),
        ),
    );
  }
  mountMappingPreset(wizard, importSession, (mappings) => {
    importSession.mappings = mappings;
    importSession.review = null;
    importSession.selectedEmails = undefined;
    importSession.reviewStale = false;
    delete importSession.source.emailEdits;
    renderImportPage();
    document.getElementById("import-preview")?.focus();
  });
  document.querySelector("#import-cancel")?.addEventListener("click", () => {
    importSession = null;
    parsed = null;
    renderImportPage();
    document.querySelector(".lead-add-contacts > summary")?.focus();
  });
  document.querySelector("#import-sheet")?.addEventListener(
    "change",
    action(async (event) => {
      const table = await api("/import/preview", {
        ...importSession.source,
        sheetId: event.target.value,
        emailEdits: undefined,
      });
      if (!wizard.isConnected || event.target.value !== table.sheetId) return;
      importSession.source.sheetId = table.sheetId;
      delete importSession.source.emailEdits;
      importSession.table = table;
      importSession.mappings = table.suggestedMappings;
      importSession.review = null;
      importSession.selectedEmails = undefined;
      importSession.reviewStale = false;
      parsed = null;
      renderImportPage();
      document.getElementById("import-sheet")?.focus();
    }),
  );
  document.querySelectorAll("[data-import-map]").forEach((select) => {
    select.addEventListener("change", () => {
      const columnId = select.dataset.importMap;
      const previous = importSession.mappings.find(
        (mapping) => mapping.columnId === columnId,
      ) || { columnId };
      if (previous.target === "email" || select.value === "email")
        delete importSession.source.emailEdits;
      previous.target = mappingFromTargetValue(select.value);
      if (select.value === "custom" && !previous.variableName)
        previous.variableName =
          importSession.table.columns.find((column) => column.id === columnId)
            ?.header || "";
      importSession.mappings = importSession.mappings
        .filter((mapping) => mapping.columnId !== columnId)
        .concat(previous);
      importSession.review = null;
      importSession.selectedEmails = undefined;
      importSession.reviewStale = false;
      parsed = null;
      renderImportPage();
      document
        .querySelector(`[data-import-map="${CSS.escape(columnId)}"]`)
        ?.focus();
    });
  });
  document.querySelectorAll("[data-variable-name]").forEach((input) => {
    input.addEventListener("change", () => {
      const mapping = importSession.mappings.find(
        (item) => item.columnId === input.dataset.variableName,
      );
      if (mapping) mapping.variableName = input.value.trim();
      importSession.review = null;
      importSession.reviewStale = false;
      parsed = null;
      renderImportPage();
    });
  });
  let reviewRequest = 0;
  click("import-choose", () => {
    const session = importSession;
    chooseImportRecipients(
      session.review.contacts,
      session.selectedEmails,
      (selected) => {
        session.selectedEmails = selected;
        renderImportPage();
        document.getElementById("import-choose")?.focus();
      },
    );
  });
  const fetchReview = (session, emailEdits = session.source.emailEdits) =>
    api("/import/preview", {
      ...session.source,
      emailEdits,
      mappings: session.mappings,
      campaignId: current?.id,
      targetListId: openedLeadList?.id,
      sourceListId: session.sourceListId,
      skipExisting: session.skipExisting,
    });
  if (importSession.review && importSession.source.format) {
    const session = importSession;
    bindEmailCorrections(wizard, session, async (edits) => {
      const request = ++reviewRequest;
      const result = await fetchReview(session, edits);
      if (
        session !== importSession ||
        !wizard.isConnected ||
        request !== reviewRequest
      )
        return;
      session.source.emailEdits = edits;
      session.table = result;
      session.review = result.preview;
      session.reviewStale = false;
      parsed = { headers: result.preview.variables };
      renderImportPage();
      document.getElementById("import-result-title")?.focus();
    });
  }
  const preview = async (event) => {
    const request = ++reviewRequest;
    readEditor();
    importSession.skipExisting =
      document.querySelector("#skip-existing")?.checked ??
      importSession.skipExisting;
    importSession.replaceSteps =
      document.querySelector("#replace-steps")?.checked ??
      importSession.replaceSteps;
    const session = importSession;
    const isCurrent = () =>
      request === reviewRequest &&
      session === importSession &&
      wizard.isConnected;
    const status = wizard.querySelector("#review-stale");
    if (status) {
      session.reviewStale = true;
      wizard.querySelector("#import-confirm").disabled = true;
      const choose = wizard.querySelector("#import-choose");
      if (choose) choose.disabled = true;
      status.textContent = "Проверяем строки с выбранными настройками…";
      status.hidden = false;
    }
    let result;
    try {
      result = await fetchReview(session);
    } catch (error) {
      if (!isCurrent()) return;
      if (!status) throw error;
      status.textContent =
        "Не удалось пересчитать строки. Нажмите «Обновить проверку», чтобы повторить.";
      return;
    }
    if (!isCurrent()) return;
    importSession.table = result;
    importSession.review = result.preview;
    importSession.reviewStale = false;
    parsed = { headers: result.preview.variables };
    renderImportPage();
    const focusId =
      event.type === "change" ? "skip-existing" : "import-result-title";
    document.getElementById(focusId)?.focus();
  };
  document
    .querySelector("#import-preview")
    ?.addEventListener("click", action(preview));
  document
    .querySelector("#import-check")
    ?.addEventListener("click", action(preview));
  wizard
    .querySelector("#skip-existing")
    ?.addEventListener("change", action(preview));
  wizard
    .querySelector("#replace-steps")
    ?.addEventListener("change", (event) => {
      importSession.replaceSteps = event.target.checked;
    });
  document.querySelector("#import-confirm")?.addEventListener(
    "click",
    action(async () => {
      readEditor();
      const review = importSession.review;
      if (!review || importSession.reviewStale || !review.importable)
        throw new Error("Сначала проверьте таблицу и исправьте сопоставление");
      if (page === "lead-lists") {
        const listId = openedLeadList.id;
        const button = document.querySelector("#import-confirm");
        button.disabled = true;
        try {
          const result = await api("/lead-lists/" + listId + "/import", {
            ...importSession.source,
            mappings: importSession.mappings,
          });
          state = await api("/state");
          if (openedLeadList?.id !== listId) return;
          importSession = null;
          await openLeadList(listId);
          notice(
            `Добавлено: ${result.added}. Повторов пропущено: ${result.duplicates}`,
            "success",
          );
        } finally {
          button.disabled = false;
        }
        return;
      }
      if (review.steps.length && importSession.replaceSteps) {
        if (
          current.id &&
          !confirm(
            "Заменить уже существующую цепочку писем текстами из таблицы? Это изменит черновик кампании.",
          )
        )
          return;
        const subject =
          review.steps[0].subject || current.steps[0]?.subject || "";
        current.steps = review.steps.map((step, index) => ({
          ...step,
          subject: index === 0 ? subject : step.subject,
          format: "plain",
          includeSignature: true,
        }));
        stepIndex = 0;
      }
      const target = current;
      const payload = {
        ...importSession.source,
        selectedEmails:
          importSession.selectedEmails &&
          review.contacts
            .filter((contact) =>
              importSession.selectedEmails.has(contact.email),
            )
            .map((contact) => contact.email),
        mappings: importSession.mappings,
        sourceListId: importSession.sourceListId,
        skipExisting: importSession.skipExisting,
        replaceSteps: importSession.replaceSteps,
      };
      const button = wizard.querySelector("#import-confirm");
      button.disabled = true;
      try {
        await draftEditor?.flush();
        await api("/campaigns", target);
        const result = await api(`/campaigns/${target.id}/import`, payload);
        const [updated, nextState] = await Promise.all([
          api(`/campaigns/${target.id}`),
          api("/state"),
        ]);
        if (current !== target) return;
        state = nextState;
        current = updated;
        importSession = null;
        parsed = null;
        beginDraft();
        const total =
          result.added +
          result.duplicates +
          result.errors +
          (result.deferred || 0);
        const summary =
          `Строк обработано: ${total}. Добавлено: ${result.added}. Повторов: ${result.duplicates}. Строк с ошибками: ${result.errors}.` +
          (result.deferred ? ` Отложено вручную: ${result.deferred}.` : "");
        renderImportPage();
        const listHeading = document.querySelector(
          "#lead-browser .lead-list-heading",
        );
        if (listHeading) {
          notice("");
          const receipt = document.createElement("p");
          receipt.className = "import-receipt";
          receipt.setAttribute("role", "status");
          receipt.tabIndex = -1;
          receipt.textContent = summary;
          const next = document.createElement("button");
          next.id = "import-open-letter";
          next.type = "button";
          next.textContent = "Перейти к письму 1";
          next.onclick = () => {
            stepIndex = 0;
            activeTab = "sequence";
            renderCampaign();
            document.getElementById("subject")?.focus();
          };
          const confirmation = document.createElement("div");
          confirmation.className = "import-confirmation";
          confirmation.append(receipt, next);
          listHeading.after(confirmation);
          receipt.focus();
        } else {
          notice(summary, "success");
        }
      } finally {
        button.disabled = false;
      }
    }),
  );
}

function renderCampaign() {
  const busy = campaignActionsPending.has(current.id);
  const editable = current.status === "draft" && !busy;
  const settingsEditable = !busy;
  const reviewingLeads =
    current.status === "draft" &&
    activeTab === "leads" &&
    current.leads?.length > 0;
  shell(
    `<div class="top"><div class="row"><button id="back">← Кампании</button><h1>${settingsEditable ? `<button id="campaign-title" type="button" class="campaign-title" aria-label="Изменить название кампании">${escape(current.name)}</button>` : escape(current.name)}</h1>${campaignBadge(current.status)}</div><div class="row">${settingsEditable ? '<button id="save" class="primary">Сохранить</button>' : ""}${current.id ? `<button id="toggle" ${current.status === "completed" || busy ? "disabled" : ""} aria-busy="${busy}">${busy ? (current.status === "active" ? "Приостанавливаем…" : current.status === "paused" ? "Возобновляем…" : "Запускаем…") : campaignActionLabel(current.status)}</button>` : ""}</div></div>${reviewingLeads ? "" : progressSummary()}<div class="tabs">${[
      ["leads", "1. Лиды"],
      ["sequence", "2. Цепочка"],
      ["settings", "3. Настройки"],
      ["results", "Аналитика"],
    ]
      .map(
        ([id, name]) =>
          `<button data-tab="${id}" class="${activeTab === id ? "selected" : ""}">${name}</button>`,
      )
      .join(
        "",
      )}</div><div id="campaign-content"></div>${reviewingLeads ? progressSummary() : ""}`,
  );
  bindCampaignTitle();
  if (editable && draftEditor) {
    const hint = document.createElement("span");
    hint.id = "draft-save-status";
    hint.className = "hint";
    hint.setAttribute("role", "status");
    hint.textContent = draftEditor.status;
    document.querySelector("#save").before(hint);
  }
  click("refresh-progress", () => updateCampaignProgress(true));
  click("back", async () => {
    if (current?.status === "draft") await draftEditor?.flush();
    current = null;
    await refresh();
  });
  click("save", saveCampaign);
  click("toggle", async () => {
    const target = current;
    if (campaignActionsPending.has(target.id)) return;
    const previousStatus = target.status;
    const status = previousStatus === "active" ? "paused" : "active";
    if (
      status === "active" &&
      !confirm(
        "Запустить реальную отправку этой кампании по выбранному расписанию?",
      )
    )
      return;
    readEditor();
    campaignActionsPending.add(target.id);
    renderCampaign();
    try {
      if (previousStatus === "draft") {
        await draftEditor?.flush();
        await api("/campaigns", target);
      }
      const result = await api(`/campaigns/${target.id}/status`, { status });
      const listed = state.campaigns.find((c) => c.id === target.id);
      if (listed) listed.status = result.status;
      if (current?.id === target.id) current = result;
      notice(
        `${status === "paused" ? "Кампания приостановлена" : previousStatus === "paused" ? "Кампания возобновлена" : "Кампания запущена"}: ${target.name}`,
        "success",
      );
    } catch (error) {
      throw new Error(
        `Не удалось ${status === "paused" ? "приостановить" : previousStatus === "paused" ? "возобновить" : "запустить"} кампанию: ${error.message}`,
      );
    } finally {
      campaignActionsPending.delete(target.id);
      if (page === "campaigns" && !root.querySelector("form.login")) {
        if (current?.id === target.id) renderCampaign();
        else if (!current) campaigns();
      }
    }
  });
  document.querySelectorAll("[data-tab]").forEach(
    (b) =>
      (b.onclick = action(() => {
        readEditor();
        activeTab = b.dataset.tab;
        renderCampaign();
      })),
  );
  const box = document.querySelector("#campaign-content");
  if (editable && ["settings", "sequence"].includes(activeTab)) {
    box.addEventListener("input", captureDraft);
    box.addEventListener("change", captureDraft);
  }
  box.dataset.view = activeTab;
  box.closest(".content").classList.add("campaign-detail");
  if (activeTab === "leads") {
    const hasRecipients = Boolean(current.leads?.length);
    const importForm = `<p class="hint">Загрузите CSV или Excel (.xlsx) до 25 МБ. Сопоставьте колонки с полями и переменными писем. Проверяется формат email и повторы в этой таблице и других кампаниях; существующая цепочка меняется только по вашему выбору. <a href="/api/template.csv">Скачать CSV-шаблон</a></p>${editable ? importControls(true) : ""}`;
    const showImportPanel = !hasRecipients || !editable;
    box.innerHTML = `${showImportPanel ? `<section class="panel campaign-import"><h2>Импорт контактов</h2>${importForm}</section>` : ""}<div class="panel" id="lead-browser"></div>`;
    mountLeads(
      box.querySelector("#lead-browser"),
      current,
      api,
      notice,
      hasRecipients && editable
        ? `<details class="lead-add-contacts" ${importSession ? "open" : ""}><summary>Добавить контакты</summary>${importForm}</details>`
        : "",
      editable && current.steps[0]?.body?.trim()
        ? action(({ currentTarget }) =>
            preview(currentTarget, {
              leadId: currentTarget.dataset.leadPreview,
              step: 0,
            }),
          )
        : null,
    );
    if (editable) bindImportControls();
    if (hasRecipients)
      mountAudienceList(box.querySelector("#lead-browser"), current);
  }
  if (activeTab === "sequence") {
    const s = current.steps[stepIndex] || current.steps[0];
    const variables = [
      ...new Set([
        ...(parsed?.headers || [
          ...new Set(
            (current.leads || []).flatMap((lead) =>
              Object.keys(lead.fields || {}),
            ),
          ),
        ]),
        "Имя Отправителя",
        "Фамилия Отправителя",
        "Email Отправителя",
        "Подпись Отправителя",
      ]),
    ];
    const subjectVariables = editable
      ? `<details class="subject-variables"><summary>Вставить переменную в тему</summary><div class="variables">${variables
          .filter((name) => name !== "Подпись Отправителя")
          .map(
            (name) =>
              `<button type="button" data-subject-variable="${escape(name)}">${escape(name)}</button>`,
          )
          .join("")}</div></details>`
      : "";
    box.innerHTML = `<div class="steps"><aside aria-label="Шаги цепочки">${renderSequenceSidebar(current.steps, stepIndex, editable, escape)}${editable ? '<button id="add-step">+ Добавить письмо</button>' : ""}</aside><div class="panel editor" id="sequence-editor"><h2 tabindex="-1">Письмо ${stepIndex + 1}</h2><fieldset ${editable ? "" : "disabled"}><label>Тема<input id="subject" value="${escape(s.subject)}" placeholder="${stepIndex ? "Пустая — тема предыдущего письма" : "{{Тема цепочки}}"}"></label>${subjectVariables}<label for="body">Текст письма</label><textarea id="body" placeholder="Введите текст или {{Письмо 1}}">${escape(s.body)}</textarea><p class="hint">Переменные подставляются из строки получателя. Ротация фраз: {Привет|Здравствуйте} — для каждого письма выбирается один вариант. Варианты могут содержать {{Имя}}; вложенные группы не поддерживаются. Предпросмотр показывает пример, при отправке выбор делается заново и сохраняется. Отправитель закрепляется за контактом, пока выбран в настройках. Если убрать его из кампании, следующие письма пойдут с выбранных ящиков.</p><div class="variables" role="group" aria-label="Вставить переменную в текст письма">${variables.map((v) => `<button type="button" data-variable="${escape(v)}">${escape(v)}</button>`).join("")}</div></fieldset><div class="actions">${editable && current.steps.length > 1 ? '<button id="remove-step" class="danger">Удалить шаг</button>' : ""}<button id="preview" ${current.id ? "" : "disabled"}>${editable ? "Сохранить и проверить письмо" : "Предпросмотр письма"}</button></div></div></div>`;
    const bodyEditor = mountEditor(document.querySelector("#body"), {
      api,
      notify: notice,
      format: s.format || "plain",
      disabled: !editable,
      onFormat: (value) => {
        s.format = value;
      },
      signature: true,
      includeSignature: s.includeSignature !== false,
      onSignature: (value) => {
        s.includeSignature = value;
      },
      previewPayload: () => ({
        mailboxId: current.mailboxIds[0],
        includeSignature: s.includeSignature !== false,
      }),
    });
    document.querySelectorAll("[data-step]").forEach(
      (b) =>
        (b.onclick = () => {
          readEditor();
          stepIndex = Number(b.dataset.step);
          renderCampaign();
          if (window.matchMedia("(max-width: 720px)").matches)
            document.querySelector("#sequence-editor h2")?.focus();
          else
            document
              .querySelector(`[data-step="${stepIndex}"]`)
              ?.focus({ preventScroll: true });
        }),
    );
    if (editable) {
      offerSequenceCopy(box);
      box.querySelectorAll("[data-move-step]").forEach((button) => {
        button.onclick = () => {
          readEditor();
          const to = stepIndex + Number(button.dataset.moveStep);
          current.steps = moveSequenceStep(current.steps, stepIndex, to);
          stepIndex = to;
          draftEditor.capture(current);
          renderCampaign();
          const selected = document.querySelector(".sequence-card.selected");
          selected.querySelector("[data-step]").focus();
          selected.querySelector("[role=status]").textContent =
            "Письмо перемещено. Интервалы сохранены.";
        };
      });
      bindPreparedLetter(box, bodyEditor);
      bindOptionalVariable(box, variables, bodyEditor.insertText);
    }
    if (current.steps.length > 1) {
      const campaign = current;
      mountScheduleCalendar(
        box,
        () => {
          readEditor();
          return campaign.steps;
        },
        campaign.schedule,
      );
    }
    const subject = box.querySelector("#subject");
    box
      .querySelector(".subject-variables")
      ?.addEventListener("click", (event) => {
        const button = event.target.closest("[data-subject-variable]");
        if (!button) return;
        subject.setRangeText(
          `{{${button.dataset.subjectVariable}}}`,
          subject.selectionStart,
          subject.selectionEnd,
          "end",
        );
        subject.dispatchEvent(new Event("input", { bubbles: true }));
        button.closest("details").open = false;
        subject.focus();
      });
    subject.addEventListener("input", (event) => {
      const text =
        event.target.value ||
        (stepIndex ? "Тема предыдущего письма" : "Без темы");
      const preview = box.querySelector(
        ".sequence-card.selected .sequence-subject",
      );
      if (preview) preview.textContent = preview.title = text;
    });
    box.querySelectorAll("[data-step-delay]").forEach((input) => {
      input.addEventListener("input", () => {
        if (input.value && input.validity.valid)
          input.parentElement.querySelector("[data-day-unit]").textContent =
            dayUnit(Number(input.value));
      });
    });
    document.querySelectorAll("[data-variable]").forEach(
      (b) =>
        (b.onclick = () => {
          bodyEditor.insertText("{{" + b.dataset.variable + "}}");
        }),
    );
    click("add-step", () => {
      readEditor();
      if (current.steps.length >= 20) throw new Error("Максимум 20 шагов");
      current.steps.push({
        subject: "",
        body: "",
        delay: 3,
        format: "markdown",
        includeSignature: true,
      });
      stepIndex = current.steps.length - 1;
      draftEditor?.capture(current);
      renderCampaign();
    });
    click("remove-step", () => {
      readEditor();
      current.steps.splice(stepIndex, 1);
      draftEditor?.capture(current);
      stepIndex = 0;
      renderCampaign();
    });
    const locateVariable = (key) => {
      const range = variableRange(subject.value, key);
      if (range) {
        return {
          label: "Найти в теме",
          select() {
            subject.focus();
            subject.setSelectionRange(range.index, range.index + range.length);
          },
        };
      }
      const select = bodyEditor.findVariable(key);
      return select && { label: "Найти в тексте", select };
    };
    click("preview", ({ currentTarget }) =>
      preview(currentTarget, {
        locateVariable: editable ? locateVariable : null,
        leadId: editable ? editorPreviewRecipient : "",
      }),
    );
  }
  if (activeTab === "settings") {
    const s = current.schedule;
    box.innerHTML = `<fieldset ${settingsEditable ? "" : "disabled"}><div class="panel"><p class="hint">Изменения после сохранения применяются к следующим отправкам. Кампания продолжает работать. Уже отправленные письма не меняются.</p><label>Название<input id="campaign-name" value="${escape(current.name)}"></label><h2>Отправители</h2>${state.mailboxes.length ? state.mailboxes.map((m) => `<label class="check"><input name="sender" type="checkbox" value="${m.id}" ${current.mailboxIds.includes(m.id) ? "checked" : ""}>${escape(m.email)} · ${m.verified ? "подключён" : "не проверен"}</label>`).join("") : '<p class="hint">Сначала добавьте почту в разделе «Почты».</p>'}</div><div class="panel"><h2>Расписание</h2><div class="row">${["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"].map((d, i) => `<label class="check"><input type="checkbox" name="weekday" value="${i}" ${s.days.includes(i) ? "checked" : ""}>${d}</label>`).join("")}</div><div class="grid"><label>Начиная с<input id="schedule-start" type="time" value="${s.start}"></label><label>Заканчивая в<input id="schedule-end" type="time" value="${s.end}"></label><label>Часовой пояс<input id="timezone" value="${escape(s.timezone)}"></label><label>Лимит писем кампании за 24 часа (0 — без дополнительного лимита)<input id="daily-limit" type="number" min="0" max="1000000" value="${current.dailyLimit ?? 0}"></label><label>Минимум минут между отправками с ящика<input id="interval" type="number" min="1" value="${s.interval}"></label></div><label class="check"><input id="track" type="checkbox" ${current.trackOpens ? "checked" : ""}>Отслеживать открытия</label><label class="check"><input id="track-clicks" type="checkbox" ${current.trackClicks ? "checked" : ""}>Отслеживать переходы по ссылкам</label><p class="hint">Открытие — сигнал загрузки пикселя, а не гарантия прочтения. Лимит ящика общий для всех кампаний, ручных ответов и прогрева, за последние 24 часа.</p></div></fieldset>`;
  }
  if (activeTab === "results") {
    box.innerHTML = current.id
      ? "<p>Загрузка…</p>"
      : "<p>Сохраните кампанию.</p>";
    if (current.id)
      api("/analytics?campaign=" + current.id + "&days=" + analyticsDays)
        .then((a) => {
          if (document.querySelector("#campaign-content") === box)
            box.innerHTML = analyticsBody(a);
        })
        .catch((e) => notice(e.message));
  }
}
async function preview(
  button,
  { leadId = "", mailboxId = "", step = stepIndex, locateVariable } = {},
) {
  const label = button.textContent;
  const target = current;
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  button.textContent = "Готовим предпросмотр…";
  let c;
  try {
    if (draftEditor && target.status === "draft") {
      captureDraft();
      if (!(await draftEditor.flush()))
        throw new Error(
          "Не удалось сохранить черновик на сервере. Повторите проверку письма.",
        );
    }
    if (!button.isConnected) return;
    c = await api("/campaigns/" + target.id);
    if (!button.isConnected) return;
  } finally {
    button.textContent = label;
    button.removeAttribute("aria-busy");
    button.disabled = false;
  }
  const connected = state.mailboxes.filter((m) => !m.detached);
  button.focus({ preventScroll: true });
  if (leadId && !c.leads.some((lead) => lead.id === leadId)) {
    if (editorPreviewRecipient === leadId) editorPreviewRecipient = "";
    throw new Error(
      "Этого получателя больше нет в кампании. Обновите список лидов.",
    );
  }
  const assigned = connected.filter((m) => c.mailboxIds.includes(m.id));
  const senders = assigned.length
    ? assigned
    : connected.filter((m) => m.verified && m.enabled);
  const empty = !c.leads.length
    ? "Добавьте контакты на вкладке «Лиды», чтобы проверить подстановки."
    : !senders.length
      ? "Подключите и проверьте ящик в разделе «Почты», чтобы увидеть письмо с данными отправителя."
      : "";
  if (empty) {
    dialog(`<h2>Предпросмотр письма ${step + 1}</h2><p>${empty}</p>`);
    return;
  }
  const recipientNavigation =
    c.leads.length > 1
      ? `<div class="preview-recipient-nav" role="group" aria-label="Переключить получателя">
        <button type="button" id="preview-prev" aria-label="Предыдущий получатель">Назад</button>
        <span id="preview-position" aria-live="polite"></span>
        <button type="button" id="preview-next" aria-label="Следующий получатель">Далее</button>
      </div>`
      : "";
  dialog(
    `<h2>Предпросмотр письма ${step + 1}</h2><div class="grid"><div><label>Получатель<select id="preview-lead">${options(c.leads, leadId, "id", "email")}</select></label>${recipientNavigation}</div><label>${assigned.length ? "Отправитель" : "Ящик для предпросмотра"}<select id="preview-sender">${options(
      senders,
      mailboxId,
      "id",
      "email",
    )}</select></label></div><dl id="preview-contact-fields" aria-label="Данные выбранного лида"><div><dt>Имя лида</dt><dd data-contact-name></dd></div><div><dt>Компания лида</dt><dd data-contact-company></dd></div></dl>${assigned.length ? "" : '<p class="hint">Для запуска выберите отправителей во вкладке «Настройки».</p>'}<div id="preview-text" class="preview" aria-live="polite" aria-atomic="true"></div><div class="row"><button id="preview-refresh" type="button">Обновить пример</button>${(activeTab === "leads" || step !== stepIndex) && c.status === "draft" ? `<button id="preview-edit" type="button">Редактировать письмо ${step + 1}</button>` : ""}</div>`,
  );
  const lead = document.querySelector("#preview-lead");
  click("preview-edit", () => {
    if (current?.id !== c.id || current.status !== "draft") return;
    editorPreviewRecipient = lead.value;
    lead.closest("dialog").close();
    activeTab = "sequence";
    stepIndex = step;
    renderCampaign();
    document.getElementById("subject")?.focus();
  });
  const sender = document.querySelector("#preview-sender");
  const output = document.querySelector("#preview-text");
  const source = document.querySelector("#preview-contact-fields");
  let editContact;
  if (c.status === "draft") {
    const edit = document.createElement("button");
    edit.type = "button";
    edit.id = "edit-identity";
    edit.textContent = "Изменить имя или компанию";
    source.after(edit);
    let changed = false;
    edit.closest("dialog").addEventListener(
      "close",
      () => {
        if (changed)
          document
            .getElementById("lead-browser")
            ?.dispatchEvent(new Event("lead-identity-updated"));
      },
      { once: true },
    );
    edit.onclick = () => editContact();
    editContact = (variable) => {
      const contact = c.leads.find((item) => item.id === lead.value);
      editLeadFields(
        contact,
        async (payload) => {
          const path = `/campaigns/${c.id}/leads/${contact.id}/`;
          const fields = variable
            ? await api(path + "variable", {
                name: variable,
                value: payload.changes[variable],
                previous: payload.previous[variable],
              })
            : await api(path + "identity", payload);
          contact.fields = fields;
          const local =
            current?.id === c.id &&
            current.leads.find((item) => item.id === contact.id);
          if (local) local.fields = fields;
          changed = true;
          resetCheck?.();
          resetOverview?.();
          update();
        },
        variable,
      );
    };
  }
  const refresh = document.querySelector("#preview-refresh");
  function variableButton(name, label) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.leadVariable = name;
    button.textContent = label;
    button.onclick = () => editContact(name);
    return button;
  }
  const position = document.querySelector("#preview-position");
  const previous = document.querySelector("#preview-prev");
  const next = document.querySelector("#preview-next");
  const fetchMail = (leadId, selectedStep = step) =>
    api(`/campaigns/${c.id}/preview`, {
      leadId,
      mailboxId: sender.value,
      step: selectedStep,
    });
  const resetOverview =
    c.status === "draft"
      ? mountSubjectOverview(
          output,
          (offset) =>
            api(`/campaigns/${c.id}/subject-overview`, {
              offset,
              step,
              mailboxId: sender.value,
            }),
          (id) => {
            if (![...lead.options].some((option) => option.value === id))
              return false;
            lead.value = id;
            lead.dispatchEvent(new Event("change"));
            lead.focus();
            return true;
          },
        )
      : null;
  const updateSequence =
    c.steps.length > 1
      ? mountSequencePreview(output, c.steps, step, lead, fetchMail)
      : null;
  const resetCheck =
    c.status === "draft"
      ? bindPersonalizationCheck({
          output,
          lead,
          sender,
          step,
          stepCount: c.steps.length,
          openStep: action((issue) =>
            preview(button, {
              leadId: issue.id,
              mailboxId: sender.value,
              step: issue.step,
            }),
          ),
          check: (leadIds, scope) =>
            api(`/campaigns/${c.id}/personalization-check`, {
              leadIds,
              mailboxId: sender.value,
              step,
              ...scope,
            }),
        })
      : null;
  let revision = 0;
  async function update() {
    const request = ++revision;
    if (position) {
      position.textContent = `${lead.selectedIndex + 1} из ${lead.length}`;
      previous.disabled = lead.selectedIndex === 0;
      next.disabled = lead.selectedIndex === lead.length - 1;
    }
    const fields = c.leads.find((item) => item.id === lead.value)?.fields || {};
    source.querySelector("[data-contact-name]").textContent =
      fields["Имя"] || "Не указано";
    source.querySelector("[data-contact-company]").textContent =
      fields["Компания"] || "Не указана";
    output.setAttribute("aria-busy", "true");
    output.textContent = "Загружаем письмо…";
    refresh.disabled = true;
    try {
      const primaryMail = fetchMail(lead.value);
      updateSequence?.(primaryMail);
      const mail = await primaryMail;
      if (request === revision) {
        output.innerHTML = `<h3>${escape(mail.subject)}</h3><div class="mail-preview">${mail.html}</div>`;
        if (mail.fallbackVariables?.length) {
          const note = document.createElement("p");
          note.className = "preview-fallback-note";
          note.textContent =
            "Использован запасной текст для " +
            mail.fallbackVariables.map((key) => "«" + key + "»").join(", ") +
            ".";
          output.append(note);
        }
        if (editContact && mail.personalVariables?.length) {
          const details = document.createElement("details");
          details.className = "draft-tool";
          details.innerHTML =
            "<summary>Значения переменных получателя</summary>";
          const tools = document.createElement("div");
          tools.className = "row";
          tools.append(
            ...mail.personalVariables.map((name) =>
              variableButton(name, `Изменить «${name}»`),
            ),
          );
          details.append(tools);
          output.append(details);
        }
      }
    } catch (error) {
      if (request !== revision) return;
      output.textContent = `Не удалось показать письмо. ${error.message}`;
      if (editContact && error.editableVariable)
        output.append(
          variableButton(
            error.editableVariable,
            `Заполнить «${error.editableVariable}»`,
          ),
        );
      const target =
        error.missingVariable && locateVariable?.(error.missingVariable);
      if (target) {
        const find = document.createElement("button");
        find.type = "button";
        find.id = "preview-correct";
        find.textContent = target.label;
        find.onclick = () => {
          find.closest("dialog").close();
          target.select();
        };
        output.append(find);
      }
    } finally {
      if (request === revision) {
        output.setAttribute("aria-busy", "false");
        refresh.disabled = false;
      }
    }
  }
  lead.addEventListener("change", () => {
    if (activeTab === "sequence" && c.status === "draft")
      editorPreviewRecipient = lead.value;
    update();
  });
  function moveRecipient(offset, button, other) {
    lead.selectedIndex += offset;
    lead.dispatchEvent(new Event("change"));
    if (button.disabled) other.focus();
  }
  previous?.addEventListener("click", () => moveRecipient(-1, previous, next));
  next?.addEventListener("click", () => moveRecipient(1, next, previous));
  sender.addEventListener("change", () => {
    resetOverview?.();
    update();
  });
  refresh.addEventListener("click", update);
  await update();
}
function dialog(content) {
  document.querySelector("dialog")?.remove();
  const el = document.createElement("dialog");
  el.innerHTML = `<div class="right"><button id="close-dialog" aria-label="Закрыть">Закрыть</button></div>${content}`;
  document.body.append(el);
  el.showModal();
  click("close-dialog", () => el.close());
  el.addEventListener("close", () => el.remove());
}
function mailboxes() {
  const connectedMailboxes = state.mailboxes.filter((m) => !m.detached);
  selectedMailboxes = new Set(
    [...selectedMailboxes].filter((id) =>
      connectedMailboxes.some((m) => m.id === id),
    ),
  );
  const warmupRows = connectedMailboxes.filter((m) =>
    ["warming", "waiting"].includes(m.warmupStatus),
  ).length;
  const averageWarmup = connectedMailboxes.length
    ? Math.round(
        connectedMailboxes.reduce((sum, m) => sum + m.warmupProgress.score, 0) /
          connectedMailboxes.length,
      )
    : 0;
  shell(
    `<div class="top"><div><h1>Почты</h1><p class="hint">Подключения, прогрев и техническое состояние ящиков</p></div><button id="add-mailbox" class="primary icon-button">${icon("plus")}Подключить почту</button></div>${
      connectedMailboxes.length
        ? `<div class="mailbox-summary" aria-label="Сводка по почтам"><div><span>Всего ящиков</span><strong>${connectedMailboxes.length}</strong></div><div><span>Прогрев включён</span><strong>${warmupRows}</strong></div><div><span>Средний прогрев</span><strong>${averageWarmup}%</strong></div></div><div class="alert warmup-note"><strong>Автопрогрев</strong> рассчитан на 14 активных дней: Dmailio сам плавно увеличивает объём с 2 до 10 писем в день. Процент учитывает активные дни, выполнение плана, успешную отправку и получение писем. Это ориентир готовности, а не гарантия попадания во входящие.</div><section class="mailbox-panel"><div class="mailbox-toolbar"><label class="mailbox-search">Поиск<input id="mailbox-search" type="search" placeholder="Имя или адрес почты"></label><div class="bulk-actions"><span id="selected-count">Ничего не выбрано</span><button id="bulk-start" class="primary" disabled>Включить прогрев</button><button id="bulk-pause" disabled>Поставить на паузу</button></div></div><div class="table-scroll"><table class="mailbox-table"><thead><tr><th class="select-cell"><input id="select-all-mailboxes" type="checkbox" aria-label="Выбрать все почты"></th><th class="switch-cell">Прогрев</th><th>Ящик</th><th class="num">Прогрето</th><th class="num">Отправлено</th><th class="num">Ответы</th><th class="num">Здоровье</th><th>Действия</th></tr></thead><tbody>${connectedMailboxes
            .map(
              (m) =>
                `<tr data-mailbox-row data-search="${escape(`${m.email} ${m.name} ${m.surname}`.toLowerCase())}"><td class="select-cell"><input data-select-mailbox="${m.id}" type="checkbox" aria-label="Выбрать ${escape(m.email)}" ${selectedMailboxes.has(m.id) ? "checked" : ""}></td><td class="switch-cell"><label class="switch" title="${!m.verified ? "Сначала проверьте почту" : !m.enabled ? "Ящик отключён" : "Включить или приостановить прогрев"}"><input data-warmup-toggle="${m.id}" type="checkbox" ${m.warmup?.enabled ? "checked" : ""} ${!m.verified || !m.enabled ? "disabled" : ""}><span></span><b class="sr-only">Прогрев ${escape(m.email)}</b></label></td><td><button class="mailbox-name" data-mailbox-detail="${m.id}"><strong>${escape(m.email)}</strong><small>${escape([m.name, m.surname].filter(Boolean).join(" ") || "Без имени отправителя")}</small></button></td><td class="num"><button class="warmup-score" data-mailbox-detail="${m.id}" aria-label="${escape(m.email)} прогрет на ${m.warmupProgress.score} процентов"><span class="warmup-score-head"><strong>${m.warmupProgress.score}%</strong><b>${escape(m.warmupProgress.label)}</b></span><span class="progress"><span style="width:${m.warmupProgress.score}%"></span></span><small>${m.warmupStatus === "warming" ? `день ${m.warmupProgress.day} из 14 · ${m.currentWarmupLimit} ${mailWord(m.currentWarmupLimit)}/день` : escape(labels[m.warmupStatus] || m.warmupStatus)}</small>${m.error ? `<small class="error-note">${escape(m.error)}</small>` : ""}</button></td><td class="num"><strong class="stat-number">${m.warmupStats.sent}</strong><small class="cell-note">за 24 ч.: ${m.warmupStats.sent24h}</small></td><td class="num"><strong class="stat-number">${m.warmupStats.replies}</strong><small class="cell-note">за 24 ч.: ${m.warmupStats.replies24h}</small></td><td class="num"><button class="health-score ${m.health.score >= 85 ? "healthy" : m.health.score >= 60 ? "warning" : "critical"}" data-mailbox-detail="${m.id}" aria-label="Техническое здоровье ${escape(m.email)}: ${m.health.score} из 100">${m.health.score}<span>/100</span></button></td><td><div class="row-actions"><button data-signature-mailbox="${m.id}" class="icon-button" title="Подпись" aria-label="Подпись">${icon("signature")}</button><button data-mailbox-settings="${m.id}" class="icon-button" title="Настройки" aria-label="Настройки">${icon("gear")}</button><button data-verify="${m.id}" class="icon-button" title="${m.verified ? "Перепроверить" : "Проверить"}" aria-label="${m.verified ? "Перепроверить" : "Проверить"}">${icon("circle-check")}</button><button data-disconnect-mailbox="${m.id}" class="icon-button mailbox-disconnect" title="Удалить" aria-label="Удалить">${icon("trash")}</button></div></td></tr>`,
            )
            .join("")}</tbody></table></div></section>`
        : '<div class="empty"><h2>Подключите первый ящик</h2><p>SMTP отправляет письма, IMAP получает ответы. Потребуется пароль приложения вашего почтового провайдера.</p></div>'
    }`,
  );
  click("add-mailbox", () => mailboxDialog());
  const mailboxTable = document.querySelector(".mailbox-table");
  if (mailboxTable) {
    const caption = mailboxTable.createCaption();
    caption.className = "sr-only";
    caption.textContent =
      "Подключённые ящики: прогрев, отправки и техническое состояние";
    const emptySearch = document.createElement("p");
    emptySearch.id = "mailbox-search-empty";
    emptySearch.className = "mailbox-search-empty";
    emptySearch.hidden = true;
    emptySearch.setAttribute("role", "status");
    emptySearch.textContent =
      "Ящики не найдены. Измените имя или адрес в поиске.";
    mailboxTable.closest(".mailbox-panel").append(emptySearch);
    for (const mailbox of connectedMailboxes) {
      for (const [attribute, label] of [
        ["data-signature-mailbox", "Подпись"],
        ["data-mailbox-settings", "Настройки"],
        ["data-verify", "Проверить подключение"],
        ["data-disconnect-mailbox", "Удалить"],
      ]) {
        document
          .querySelector(`[${attribute}="${mailbox.id}"]`)
          ?.setAttribute("aria-label", `${label}: ${mailbox.email}`);
      }
    }
  }
  const updateSelection = () => {
    const visible = [...document.querySelectorAll("[data-mailbox-row]")].filter(
      (row) => !row.hidden,
    );
    const visibleIds = visible.map(
      (row) => row.querySelector("[data-select-mailbox]").dataset.selectMailbox,
    );
    const selectedVisible = visibleIds.filter((id) =>
      selectedMailboxes.has(id),
    );
    const count = selectedMailboxes.size;
    const label = document.querySelector("#selected-count");
    if (label)
      label.textContent = count ? `Выбрано: ${count}` : "Ничего не выбрано";
    for (const id of ["bulk-start", "bulk-pause"])
      if (document.getElementById(id))
        document.getElementById(id).disabled = !count;
    const all = document.querySelector("#select-all-mailboxes");
    if (all) {
      all.checked =
        visibleIds.length > 0 && selectedVisible.length === visibleIds.length;
      all.indeterminate =
        selectedVisible.length > 0 &&
        selectedVisible.length < visibleIds.length;
    }
  };
  document.querySelector("#mailbox-search")?.addEventListener("input", (e) => {
    const value = e.target.value.trim().toLowerCase();
    document.querySelectorAll("[data-mailbox-row]").forEach((row) => {
      row.hidden = !row.dataset.search.includes(value);
    });
    const emptySearch = document.getElementById("mailbox-search-empty");
    if (emptySearch)
      emptySearch.hidden = [
        ...document.querySelectorAll("[data-mailbox-row]"),
      ].some((row) => !row.hidden);
    updateSelection();
  });
  document.querySelectorAll("[data-select-mailbox]").forEach((input) => {
    input.onchange = () => {
      if (input.checked) selectedMailboxes.add(input.dataset.selectMailbox);
      else selectedMailboxes.delete(input.dataset.selectMailbox);
      updateSelection();
    };
  });
  const all = document.querySelector("#select-all-mailboxes");
  if (all)
    all.onchange = () => {
      document.querySelectorAll("[data-mailbox-row]").forEach((row) => {
        if (row.hidden) return;
        const input = row.querySelector("[data-select-mailbox]");
        input.checked = all.checked;
        if (all.checked) selectedMailboxes.add(input.dataset.selectMailbox);
        else selectedMailboxes.delete(input.dataset.selectMailbox);
      });
      updateSelection();
    };
  const bulk = async (enabled) => {
    if (
      enabled &&
      !confirm(
        "Включить контрольную переписку выбранных ящиков? Вы подтверждаете согласие их владельцев на обмен письмами внутри команды.",
      )
    )
      return;
    await api("/mailboxes/warmup/bulk", {
      ids: [...selectedMailboxes],
      enabled,
    });
    selectedMailboxes.clear();
    await refresh();
    notice(enabled ? "Прогрев включён" : "Прогрев поставлен на паузу");
  };
  click("bulk-start", () => bulk(true));
  click("bulk-pause", () => bulk(false));
  document.querySelectorAll("[data-warmup-toggle]").forEach((input) => {
    input.onchange = action(async () => {
      const m = connectedMailboxes.find(
        (row) => row.id === input.dataset.warmupToggle,
      );
      const enabled = input.checked;
      if (
        enabled &&
        !confirm(
          `Включить контрольную переписку для ${m.email}? Вы подтверждаете согласие владельца ящика.`,
        )
      ) {
        input.checked = false;
        return;
      }
      try {
        await api("/mailboxes/" + m.id + "/warmup", {
          ...m.warmup,
          enabled,
          consent: enabled ? true : m.warmup.consent,
        });
      } catch (error) {
        input.checked = !enabled;
        throw error;
      }
      await refresh();
      notice(enabled ? "Прогрев включён" : "Прогрев поставлен на паузу");
    });
  });
  document.querySelectorAll("[data-mailbox-detail]").forEach((button) => {
    button.onclick = action(async () => {
      mailboxDetailId = button.dataset.mailboxDetail;
      mailboxDetailTab = "stats";
      await renderMailboxDetail();
    });
  });
  document.querySelectorAll("[data-mailbox-settings]").forEach((button) => {
    button.onclick = action(async () => {
      mailboxDetailId = button.dataset.mailboxSettings;
      mailboxDetailTab = "settings";
      await renderMailboxDetail();
    });
  });
  document
    .querySelectorAll("[data-signature-mailbox]")
    .forEach(
      (b) =>
        (b.onclick = () =>
          signatureDialog(
            connectedMailboxes.find((m) => m.id === b.dataset.signatureMailbox),
          )),
    );
  document
    .querySelectorAll("[data-edit-mailbox]")
    .forEach(
      (b) =>
        (b.onclick = () =>
          mailboxDialog(
            connectedMailboxes.find((m) => m.id === b.dataset.editMailbox),
          )),
    );
  document.querySelectorAll("[data-verify]").forEach(
    (b) =>
      (b.onclick = action(async () => {
        b.disabled = true;
        b.setAttribute("aria-busy", "true");
        b.title = "Проверка…";
        try {
          await api("/mailboxes/" + b.dataset.verify + "/verify", {});
          notice("SMTP и IMAP подключены");
        } finally {
          await refresh();
        }
      })),
  );
  document.querySelectorAll("[data-disconnect-mailbox]").forEach(
    (b) =>
      (b.onclick = action(async () => {
        const m = connectedMailboxes.find(
          (m) => m.id === b.dataset.disconnectMailbox,
        );
        if (
          !confirm(
            `Удалить ${m.email} из Dmailio? Прогрев, отправки и синхронизация остановятся, сохранённые пароли будут удалены. Кампании с этим ящиком будут приостановлены. История останется. Сам ящик у провайдера не изменится.`,
          )
        )
          return;
        b.disabled = true;
        try {
          await api(`/mailboxes/${m.id}/disconnect`, {});
          selectedMailboxes.delete(m.id);
          await refresh();
          notice("Почта удалена из Dmailio. История сохранена.");
        } finally {
          b.disabled = false;
        }
      })),
  );
  updateSelection();
}

const providerNames = {
  google: "Google / Gmail",
  yandex: "Яндекс",
  mailru: "Mail.ru / VK Workspace",
  other: "Другие SMTP",
};

async function renderMailboxDetail() {
  const detail = await api(`/mailboxes/${mailboxDetailId}/detail`);
  if (mailboxDetailId !== detail.mailbox.id) return;
  const m = detail.mailbox;
  shell(
    `<div class="mailbox-detail-head"><div><button id="mailbox-back" class="back-link">← Все почты</button><h1>${escape(m.email)}</h1><p class="hint">${escape([m.name, m.surname].filter(Boolean).join(" ") || "Имя отправителя не задано")}</p></div><button id="detail-warmup-toggle" class="primary" ${!m.verified || !m.enabled ? "disabled" : ""}>${m.warmup.enabled ? "Поставить прогрев на паузу" : "Запустить прогрев"}</button></div><div class="tabs detail-tabs">${[
      ["stats", "Статистика прогрева"],
      ["dns", "DNS-записи"],
      ["settings", "Настройки"],
    ]
      .map(
        ([id, title]) =>
          `<button data-detail-tab="${id}" class="${mailboxDetailTab === id ? "selected" : ""}">${title}</button>`,
      )
      .join("")}</div><div id="mailbox-detail-content"></div>`,
  );
  click("mailbox-back", () => {
    mailboxDetailId = "";
    mailboxes();
  });
  click("detail-warmup-toggle", async () => {
    const enabled = !m.warmup.enabled;
    if (
      enabled &&
      !confirm(
        "Включить контрольную переписку? Вы подтверждаете согласие владельца ящика.",
      )
    )
      return;
    await api(`/mailboxes/${m.id}/warmup`, {
      ...m.warmup,
      enabled,
      consent: enabled ? true : m.warmup.consent,
    });
    await refresh();
    notice(enabled ? "Прогрев включён" : "Прогрев поставлен на паузу");
  });
  document.querySelectorAll("[data-detail-tab]").forEach((button) => {
    button.onclick = action(async () => {
      mailboxDetailTab = button.dataset.detailTab;
      await renderMailboxDetail();
    });
  });
  const detailContent = document.querySelector("#mailbox-detail-content");
  detailContent.dataset.view = mailboxDetailTab;
  detailContent.closest(".content").classList.add("mailbox-detail");
  if (mailboxDetailTab === "stats") renderMailboxStats(detail);
  if (mailboxDetailTab === "settings") renderMailboxSettings(m);
  if (mailboxDetailTab === "dns") await renderMailboxDNS(m);
}

function renderMailboxStats(detail) {
  const m = detail.mailbox;
  const maxActivity = Math.max(
    1,
    ...detail.activity.flatMap((day) => [
      day.sent + day.replies,
      day.inbox + day.spam + day.promotions + day.unknown,
      day.rescued,
    ]),
  );
  const content = document.querySelector("#mailbox-detail-content");
  content.innerHTML = `<div class="detail-metrics"><div class="detail-metric accent"><span>Прогрето</span><strong>${m.warmupProgress.score}%</strong><small>${escape(m.warmupProgress.label)} · день ${m.warmupProgress.day} из 14</small></div><div class="detail-metric"><span>Здоровье ящика</span><strong>${m.health.score}</strong><small>Техническая оценка из 100</small></div><div class="detail-metric"><span>Отправлено писем</span><strong>${detail.summary.sent}</strong><small>Внутри прогрева</small></div><div class="detail-metric"><span>Получено ответов</span><strong>${detail.summary.replies}</strong><small>Ответы между ящиками</small></div><div class="detail-metric"><span>Спасено из спама</span><strong>${detail.summary.rescued}</strong><small>Перенесено во входящие</small></div></div>${m.error ? `<div class="alert connection-error">${escape(m.error)}</div>` : ""}<section class="panel"><div class="section-head"><div><h2>Активность за 30 дней</h2><p class="hint">Реальные результаты контрольных писем прогрева</p></div><div class="chart-legend"><span class="sent-dot">Отправлено</span><span class="reply-dot">Ответы</span><span class="inbox-dot">Входящие</span><span class="promo-dot">Промоакции</span><span class="spam-dot">Спам</span><span class="unknown-dot">Нет данных</span><span class="rescued-dot">Спасено</span></div></div><div class="activity-chart" aria-label="Активность прогрева за 30 дней">${detail.activity
    .map((day, index) => {
      const traffic = day.sent + day.replies;
      const placement = day.inbox + day.promotions + day.spam + day.unknown;
      const percent = (value, total) =>
        total ? Math.round((value / total) * 100) : 0;
      const bar = (kind, total, parts) =>
        `<div class="activity-bar ${total ? "" : "empty-bar"}" style="height:${Math.max(2, Math.round((total / maxActivity) * 150))}px" aria-label="${kind}">${parts.join("")}</div>`;
      const trafficBar = bar("Отправлено и ответы", traffic, [
        `<span class="bar-sent" style="height:${percent(day.sent, traffic)}%"></span>`,
        `<span class="bar-replies" style="height:${percent(day.replies, traffic)}%"></span>`,
      ]);
      const placementBar = bar("Размещение", placement, [
        `<span class="bar-inbox" style="height:${percent(day.inbox, placement)}%"></span>`,
        `<span class="bar-promotions" style="height:${percent(day.promotions, placement)}%"></span>`,
        `<span class="bar-spam" style="height:${percent(day.spam, placement)}%"></span>`,
        `<span class="bar-unknown" style="height:${percent(day.unknown, placement)}%"></span>`,
      ]);
      const rescuedBar = bar("Спасено", day.rescued, [
        `<span class="bar-rescued" style="height:${day.rescued ? 100 : 0}%"></span>`,
      ]);
      return `<div class="activity-day" title="${escape(day.date)} · отправлено ${day.sent}, ответы ${day.replies}, входящие ${day.inbox}, промоакции ${day.promotions}, спам ${day.spam}, нет данных ${day.unknown}, спасено ${day.rescued}"><div class="activity-pair">${trafficBar}${placementBar}${rescuedBar}</div>${index % 5 === 0 || index === 29 ? `<small>${new Date(day.date).toLocaleDateString("ru-RU", { day: "numeric", month: "short" })}</small>` : "<small></small>"}</div>`;
    })
    .join(
      "",
    )}</div>${detail.activity.every((day) => !day.sent && !day.replies && !day.inbox && !day.spam && !day.promotions && !day.unknown && !day.rescued) ? '<p class="chart-empty">Данные появятся после первых контрольных писем.</p>' : ""}</section><section class="panel"><h2>Статистика по почтовым провайдерам</h2><p class="hint">Показываем только проверенные Dmailio письма. Личные сообщения не читаются.</p>${
    detail.providers.length
      ? `<div class="provider-list">${detail.providers
          .map((row) => {
            const value = (n) => Math.round((n / row.total) * 100);
            return `<div class="provider-row"><strong>${escape(providerNames[row.provider] || row.provider)}</strong><div class="provider-bar" title="Входящие ${row.inbox}, промоакции ${row.promotions}, спам ${row.spam}, нет данных ${row.unknown}"><span class="bar-inbox" style="width:${value(row.inbox)}%"></span><span class="bar-promotions" style="width:${value(row.promotions)}%"></span><span class="bar-spam" style="width:${value(row.spam)}%"></span><span class="bar-unknown" style="width:${value(row.unknown)}%"></span></div><span>${value(row.inbox)}% входящих · без данных ${row.unknown}</span></div>`;
          })
          .join("")}</div>`
      : '<div class="soft-empty">Пока нет проверенных доставок по провайдерам.</div>'
  }</section><section class="panel"><h2>Как считается здоровье</h2>${healthBody(m)}</section>`;
}

async function renderMailboxDNS(m) {
  const content = document.querySelector("#mailbox-detail-content");
  content.innerHTML =
    '<div class="panel"><p>Проверяем DNS-записи домена…</p></div>';
  const dns = await api(`/mailboxes/${m.id}/dns`);
  if (mailboxDetailTab !== "dns" || mailboxDetailId !== m.id) return;
  const records = [
    ["MX", dns.mx, "Куда почтовые сервисы доставляют входящие письма"],
    ["DMARC", dns.dmarc, "Политика проверки и защиты домена"],
    ["DKIM", dns.dkim, "Криптографическая подпись исходящих писем"],
    ["SPF", dns.spf, "Каким серверам разрешено отправлять письма"],
  ];
  content.innerHTML = `<div class="dns-intro"><strong>${escape(dns.domain)}</strong><span>Проверено ${date(dns.checkedAt)}</span></div><div class="dns-grid">${records
    .map(([name, record, help]) => {
      const ok = record?.status === "ok";
      const text =
        record?.values?.length > 0
          ? record.values.join("\n")
          : record?.status === "unavailable"
            ? record.error || "Проверка временно недоступна"
            : name === "DKIM"
              ? "DKIM не найден по проверенным селекторам. Это не доказывает отсутствие записи: укажите селектор в настройках ящика."
              : "Запись не найдена";
      return `<article class="dns-card"><div class="section-head"><h2>${name}</h2><span class="dns-status ${ok ? "ok" : record?.status || "missing"}">${ok ? "Всё хорошо" : record?.status === "unavailable" ? "Не удалось проверить" : name === "DKIM" && record?.status === "missing" ? "Селектор не найден" : "Нужно настроить"}</span></div><p class="hint">${help}</p><pre>${escape(text)}</pre>${name === "DKIM" && record?.selector ? `<small>Селектор: ${escape(record.selector)}</small>` : ""}</article>`;
    })
    .join("")}</div>`;
}

function renderMailboxSettings(m) {
  const content = document.querySelector("#mailbox-detail-content");
  const custom = m.warmup.mode === "custom";
  content.innerHTML = `<section class="panel"><div class="section-head"><div><h2>Настройки ящика</h2><p class="hint">Имя отправителя и общий суточный лимит кампаний, ответов и прогрева</p></div><button id="connection-settings">Подключение SMTP / IMAP</button></div><form id="mailbox-profile-form"><div class="grid"><label>Имя отправителя<input name="name" maxlength="100" value="${escape(m.name)}"></label><label>Фамилия отправителя<input name="surname" maxlength="100" value="${escape(m.surname)}"></label></div><div class="grid"><label>Лимит отправки за 24 часа <span class="recommended">рекомендуется 30</span><input name="limit" type="number" min="1" max="10000" value="${m.limit}" required></label><label>Селектор DKIM <span class="recommended">если известен</span><input name="dkimSelector" value="${escape(m.dkimSelector || "")}" placeholder="default"></label></div><div class="actions"><button class="primary">Сохранить настройки</button></div></form></section><section class="panel"><h2>Подпись</h2><p class="hint">Она автоматически добавляется к письмам этого ящика. Поддерживаются Markdown, ссылки, картинки и загрузка .md.</p><form id="detail-signature-form"><label for="detail-signature-body">Текст подписи</label><textarea id="detail-signature-body" maxlength="20000" placeholder="С уважением,&#10;Ваше имя&#10;Telegram и другие контакты">${escape(m.signature || "")}</textarea><label class="check"><input id="detail-signature-enabled" type="checkbox" ${m.signatureEnabled !== false ? "checked" : ""}>Автоматически добавлять подпись</label><div class="actions"><button type="button" id="detail-signature-example">Вставить пример</button><button class="primary">Сохранить подпись</button></div></form></section><section class="panel warmup-settings-panel"><div class="section-head"><div><h2>Настройки прогрева</h2><p class="hint">Автоматический прогрев уже полностью настроен. Меняйте параметры только если нужен свой сценарий.</p></div><button id="reset-warmup">Сбросить к автоматическим</button></div><form id="detail-warmup-form"><label class="check"><input name="enabled" type="checkbox" ${m.warmup.enabled ? "checked" : ""} ${!m.verified || !m.enabled ? "disabled" : ""}>Прогрев включён</label><label class="check"><input id="custom-warmup" name="custom" type="checkbox" ${custom ? "checked" : ""}>Настроить объём вручную</label><div id="warmup-fields" class="grid ${custom ? "" : "fields-disabled"}"><label>Начинать с, писем/день<input name="start" type="number" min="1" max="100" value="${m.warmup.start}" ${custom ? "" : "disabled"}></label><label>Увеличивать на, писем/день<input name="increase" type="number" min="1" max="100" value="${m.warmup.increase}" ${custom ? "" : "disabled"}></label><label>Максимум, писем/день<input name="max" type="number" min="1" max="100" value="${m.warmup.max}" ${custom ? "" : "disabled"}></label><fieldset class="provider-options"><legend>Почтовые сервисы</legend>${Object.entries(
    providerNames,
  )
    .map(
      ([id, name]) =>
        `<label class="check"><input name="provider" type="checkbox" value="${id}" ${m.warmup.providers.includes(id) ? "checked" : ""} ${custom ? "" : "disabled"}>${name}</label>`,
    )
    .join(
      "",
    )}</fieldset></div><p class="hint">Автоматический план: 14 активных дней, старт 2 письма, рост на 1 до максимума 10. Сброс не стирает уже набранный прогресс.</p><div class="actions"><button class="primary">Сохранить прогрев</button></div></form></section>`;
  click("connection-settings", () => mailboxDialog(m));
  document.querySelector("#mailbox-profile-form").onsubmit = action(
    async (event) => {
      event.preventDefault();
      const data = new FormData(event.target);
      await api(`/mailboxes/${m.id}/settings`, {
        name: data.get("name"),
        surname: data.get("surname"),
        limit: Number(data.get("limit")),
        dkimSelector: data.get("dkimSelector"),
      });
      await refresh();
      notice("Настройки ящика сохранены");
    },
  );
  let signatureFormat = m.signatureFormat || "markdown";
  const signatureArea = document.querySelector("#detail-signature-body");
  const signatureEditor = mountEditor(signatureArea, {
    api,
    notify: notice,
    format: signatureFormat,
    onFormat: (value) => {
      signatureFormat = value;
    },
  });
  click("detail-signature-example", async () => {
    if (signatureArea.value.trim() && !confirm("Заменить подпись примером?"))
      return;
    signatureArea.value = `С уважением,\n**${[m.name, m.surname].filter(Boolean).join(" ") || "Ваше имя"}**\n\n[${m.email}](mailto:${m.email}) · [Telegram](https://t.me/username)`;
    await signatureEditor.setContent(signatureArea.value);
  });
  document.querySelector("#detail-signature-form").onsubmit = action(
    async (event) => {
      event.preventDefault();
      await api(`/mailboxes/${m.id}/signature`, {
        body: signatureArea.value,
        format: signatureFormat,
        enabled: document.querySelector("#detail-signature-enabled").checked,
      });
      await refresh();
      notice("Подпись сохранена");
    },
  );
  const customInput = document.querySelector("#custom-warmup");
  customInput.onchange = () => {
    const enabled = customInput.checked;
    document
      .querySelector("#warmup-fields")
      .classList.toggle("fields-disabled", !enabled);
    document
      .querySelectorAll("#warmup-fields input")
      .forEach((input) => (input.disabled = !enabled));
  };
  document.querySelector("#detail-warmup-form").onsubmit = action(
    async (event) => {
      event.preventDefault();
      const data = new FormData(event.target);
      const enabled = data.has("enabled");
      if (
        enabled &&
        !m.warmup.enabled &&
        !confirm("Включить реальную контрольную переписку этого ящика?")
      )
        return;
      await api(`/mailboxes/${m.id}/warmup`, {
        enabled,
        consent: enabled ? true : m.warmup.consent,
        mode: data.has("custom") ? "custom" : "automatic-v1",
        start: Number(data.get("start") || 2),
        increase: Number(data.get("increase") || 1),
        max: Number(data.get("max") || 10),
        providers: data.getAll("provider").length
          ? data.getAll("provider")
          : m.warmup.providers,
      });
      await refresh();
      notice("Настройки прогрева сохранены");
    },
  );
  click("reset-warmup", async () => {
    if (!confirm("Вернуть автоматический план 2 → +1 → максимум 10?")) return;
    await api(`/mailboxes/${m.id}/warmup`, {
      enabled: m.warmup.enabled,
      consent: m.warmup.consent,
      reset: true,
    });
    await refresh();
    notice("Автоматические настройки восстановлены");
  });
}

function healthBody(m) {
  const parts = [
    ["Подключение", m.health.parts.connection, 40],
    ["Синхронизация IMAP", m.health.parts.sync, 25],
    ["Успешная отправка", m.health.parts.sending, 20],
    ["Получение прогревочных писем", m.health.parts.receiving, 15],
  ];
  return `<div class="health-total"><strong>${m.health.score}</strong><span>из 100</span></div><div class="health-parts">${parts.map(([name, value, max]) => `<div><div class="row spaced"><span>${name}</span><strong>${value}/${max}</strong></div><div class="progress"><span style="width:${Math.round((value / max) * 100)}%"></span></div></div>`).join("")}</div><p class="hint">Это техническая оценка Dmailio: подключение, свежесть синхронизации и результаты контрольного обмена. Она не измеряет репутацию домена и не гарантирует попадание во входящие.</p>`;
}

function healthDialog(m) {
  dialog(
    `<h2>Здоровье · ${escape(m.email)}</h2>${m.error ? `<div class="alert connection-error"><strong>Ошибка подключения</strong><br>${escape(m.error)}</div>` : ""}${healthBody(m)}`,
  );
}

function warmupProgressBody(m) {
  const parts = [
    ["Активные дни", m.warmupProgress.parts.duration, 40],
    ["Выполнение плана", m.warmupProgress.parts.plan, 25],
    ["Успешная отправка", m.warmupProgress.parts.sending, 20],
    ["Получение писем", m.warmupProgress.parts.receiving, 15],
  ];
  return `<div class="readiness-total"><strong>${m.warmupProgress.score}%</strong><div><b>${escape(m.warmupProgress.label)}</b><span>День ${m.warmupProgress.day} из ${m.warmupProgress.totalDays} · план на сегодня ${m.warmupProgress.target} ${mailWord(m.warmupProgress.target)}</span></div></div><div class="health-parts">${parts.map(([name, value, max]) => `<div><div class="row spaced"><span>${name}</span><strong>${value}/${max}</strong></div><div class="progress"><span style="width:${Math.round((value / max) * 100)}%"></span></div></div>`).join("")}</div><div class="warmup-scale"><span><b>0–19%</b> Старт</span><span><b>20–39%</b> Набирает историю</span><span><b>40–59%</b> Прогревается</span><span><b>60–79%</b> Хорошая динамика</span><span><b>80–94%</b> Хорошо прогрет</span><span><b>95–100%</b> Высокий прогрев</span></div><p class="hint">Процент растёт только при реальной отправке по автоматическому плану. Пауза останавливает день программы. Оценка не гарантирует доставку будущих кампаний во входящие.</p>`;
}

function warmupDialog(m) {
  dialog(
    `<h2>Прогрев · ${escape(m.email)}</h2><div class="warmup-dialog-summary"><div><span>Режим</span><strong>Автоматический</strong></div><div><span>Отправлено</span><strong>${m.warmupStats.sent}</strong></div><div><span>Ответы</span><strong>${m.warmupStats.replies}</strong></div></div>${warmupProgressBody(m)}<form id="warmup-settings-form"><label class="check"><input name="enabled" type="checkbox" ${m.warmup.enabled ? "checked" : ""} ${!m.verified || !m.enabled ? "disabled" : ""}>Автоматический прогрев включён</label><p class="hint">Dmailio сам задаёт объём: 2 письма в день на старте и плавный рост до 10 писем к концу двух недель.</p><div class="actions"><button class="primary">Сохранить</button></div></form>`,
  );
  document.querySelector("#warmup-settings-form").onsubmit = action(
    async (e) => {
      e.preventDefault();
      const data = new FormData(e.target);
      const enabled = data.has("enabled");
      if (
        enabled &&
        !m.warmup.enabled &&
        !confirm(
          "Включить реальную контрольную переписку этого ящика с другими участниками прогрева?",
        )
      )
        return;
      await api("/mailboxes/" + m.id + "/warmup", {
        enabled,
        consent: enabled ? true : m.warmup.consent,
      });
      document.querySelector("dialog").remove();
      await refresh();
      notice("Настройки прогрева сохранены");
    },
  );
}
function signatureDialog(m) {
  let format = m.signatureFormat || (m.signature ? "plain" : "markdown");
  dialog(
    `<h2>Подпись · ${escape(m.email)}</h2><p class="hint">Добавляется в кампании и ответы от этого ящика. Внутри письма её можно отключить.</p><form id="signature-form"><label for="signature-body">Текст подписи</label><textarea id="signature-body" maxlength="20000" placeholder="С уважением,&#10;Ваше имя&#10;Контакты и ссылки">${escape(m.signature)}</textarea><label class="check"><input id="signature-enabled" type="checkbox" ${m.signatureEnabled !== false ? "checked" : ""}>Автоматически добавлять подпись</label><div class="actions"><button type="button" id="signature-example">Вставить пример</button><button class="primary">Сохранить подпись</button></div></form>`,
  );
  const area = document.querySelector("#signature-body");
  const signatureEditor = mountEditor(area, {
    api,
    notify: notice,
    format,
    onFormat: (value) => {
      format = value;
    },
  });
  click("signature-example", async () => {
    if (area.value.trim() && !confirm("Заменить подпись примером?")) return;
    area.value = `С уважением,\n**${[m.name, m.surname].filter(Boolean).join(" ") || "Ваше имя"}**\n\n[${m.email}](mailto:${m.email}) · [Telegram](https://t.me/username)\n[Сайт](https://example.com)`;
    await signatureEditor.setContent(area.value);
  });
  document.querySelector("#signature-form").onsubmit = action(async (e) => {
    e.preventDefault();
    await api("/mailboxes/" + m.id + "/signature", {
      body: area.value,
      format,
      enabled: document.querySelector("#signature-enabled").checked,
    });
    document.querySelector("dialog").remove();
    await refresh();
    notice("Подпись сохранена. Подключение почты не изменилось.");
  });
}
function mailboxDialog(
  m = {
    email: "",
    name: "",
    surname: "",
    signature: "",
    limit: 30,
    smtp: { host: "", port: 465, user: "", secure: true },
    imap: { host: "", port: 993, user: "", secure: true },
  },
) {
  dialog(
    `<h2>${m.detached ? "Подключить почту заново" : m.id ? "Настройки ящика" : "Подключить почту"}</h2><form id="mailbox-form"><label>Провайдер<select id="provider"><option value="custom">Другой / IMAP + SMTP</option><option value="yandex">Яндекс 360</option><option value="google">Google Workspace</option><option value="vk">VK Workspace</option></select></label><div class="grid"><label>Email<input name="email" type="email" required ${m.detached ? "readonly" : ""} value="${escape(m.email)}"></label><label>Лимит за 24 часа<input name="limit" type="number" min="1" max="10000" value="${m.limit}" required></label><label>Имя<input name="name" value="${escape(m.name)}"></label><label>Фамилия<input name="surname" value="${escape(m.surname)}"></label></div><p class="hint">Оформление подписи доступно отдельно: «Почты → Подпись».</p>${["smtp", "imap"].map((t) => `<h3>${t.toUpperCase()}</h3><div class="grid"><label>Сервер<input name="${t}Host" required value="${escape(m[t].host)}"></label><label>Порт<input name="${t}Port" type="number" required value="${m[t].port}"></label><label>Логин<input name="${t}User" value="${escape(m[t].user)}" placeholder="По умолчанию email"></label><label>Пароль приложения<input name="${t}Password" type="password" autocomplete="new-password" ${m.id && !m.detached ? "" : "required"} placeholder="${m.id && !m.detached ? "Пусто — сохранить текущий" : ""}"></label></div><label class="check"><input name="${t}Secure" type="checkbox" ${m[t].secure ? "checked" : ""}>TLS сразу при подключении (без галочки — обязательный STARTTLS)</label>`).join("")}<p class="hint">Пресет заполняет серверы. Пароль приложения и доступ IMAP нужно включить у провайдера. OAuth пока не поддерживается.</p><div class="actions"><button class="primary">Сохранить подключение</button></div></form>`,
  );
  document.querySelector("#provider").onchange = (e) => {
    const presets = {
      yandex: ["smtp.yandex.ru", "imap.yandex.ru"],
      google: ["smtp.gmail.com", "imap.gmail.com"],
      vk: ["smtp.mail.ru", "imap.mail.ru"],
    };
    const p = presets[e.target.value];
    if (p)
      for (const [i, t] of ["smtp", "imap"].entries()) {
        document.querySelector(`[name=${t}Host]`).value = p[i];
        document.querySelector(`[name=${t}Port]`).value = i ? 993 : 465;
        document.querySelector(`[name=${t}Secure]`).checked = true;
      }
  };
  document.querySelector("#mailbox-form").onsubmit = action(async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const input = {
      id: m.id,
      verify: true,
      email: f.get("email"),
      name: f.get("name"),
      surname: f.get("surname"),
      limit: Number(f.get("limit")),
    };
    for (const t of ["smtp", "imap"])
      input[t] = {
        host: f.get(t + "Host"),
        port: Number(f.get(t + "Port")),
        user: f.get(t + "User"),
        password: f.get(t + "Password"),
        secure: f.has(t + "Secure"),
      };
    const connectionDialog = e.target.closest("dialog");
    const button = e.target.querySelector("button.primary");
    button.disabled = true;
    button.textContent = "Проверяем SMTP / IMAP…";
    try {
      const result = await api("/mailboxes", input);
      connectionDialog.remove();
      await refresh();
      notice(
        result.verified
          ? "Почта подключена: SMTP и IMAP проверены. Можно включить прогрев."
          : `Настройки сохранены, но подключение не проверено. ${result.error || "Нажмите «Проверить» для повтора."}`,
      );
    } finally {
      button.disabled = false;
      button.textContent = "Сохранить подключение";
    }
  });
}
async function openInboxCampaign(id) {
  if (location.hash === "#inbox")
    history.pushState(null, "", location.pathname + location.search);
  page = "campaigns";
  progressRevision++;
  current = await api("/campaigns/" + id);
  beginDraft();
  activeTab = "leads";
  stepIndex = 0;
  importCSV = "";
  parsed = null;
  importSession = null;
  renderCampaign();
}
async function inbox() {
  shell('<div id="full-mail-root"></div>');
  await mountFullInbox({
    api,
    root: document.querySelector("#full-mail-root"),
    openCampaign: openInboxCampaign,
    mailboxes: state.mailboxes,
    campaigns: state.campaigns,
    escape,
    date,
    notice,
  });
}
async function campaignInbox() {
  const threads = await api("/inbox?campaign=" + inboxCampaign);
  shell(
    `<div class="top"><div><h1>Инбокс</h1><p class="hint">Ответы на ваши кампании и история переписки</p></div>${campaignFilter("inbox-filter", inboxCampaign)}</div><div class="inbox"><aside>${threads.length ? threads.map((t) => `<button class="thread-button" data-thread="${t.id}"><strong>${escape(t.email)}</strong><small>${escape(t.campaign)}</small><small>${date(t.updated)} · ${escape(labels[t.label])}</small></button>`).join("") : '<div class="panel"><h2>Ответов пока нет</h2><p class="hint">Связанные с кампаниями ответы появятся после синхронизации почт.</p></div>'}</aside><div id="thread"><div class="empty"><h2>Выберите диалог</h2></div></div></div>`,
  );
  bindCampaignFilter("inbox-filter", async (value) => {
    inboxCampaign = value;
    threadId = "";
    await inbox();
  });
  document.querySelectorAll("[data-thread]").forEach(
    (b) =>
      (b.onclick = action(async () => {
        threadId = b.dataset.thread;
        await showThread(threads.find((t) => t.id === threadId));
      })),
  );
  if (threadId && threads.some((t) => t.id === threadId))
    await showThread(threads.find((t) => t.id === threadId));
}
async function showThread(t) {
  const messages = await api("/threads/" + t.id);
  document.querySelector("#thread").innerHTML =
    `<div class="panel row spaced"><strong>${escape(t.email)}</strong><select id="thread-label">${options(
      Object.entries(labels)
        .filter(([id]) =>
          ["new", "interested", "closed", "not_interested"].includes(id),
        )
        .map(([id, name]) => ({ id, name })),
      t.label,
    )}</select></div>${messages.map((m) => `<article class="message ${m.direction}"><div class="row spaced"><strong>${escape(m.direction === "in" ? m.recipient : m.sender)}</strong><span class="hint">${date(m.created)} · ${escape(labels[m.kind] || m.kind)}</span></div><h3>${escape(m.subject)}</h3><div class="mail-preview">${m.html}</div>${badge(m.status)}</article>`).join("")}<form id="reply" class="panel"><h2>Ответить</h2><label for="reply-body">Текст ответа</label><textarea id="reply-body" name="body" required></textarea><div class="actions"><button class="primary">Отправить ответ</button></div></form>`;
  let replyFormat = "markdown",
    replySignature = true;
  mountEditor(document.querySelector("#reply-body"), {
    api,
    notify: notice,
    format: replyFormat,
    onFormat: (value) => {
      replyFormat = value;
    },
    signature: true,
    onSignature: (value) => {
      replySignature = value;
    },
    previewPayload: () => ({
      mailboxId: messages[0]?.mailbox_id,
      includeSignature: replySignature,
    }),
  });
  document.querySelector("#thread-label").onchange = action(async (e) => {
    await api("/threads/" + t.id + "/label", { status: e.target.value });
    notice("Статус обновлён");
  });
  document.querySelector("#reply").onsubmit = action(async (e) => {
    e.preventDefault();
    if (!confirm("Отправить этот ответ адресату " + t.email + "?")) return;
    const result = await api("/threads/" + t.id + "/reply", {
      body: new FormData(e.target).get("body"),
      format: replyFormat,
      includeSignature: replySignature,
    });
    notice(result.status === "sent" ? "Ответ отправлен" : result.error);
    await showThread(t);
  });
}
const chartMetrics = [
  ["sent", "Отправлено", "#444cd6", ""],
  ["opens", "Открытия", "#ad6816", "7 3"],
  ["replies", "Ответы", "#167458", "2 3"],
  ["clicks", "Переходы", "#8956a8", "8 2 2 2"],
  ["bounces", "Недоставки", "#c04351", "4 3"],
  ["errors", "Ошибки", "#606c80", "10 3"],
];
const chartSettingsKey = "dmailio.outreach.daily-chart.v1";
function readChartSettings() {
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem(chartSettingsKey));
  } catch {}
  const metrics = chartMetrics
    .filter(
      ([key]) => Array.isArray(saved?.metrics) && saved.metrics.includes(key),
    )
    .map(([key]) => key);
  return {
    days: saved?.days === 7 ? 7 : 30,
    metrics: metrics.length ? metrics : ["sent", "opens", "replies"],
    bars: saved?.bars === true,
    summary: saved?.summary !== false,
    steps: saved?.steps !== false,
  };
}
function saveChartSettings() {
  try {
    localStorage.setItem(chartSettingsKey, JSON.stringify(chartSettings));
  } catch {}
}
const chartSettings = readChartSettings();
analyticsDays = chartSettings.days;
const chartDate = new Intl.DateTimeFormat("ru-RU", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});
const formatChartDay = (date) =>
  chartDate.format(new Date(date + "T00:00:00Z"));
function analyticsChart(a) {
  if (!a.daily?.length) return "";
  return `<daily-activity class="panel analytics-history" data-days="${a.days}" data-rows="${escape(JSON.stringify(a.daily))}"></daily-activity>`;
}
class DailyActivity extends HTMLElement {
  connectedCallback() {
    this.rows = JSON.parse(this.dataset.rows);
    this.day = this.rows.length - 1;
    this.innerHTML = `<div class="analytics-section-head"><div><h2>Динамика по дням</h2><p class="hint">${formatChartDay(this.rows[0].date)} — ${formatChartDay(this.rows.at(-1).date)} · UTC</p></div><div class="chart-tools"><div class="analytics-period" role="group" aria-label="Период графика">${[7, 30].map((n) => `<button type="button" data-analytics-days="${n}" aria-pressed="${n === this.rows.length}">${n} дней</button>`).join("")}</div><details class="chart-settings"><summary>${icon("gear")}Настроить</summary><div class="chart-settings-body"><fieldset><legend>Вид графика</legend>${["Линии", "Столбцы"].map((name, i) => `<label><input type="radio" name="chart-view" value="${i}" ${Boolean(i) === chartSettings.bars ? "checked" : ""}>${name}</label>`).join("")}</fieldset><fieldset><legend>Разделы дашборда</legend>${[
      ["summary", "Сводка за всё время"],
      ["steps", "Результаты шагов"],
    ]
      .map(
        ([key, name]) =>
          `<label><input type="checkbox" data-section="${key}" ${chartSettings[key] ? "checked" : ""}>${name}</label>`,
      )
      .join("")}</fieldset></div></details></div></div>
    <div class="chart-metrics" role="group" aria-label="Показатели на графике">${chartMetrics.map(([key, name, color]) => `<button type="button" data-metric="${key}" style="--metric:${color}" title="Показать или скрыть: ${name}"><i></i>${name}<strong>${this.rows.reduce((total, row) => total + row[key], 0).toLocaleString("ru-RU")}</strong></button>`).join("")}</div>
    <div class="daily-plot" tabindex="0" role="slider" aria-label="Дата на графике" aria-valuemin="1" aria-valuemax="${this.rows.length}"></div>
    <div class="chart-readout"></div><p class="hint chart-empty" hidden>За выбранный период по этим показателям событий нет.</p><details class="analytics-data"><summary>Данные графика</summary><div class="table-scroll"></div><p class="hint">Отправки учитываются при принятии письма SMTP. Открытия и переходы учитываются по первому событию для письма, ответы — по входящим сообщениям. Недоставки привязаны к дате уведомления, ошибки — к дате создания письма.</p></details>`;
    this.plot = this.querySelector(".daily-plot");
    const settings = this.querySelector(".chart-settings");
    settings.onkeydown = (event) => {
      if (event.key === "Escape" && settings.open) {
        settings.open = false;
        settings.querySelector("summary").focus();
      }
    };
    settings.onfocusout = (event) => {
      if (event.relatedTarget && !settings.contains(event.relatedTarget))
        settings.open = false;
    };
    this.onclick = (event) => {
      const button = event.target.closest("[data-metric]");
      if (!button || button.getAttribute("aria-disabled") === "true") return;
      const key = button.dataset.metric;
      chartSettings.metrics = chartSettings.metrics.includes(key)
        ? chartSettings.metrics.filter((m) => m !== key)
        : [...chartSettings.metrics, key];
      saveChartSettings();
      this.draw();
    };
    this.onchange = ({ target }) => {
      if (target.dataset.section)
        chartSettings[target.dataset.section] = target.checked;
      else if (target.name === "chart-view")
        chartSettings.bars = target.value === "1";
      else return;
      saveChartSettings();
      this.draw();
    };
    const pick = (event) => {
      const bounds = this.plot.getBoundingClientRect();
      const fraction = (event.clientX - bounds.left) / bounds.width;
      const index = Math.round(
        ((fraction - this.left) / (this.right - this.left)) *
          (this.rows.length - 1),
      );
      this.selectDay(index);
    };
    this.plot.onpointermove = (e) => {
      if (e.pointerType === "mouse") pick(e);
    };
    this.plot.onpointerdown = pick;
    this.plot.onkeydown = (event) => {
      const shortcuts = {
        ArrowLeft: this.day - 1,
        ArrowRight: this.day + 1,
        ArrowDown: this.day - 1,
        ArrowUp: this.day + 1,
        Home: 0,
        End: this.rows.length - 1,
      };
      if (Object.hasOwn(shortcuts, event.key)) {
        event.preventDefault();
        this.selectDay(shortcuts[event.key]);
      }
    };
    this.draw();
  }
  draw() {
    const active = chartMetrics.filter(([key]) =>
      chartSettings.metrics.includes(key),
    );
    this.active = active;
    this.querySelector(".chart-empty").hidden = this.rows.some((r) =>
      active.some(([key]) => r[key] > 0),
    );
    this.querySelectorAll("[data-metric]").forEach((b) => {
      const selected = chartSettings.metrics.includes(b.dataset.metric);
      b.setAttribute("aria-pressed", selected);
      b.setAttribute("aria-disabled", selected && active.length === 1);
    });
    const dashboard = this.closest(".outreach-analytics");
    dashboard?.classList.toggle("hide-summary", !chartSettings.summary);
    dashboard?.classList.toggle("hide-steps", !chartSettings.steps);
    const max = Math.max(
      1,
      ...this.rows.flatMap((row) => active.map(([key]) => row[key])),
    );
    const ceiling = max > 4 ? Math.ceil(max / 4) * 4 : max;
    const bars = chartSettings.bars;
    const slot = 85 / this.rows.length;
    this.left = (8 + (bars ? slot / 2 : 0)) / 100;
    this.right = (93 - (bars ? slot / 2 : 0)) / 100;
    const x = (i) =>
      100 *
      (this.left + ((this.right - this.left) * i) / (this.rows.length - 1));
    const y = (v) => 196 - (v / ceiling) * 180;
    const ticks = [...new Set([0, Math.ceil(ceiling / 2), ceiling])];
    const guides = ticks
      .map(
        (v) =>
          `<line x1="8%" x2="93%" y1="${y(v)}" y2="${y(v)}" stroke="#dce0ec" stroke-dasharray="3 4"/><text x="6.8%" y="${y(v) + 4}" text-anchor="end">${v}</text>`,
      )
      .join("");
    const plot = active
      .map(([key, , color, dash], k) => {
        if (bars) {
          const w = (slot * 0.8) / active.length;
          return this.rows
            .map(
              (r, i) =>
                `<rect x="${x(i) - slot * 0.4 + k * w}%" y="${y(r[key])}" width="${w}%" height="${196 - y(r[key])}" fill="${color}"/>`,
            )
            .join("");
        }
        const line = this.rows.map((r, i) => x(i) + "," + y(r[key])).join(" ");
        return `<svg width="100%" height="224" viewBox="0 0 100 224" preserveAspectRatio="none"><polyline points="${line}" vector-effect="non-scaling-stroke" stroke-width="2.4" stroke="${color}" stroke-dasharray="${dash}" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>${this.rows.map((r, i) => (r[key] ? `<circle cx="${x(i)}%" cy="${y(r[key])}" r="2.5" fill="${color}"/>` : "")).join("")}`;
      })
      .join("");
    const labels = [0, 1, 2, 3]
      .map((n) => Math.round((n * (this.rows.length - 1)) / 3))
      .map(
        (i) =>
          `<text x="${x(i)}%" y="218" text-anchor="middle">${this.rows[i].date.slice(8)}.${this.rows[i].date.slice(5, 7)}</text>`,
      )
      .join("");
    this.plot.innerHTML = `<svg class="analytics-chart" width="100%" height="224" aria-hidden="true">${guides}${plot}<line data-cursor y1="12" y2="196" stroke="#767e94" stroke-dasharray="2 4"/>${labels}</svg>`;
    this.querySelector(".analytics-data .table-scroll").innerHTML =
      `<table><caption class="sr-only">События по дням UTC</caption><thead><tr><th scope="col">Дата</th>${active.map(([, name]) => `<th scope="col">${name}</th>`).join("")}</tr></thead><tbody>${this.rows.map((r) => `<tr><th scope="row">${r.date}</th>${active.map(([key]) => `<td>${r[key]}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
    this.selectDay(this.day, true);
  }
  selectDay(i, force = false) {
    const index = Math.max(0, Math.min(this.rows.length - 1, i));
    if (index === this.day && !force) return;
    this.day = index;
    const r = this.rows[index],
      day = formatChartDay(r.date);
    const x =
      100 *
        (this.left +
          ((this.right - this.left) * index) / (this.rows.length - 1)) +
      "%";
    const cursor = this.plot.querySelector("[data-cursor]");
    cursor.setAttribute("x1", x);
    cursor.setAttribute("x2", x);
    this.plot.setAttribute("aria-valuenow", index + 1);
    this.plot.setAttribute(
      "aria-valuetext",
      [day, ...this.active.map(([key, name]) => name + " " + r[key])].join(
        ", ",
      ),
    );
    this.querySelector(".chart-readout").innerHTML =
      `<strong>${day}</strong>${this.active.map(([key, name, color]) => `<span style="--metric:${color}"><i></i>${name} <b>${r[key]}</b></span>`).join("")}`;
  }
}
customElements.define("daily-activity", DailyActivity);
function analyticsBody(a) {
  return `<section class="outreach-analytics">${analyticsChart(a)}<h2 class="analytics-overview">Сводка <small>За всё время</small></h2><dl class="analytics-totals">${[
    ["Связались", a.contacted],
    ["Отправлено", a.sent],
    ["Ответили", a.replies],
    ["Открытия", a.opens],
    ["Недоставки", a.bounces],
  ]
    .map(([label, n]) => `<div><dt>${label}</dt><dd>${n ?? 0}</dd></div>`)
    .join(
      "",
    )}</dl>${a.uncertain ? `<div class="alert">${a.uncertain} отправок с неизвестным результатом. Сверьтесь с журналом почтового провайдера. Затем подтвердите отправку или остановите цепочку в журнале ниже. Повторной отправки этого письма не будет.</div>` : ""}<div class="panel analytics-steps"><div class="analytics-section-head"><h2>Результаты шагов</h2><p class="hint">За всё время · по письмам цепочки</p></div><div class="table-scroll"><table><caption class="sr-only">Результаты каждого шага цепочки</caption><tr><th scope="col">Письмо</th><th scope="col" class="num">Отправлено</th><th scope="col" class="num">Открытия</th><th scope="col" class="num">Ответы на шаг</th><th scope="col" class="num">Переходы</th><th scope="col" class="num">Недоставки</th></tr>${a.steps.map((s) => `<tr><td>Письмо ${s.step}</td><td class="num">${s.sent}</td><td class="num">${s.opens ?? "—"}</td><td class="num">${s.replies}</td><td class="num">${s.clicks ?? "—"}</td><td class="num">${s.bounces ?? "—"}</td></tr>`).join("") || '<tr><td colspan="6">Отправок пока нет. Результаты появятся после отправки первых писем.</td></tr>'}</table></div></div><details class="panel analytics-events" ${a.uncertain ? "open" : ""}><summary>Журнал отправок <small>Последние 200 событий</small></summary><div class="table-scroll"><table><caption class="sr-only">Последние события отправки писем</caption><tr><th scope="col">Время</th><th scope="col">Получатель</th><th scope="col">Тип</th><th scope="col">Результат</th></tr>${a.events.map((e) => `<tr><td>${date(e.created)}</td><td>${escape(e.recipient)}</td><td>${escape(labels[e.kind] || e.kind)}</td><td>${badge(e.status)}${e.status === "unknown" ? `<p><button data-resolve='${e.id}' data-outcome='sent'>Подтвердить отправку</button> <button data-resolve='${e.id}' data-outcome='cancel'>Остановить цепочку</button></p>` : ""}<p class="hint">${escape(e.error)}</p>${deliveryNote(e.delivery)}</td></tr>`).join("") || '<tr><td colspan="4">Журнал пока пуст. Здесь появятся отправки, ответы и ошибки кампаний.</td></tr>'}</table></div></details><p class="hint analytics-definition">«Связались» и «Ответили» — уникальные контакты кампаний. «Отправлено» — сообщения, принятые SMTP. Открытия — уникальные сообщения с загрузкой пикселя. Прогрев исключён.</p></section>`;
}
async function analytics() {
  const campaign = analyticsCampaign;
  const days = analyticsDays;
  const a = await api("/analytics?campaign=" + campaign + "&days=" + days);
  if (
    page !== "analytics" ||
    campaign !== analyticsCampaign ||
    days !== analyticsDays
  )
    return;
  shell(
    `<div class="top analytics-header"><h1>Аналитика</h1><div class="analytics-tools"><button type="button" id="export" class="icon-button" aria-label="Экспорт JSON" title="Экспорт JSON">${icon("file-export")}</button><button type="button" id="export-xlsx" class="icon-button" aria-label="Экспорт Excel" title="Экспорт Excel">${icon("file-table")}</button>${campaignFilter("analytics-filter", campaign)}</div></div>${analyticsBody(a)}`,
  );
  bindCampaignFilter("analytics-filter", async (value) => {
    analyticsCampaign = value;
    await analytics();
  });
  function download(blob, extension) {
    const aTag = document.createElement("a");
    aTag.href = URL.createObjectURL(blob);
    aTag.download = `dmailio-analytics.${extension}`;
    aTag.click();
    setTimeout(() => URL.revokeObjectURL(aTag.href), 1000);
  }
  click("export", () =>
    download(
      new Blob([JSON.stringify(a, null, 2)], { type: "application/json" }),
      "json",
    ),
  );
  click("export-xlsx", async () => {
    const button = document.querySelector("#export-xlsx");
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    try {
      const response = await fetch(
        "/api/analytics.xlsx?" + new URLSearchParams({ campaign, days }),
      );
      if (!response.ok)
        throw new Error(
          (await response.json()).error || "Не удалось выгрузить Excel",
        );
      download(await response.blob(), "xlsx");
    } finally {
      button.disabled = false;
      button.removeAttribute("aria-busy");
    }
  });
}
refresh().catch((e) => {
  if (!document.querySelector(".login")) notice(e.message);
});

root.addEventListener(
  "click",
  action(async (e) => {
    const b = e.target.closest("[data-resolve]");
    if (!b) return;
    const text =
      b.dataset.outcome === "sent"
        ? "Вы проверили журнал провайдера и подтверждаете отправку? Следующие шаги будут отсчитываться от момента подтверждения."
        : "Остановить эту цепочку без повторной отправки?";
    if (!confirm(text)) return;
    await api("/messages/" + b.dataset.resolve + "/resolve", {
      outcome: b.dataset.outcome,
    });
    await refresh();
    notice("Результат сверки сохранён");
  }),
);

root.addEventListener(
  "click",
  action(async (event) => {
    const button = event.target.closest("[data-analytics-days]");
    if (!button) return;
    const days = Number(button.dataset.analyticsDays);
    analyticsDays = days;
    chartSettings.days = days;
    saveChartSettings();
    button.disabled = true;
    try {
      if (current && activeTab === "results") {
        const campaignId = current.id;
        const result = await api(
          "/analytics?campaign=" + campaignId + "&days=" + analyticsDays,
        );
        if (
          button.isConnected &&
          analyticsDays === days &&
          current?.id === campaignId &&
          activeTab === "results"
        )
          document.querySelector("#campaign-content").innerHTML =
            analyticsBody(result);
      } else await analytics();
    } finally {
      button.disabled = false;
    }
  }),
);
