import { closeEditorPanel, mountEditor, variableRange } from "/editor.js";
import { editDraft, recoveredFields } from "/campaign-draft.js";
import { mountFullInbox, renderInboxSkeleton } from "/full-inbox.js";
import { mountMarketing } from "/marketing/index.js";
import { campaignSkeleton } from "/activity-journal.js";
import { mountLeads } from "/leads.js";
import {
  bindPersonalizationCheck,
  editLeadFields,
  mountSubjectOverview,
} from "/draft-review.js";
import {
  dayUnit,
  selectedLetter,
  selectVariant,
  hasVariants,
  syncLetter,
  mountVariants,
  variantToggle,
  bindOptionalVariable,
  bindPreparedLetter,
  mountScheduleCalendar,
  mountSequencePreview,
  moveSequenceStep,
  renderSequenceSidebar,
  sidebarSubject,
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
  customRange = null,
  selectedMailboxes = new Set(),
  mailboxDetailId = "",
  mailboxDetailTab = "stats";
let progressRevision = 0;
let workspaceLoaded = false;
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
  if (root.querySelector("#domainCap:invalid")) return;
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
async function api(path, data, method = data === undefined ? "GET" : "POST") {
  if (data !== undefined) progressRevision++;
  const r = await fetch("/api" + path, {
    method,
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
let campaignBulkBusy = false;
function clearNotice() {
  clearTimeout(noticeTimer);
  document.querySelector("#notice").textContent = "";
}
function notice(text, kind = "info") {
  const el = document.querySelector("#notice");
  clearTimeout(noticeTimer);
  el.dataset.kind = kind;
  el.setAttribute("role", kind === "error" ? "alert" : "status");
  el.setAttribute("aria-live", kind === "error" ? "assertive" : "polite");
  el.setAttribute("aria-atomic", "true");
  el.textContent = text;
  noticeTimer = setTimeout(clearNotice, 6000);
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
    menu.inert = true;
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    if (focusTrigger) trigger.focus();
  };
  const open = (direction = 0) => {
    menu.inert = false;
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
    } else if (event.key === "Escape" && !menu.hidden) {
      event.preventDefault();
      close(true);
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
  const listMenu = root.querySelector(".list-add[open]");
  if (listMenu && !listMenu.contains(event.target)) listMenu.open = false;
  document.querySelectorAll(".campaign-filter").forEach((filter) => {
    if (!filter.contains(event.target)) {
      const menu = filter.querySelector(".campaign-filter-options");
      menu.inert = true;
      menu.hidden = true;
      filter
        .querySelector(".campaign-filter-trigger")
        .setAttribute("aria-expanded", "false");
    }
  });
});
function loadingComponentMarkup(layout) {
  if (layout === "mailboxes") {
    const rows = state.mailboxes.filter((m) => !m.detached).slice(0, 12);
    return mailboxDirectoryMarkup(rows, "0", "0");
  }
  if (layout === "lead-list") {
    const [, id, , method] = location.hash.split("/");
    if (!id) return listDirectoryMarkup((state.leadLists || []).slice(0, 12));
    const item = state.leadLists?.find((list) => list.id === id);
    const list = {
      id,
      name: item?.name || "Список контактов",
      count: item?.count ?? 6,
    };
    if (method) return listImportMarkup(list, method === "paste");
    return listDetailMarkup({
      ...list,
      offset: 0,
      variables: ["email"],
      contacts: Array.from({ length: Math.min(list.count, 50) }, () => ({
        email: "contact@example.com",
        fields: {},
      })),
    });
  }
  if (layout === "mailbox-dns") {
    const email = state.mailboxes.find((m) => m.id === mailboxDetailId)?.email;
    return mailboxDnsMarkup({
      domain: email?.split("@").pop(),
      checkedAt: Date.now(),
    });
  }
  if (layout === "mailbox-detail") {
    const mailbox = state.mailboxes.find((m) => m.id === mailboxDetailId);
    if (!mailbox) return "";
    const pane =
      mailboxDetailTab === "settings"
        ? mailboxSettingsMarkup(mailbox)
        : mailboxDetailTab === "dns"
          ? loadingComponentMarkup("mailbox-dns")
          : mailboxStatsMarkup({
              mailbox,
              summary: { sent: 0, replies: 0, rescued: 0 },
              activity: [],
              providers: [],
            });
    return (
      '<div class="mailbox-detail">' +
      mailboxDetailMarkup(mailbox, pane) +
      "</div>"
    );
  }
  return "";
}
// Use the component's own flow, intrinsic sizes and media queries, including wrapping.
function maskLoadingComponent(host, markup) {
  const template = document.createElement("template");
  template.innerHTML = markup;
  const pane = template.content.querySelector("#mailbox-detail-content");
  if (pane) {
    pane.classList.add("sk-mailbox-pane");
    pane.dataset.view = mailboxDetailTab;
  }
  for (const el of template.content.querySelectorAll("*")) {
    for (const attr of el.getAttributeNames()) {
      if (
        ["id", "name", "href", "value", "placeholder"].includes(attr) ||
        (attr.startsWith("data-") && attr !== "data-view")
      )
        el.removeAttribute(attr);
    }
  }
  for (const area of template.content.querySelectorAll("textarea"))
    area.textContent = "";
  const walk = document.createTreeWalker(
    template.content,
    NodeFilter.SHOW_TEXT,
  );
  const labels = [];
  while (walk.nextNode()) {
    const node = walk.currentNode;
    if (
      node.textContent.trim() &&
      !node.parentElement.closest("option,textarea,.sr-only")
    )
      labels.push(node);
  }
  for (const node of labels) {
    const line = document.createElement("sk-ink");
    line.className = "sk-copy";
    line.textContent = node.textContent;
    node.replaceWith(line);
  }
  host.innerHTML =
    '<span class="sr-only">Загрузка…</span><div class="sk-layout sk-component" aria-hidden="true" inert></div>';
  host.lastElementChild.append(template.content);
}

// Layout placeholders are replaced by the same render that commits the fetched data.
class ScreenSkeleton extends HTMLElement {
  connectedCallback() {
    this.setAttribute("role", "status");
    const layout = this.getAttribute("layout");
    this.setAttribute("aria-label", "Загрузка");
    if (["inbox", "inbox-messages", "inbox-thread"].includes(layout)) {
      renderInboxSkeleton(this);
      return;
    }
    const campaign = campaignSkeleton(
      layout,
      workspaceLoaded ? state.campaigns : undefined,
    );
    if (campaign) {
      this.innerHTML =
        '<span class="sr-only">Загрузка…</span><div class="sk-layout" aria-hidden="true">' +
        campaign +
        "</div>";
      return;
    }
    const component = loadingComponentMarkup(layout);
    if (component) {
      maskLoadingComponent(this, component);
      return;
    }
    this.innerHTML = '<span class="sr-only">Загрузка…</span>';
  }
}
customElements.define("screen-skeleton", ScreenSkeleton);
function skeleton(layout) {
  return `<screen-skeleton layout="${layout}"></screen-skeleton>`;
}
const sectionsWithHash = new Set([
  "inbox",
  "analytics",
  "suppressions",
  "notifications",
  "mailboxes",
]);
function loadingRoute() {
  if (location.hash.startsWith("#lists")) return "lead-list";
  if (current)
    return current.status === "draft"
      ? "campaign-detail-draft"
      : "campaign-detail";
  if (mailboxDetailId) return "mailbox-detail";
  return sectionsWithHash.has(page) ? page : "campaign-list";
}
let screenRevision = 0;
function loadingFailure(node, err, retry) {
  if (!node?.isConnected) return;
  node.innerHTML = `<div class="panel"><p role="alert">${escape(err.message || "Не удалось загрузить данные")}</p><button type="button">Повторить</button></div>`;
  node.querySelector("button").onclick = action(retry);
}

const sectionTrail = [];
const detailTrail = [];
let changedCampaign = null;
let campaignOriginMessage = null;
async function navigateSection(destination, back = false) {
  if (
    root.querySelector("#marketing-root")?.isDirtyLetter?.() &&
    !confirm(
      "Есть несохранённые изменения. Перейти? Черновик останется на этом устройстве.",
    )
  )
    return;
  const inbox = root.querySelector("#full-mail-root");
  if (inbox?.prepareInboxExit && !(await inbox.prepareInboxExit())) return;
  if (current?.status === "draft") await draftEditor?.flush();
  clearNotice();
  if (back) sectionTrail.pop();
  else if (destination !== page) sectionTrail.push(page);
  detailTrail.length = 0;
  campaignOriginMessage = null;
  page = destination;
  openedLeadList = null;
  importSession = null;
  current = null;
  mailboxDetailId = "";
  const hash = page.startsWith("marketing-")
    ? `#marketing/${page.slice("marketing-".length)}`
    : page === "lead-lists"
      ? "#lists"
      : sectionsWithHash.has(page)
        ? "#" + page
        : "";
  history.pushState(null, "", location.pathname + location.search + hash);
  await refresh({ transition: true });
}
const sidebarPreference = "dmailio.sidebar.collapsed";
let sidebarCollapsed = false;
try {
  sidebarCollapsed = localStorage.getItem(sidebarPreference) === "true";
} catch {
  // Keep the preference in memory when browser storage is unavailable.
}

function createWorkspace(outreach) {
  const showMarketing = !currentAccount || currentAccount.role === "admin";
  root.innerHTML = `<div class="shell ${outreach ? "outreach-workspace" : ""}"><aside class="sidebar">${outreach ? `<div class="sidebar-heading"><div class="logo" aria-label="dmailio">d<span>mailio</span></div><button class="sidebar-toggle" type="button" aria-controls="workspace-nav"><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><rect x="2.5" y="4" width="19" height="16" rx="3"/><path d="M9 4v16"/><path class="sidebar-chevron" d="m16.5 9-3 3 3 3"/></svg></button></div>` : '<div class="logo">dmailio</div>'}${outreach ? '<button class="outreach-menu" type="button" aria-expanded="false" aria-controls="workspace-nav">Меню</button>' : '<div class="subtle">Аутрич для вашей команды</div>'}<nav id="workspace-nav">${[
    ["campaigns", "Кампании", "bullhorn"],
    ["lead-lists", "Списки", "file-table"],
    ["suppressions", "Стоп-лист", "ban"],
    ["inbox", "Инбокс", "inbox"],
    ["analytics", "Аналитика", "chart-bar"],
    ["mailboxes", "Почты", "envelope"],
    ["notifications", "Уведомления", "bell"],
    ...(showMarketing
      ? [
          ["marketing-contacts", "Контакты", "address-book"],
          ["marketing-lists", "Списки рассылки", "list-ul"],
          ["marketing-letters", "Письма рассылок", "file-lines"],
          ["marketing-senders", "Отправители рассылок", "paper-plane"],
        ]
      : []),
  ]
    .map(([id, name, glyph]) =>
      !outreach || id.startsWith("marketing-")
        ? `${outreach && id === "marketing-contacts" ? '<details class="marketing-switch"><summary>Массовые рассылки</summary>' : ""}<button data-nav="${id}" ${page === id ? 'aria-current="page"' : ""} class="${page === id ? "active" : ""}">${icon(glyph)}${name}</button>`
        : `<button data-nav="${id}" aria-label="${name}" title="${name}" ${page === id ? 'aria-current="page"' : ""} class="${page === id ? "active" : ""}">${icon(glyph)}<span class="nav-label">${name}</span></button>`,
    )
    .join(
      "",
    )}${outreach && showMarketing ? "</details>" : ""}</nav><footer>${outreach ? "" : "<p>Письма, которые становятся диалогами.</p>"}${currentAccount?.email || currentAccount?.name ? `<div class="account-badge" title="${escape([currentAccount.name, currentAccount.jobRole, currentAccount.email].filter(Boolean).join(" · "))}"><strong>${escape(currentAccount.name || currentAccount.email)}</strong>${currentAccount.jobRole ? `<small>${escape(currentAccount.jobRole)}</small>` : currentAccount.email && currentAccount.name && currentAccount.name !== currentAccount.email ? `<small>${escape(currentAccount.email)}</small>` : ""}</div>` : ""}${outreach ? `<button id="logout" aria-label="Выйти" title="Выйти">${icon("right-from-bracket")}<span class="nav-label">Выйти</span></button>` : `<button id="logout">${icon("right-from-bracket")}Выйти</button>`}</footer></aside><main class="content"></main></div>`;
  if (outreach) bindSidebarToggle();
  const menu = root.querySelector(".outreach-menu");
  if (menu)
    menu.onclick = () =>
      menu.setAttribute(
        "aria-expanded",
        String(menu.getAttribute("aria-expanded") !== "true"),
      );
  root.querySelectorAll("[data-nav]").forEach((button) => {
    button.onclick = action(() => navigateSection(button.dataset.nav));
  });
  click("logout", async () => {
    const inbox = root.querySelector("#full-mail-root");
    if (inbox?.prepareInboxExit && !(await inbox.prepareInboxExit())) return;
    if (current?.status === "draft") await draftEditor?.flush();
    await api("/logout", {});
    login();
  });
}
function bindSidebarToggle() {
  const toggle = root.querySelector(".sidebar-toggle");
  const applySidebarPreference = () => {
    root.firstElementChild.classList.toggle(
      "sidebar-collapsed",
      sidebarCollapsed,
    );
    toggle.title = sidebarCollapsed
      ? "Развернуть боковую панель"
      : "Свернуть боковую панель";
    toggle.setAttribute("aria-label", toggle.title);
    toggle.setAttribute("aria-expanded", String(!sidebarCollapsed));
  };
  applySidebarPreference();
  let contentMotion;
  function toggleSidebar() {
    const content = root.querySelector("main.content");
    const animate = matchMedia(
      "(min-width: 721px) and (prefers-reduced-motion: no-preference)",
    ).matches;
    const previousLeft = animate ? content.getBoundingClientRect().left : 0;
    contentMotion?.cancel();
    sidebarCollapsed = !sidebarCollapsed;
    applySidebarPreference();
    if (animate) {
      // Resize the workspace once, then slide it from its current visual position.
      const offset = previousLeft - content.getBoundingClientRect().left;
      contentMotion = content.animate(
        [
          { transform: `translateX(${offset}px)` },
          { transform: "translateX(0)" },
        ],
        { duration: 200, easing: "cubic-bezier(.2,.8,.2,1)" },
      );
    }
    try {
      localStorage.setItem(sidebarPreference, String(sidebarCollapsed));
    } catch {
      // The current tab can still toggle the sidebar.
    }
  }
  toggle.onclick = toggleSidebar;
}
function selectNavigation() {
  for (const button of root.querySelectorAll("[data-nav]")) {
    const active = button.dataset.nav === page;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
}
let screenLoadingTimer;
function shell(body, outreach = !page.startsWith("marketing-")) {
  clearTimeout(screenLoadingTimer);
  root.querySelector("#marketing-root")?.disposeLetter?.();
  const workspace = root.querySelector(".shell");
  if (
    !outreach ||
    !workspace ||
    workspace.classList.contains("outreach-workspace") !== outreach
  )
    createWorkspace(outreach);
  selectNavigation();
  const previous = root.querySelector("main.content");
  const main = document.createElement("main");
  main.className = "content";
  main.dataset.screen = [
    page,
    current?.id || mailboxDetailId,
    location.hash,
  ].join("/");
  main.innerHTML = body;
  if (
    outreach &&
    !main.firstElementChild?.matches("screen-skeleton") &&
    (previous.dataset.screen !== main.dataset.screen ||
      previous.hasAttribute("aria-busy"))
  ) {
    main.classList.add("view-enter");
  }
  previous.replaceWith(main);
}
function beginScreenLoad(layout, revision) {
  clearTimeout(screenLoadingTimer);
  const previous = root.querySelector("main.content");
  if (previous) {
    previous.inert = true;
    previous.setAttribute("aria-busy", "true");
    selectNavigation();
    root
      .querySelector(".outreach-menu")
      ?.setAttribute("aria-expanded", "false");
  }
  screenLoadingTimer = setTimeout(() => {
    if (
      revision !== screenRevision ||
      previous !== root.querySelector("main.content")
    )
      return;
    shell(skeleton(layout), true);
    root.querySelector("main.content").setAttribute("aria-busy", "true");
  }, 140);
}
function screenLoadFailed(error, retry) {
  clearTimeout(screenLoadingTimer);
  const host = root.querySelector("main") || root;
  host.inert = false;
  host.removeAttribute("aria-busy");
  loadingFailure(host, error, retry);
}
let currentAccount = null;
function login() {
  clearTimeout(screenLoadingTimer);
  workspaceLoaded = false;
  currentAccount = null;
  state = { mailboxes: [], campaigns: [] };
  const revision = ++screenRevision;
  progressRevision++;
  root.querySelector("#marketing-root")?.disposeLetter?.();
  const params = new URLSearchParams(location.search);
  const authError = params.get("auth_error") || "";
  if (authError && history.replaceState) {
    params.delete("auth_error");
    const clean =
      location.pathname +
      (params.toString() ? "?" + params.toString() : "") +
      location.hash;
    history.replaceState(null, "", clean);
  }
  const renderPasswordLogin = () => {
    root.innerHTML =
      '<form class="login"><div class="logo">dmailio</div><h1>Войти в команду</h1><p class="hint">Введите пароль администратора вашей установки.</p><label>Пароль<input name="password" type="password" autocomplete="current-password" required></label><button class="primary">Войти</button></form>';
    root.querySelector("form").onsubmit = action(async (e) => {
      e.preventDefault();
      await api("/login", { password: new FormData(e.target).get("password") });
      await refresh({ transition: true });
    });
  };
  const renderMultiTenantLogin = (providers) => {
    const oauthButtons = [
      providers.yandex
        ? `<a class="auth-oauth-btn yandex" href="/api/auth/yandex/start">Войти через Яндекс ID</a>`
        : "",
      providers.vk
        ? `<a class="auth-oauth-btn vk" href="/api/auth/vk/start">Войти через VK ID</a>`
        : "",
    ]
      .filter(Boolean)
      .join("");
    const emailForm = providers.emailOtp
      ? `<form id="auth-otp-form" class="auth-otp-form">
          <div id="auth-otp-email-step">
            <label>Электронная почта<input name="email" type="email" autocomplete="email" placeholder="you@example.ru" required></label>
            <button type="submit" class="primary auth-submit">Получить код на почту</button>
          </div>
          <div id="auth-otp-code-step" hidden>
            <p class="hint" id="auth-otp-sent-hint"></p>
            <label>Код из письма (6 цифр)<input name="code" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" placeholder="000000"></label>
            <div class="auth-otp-actions">
              <button type="submit" class="primary">Войти в кабинет</button>
              <button type="button" id="auth-otp-back">Другой email</button>
            </div>
          </div>
        </form>`
      : "";
    const passwordBlock = providers.password
      ? `<details class="auth-admin-toggle"><summary>Вход администратора по паролю</summary><form id="auth-password-form"><label>Пароль<input name="password" type="password" autocomplete="current-password" required></label><button class="primary">Войти</button></form></details>`
      : "";
    root.innerHTML = `<div class="login auth-card">
      <div class="logo">dmailio</div>
      <h1>Личный кабинет</h1>
      <p class="hint">Войдите или зарегистрируйтесь, чтобы запускать аутрич-кампании из своего изолированного кабинета.</p>
      ${authError ? `<div class="alert connection-error">${escape(authError)}</div>` : ""}
      ${oauthButtons ? `<div class="auth-oauth-group">${oauthButtons}</div>` : ""}
      ${oauthButtons && emailForm ? '<div class="auth-divider"><span>или по коду на почту</span></div>' : ""}
      ${emailForm}
      ${!oauthButtons && !emailForm && !passwordBlock ? '<p class="hint">Способы входа не настроены на сервере. Укажите переменные AUTH_SMTP_*, YANDEX_CLIENT_* или VK_CLIENT_ID.</p>' : ""}
      ${passwordBlock}
    </div>`;

    const otpForm = root.querySelector("#auth-otp-form");
    if (otpForm) {
      let step = "email";
      let pendingEmail = "";
      const emailStep = otpForm.querySelector("#auth-otp-email-step");
      const codeStep = otpForm.querySelector("#auth-otp-code-step");
      const hint = otpForm.querySelector("#auth-otp-sent-hint");
      const emailInput = otpForm.querySelector('input[name="email"]');
      const codeInput = otpForm.querySelector('input[name="code"]');
      otpForm.querySelector("#auth-otp-back").onclick = () => {
        step = "email";
        codeInput.value = "";
        codeInput.required = false;
        emailInput.required = true;
        codeStep.hidden = true;
        emailStep.hidden = false;
        emailInput.focus();
      };
      otpForm.onsubmit = action(async (e) => {
        e.preventDefault();
        if (step === "email") {
          const res = await api("/auth/email/request", {
            email: emailInput.value.trim(),
          });
          pendingEmail = res.email;
          step = "code";
          emailStep.hidden = true;
          codeStep.hidden = false;
          emailInput.required = false;
          codeInput.required = true;
          hint.textContent = `Мы отправили 6-значный код на ${pendingEmail}. Введите его ниже.`;
          codeInput.focus();
          return;
        }
        await api("/auth/email/verify", {
          email: pendingEmail,
          code: codeInput.value.trim(),
        });
        await refresh({ transition: true });
      });
    }
    const passForm = root.querySelector("#auth-password-form");
    if (passForm) {
      passForm.onsubmit = action(async (e) => {
        e.preventDefault();
        await api("/login", {
          password: new FormData(e.target).get("password"),
        });
        await refresh({ transition: true });
      });
    }
  };

  renderPasswordLogin();
  fetch("/api/auth/providers", { credentials: "same-origin" })
    .then((r) => (r.ok ? r.json() : null))
    .then((providers) => {
      if (revision !== screenRevision || !providers) return;
      if (providers.multiTenant) renderMultiTenantLogin(providers);
    })
    .catch(() => {});
}
const onboardingRoles = [
  "Владелец бизнеса",
  "Маркетолог",
  "Менеджер по продажам / BDR",
  "Агентство / Лидген",
  "Рекрутер / HR",
  "Основатель стартапа",
  "Другое",
];
function renderOnboarding(user) {
  clearTimeout(screenLoadingTimer);
  workspaceLoaded = false;
  root.innerHTML = `<form class="login auth-card onboarding-card" id="onboarding-form">
    <div class="logo">dmailio</div>
    <h1>Заполните профиль</h1>
    <p class="hint">Пара деталей о вас — и сразу откроется ваш личный кабинет для аутрича.</p>
    <label>ФИО
      <input name="name" type="text" autocomplete="name" maxlength="120" required placeholder="Иван Петров" value="${escape(user?.name || "")}">
    </label>
    <fieldset class="onboarding-roles">
      <legend>Кто вы?</legend>
      <div class="role-chips">
        ${onboardingRoles
          .map(
            (role, idx) =>
              `<label class="role-chip"><input type="radio" name="rolePreset" value="${escape(role)}" ${idx === 0 ? "required" : ""}><span>${escape(role)}</span></label>`,
          )
          .join("")}
      </div>
      <div id="onboarding-custom-role-wrap" hidden>
        <label>Укажите вашу роль
          <input name="customRole" type="text" maxlength="80" placeholder="Например: руководитель отдела развития">
        </label>
      </div>
    </fieldset>
    <label>Компания или проект <span class="hint">(необязательно)</span>
      <input name="company" type="text" autocomplete="organization" maxlength="120" placeholder="Название компании" value="${escape(user?.company || "")}">
    </label>
    <button type="submit" class="primary auth-submit">Перейти в кабинет</button>
    <button type="button" id="onboarding-logout" class="onboarding-logout">Выйти из аккаунта</button>
  </form>`;
  const form = root.querySelector("#onboarding-form");
  const customWrap = form.querySelector("#onboarding-custom-role-wrap");
  const customInput = form.querySelector('input[name="customRole"]');
  form.querySelectorAll('input[name="rolePreset"]').forEach((radio) => {
    radio.onchange = () => {
      const isOther = radio.value === "Другое" && radio.checked;
      customWrap.hidden = !isOther;
      customInput.required = isOther;
      if (isOther) customInput.focus();
    };
  });
  form.querySelector("#onboarding-logout").onclick = action(async () => {
    await api("/logout", {});
    login();
  });
  form.onsubmit = action(async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const preset = String(fd.get("rolePreset") || "").trim();
    const jobRole =
      preset === "Другое" ? String(fd.get("customRole") || "").trim() : preset;
    const res = await api("/auth/profile", {
      name: String(fd.get("name") || "").trim(),
      jobRole,
      company: String(fd.get("company") || "").trim(),
      completeOnboarding: true,
    });
    if (res?.user) currentAccount = res.user;
    await refresh({ transition: true });
  });
}
async function refresh({ transition = false, hashChanged = false } = {}) {
  const revision = ++screenRevision;
  progressRevision++;
  const [path, rawQuery] = location.hash.slice(1).split("?", 2);
  const query = new URLSearchParams(rawQuery);
  const detail = path.match(/^(mailboxes|campaigns)\/([\w-]+)$/);
  const hash = detail?.[1] || path;
  const section =
    hash === "campaigns" || sectionsWithHash.has(hash) ? hash : null;
  if (hashChanged || (section && section !== page)) {
    page = section || "campaigns";
    current = null;
    mailboxDetailId = "";
  }
  if (hashChanged) {
    detailTrail.length = 0;
    campaignOriginMessage = null;
  }
  if (detail && page === "mailboxes" && !mailboxDetailId) {
    mailboxDetailId = detail[2];
    mailboxDetailTab = "stats";
  }
  if (transition) applyAnalyticsLink(page === "analytics" ? query : null);
  if (transition && !location.hash.startsWith("#marketing/"))
    beginScreenLoad(loadingRoute(), revision);
  else clearTimeout(screenLoadingTimer);
  try {
    const listImport = location.hash.match(
      /^#lists\/([\w-]+)\/import\/(file|paste)$/,
    );
    const reuseList =
      transition && listImport && openedLeadList?.id === listImport[1];
    const next =
      transition && workspaceLoaded && reuseList ? state : await api("/state");
    if (revision !== screenRevision) return;
    state = next;
    workspaceLoaded = true;
    if (!currentAccount) {
      try {
        const me = await api("/auth/me");
        if (revision !== screenRevision) return;
        if (me?.user) currentAccount = me.user;
      } catch {}
    }
    if (
      currentAccount &&
      currentAccount.role !== "admin" &&
      currentAccount.onboardingCompleted === false
    ) {
      return renderOnboarding(currentAccount);
    }
    if (
      location.hash.startsWith("#marketing/") &&
      (!currentAccount || currentAccount.role === "admin")
    ) {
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
    const listRoute = location.hash.match(
      /^#lists(?:\/([\w-]+)(?:\/import\/(file|paste))?)?$/,
    );
    if (listRoute) {
      current = null;
      page = "lead-lists";
      if (listRoute[1]) {
        if (
          openedLeadList?.id !== listRoute[1] ||
          listInput !== (listRoute[2] || "")
        )
          importSession = null;
        listInput = listRoute[2] || "";
        const hash = location.hash;
        try {
          const list = reuseList
            ? openedLeadList
            : await api("/lead-lists/" + listRoute[1]);
          if (location.hash !== hash || revision !== screenRevision) return;
          openedLeadList = list;
        } catch (error) {
          if (location.hash !== hash || revision !== screenRevision) return;
          openedLeadList = null;
          shell(
            '<div class="panel"><h1>Список недоступен</h1><p role="alert">' +
              escape(error.message) +
              '</p><a href="#lists">Вернуться к спискам</a></div>',
          );
          return;
        }
      } else {
        listInput = "";
        openedLeadList = null;
        importSession = null;
      }
    } else if (page === "lead-lists") {
      page = "campaigns";
      openedLeadList = null;
      importSession = null;
    }
    if (detail && page === "campaigns" && !current)
      return openInboxCampaign(detail[2]);
    if (current) return renderCampaign();
    if (page === "suppressions") renderSuppressions();
    if (page === "notifications") await renderNotifications(revision);
    if (page === "campaigns") campaigns();
    if (page === "lead-lists") renderLeadLists();
    if (page === "mailboxes") {
      if (mailboxDetailId) return renderMailboxDetail();
      mailboxes();
    }
    if (page === "inbox") await inbox(query);
    if (page === "analytics") await analytics();
  } catch (err) {
    if (revision !== screenRevision) return;
    if (transition) screenLoadFailed(err, () => refresh({ transition: true }));
    else throw err;
  }
}
window.addEventListener(
  "hashchange",
  action(async (event) => {
    const inbox = root.querySelector("#full-mail-root");
    if (inbox?.prepareInboxExit && !(await inbox.prepareInboxExit())) {
      history.replaceState(null, "", event.oldURL);
      return;
    }
    if (current?.status === "draft") await draftEditor?.flush();
    clearNotice();
    return refresh({ transition: true, hashChanged: true });
  }),
);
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
let finishMetricTicker;
function animateRefreshedMetrics(scope) {
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  if (!scope || reducedMotion.matches) return;

  const rows = Array.from(
    scope.querySelectorAll("tr[data-progress-id]:not([hidden])"),
  ).filter((row) => {
    const { top, bottom } = row.getBoundingClientRect();
    return bottom > 0 && top < window.innerHeight;
  });
  rows.forEach((row, index) => {
    row.animate(
      {
        transform: [
          "none",
          "translateY(-2px)",
          "none",
          "translateY(-0.6px)",
          "none",
        ],
        easing: "ease-in-out",
      },
      { id: "campaign-refresh", duration: 520, delay: Math.min(index, 3) * 24 },
    );
  });

  const metrics = [];
  for (const cell of scope.querySelectorAll(
    "[data-live-metric], .metric-value",
  )) {
    if (cell.closest("[hidden]")) continue;
    const label = cell.textContent;
    const parts = /^(≈ )?(\d+)(?:,(\d+))?(%)?$/.exec(label);
    if (!parts) continue;
    const [, prefix = "", whole, fraction = "", suffix = ""] = parts;
    const end = Number(whole + "." + fraction);
    if (end === 0) continue;

    // The final label reserves its full width and remains available to screen readers.
    const finalLabel = document.createElement("span");
    finalLabel.className = "ticker-target";
    finalLabel.textContent = label;
    const display = document.createElement("span");
    display.className = "ticker-frame";
    display.setAttribute("aria-hidden", "true");
    const format = (value) =>
      prefix + value.toFixed(fraction.length).replace(".", ",") + suffix;
    display.dataset.value = format(0);
    cell.replaceChildren(finalLabel, display);
    metrics.push({ cell, label, display, end, format });
  }
  if (!metrics.length) return;

  const durationMs = 6000;
  let started;
  let frame;
  function finish() {
    cancelAnimationFrame(frame);
    for (const { cell, label } of metrics) cell.textContent = label;
    finishMetricTicker = undefined;
  }
  function tick(now) {
    started ??= now;
    const progress = Math.min(1, (now - started) / durationMs);
    if (
      progress >= 1 ||
      !scope.isConnected ||
      document.hidden ||
      reducedMotion.matches
    ) {
      finish();
      return;
    }
    const eased = (1 - Math.cos(Math.PI * progress)) / 2;
    for (const { display, end, format } of metrics) {
      const text = format(end * eased);
      if (display.dataset.value !== text) display.dataset.value = text;
    }
    frame = requestAnimationFrame(tick);
  }
  finishMetricTicker = finish;
  frame = requestAnimationFrame(tick);
}
async function updateCampaignProgress(manual = false) {
  const scope = root.querySelector("#campaign-progress");
  if (
    progressBusy ||
    campaignBulkBusy ||
    !scope ||
    page !== "campaigns" ||
    document.visibilityState === "hidden"
  )
    return;
  progressBusy = true;
  const revision = progressRevision;
  const button = root.querySelector("#refresh-progress");
  scope
    .querySelector("[data-progress-hint]")
    ?.setAttribute("aria-live", manual ? "polite" : "off");
  if (button) {
    button.setAttribute("aria-disabled", "true");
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
    finishMetricTicker?.();
    let regroup = false;
    const models = new Map(
      state.campaigns.map((campaign) => [campaign.id, campaign]),
    );
    const rows = new Map(
      Array.from(root.querySelectorAll("[data-progress-id]"), (row) => [
        row.dataset.progressId,
        row,
      ]),
    );
    for (const stats of data.campaigns) {
      const model = models.get(stats.id);
      if (model && (model.status === "draft") !== (stats.status === "draft"))
        regroup = true;
      if (model) Object.assign(model, stats);
      const node = rows.get(stats.id);
      if (node) {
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
        const sequence = node.querySelector("[data-sequence-progress]");
        if (sequence)
          sequence.innerHTML = sequenceProgress(stats, stats.totalContacts);
        const forecast = node.querySelector("[data-workdays]");
        if (forecast) forecast.textContent = workdayEstimate(stats);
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
      const list = campaignListView();
      state = await api("/state");
      if (!scope.isConnected) return;
      campaigns(list);
    }
    filterCampaignRows();
    if (manual)
      animateRefreshedMetrics(root.querySelector("#campaign-progress"));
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
      button.removeAttribute("aria-disabled");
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
function sequenceProgress(stats, total) {
  const full = stats.fullSequenceContacts;
  if (full == null || !total) return "—";
  const percent =
    full === total
      ? 100
      : Math.min(99.9, Math.round((full * 1000) / total) / 10);
  return `<strong class="metric-value">${percent.toLocaleString("ru-RU")}%</strong><progress class="sequence-meter" aria-label="Контакты с полной цепочкой" max="${total}" value="${full}"></progress><small>Все письма: <span class="metric-value">${full}</span> из <span class="metric-value">${total}</span></small><small>Не все: <span class="metric-value">${total - full}</span></small>`;
}
function workdayEstimate(stats) {
  if (stats.status === "paused") return "На паузе";
  if (stats.status === "completed") return "0";
  if (stats.attentionContacts) return "Нужна проверка";
  return stats.remainingWorkdays == null
    ? "Нет прогноза"
    : `≈ ${stats.remainingWorkdays}`;
}
function campaignCheckbox(campaign, title) {
  const label = campaign
    ? `Выбрать кампанию «${escape(title)}»`
    : "Выбрать все доступные кампании по текущему фильтру";
  const attributes = campaign
    ? `data-pick-campaign="${escape(campaign.id)}" ${campaign.status === "completed" ? 'disabled title="Кампания закончена"' : ""}`
    : `id="select-campaigns" title="${label}"`;
  return `<label class="campaign-check"><input type="checkbox" class="selection-check" aria-label="${label}" ${attributes}><svg aria-hidden="true" viewBox="0 0 16 16"><path class="check-stroke" pathLength="1" d="m3.2 8.2 3.1 3.1 6.5-6.6"/><path class="mixed-stroke" pathLength="1" d="M4 8h8"/></svg></label>`;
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
    <td><div class="campaign-name-cell">${campaignCheckbox(campaign, campaign.name)}<button class="campaign-link" data-campaign="${escape(campaign.id)}">${escape(campaign.name)}</button></div></td>
    <td>${campaignBadge(campaign.status)}</td>
    ${campaignMetric("Контакты", "totalContacts", total)}
    ${campaignMetric("Отправлено писем", "sentMessages", campaign.sentMessages ?? 0)}
    <td class="num" data-caption="Контактов с отправкой"><span data-live-metric="contactedContacts">${contacted}</span><progress class="coverage" aria-label="Охват контактов" max="${Math.max(1, total)}" value="${contacted}"></progress></td>
    <td class="num" data-caption="Полная цепочка"><div class="sequence-progress" data-sequence-progress>${sequenceProgress(campaign, total)}</div></td>
    <td class="num" data-caption="Осталось рабочих дней"><span class="metric-value" data-workdays>${workdayEstimate(campaign)}</span></td>
    ${campaignMetric("Ответили", "repliedContacts", replies)}
    ${campaignMetric("Требуют внимания", "attentionContacts", attention)}
  </tr>`;
}
function draftCard(campaign) {
  const recovered = recoveredFields(campaign.id);
  const title = recovered.name || campaign.name;
  const subject = (recovered.steps || campaign.steps)?.[0]?.subject || "";
  const count = campaign.counts.reduce((sum, item) => sum + item.count, 0);
  return `<div class="campaign-draft-item" data-subject="${escape(subject)}">${campaignCheckbox(campaign, title)}<button type="button" class="campaign-draft-card" data-campaign="${escape(campaign.id)}" data-progress-id="${escape(campaign.id)}">
    <span class="draft-card-title">${escape(title)}</span>
    ${subject ? `<span class="draft-card-subject">Тема: ${escape(subject)}</span>` : ""}
    <span class="hint">Шагов: ${campaign.steps.length} · Контактов: <span data-live-metric="totalContacts">${count}</span></span>
    <span class="draft-arrow" aria-hidden="true">›</span></button></div>`;
}
function campaignListView() {
  return {
    query: root.querySelector("#campaign-search")?.value || "",
    status: root.querySelector("#campaign-status-filter")?.value || "",
    selected: new Set(
      Array.from(
        root.querySelectorAll("[data-pick-campaign]:checked"),
        (el) => el.dataset.pickCampaign,
      ),
    ),
  };
}
function canChangeCampaign(status, target) {
  return target === "active"
    ? ["draft", "paused"].includes(status)
    : status === "active";
}
function showCampaignSelection(message) {
  const status = root.querySelector("#campaign-picked-count");
  if (status.textContent === message) return;
  status.textContent = message;
  // Keep the outgoing text in place while the new count fades in.
  const layers = Array.from(
    status.parentElement.querySelectorAll("[aria-hidden]"),
  );
  const next =
    layers.find((layer) => layer.textContent === message) ||
    layers.find((layer) => !layer.classList.contains("current"));
  if (message) next.textContent = message;
  for (const layer of layers)
    layer.classList.toggle("current", Boolean(message) && layer === next);
}
function updateCampaignSelection(busyMessage = "") {
  const all = root.querySelector("#select-campaigns");
  if (!all) return;
  const statuses = new Map(state.campaigns.map((c) => [c.id, c.status]));
  const selected = [];
  let available = 0;
  for (const box of root.querySelectorAll("[data-pick-campaign]")) {
    const status = statuses.get(box.dataset.pickCampaign);
    if (box.closest("[hidden]") || status === "completed") {
      if (box.checked) box.checked = false;
    } else available++;
    const disabled = status === "completed" || campaignBulkBusy;
    if (box.disabled !== disabled) box.disabled = disabled;
    if (box.checked) selected.push(status);
  }
  all.disabled = !available || campaignBulkBusy;
  all.checked = available > 0 && selected.length === available;
  all.indeterminate = selected.length > 0 && selected.length < available;
  showCampaignSelection(
    busyMessage || (selected.length ? `Выбрано: ${selected.length}` : ""),
  );
  for (const button of root.querySelectorAll("[data-bulk-status]")) {
    const target = button.dataset.bulkStatus;
    const count = selected.filter((status) =>
      canChangeCampaign(status, target),
    ).length;
    const label =
      target === "active" ? "Запустить кампании" : "Остановить кампании";
    button.disabled = !count || campaignBulkBusy;
    button.title = count ? `${label} (${count})` : label;
    button.setAttribute("aria-label", button.title);
  }
}
async function changeSelectedCampaigns(target) {
  if (campaignBulkBusy) return;
  const view = campaignListView();
  const targets = state.campaigns
    .filter(
      (c) => view.selected.has(c.id) && canChangeCampaign(c.status, target),
    )
    .map(({ id, name, status }) => ({ id, name, status }));
  if (
    !targets.length ||
    (target === "active" &&
      !confirm(
        `Запустить отправку по расписанию для выбранных кампаний (${targets.length})?`,
      ))
  )
    return;
  campaignBulkBusy = true;
  for (const { id } of targets) campaignActionsPending.add(id);
  updateCampaignSelection(
    target === "active" ? "Запускаем…" : "Останавливаем…",
  );
  const errors = [];
  const applied = new Set();
  try {
    for (const campaign of targets) {
      try {
        if (
          campaign.status === "draft" &&
          Object.keys(recoveredFields(campaign.id)).length
        ) {
          const draft = await api(`/campaigns/${campaign.id}`);
          const editor = editDraft(
            draft,
            (id, patch) => api(`/campaigns/${id}/autosave`, patch),
            () => {},
          );
          await editor.flush();
          if (Object.keys(recoveredFields(campaign.id)).length)
            throw Error(editor.status);
        }
        const result = await api(`/campaigns/${campaign.id}/status`, {
          status: target,
          expectedStatus: campaign.status,
        });
        const model = state.campaigns.find((c) => c.id === campaign.id);
        if (model) model.status = result.status;
        applied.add(campaign.id);
      } catch (error) {
        errors.push(`${campaign.name}: ${error.message}`);
        if (error.status === 401 || root.querySelector("form.login")) break;
      }
    }
  } finally {
    campaignBulkBusy = false;
    for (const { id } of targets) campaignActionsPending.delete(id);
    if (
      current &&
      page === "campaigns" &&
      targets.some((c) => c.id === current.id)
    ) {
      if (applied.has(current.id)) current.status = target;
      renderCampaign();
    }
    if (root.querySelector("#campaign-search")) {
      const latest = campaignListView();
      for (const id of applied) latest.selected.delete(id);
      campaigns(latest);
      if (errors.length) {
        const details = root.querySelector("#campaign-bulk-errors");
        details.textContent = errors.join("\n");
        details.hidden = false;
        void updateCampaignProgress();
      }
    }
  }
  notice(
    `${target === "active" ? "Запущено" : "Остановлено"} кампаний: ${applied.size}${errors.length ? `. Ошибок: ${errors.length}` : ""}.`,
    errors.length ? "error" : "success",
  );
}
function filterCampaignRows() {
  const search = root.querySelector("#campaign-search");
  if (!search) return;
  const query = search.value.trim().toLocaleLowerCase("ru");
  const status = root.querySelector("#campaign-status-filter").value;
  let visible = 0;
  let drafts = 0;
  for (const row of root.querySelectorAll(
    ".outreach-campaigns tbody tr, .campaign-draft-item",
  )) {
    const isDraft = row.classList.contains("campaign-draft-item");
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
  root.querySelector("#campaign-table").hidden = visible === drafts;
  root.querySelector("#campaign-no-matches").hidden = visible !== 0;
  root.querySelector("#campaign-result-count").textContent = visible;
  updateCampaignSelection();
}
function campaigns(view) {
  shell(`<div class="top"><div class="row"><h1>Кампании</h1>${state.campaigns.length ? `<small class="hint" id="campaign-result-count">${state.campaigns.length}</small>` : ""}</div><button id="new" class="primary icon-button">${icon("plus")}Создать кампанию</button></div>
    ${state.workerError ? `<div class="alert">${escape(state.workerError)}</div>` : ""}
    ${
      state.campaigns.length
        ? `<section class="panel outreach-campaigns" id="campaign-progress">
      <header>
      <div class="campaign-query"><input type="search" id="campaign-search" aria-label="Поиск по названию кампании или теме первого письма" placeholder="Название или тема первого письма"><select id="campaign-status-filter" aria-label="Статус кампании"><option value="">Все статусы</option><option value="active">Активна</option><option value="paused">Остановлена</option><option value="draft">Черновик</option><option value="completed">Закончена</option></select>
      <div class="campaign-bulk">${campaignCheckbox()}<div role="group" aria-label="Действия с выбранными кампаниями"><button type="button" data-bulk-status="active" disabled><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4.5a1 1 0 0 1 1.5-.85l12 7.5a1 1 0 0 1 0 1.7l-12 7.5a1 1 0 0 1-1.5-.85z"/></svg></button><button type="button" data-bulk-status="paused" disabled><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9.5 8.5v7m5-7v7"/></svg></button></div><span class="campaign-pick-feedback hint"><span id="campaign-picked-count" role="status" class="sr-only"></span><span aria-hidden="true"></span><span aria-hidden="true"></span></span></div></div>
      <div class="row"><span class="hint" data-progress-hint>Автообновление каждые 30 с</span>${refreshStatsButton()}</div></header>
      <p id="campaign-bulk-errors" class="error-note" role="alert" hidden></p>
      <section id="campaign-drafts" aria-labelledby="draft-heading"><h3 id="draft-heading">Черновики <small id="draft-count"></small></h3><div class="campaign-draft-list">${state.campaigns
        .filter((c) => c.status === "draft")
        .map(draftCard)
        .join("")}</div></section>
      <div class="table-scroll" id="campaign-table"><table aria-label="Запущенные кампании"><thead><tr><th scope="col"><div class="campaign-name-cell">Кампания</div></th><th>Статус</th><th class="num">Контакты</th><th class="num" title="Письма, принятые SMTP">Отправлено писем</th><th class="num" title="Уникальные контакты с успешной отправкой">Контактов с отправкой</th><th class="num" title="Доля всех контактов, которым отправлено каждое письмо цепочки">Полная цепочка</th><th class="num" title="Оценка по дням расписания, интервалам между письмами и лимитам отправки. Другие кампании на тех же ящиках могут увеличить срок.">Осталось рабочих дней</th><th class="num">Ответили</th><th class="num">Требуют внимания</th></tr></thead><tbody>${state.campaigns
        .filter((campaign) => campaign.status !== "draft")
        .map(campaignRow)
        .join(
          "",
        )}</tbody></table></div><p class="campaign-no-matches" id="campaign-no-matches" role="status" hidden>Кампаний с такими параметрами нет.</p></section>`
        : '<div class="empty"><h2>Начните с первой кампании</h2><p>Загрузите таблицу с контактами и выберите отправителей.</p><a href="/api/template.csv">Скачать шаблон CSV</a></div>'
    }`);
  const bulk = root.querySelector(".campaign-bulk");
  if (bulk) {
    if (view) {
      root.querySelector("#campaign-search").value = view.query;
      root.querySelector("#campaign-status-filter").value = view.status;
      for (const box of root.querySelectorAll("[data-pick-campaign]"))
        box.checked = view.selected.has(box.dataset.pickCampaign);
    }
    root.querySelector("#select-campaigns").onchange = (event) => {
      for (const box of root.querySelectorAll("[data-pick-campaign]:enabled")) {
        if (!box.closest("[hidden]")) box.checked = event.target.checked;
      }
      updateCampaignSelection();
    };
    for (const button of bulk.querySelectorAll("button"))
      button.onclick = action(() =>
        changeSelectedCampaigns(button.dataset.bulkStatus),
      );
    root
      .querySelector("#campaign-progress")
      .addEventListener("change", (event) => {
        if (event.target.matches("[data-pick-campaign]"))
          updateCampaignSelection();
      });
  }
  filterCampaignRows();
  root.querySelector("#campaign-table")?.addEventListener("click", (event) => {
    if (
      event.target.closest("button, a, input, label") ||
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
      detailTrail.length = 0;
      campaignOriginMessage = null;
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
    const step = current.steps[stepIndex];
    const letter = selectedLetter(step);
    letter.subject = document.querySelector("#subject").value;
    letter.body = document.querySelector("#body").value;
    syncLetter(step);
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
    const cap = document.querySelector("#domainCap");
    if (!cap.reportValidity())
      throw new Error("Введите целое число от 0 до 1000");
    current.schedule = {
      domainCap: Number(cap.value),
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
    if (current?.id === target.id) {
      saved.steps.forEach((step, i) =>
        selectVariant(step, selectedLetter(target.steps[i])?.id),
      );
      current = saved;
      changedCampaign = null;
    }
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
        event.preventDefault();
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
let listInput = "";
function listHash(id, mode = "") {
  return "#lists/" + encodeURIComponent(id) + (mode ? "/import/" + mode : "");
}
async function openLeadList(id, offset = 0) {
  if (location.hash !== listHash(id)) {
    location.hash = listHash(id);
    return;
  }
  const revision = ++screenRevision;
  const panel = root.querySelector("#list-contact-page");
  const pending = setTimeout(() => {
    if (panel?.isConnected && revision === screenRevision) {
      panel.setAttribute("aria-busy", "true");
      panel.classList.add("page-updating");
    }
  }, 140);
  let list;
  try {
    list = await api("/lead-lists/" + id + "?offset=" + offset);
  } catch (error) {
    if (revision !== screenRevision) return;
    throw error;
  } finally {
    clearTimeout(pending);
    if (panel && revision === screenRevision) {
      panel.removeAttribute("aria-busy");
      panel.classList.remove("page-updating");
    }
  }
  if (
    revision !== screenRevision ||
    page !== "lead-lists" ||
    location.hash !== listHash(id)
  )
    return;
  openedLeadList = list;
  renderLeadLists();
}
function listDirectoryMarkup(lists) {
  return `<div class="top"><h1>Списки</h1><button class="primary" id="create-list">${icon("plus")}Создать список</button></div>
      <section class="panel"><h2>Сохранённые списки</h2>${lists.length ? `<div class="campaign-draft-list">${lists.map((item) => `<button class="campaign-draft-card" data-open-list="${escape(item.id)}"><span class="draft-card-title">${escape(item.name)}</span><span class="hint">Контактов: ${item.count}</span><span class="draft-arrow" aria-hidden="true">›</span></button>`).join("")}</div>` : '<p class="hint">Создайте список, чтобы добавлять контакты и использовать их в кампаниях.</p>'}</section>`;
}
function listDetailMarkup(list) {
  return `<div class="top list-head"><div class="row"><button id="back-to-lists">← Списки</button><h1>${escape(list.name)}</h1></div><details class="list-add"><summary class="primary">${icon("plus")}Добавить контакты</summary><div class="list-actions">
    ${[
      ["manual", "address-book", "Один контакт", "Заполнить вручную"],
      ["file", "file-table", "Загрузить файл", "CSV или Excel (.xlsx)"],
      [
        "paste",
        "file-lines",
        "Копировать и вставить",
        "Данные из буфера обмена",
      ],
    ]
      .map(
        ([key, glyph, name, sub]) =>
          `<button data-list-method="${key}">${icon(glyph)}<span>${name}<small>${sub}</small></span></button>`,
      )
      .join("")}
    </div></details></div>
    <section class="panel" id="list-contact-page"><h2>Контакты · ${list.count}</h2>${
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
        : '<p class="hint">Пока нет контактов. Нажмите «Добавить контакты», чтобы заполнить список.</p>'
    }
    ${list.count > 50 ? `<div class="actions"><button id="list-prev" ${list.offset === 0 ? "disabled" : ""}>Назад</button><span>${list.offset + 1}–${list.offset + list.contacts.length} из ${list.count}</span><button id="list-next" ${list.offset + 50 >= list.count ? "disabled" : ""}>Далее</button></div>` : ""}</section>`;
}
function renderLeadLists() {
  const list = openedLeadList;
  if (!list) {
    const lists = state.leadLists || [];
    shell(listDirectoryMarkup(lists));
    click("create-list", () => {
      const modal = listDialog(
        "Создать список",
        '<label>Название списка<input name="name" required maxlength="150" placeholder="Например, участники вебинара"></label>',
        "Создать список",
        async (form) => {
          const list = await api("/lead-lists", {
            name: form.elements.name.value,
          });
          location.hash = listHash(list.id);
        },
      );
      modal.querySelector("input").focus();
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
  if (listInput) return renderListImport(list);
  shell(listDetailMarkup(list));
  click("back-to-lists", () => {
    location.hash = "#lists";
  });
  const menu = root.querySelector(".list-add");
  menu.querySelectorAll("[data-list-method]").forEach((button) => {
    button.onclick = () => {
      menu.open = false;
      menu.querySelector("summary").focus();
      const method = button.dataset.listMethod;
      if (method === "manual") openManualContact(list);
      else location.hash = listHash(list.id, method);
    };
  });
  click("list-prev", () => openLeadList(list.id, list.offset - 50));
  click("list-next", () => openLeadList(list.id, list.offset + 50));
}
function listDialog(title, content, submitLabel, submit) {
  const modal = document.createElement("dialog");
  const trigger = document.activeElement;
  modal.className = "list-dialog";
  modal.setAttribute("aria-labelledby", "list-dialog-heading");
  modal.innerHTML = `<form><h2 id="list-dialog-heading">${escape(title)}</h2>${content}<footer class="actions"><p class="list-error" role="alert" hidden></p><button type="button" data-cancel>Отмена</button><button class="primary" type="submit">${submitLabel}</button></footer></form>`;
  document.body.append(modal);
  const form = modal.querySelector("form");
  const cancel = form.querySelector("[data-cancel]");
  const save = form.querySelector("[type=submit]");
  cancel.onclick = () =>
    modal.requestClose ? modal.requestClose() : modal.close();
  modal.addEventListener("cancel", (e) => {
    if (save.disabled) e.preventDefault();
  });
  modal.addEventListener("close", () => {
    modal.remove();
    if (trigger?.isConnected) trigger.focus();
  });
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (save.disabled) return;
    save.disabled = cancel.disabled = true;
    const error = form.querySelector("[role=alert]");
    error.hidden = true;
    try {
      await submit(form);
      modal.close();
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
    } finally {
      save.disabled = cancel.disabled = false;
    }
  };
  modal.showModal();
  return modal;
}
function openManualContact(list) {
  const fixed = [
    "Имя",
    "Фамилия",
    "Компания",
    "Должность",
    "Телефон",
    "Telegram",
    "МАКС",
    "Дата рождения",
    "Теги",
  ];
  const standard = new Set(["email", ...fixed.map((k) => k.toLowerCase())]);
  const extraFields = list.variables.filter(
    (name) => !standard.has(name.toLowerCase()),
  );
  const field = (name) =>
    `<label>${escape(name)}<input data-field="${escape(name)}" type="${name === "Телефон" ? "tel" : name === "Дата рождения" ? "date" : "text"}"></label>`;
  const modal = listDialog(
    "Добавить контакт",
    `<p class="list-destination">В список <strong>${escape(list.name)}</strong></p>
    <label>Email <span class="hint">(обязательно)</span><input type="email" required name="email" aria-label="Email" autocomplete="off" placeholder="name@company.ru"></label>
    <div class="list-field-grid">${fixed.map(field).join("")}</div>
    <details class="list-extra" ${extraFields.length ? "open" : ""}><summary>Дополнительные поля</summary><div class="list-field-grid">${extraFields.map(field).join("")}</div>
    <div data-new-fields></div><button type="button" data-add-field>${icon("plus")}Добавить поле</button></details>`,
    "Добавить контакт",
    async (form) => {
      const fields = Object.create(null);
      const seen = new Set(["email"]);
      const add = (key, value) => {
        if (!value.trim()) return;
        if (seen.has(key.toLowerCase()))
          throw new Error("Поле указано дважды: " + key);
        seen.add(key.toLowerCase());
        fields[key] = value.trim();
      };
      form
        .querySelectorAll("[data-field]")
        .forEach((input) => add(input.dataset.field, input.value));
      form
        .querySelectorAll("[data-custom-row]")
        .forEach((row) =>
          add(
            row.querySelector("[data-key]").value.trim(),
            row.querySelector("[data-value]").value,
          ),
        );
      const result = await api("/lead-lists/" + list.id + "/contacts", {
        email: form.elements.email.value.trim(),
        fields,
      });
      if (!result.added)
        throw new Error("Контакт с таким email уже есть в этом списке.");
      if (location.hash === listHash(list.id)) {
        await openLeadList(list.id, Math.floor(list.count / 50) * 50);
        notice("Контакт добавлен", "success");
      }
    },
  );
  modal.querySelector("[data-add-field]").onclick = () => {
    const row = document.createElement("div");
    row.className = "list-custom-row";
    row.dataset.customRow = "";
    row.innerHTML =
      '<label>Название поля<input required maxlength="64" data-key></label><label>Значение<input required data-value></label><button type="button" aria-label="Убрать поле">×</button>';
    modal.querySelector("[data-new-fields]").append(row);
    row.querySelector("button").onclick = () => row.remove();
    row.querySelector("input").focus();
  };
  modal.querySelector("[name=email]").focus();
}
function listImportMarkup(list, paste) {
  return `<div class="top"><div class="row"><a class="list-return" href="${listHash(list.id)}">← ${escape(list.name)}</a><h1>Добавление контактов</h1></div></div><section class="panel list-import"><div class="tabs">${[
    ["file", "Загрузить файл"],
    ["paste", "Копировать и вставить"],
  ]
    .map(
      ([mode, label]) =>
        `<a href="${listHash(list.id, mode)}" ${listInput === mode ? 'aria-current="page"' : ""}>${label}</a>`,
    )
    .join("")}</div>
    ${
      paste && !importSession
        ? `<form id="paste-contacts"><label>Контакты<textarea rows="7" required name="text" placeholder="anna@example.ru&#9;Анна&#10;ivan@example.ru&#9;Иван"></textarea></label><p class="hint">Вставьте строки из таблицы или по одному email на строку. Разделители — табуляция, запятая и точка с запятой.</p>
      <label class="check"><input type="checkbox" name="headers">Первая строка содержит названия столбцов</label><button class="primary">Продолжить</button></form>`
        : `${paste ? "" : '<p class="hint">CSV или Excel (.xlsx), до 25 МБ. <a href="/api/template.csv">Скачать шаблон CSV</a></p>'}${importControls(false)}`
    }
    </section>`;
}
function renderListImport(list) {
  const paste = listInput === "paste";
  shell(listImportMarkup(list, paste));
  if (!paste || importSession) return bindImportControls();
  const form = root.querySelector("#paste-contacts");
  form.onsubmit = action(async (event) => {
    event.preventDefault();
    const button = form.querySelector("button");
    button.disabled = true;
    try {
      const source = {
        format: "csv",
        content: form.elements.text.value.trim(),
        headers: form.elements.headers.checked,
      };
      const table = await api("/import/preview", source);
      if (!form.isConnected) return;
      importSession = {
        source,
        filename: "Из буфера обмена",
        table,
        mappings: table.suggestedMappings,
        skipExisting: true,
        replaceSteps: false,
      };
      renderLeadLists();
    } finally {
      button.disabled = false;
    }
  });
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
  const controls = root.querySelector("#campaign-import-controls");
  if (controls) {
    controls.innerHTML = importControls(true);
    bindImportControls();
    return;
  }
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
      const panel = document.querySelector("#import-wizard");
      panel.innerHTML = skeleton("campaign-import");
      try {
        await openTable(await fileToImportPayload(file), file.name, request);
      } catch (error) {
        if (!input.isConnected || revision !== request) return;
        input.value = "";
        renderImportPage();
        throw error;
      }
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
        if (page === "lead-lists") renderImportPage();
        else renderCampaign();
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
          `<button data-tab="${id}" aria-pressed="${activeTab === id}" class="${activeTab === id ? "selected" : ""}">${name}</button>`,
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
    exitCampaignLink();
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
        if (activeTab === b.dataset.tab) return;
        readEditor();
        detailTrail.push({ tab: activeTab, step: stepIndex });
        activeTab = b.dataset.tab;
        root.querySelectorAll("[data-tab]").forEach((tab) => {
          tab.classList.toggle("selected", tab === b);
          tab.setAttribute("aria-pressed", String(tab === b));
        });
        renderCampaignTab("tab");
      })),
  );
  renderCampaignTab();
}
function renderCampaignTab(motion) {
  const busy = campaignActionsPending.has(current.id);
  const editable = current.status === "draft" && !busy;
  const settingsEditable = !busy;
  const box = document.createElement("div");
  box.id = "campaign-content";
  if (motion) box.dataset.motion = motion;
  root.querySelector("#campaign-content").replaceWith(box);
  if (editable && ["settings", "sequence"].includes(activeTab)) {
    box.addEventListener("input", captureDraft);
    box.addEventListener("change", captureDraft);
  }
  if (!editable && activeTab === "settings")
    box.addEventListener("input", () => {
      changedCampaign = current;
    });
  box.dataset.view = activeTab;
  box.closest(".content").classList.add("campaign-detail");
  if (activeTab === "leads") {
    const hasRecipients = Boolean(current.leads?.length);
    const importForm = `<p class="hint">Загрузите CSV или Excel (.xlsx) до 25 МБ. Сопоставьте колонки с полями и переменными писем. Проверяется формат email и повторы в этой таблице и других кампаниях; существующая цепочка меняется только по вашему выбору. <a href="/api/template.csv">Скачать CSV-шаблон</a></p>${editable ? `<div id="campaign-import-controls">${importControls(true)}</div>` : ""}`;
    const showImportPanel = !hasRecipients || !editable;
    box.innerHTML = `${showImportPanel ? `<section class="panel campaign-import"><h2>Импорт контактов</h2>${importForm}</section>` : ""}<div class="panel" id="lead-browser"></div>`;
    if (hasRecipients && current.id)
      mountCampaignCheck(box.querySelector("#lead-browser"), true);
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
    const sequenceStep = current.steps[stepIndex] || current.steps[0];
    const s = selectedLetter(sequenceStep);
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
    box.innerHTML = `<div class="steps"><aside aria-label="Шаги цепочки">${renderSequenceSidebar(current.steps, stepIndex, editable, escape)}${editable ? '<button id="add-step">+ Добавить письмо</button>' : ""}</aside><div class="panel editor" id="sequence-editor"><h2 tabindex="-1">Письмо ${stepIndex + 1}</h2><div class="ab-variants-bar"></div><fieldset ${editable ? "" : "disabled"}><label>Тема<input id="subject" value="${escape(s.subject)}" placeholder="${stepIndex ? "Пустая — тема предыдущего письма" : "{{Тема цепочки}}"}"></label>${subjectVariables}<label for="body">Текст письма</label><textarea id="body" placeholder="Введите текст или {{Письмо 1}}">${escape(s.body)}</textarea><p class="hint">Переменные подставляются из строки получателя. Ротация фраз: {Привет|Здравствуйте} — для каждого письма выбирается один вариант. Варианты могут содержать {{Имя}}; вложенные группы не поддерживаются. Предпросмотр показывает пример, при отправке выбор делается заново и сохраняется. Отправитель закрепляется за контактом, пока выбран в настройках. Если убрать его из кампании, следующие письма пойдут с выбранных ящиков.</p><div class="variables" role="group" aria-label="Вставить переменную в текст письма">${variables.map((v) => `<button type="button" data-variable="${escape(v)}">${escape(v)}</button>`).join("")}</div></fieldset><div class="actions">${editable && current.steps.length > 1 ? '<button id="remove-step" class="danger">Удалить шаг</button>' : ""}<button id="preview" ${current.id ? "" : "disabled"}>${editable ? "Сохранить и проверить письмо" : "Предпросмотр письма"}</button></div></div></div>`;
    if (current.id) mountCampaignCheck(box.querySelector(".steps"), false);
    const bodyEditor = mountEditor(document.querySelector("#body"), {
      api,
      notify: notice,
      format: s.format || "plain",
      disabled: !editable,
      onFormat: (value) => {
        selectedLetter(sequenceStep).format = value;
      },
      signature: true,
      includeSignature: sequenceStep.includeSignature !== false,
      onSignature: (value) => {
        sequenceStep.includeSignature = value;
      },
      previewPayload: () => ({
        mailboxId: current.mailboxIds[0],
        includeSignature: sequenceStep.includeSignature !== false,
      }),
      onBusy: (busy) => {
        box.querySelector(".ab-variants-bar").inert = busy;
      },
    });
    mountVariants(
      box,
      sequenceStep,
      editable,
      bodyEditor,
      readEditor,
      escape,
      notice,
    );
    document.querySelectorAll("[data-step]").forEach(
      (b) =>
        (b.onclick = () => {
          if (stepIndex === Number(b.dataset.step)) return;
          readEditor();
          detailTrail.push({ tab: activeTab, step: stepIndex });
          stepIndex = Number(b.dataset.step);
          renderCampaignTab("step");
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
      const text = sidebarSubject(sequenceStep, stepIndex, event.target.value);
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
    box.innerHTML = `<fieldset ${settingsEditable ? "" : "disabled"}><div class="panel"><p class="hint">Изменения после сохранения применяются к следующим отправкам. Кампания продолжает работать. Уже отправленные письма не меняются.</p><label>Название<input id="campaign-name" value="${escape(current.name)}"></label><h2>Отправители</h2>${state.mailboxes.length ? state.mailboxes.map((m) => `<label class="check"><input name="sender" type="checkbox" value="${m.id}" ${current.mailboxIds.includes(m.id) ? "checked" : ""}>${escape(m.email)} · ${m.verified ? "подключён" : "не проверен"}</label>`).join("") : '<p class="hint">Сначала добавьте почту в разделе «Почты».</p>'}</div><div class="panel"><h2>Расписание</h2><div class="row">${["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"].map((d, i) => `<label class="check"><input type="checkbox" name="weekday" value="${i}" ${s.days.includes(i) ? "checked" : ""}>${d}</label>`).join("")}</div><div class="grid"><label>Начиная с<input id="schedule-start" type="time" value="${s.start}"></label><label>Заканчивая в<input id="schedule-end" type="time" value="${s.end}"></label><label>Часовой пояс<input id="timezone" value="${escape(s.timezone)}"></label><label>Лимит писем кампании за 24 часа (0 — без дополнительного лимита)<input id="daily-limit" type="number" min="0" max="1000000" value="${current.dailyLimit ?? 0}"></label><label>Лимит на один домен получателя в сутки<input id="domainCap" type="number" min="0" max="1000" value="${escape(s.domainCap ?? 0)}" aria-describedby="cap-help"><span id="cap-help" class="hint">0 — без ограничения. Рекомендуется 2–3 письма в день на одну компанию, чтобы не попадать в корпоративный спам.</span></label><label>Минимум минут между отправками с ящика<input id="interval" type="number" min="1" value="${s.interval}"></label></div><label class="check"><input id="track" type="checkbox" ${current.trackOpens ? "checked" : ""}>Отслеживать открытия</label><label class="check"><input id="track-clicks" type="checkbox" ${current.trackClicks ? "checked" : ""}>Отслеживать переходы по ссылкам</label><p class="hint">Открытие — сигнал загрузки пикселя, а не гарантия прочтения. Лимит ящика общий для всех кампаний, ручных ответов и прогрева, за последние 24 часа.</p></div></fieldset>`;
  }
  if (activeTab === "results") {
    box.innerHTML = current.id
      ? skeleton("campaign-report")
      : "<p>Сохраните кампанию.</p>";
    if (current.id)
      api("/analytics?" + reportParams(current.id))
        .then((a) => {
          if (
            document.querySelector("#campaign-content") === box &&
            activeTab === "results" &&
            current?.id === a.campaign
          )
            renderCampaignReport(box, a);
        })
        .catch((e) => {
          if (box.querySelector("screen-skeleton"))
            loadingFailure(box, e, renderCampaign);
        });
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
    selectVariant(current.steps[step], variantId);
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
  let variantId;
  if (hasVariants(c.steps[step])) {
    const variants = c.steps[step].variants;
    const selected = selectedLetter(target.steps[step])?.id;
    variantId =
      variants.find((v) => v.id === selected)?.id ||
      selectedLetter(c.steps[step]).id;
    const picker = document.createElement("div");
    picker.className = "ab-options ab-preview";
    picker.setAttribute("role", "group");
    picker.setAttribute("aria-label", "Вариант письма");
    picker.innerHTML =
      "Вариант " +
      variants
        .map(
          (v) =>
            `<button type="button" data-variant="${escape(v.id)}" aria-pressed="${v.id === variantId}">${escape(v.id)}</button>`,
        )
        .join("");
    source.before(picker);
    picker.onclick = (event) => {
      const id = event.target.dataset.variant;
      if (!id || id === variantId) return;
      variantId = id;
      for (const option of picker.children)
        option.setAttribute(
          "aria-pressed",
          String(option.dataset.variant === id),
        );
      resetOverview?.();
      update();
    };
  }
  const fetchMail = (leadId, selectedStep = step) =>
    api(`/campaigns/${c.id}/preview`, {
      leadId,
      mailboxId: sender.value,
      step: selectedStep,
      ...(selectedStep === step && variantId ? { variantId } : {}),
    });
  const resetOverview =
    c.status === "draft"
      ? mountSubjectOverview(
          output,
          (offset) =>
            api(`/campaigns/${c.id}/subject-overview`, {
              offset,
              step,
              variantId,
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

function mailboxBlockInfo(policy) {
  if (!policy?.blocked) return null;
  if (policy.reason === "AUTH_REQUIRED")
    return {
      label: "На паузе: ошибка авторизации",
      detail:
        "Ошибка подключения SMTP/IMAP. Проверьте учётные данные на вкладке «Настройки».",
      requiresAuth: true,
    };
  if (policy.reason === "SPAM_RBL_BLOCK")
    return {
      label: "На паузе: IP в чёрном списке",
      detail: "IP в чёрном списке (RBL)",
    };
  return {
    label: "На паузе: спам-блокировка",
    detail: "Спам-блокировка (5.7.x)",
  };
}

async function resolveMailboxDiagnostics(id) {
  const { diagnostics } = await api(`/mailboxes/${id}/diagnostics/resolve`, {});
  await refresh();
  const { blocked, pausedUntil } = diagnostics.policy;
  let message = "Предупреждения сняты.";
  if (!blocked && pausedUntil > Date.now())
    message += ` Отправка возобновится ${date(pausedUntil)}.`;
  notice(message);
}

function mailboxDirectoryMarkup(connectedMailboxes, warmupRows, averageWarmup) {
  return `<div class="top"><div><h1>Почты</h1><p class="hint">Подключения, прогрев и техническое состояние ящиков</p></div><button id="add-mailbox" class="primary icon-button">${icon("plus")}Подключить почту</button></div>${
    connectedMailboxes.length
      ? `<div class="mailbox-summary" aria-label="Сводка по почтам"><div><span>Всего ящиков</span><strong>${connectedMailboxes.length}</strong></div><div><span>Прогрев включён</span><strong>${warmupRows}</strong></div><div><span>Средний прогрев</span><strong>${averageWarmup}%</strong></div></div><div class="alert warmup-note"><strong>Автопрогрев</strong> рассчитан на 14 активных дней: Dmailio сам плавно увеличивает объём с 2 до 10 писем в день. Процент учитывает активные дни, выполнение плана, успешную отправку и получение писем. Это ориентир готовности, а не гарантия попадания во входящие.</div><section class="mailbox-panel"><div class="mailbox-toolbar"><label class="mailbox-search">Поиск<input id="mailbox-search" type="search" placeholder="Имя или адрес почты"></label><div class="bulk-actions"><span id="selected-count" class="selection-count">Ничего не выбрано</span><button id="bulk-start" class="primary" disabled>Включить прогрев</button><button id="bulk-pause" disabled>Поставить на паузу</button></div></div><div class="table-scroll"><table class="mailbox-table"><thead><tr><th class="select-cell"><input id="select-all-mailboxes" type="checkbox" aria-label="Выбрать все почты"></th><th class="switch-cell">Прогрев</th><th>Ящик</th><th class="num">Прогрето</th><th class="num">Отправлено</th><th class="num">Ответы</th><th class="num">Здоровье</th><th>Действия</th></tr></thead><tbody>${connectedMailboxes
          .map((m) => {
            const block = mailboxBlockInfo(m.dispatchPolicy);
            const paused =
              !block && Number(m.dispatchPolicy?.pausedUntil || 0) > Date.now();
            const critCount = Number(m.diagnostics?.critical || 0);
            const alertLabel = block
              ? block.label
              : critCount > 0
                ? `Проблема доставляемости (${critCount})`
                : paused
                  ? "Временная пауза (лимит)"
                  : "";
            const alertPill = alertLabel
              ? `<button type="button" data-mailbox-detail="${m.id}" class="diag-pill ${block || critCount > 0 ? "critical" : "warning"}" title="Открыть разбор доставляемости">${escape(alertLabel)}</button>`
              : "";
            return `<tr data-mailbox-row data-search="${escape(`${m.email} ${m.name} ${m.surname}`.toLowerCase())}"><td class="select-cell"><input data-select-mailbox="${m.id}" type="checkbox" aria-label="Выбрать ${escape(m.email)}" ${selectedMailboxes.has(m.id) ? "checked" : ""}></td><td class="switch-cell"><label class="switch" title="${!m.verified ? "Сначала проверьте почту" : !m.enabled ? "Ящик отключён" : "Включить или приостановить прогрев"}"><input data-warmup-toggle="${m.id}" type="checkbox" ${m.warmup?.enabled ? "checked" : ""} ${!m.verified || !m.enabled ? "disabled" : ""}><span></span><b class="sr-only">Прогрев ${escape(m.email)}</b></label></td><td><button class="mailbox-name" data-mailbox-detail="${m.id}"><strong>${escape(m.email)}</strong><small>${escape([m.name, m.surname].filter(Boolean).join(" ") || "Без имени отправителя")}</small></button>${alertPill}</td><td class="num"><button class="warmup-score" data-mailbox-detail="${m.id}" aria-label="${escape(m.email)} прогрет на ${m.warmupProgress.score} процентов"><span class="warmup-score-head"><strong>${m.warmupProgress.score}%</strong><b>${escape(m.warmupProgress.label)}</b></span><span class="progress"><span style="width:${m.warmupProgress.score}%"></span></span><small>${m.warmupStatus === "warming" ? `день ${m.warmupProgress.day} из 14 · ${m.currentWarmupLimit} ${mailWord(m.currentWarmupLimit)}/день` : escape(labels[m.warmupStatus] || m.warmupStatus)}</small>${m.error ? `<small class="error-note">${escape(m.error)}</small>` : ""}</button></td><td class="num"><strong class="stat-number">${m.warmupStats.sent}</strong><small class="cell-note">за 24 ч.: ${m.warmupStats.sent24h}</small></td><td class="num"><strong class="stat-number">${m.warmupStats.replies}</strong><small class="cell-note">за 24 ч.: ${m.warmupStats.replies24h}</small></td><td class="num"><button class="health-score ${m.health.score >= 85 ? "healthy" : m.health.score >= 60 ? "warning" : "critical"}" data-mailbox-detail="${m.id}" aria-label="Техническое здоровье ${escape(m.email)}: ${m.health.score} из 100">${m.health.score}<span>/100</span></button></td><td><div class="row-actions"><button data-signature-mailbox="${m.id}" class="icon-button" title="Подпись" aria-label="Подпись">${icon("signature")}</button><button data-mailbox-settings="${m.id}" class="icon-button" title="Настройки" aria-label="Настройки">${icon("gear")}</button><button data-verify="${m.id}" class="icon-button" title="${m.verified ? "Перепроверить" : "Проверить"}" aria-label="${m.verified ? "Перепроверить" : "Проверить"}">${icon("circle-check")}</button><button data-disconnect-mailbox="${m.id}" class="icon-button mailbox-disconnect" title="Удалить" aria-label="Удалить">${icon("trash")}</button></div></td></tr>`;
          })
          .join("")}</tbody></table></div></section>`
      : '<div class="empty"><h2>Подключите первый ящик</h2><p>SMTP отправляет письма, IMAP получает ответы. Потребуется пароль приложения вашего почтового провайдера.</p></div>'
  }`;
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
  shell(mailboxDirectoryMarkup(connectedMailboxes, warmupRows, averageWarmup));
  root.querySelector("main.content").classList.add("mailbox-directory");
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
      detailTrail.length = 0;
      mailboxDetailId = button.dataset.mailboxDetail;
      mailboxDetailTab = button.classList.contains("diag-pill")
        ? "diagnostics"
        : "stats";
      await renderMailboxDetail();
    });
  });
  document.querySelectorAll("[data-mailbox-settings]").forEach((button) => {
    button.onclick = action(async () => {
      detailTrail.length = 0;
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
  microsoft: "Microsoft 365 / Outlook",
  yandex: "Яндекс",
  mailru: "Mail.ru / VK Workspace",
  other: "Другие SMTP",
};

const diagSourceLabels = {
  dsn_bounce: "Отлуп сервера (DSN)",
  smtp_reject: "Отклонено по SMTP",
  warmup_spam: "Прогрев: папка «Спам»",
  inbox_junk: "Входящие: папка «Спам»",
  seed_test: "Тест доставляемости",
};

const diagCategoryLabels = {
  rbl_block: "IP в чёрном списке",
  auth_fail: "Ошибка SPF/DKIM/DMARC",
  policy_spam: "Отклонено спам-фильтром",
  soft_bounce: "Временная ошибка",
  content_reject: "Проблема контента",
  hard_bounce: "Адрес не существует",
  reputation_signal: "Репутация / фильтр",
};

let visibleMailboxDetail;
function mailboxDetailMarkup(m, pane = "") {
  const block = mailboxBlockInfo(m.dispatchPolicy);
  const diagAlertCount = Math.max(
    Number(m.diagnostics?.critical || 0),
    block ? 1 : 0,
  );
  const bannerTitle = block?.requiresAuth
    ? block.label
    : block
      ? "Отправка с ящика приостановлена из-за спам-блокировки"
      : "Обнаружены критические проблемы доставляемости";
  const bannerText = block?.requiresAuth
    ? block.detail
    : m.diagnostics?.latestCritical?.summaryRu ||
      "Почтовые серверы отклоняют письма с этого ящика. Проверьте вкладку «Доставляемость».";
  const topBanner =
    diagAlertCount > 0
      ? `<div class="diag-banner critical" ${mailboxDetailTab === "diagnostics" ? "hidden" : ""}>
          <div><strong>${escape(bannerTitle)}</strong><p>${escape(bannerText)}</p></div>
          <div class="actions"><button id="banner-open-diagnostics">Открыть разбор</button>
            ${block?.requiresAuth ? '<button id="banner-verify-mailbox" class="primary">Проверить подключение</button>' : '<button id="banner-resolve-diagnostics" class="primary">Я исправил, продолжить</button>'}
          </div>
        </div>`
      : "";
  return `<div class="mailbox-detail-head"><div><button id="mailbox-back" class="back-link">← Все почты</button><h1>${escape(m.email)}</h1><p class="hint">${escape([m.name, m.surname].filter(Boolean).join(" ") || "Имя отправителя не задано")}</p>${m.manualPaused ? '<span class="manual-pause-badge">На ручной паузе</span>' : ""}</div><div class="mailbox-controls"><button id="detail-manual-pause" title="Управляет отправкой писем с ящика">${m.manualPaused ? "Снять с паузы" : "Поставить на паузу"}</button><button id="detail-warmup-toggle" class="primary" ${!m.verified || !m.enabled ? "disabled" : ""}>${m.warmup.enabled ? "Поставить прогрев на паузу" : "Запустить прогрев"}</button></div></div>${topBanner}<div class="tabs detail-tabs">${[
    ["stats", "Статистика прогрева"],
    [
      "diagnostics",
      diagAlertCount
        ? `Доставляемость <span class="tab-badge critical">${diagAlertCount}</span>`
        : "Доставляемость",
    ],
    ["dns", "DNS-записи"],
    ["settings", "Настройки"],
  ]
    .map(
      ([id, title]) =>
        `<button data-detail-tab="${id}" class="${mailboxDetailTab === id ? "selected" : ""}">${title}</button>`,
    )
    .join("")}</div><div id="mailbox-detail-content">${pane}</div>`;
}
async function renderMailboxDetail() {
  const revision = ++screenRevision;
  beginScreenLoad("mailbox-detail", revision);
  let detail;
  try {
    detail = await api(`/mailboxes/${mailboxDetailId}/detail`);
  } catch (err) {
    if (revision !== screenRevision) return;
    if (err.status === 404 || err.message === "Ящик не найден") {
      mailboxDetailId = "";
      shell(
        '<section class="panel"><h1 role="alert">Почтовый ящик не найден</h1><a href="#mailboxes">К списку почт</a></section>',
      );
      return;
    }
    screenLoadFailed(err, renderMailboxDetail);
    return;
  }
  if (revision !== screenRevision) return;
  if (mailboxDetailId !== detail.mailbox.id) return;
  const m = detail.mailbox;
  visibleMailboxDetail = detail;
  shell(mailboxDetailMarkup(m));
  click("mailbox-back", () => {
    if (location.hash.startsWith("#mailboxes/"))
      history.pushState(null, "", "#mailboxes");
    mailboxDetailId = "";
    mailboxes();
  });
  function selectTab(tab) {
    if (mailboxDetailTab === tab) return;
    detailTrail.push({ tab: mailboxDetailTab });
    mailboxDetailTab = tab;
    return showMailboxTab(detail);
  }
  click("banner-open-diagnostics", () => {
    root.querySelector('[data-detail-tab="diagnostics"]').focus();
    return selectTab("diagnostics");
  });
  click("banner-verify-mailbox", async () => {
    await api(`/mailboxes/${m.id}/verify`, {});
    await refresh();
    notice("Подключение SMTP/IMAP проверено");
  });
  click("banner-resolve-diagnostics", () => resolveMailboxDiagnostics(m.id));
  click("detail-manual-pause", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const result = await api(`/mailboxes/${m.id}/manual-pause`, {
        paused: !m.manualPaused,
        expectedRevision: m.manualPauseRev,
      });
      await refresh();
      document.getElementById("detail-manual-pause")?.focus();
      notice(
        result.paused
          ? "Ящик на ручной паузе"
          : result.blocked
            ? "Пауза снята. Блокировка отправки сохраняется"
            : "Ручная пауза снята",
      );
    } catch (err) {
      if (err.status === 409) await refresh();
      throw err;
    } finally {
      button.disabled = false;
    }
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
    button.onclick = action(() => selectTab(button.dataset.detailTab));
  });
  await showMailboxTab(detail);
}
const mailboxSettingsPanes = new WeakMap();
let mailboxPaneRevision = 0;
async function showMailboxTab(detail) {
  const revision = ++mailboxPaneRevision;
  const m = detail.mailbox;
  const banner = root.querySelector(".diag-banner");
  if (banner) banner.hidden = mailboxDetailTab === "diagnostics";
  for (const button of root.querySelectorAll("[data-detail-tab]")) {
    const selected = mailboxDetailTab === button.dataset.detailTab;
    button.classList.toggle("selected", selected);
    button.setAttribute("aria-pressed", String(selected));
  }
  const previous = root.querySelector("#mailbox-detail-content");
  previous.inert = false;
  previous.removeAttribute("aria-busy");
  previous.closest(".content").classList.add("mailbox-detail");
  if (mailboxDetailTab === "dns")
    return renderMailboxDNS(detail, previous, revision);
  const cached =
    mailboxDetailTab === "settings" && mailboxSettingsPanes.get(detail);
  const detailContent = cached || document.createElement("div");
  detailContent.inert = false;
  detailContent.removeAttribute("aria-busy");
  detailContent.id = previous.id;
  if (detailContent !== previous) previous.replaceWith(detailContent);
  detailContent.dataset.view = mailboxDetailTab;
  if (mailboxDetailTab === "stats") renderMailboxStats(detail);
  if (mailboxDetailTab === "diagnostics") {
    await renderMailboxDiagnostics(detail, detailContent, revision);
    if (revision !== mailboxPaneRevision) return;
  }
  if (mailboxDetailTab === "settings" && !cached) {
    renderMailboxSettings(m);
    mailboxSettingsPanes.set(detail, detailContent);
  }
  detailContent.classList.add("mailbox-pane-enter");
}

function diagnosticCheckSummary({ spf, dkim, ptr, dnsbl }) {
  const labels = {
    ok: "ок",
    missing: "не найден",
    clean: "чисто",
    unavailable: "недоступно",
    incomplete: "проверка неполная",
    skipped: "проверка пропущена",
    listed: "в чёрном списке",
    revoked: "ключ отозван",
    invalid: "некорректная запись",
    permerror: "ошибка настройки",
  };
  const parts = [];
  function add(name, check, context, extra) {
    if (!check) return;
    const status = check.exceeded
      ? "превышен лимит"
      : Object.hasOwn(labels, check.status)
        ? labels[check.status]
        : "нет данных";
    const title = context ? `${name} (${context})` : name;
    parts.push(`${title}: ${status}${extra ? " · " + extra : ""}`);
  }
  add(
    "SPF",
    spf,
    "",
    ["ok", "permerror", "incomplete"].includes(spf?.status) &&
      Number.isFinite(spf.lookups)
      ? `DNS-запросы ${spf.lookups}/10`
      : "",
  );
  add("DKIM", dkim, dkim?.selector);
  add("PTR", ptr, ptr?.ip, ptr?.hostnames?.join(", "));
  add("DNSBL", dnsbl, dnsbl?.ip, dnsbl?.listed?.map((x) => x.name).join(", "));
  return parts;
}

async function renderMailboxDiagnostics(detail, content, revision) {
  const m = detail.mailbox;
  const isCurrent = () =>
    revision === mailboxPaneRevision &&
    mailboxDetailTab === "diagnostics" &&
    mailboxDetailId === m.id &&
    content.isConnected;
  content.setAttribute("aria-busy", "true");
  content.innerHTML =
    '<div class="panel"><p role="status">Загружаем диагностику доставляемости и спама…</p></div>';
  let data;
  try {
    data = await api(`/mailboxes/${m.id}/diagnostics?limit=50`);
  } catch (err) {
    if (isCurrent())
      loadingFailure(
        content,
        err.status
          ? err
          : new Error(
              "Не удалось загрузить диагностику. Проверьте подключение к сети.",
            ),
        () => showMailboxTab(detail),
      );
    return;
  } finally {
    content.removeAttribute("aria-busy");
  }
  if (!isCurrent()) return;
  const firstIncident = data.trackingSince && new Date(data.trackingSince);
  const trackingNote =
    firstIncident && Number.isFinite(firstIncident.getTime())
      ? `<p class="hint">Первый зарегистрированный инцидент: ${firstIncident.toLocaleDateString("ru-RU")}.</p>`
      : "";
  const block = mailboxBlockInfo(data.policy);
  const paused = !block && Number(data.policy?.pausedUntil || 0) > Date.now();
  const statusLabel = block?.requiresAuth
    ? "Ошибка авторизации"
    : block
      ? "На паузе (блокировка)"
      : paused
        ? "Временная пауза"
        : "Активен";
  const statusClass = block ? "critical" : paused ? "warning" : "healthy";
  const statusDetail = block
    ? block.detail
    : paused
      ? `До ${date(data.policy.pausedUntil)}`
      : "Ограничений нет";
  const canResolve =
    !block?.requiresAuth &&
    (Boolean(block) || paused || data.alerts.critical > 0);
  content.innerHTML = `<div class="detail-metrics">
    <div class="detail-metric ${statusClass}"><span>Статус отправки</span><strong>${statusLabel}</strong><small>${escape(statusDetail)}</small></div>
    <div class="detail-metric"><span>Спам-отказы (7 дн.)</span><strong>${data.alerts.spamRejects7d}</strong><small>5.7.x / RBL / DNS</small></div>
    <div class="detail-metric"><span>Попадания в «Спам» (7 дн.)</span><strong>${data.alerts.spamPlacements7d}</strong><small>По заголовкам в папке Junk</small></div>
    <div class="detail-metric"><span>Битые адреса (7 дн.)</span><strong>${data.alerts.hardBounces7d}</strong><small>Добавлены в стоп-лист</small></div>
  </div>
  <section class="panel">
    <div class="section-head">
      <div><h2>Управление и проверка репутации</h2><p class="hint">Проверяет лимит SPF-запросов (RFC 7208), DKIM-селектор, PTR-запись и кэш чёрных списков</p></div>
      <div class="actions">
        <button id="diag-recheck">Перепроверить DNS / IP</button>
        ${block?.requiresAuth ? '<button id="diag-verify" class="primary">Проверить подключение SMTP</button>' : ""}
        ${canResolve ? '<button id="diag-resolve" class="primary">Я исправил, продолжить</button>' : ""}
      </div>
    </div>
    <div id="diag-recheck-result" role="status"></div>
  </section>
  ${
    data.providers.length
      ? `<section class="panel"><h2>Разрез по провайдерам (30 дней)</h2>
        <div class="table-scroll"><table class="diag-table"><thead><tr><th>Провайдер</th><th class="num">Отклонено спам-фильтром</th><th class="num">В папке «Спам»</th><th class="num">Несуществующий адрес</th><th class="num">Временные</th></tr></thead><tbody>${data.providers
          .map(
            (p) =>
              `<tr><td><strong>${escape(providerNames[p.provider] || p.provider)}</strong></td><td class="num">${p.blocked}</td><td class="num">${p.spamFolder}</td><td class="num">${p.hardBounce}</td><td class="num">${p.softBounce}</td></tr>`,
          )
          .join("")}</tbody></table></div></section>`
      : ""
  }
  <section class="panel">
    <h2>Журнал спама и отказов доставки</h2>
    ${trackingNote}
    <p class="hint">При спам-блокировках (5.7.x, Spamhaus и др.) живые адреса клиентов не попадают в чёрный список.</p>
    ${
      data.incidents.length
        ? `<div class="diag-list">${data.incidents
            .map((item) => {
              const sevClass =
                item.severity === "critical"
                  ? "critical"
                  : item.severity === "warning"
                    ? "warning"
                    : "info";
              const auth = item.authSummary;
              const authChips = auth
                ? `<div class="diag-chips">${[
                    ["SPF", auth.spf],
                    ["DKIM", auth.dkim],
                    ["DMARC", auth.dmarc],
                  ]
                    .filter(([, val]) => val && val !== "unknown")
                    .map(
                      ([k, val]) =>
                        `<span class="diag-chip ${val === "pass" || val === "bestguesspass" ? "ok" : "bad"}">${k}: ${escape(val)}</span>`,
                    )
                    .join("")}</div>`
                : "";
              const contactBadge = item.recipient
                ? `<span class="diag-chip ${item.suppressedLead ? "bad" : "ok"}">${escape(item.recipient)} · ${item.suppressedLead ? "в стоп-листе" : "контакт не заблокирован"}</span>`
                : "";
              const findingsHtml = (item.findings || [])
                .map(
                  (f) =>
                    `<div class="diag-finding"><strong>${escape(f.title)}</strong><p>${escape(f.detail)}</p>${f.fix ? `<p class="diag-fix"><b>Что сделать:</b> ${escape(f.fix)}</p>` : ""}${f.url && String(f.url).startsWith("https://") ? `<a class="diag-link" href="${escape(f.url)}" target="_blank" rel="noopener noreferrer">Открыть проверку / делистинг ↗</a>` : ""}</div>`,
                )
                .join("");
              return `<article class="diag-card ${sevClass}${item.resolvedAt ? " resolved" : ""}">
                <header class="diag-card-head">
                  <div class="diag-card-tags">
                    <span class="diag-pill ${sevClass}">${escape(diagCategoryLabels[item.category] || item.category)}</span>
                    <span class="diag-meta">${escape(diagSourceLabels[item.source] || item.source)}</span>
                    <span class="diag-meta">${escape(providerNames[item.provider] || item.provider)}</span>
                    ${item.enhancedStatus || item.smtpCode ? `<span class="diag-meta">${escape([item.smtpCode, item.enhancedStatus].filter(Boolean).join(" "))}</span>` : ""}
                    ${item.resolvedAt ? '<span class="diag-meta">Отмечено исправленным</span>' : ""}
                  </div>
                  <time>${escape(date(item.createdAt))}</time>
                </header>
                <p class="diag-summary">${escape(item.summaryRu)}</p>
                <div class="diag-chips">${contactBadge}${item.senderIp ? `<span class="diag-chip">IP: ${escape(item.senderIp)}</span>` : ""}${item.rblName ? `<span class="diag-chip bad">RBL: ${escape(item.rblName)}</span>` : ""}</div>
                ${authChips}
                <div class="diag-findings">${findingsHtml}</div>
                ${item.rawExcerpt ? `<details class="diag-raw"><summary>Технические детали (заголовки / DSN)</summary><pre>${escape(item.rawExcerpt)}</pre></details>` : ""}
              </article>`;
            })
            .join("")}</div>`
        : '<div class="soft-empty">В журнале диагностики отказов и спам-инцидентов пока нет.</div>'
    }
  </section>`;

  click("diag-verify", async () => {
    await api(`/mailboxes/${m.id}/verify`, {});
    await refresh();
    notice("Подключение SMTP/IMAP проверено");
  });
  click("diag-resolve", () => resolveMailboxDiagnostics(m.id));
  click("diag-recheck", async (event) => {
    const button = event.currentTarget;
    const out = content.querySelector("#diag-recheck-result");
    button.disabled = true;
    out.innerHTML = '<p class="hint">Выполняем проверку DNS / PTR…</p>';
    try {
      const res = await api(`/mailboxes/${m.id}/diagnostics/recheck`, {});
      if (!isCurrent()) return;
      const parts = diagnosticCheckSummary(res);
      out.innerHTML = `<div class="diag-recheck-box">${parts.length ? parts.map((p) => `<span class="diag-chip">${escape(p)}</span>`).join("") : '<span class="hint">Нет данных для проверки</span>'}</div>
        ${res.spf?.detail ? `<p class="hint">${escape(res.spf.detail)}</p>` : ""}`;
    } catch (err) {
      if (isCurrent())
        out.innerHTML = `<p class="error-note" role="alert">Не удалось проверить DNS / IP. ${escape(err.status ? err.message : "Проверьте подключение к сети и повторите попытку.")}</p>`;
    } finally {
      button.disabled = false;
    }
  });
}

function mailboxStatsMarkup(detail) {
  const m = detail.mailbox;
  const maxActivity = Math.max(
    1,
    ...detail.activity.flatMap((day) => [
      day.sent + day.replies,
      day.inbox + day.spam + day.promotions + day.unknown,
      day.rescued,
    ]),
  );
  return `<div class="detail-metrics"><div class="detail-metric accent"><span>Прогрето</span><strong>${m.warmupProgress.score}%</strong><small>${escape(m.warmupProgress.label)} · день ${m.warmupProgress.day} из 14</small></div><div class="detail-metric"><span>Здоровье ящика</span><strong>${m.health.score}</strong><small>Техническая оценка из 100</small></div><div class="detail-metric"><span>Отправлено писем</span><strong>${detail.summary.sent}</strong><small>Внутри прогрева</small></div><div class="detail-metric"><span>Получено ответов</span><strong>${detail.summary.replies}</strong><small>Ответы между ящиками</small></div><div class="detail-metric"><span>Спасено из спама</span><strong>${detail.summary.rescued}</strong><small>Перенесено во входящие</small></div></div>${m.error ? `<div class="alert connection-error">${escape(m.error)}</div>` : ""}<section class="panel"><div class="section-head"><div><h2>Активность за 30 дней</h2><p class="hint">Реальные результаты контрольных писем прогрева</p></div><div class="chart-legend"><span class="sent-dot">Отправлено</span><span class="reply-dot">Ответы</span><span class="inbox-dot">Входящие</span><span class="promo-dot">Промоакции</span><span class="spam-dot">Спам</span><span class="unknown-dot">Нет данных</span><span class="rescued-dot">Спасено</span></div></div><chart-inspector><div class="activity-chart" aria-label="Активность прогрева за 30 дней">${detail.activity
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
      return `<div class="activity-day"><div class="activity-pair">${trafficBar}${placementBar}${rescuedBar}</div>${index % 5 === 0 || index === 29 ? `<small>${new Date(day.date).toLocaleDateString("ru-RU", { day: "numeric", month: "short" })}</small>` : "<small></small>"}</div>`;
    })
    .join(
      "",
    )}</div></chart-inspector>${detail.activity.every((day) => !day.sent && !day.replies && !day.inbox && !day.spam && !day.promotions && !day.unknown && !day.rescued) ? '<p class="chart-empty">Данные появятся после первых контрольных писем.</p>' : ""}</section><section class="panel"><h2>Статистика по почтовым провайдерам</h2><p class="hint">Показываем только проверенные Dmailio письма. Личные сообщения не читаются.</p>${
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
function renderMailboxStats(detail) {
  const content = document.querySelector("#mailbox-detail-content");
  content.innerHTML = mailboxStatsMarkup(detail);
  const inspector = content.querySelector("chart-inspector");
  const columns = inspector.querySelectorAll(".activity-day");
  const center = (column) => {
    const rect = column.getBoundingClientRect();
    return rect.left + rect.width / 2;
  };
  inspector.configure(
    detail.activity,
    [
      ["sent", "Отправлено", "#7583f7"],
      ["replies", "Ответы", "#9a70dc"],
      ["inbox", "Входящие", "#6edb91"],
      ["promotions", "Промоакции", "#f4be6c"],
      ["spam", "Спам", "#ff8f88"],
      ["unknown", "Нет данных", "#adb3c2"],
      ["rescued", "Спасено", "#43b7bd"],
    ],
    () => [center(columns[0]), center(columns[columns.length - 1])],
    (index) =>
      columns[index].scrollIntoView({ block: "nearest", inline: "nearest" }),
  );
  for (const event of ["wheel", "touchmove"])
    inspector.firstElementChild.addEventListener(
      event,
      () => inspector.hide(),
      { passive: true },
    );
}

async function renderMailboxDNS(detail, previous, revision) {
  const m = detail.mailbox;
  const content = document.createElement("div");
  content.id = previous.id;
  content.dataset.view = "dns";
  function mount() {
    if (revision !== mailboxPaneRevision || mailboxDetailId !== m.id)
      return false;
    if (previous.isConnected) previous.replaceWith(content);
    return content.isConnected;
  }
  previous.inert = true;
  previous.setAttribute("aria-busy", "true");
  const pending = setTimeout(() => {
    if (!mount()) return;
    content.setAttribute("aria-busy", "true");
    content.innerHTML = skeleton("mailbox-dns");
  }, 140);
  let dns;
  try {
    dns = await api(`/mailboxes/${m.id}/dns`);
  } catch (err) {
    if (mount()) loadingFailure(content, err, () => showMailboxTab(detail));
    return;
  } finally {
    clearTimeout(pending);
    content.removeAttribute("aria-busy");
  }
  if (!mount()) return;
  content.classList.add("mailbox-pane-enter");
  content.innerHTML = mailboxDnsMarkup(dns);
}
function mailboxDnsMarkup(dns) {
  const records = [
    ["MX", dns.mx, "Куда почтовые сервисы доставляют входящие письма"],
    ["DMARC", dns.dmarc, "Политика проверки и защиты домена"],
    ["DKIM", dns.dkim, "Криптографическая подпись исходящих писем"],
    ["SPF", dns.spf, "Каким серверам разрешено отправлять письма"],
  ];
  return `<div class="dns-intro"><strong>${escape(dns.domain)}</strong><span>Проверено ${date(dns.checkedAt)}</span></div><div class="dns-grid">${records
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

function mailboxSettingsMarkup(m) {
  const custom = m.warmup.mode === "custom";
  return `<section class="panel"><div class="section-head"><div><h2>Настройки ящика</h2><p class="hint">Имя отправителя и общий суточный лимит кампаний, ответов и прогрева</p></div><button id="connection-settings">Подключение SMTP / IMAP</button></div><form id="mailbox-profile-form"><div class="grid"><label>Имя отправителя<input name="name" maxlength="100" value="${escape(m.name)}"></label><label>Фамилия отправителя<input name="surname" maxlength="100" value="${escape(m.surname)}"></label></div><div class="grid"><label>Лимит отправки за 24 часа <span class="recommended">рекомендуется 30</span><input name="limit" type="number" min="1" max="10000" value="${m.limit}" required></label><label>Селектор DKIM <span class="recommended">если известен</span><input name="dkimSelector" value="${escape(m.dkimSelector || "")}" placeholder="default"></label></div><div class="actions"><button class="primary">Сохранить настройки</button></div></form></section><section class="panel"><h2>Подпись</h2><p class="hint">Она автоматически добавляется к письмам этого ящика. Поддерживаются Markdown, ссылки, картинки и загрузка .md.</p><form id="detail-signature-form"><label for="detail-signature-body">Текст подписи</label><textarea id="detail-signature-body" maxlength="20000" placeholder="С уважением,&#10;Ваше имя&#10;Telegram и другие контакты">${escape(m.signature || "")}</textarea><label class="check"><input id="detail-signature-enabled" type="checkbox" ${m.signatureEnabled !== false ? "checked" : ""}>Автоматически добавлять подпись</label><div class="actions"><button type="button" id="detail-signature-example">Вставить пример</button><button class="primary">Сохранить подпись</button></div></form></section><section class="panel warmup-settings-panel"><div class="section-head"><div><h2>Настройки прогрева</h2><p class="hint">Автоматический прогрев уже полностью настроен. Меняйте параметры только если нужен свой сценарий.</p></div><button id="reset-warmup">Сбросить к автоматическим</button></div><form id="detail-warmup-form"><label class="check"><input name="enabled" type="checkbox" ${m.warmup.enabled ? "checked" : ""} ${!m.verified || !m.enabled ? "disabled" : ""}>Прогрев включён</label><label class="check"><input id="custom-warmup" name="custom" type="checkbox" ${custom ? "checked" : ""}>Настроить объём вручную</label><div id="warmup-fields" class="grid ${custom ? "" : "fields-disabled"}"><label>Начинать с, писем/день<input name="start" type="number" min="1" max="100" value="${m.warmup.start}" ${custom ? "" : "disabled"}></label><label>Увеличивать на, писем/день<input name="increase" type="number" min="1" max="100" value="${m.warmup.increase}" ${custom ? "" : "disabled"}></label><label>Максимум, писем/день<input name="max" type="number" min="1" max="100" value="${m.warmup.max}" ${custom ? "" : "disabled"}></label><fieldset class="provider-options"><legend>Почтовые сервисы</legend>${Object.entries(
    providerNames,
  )
    .map(
      ([id, name]) =>
        `<label class="check"><input name="provider" type="checkbox" value="${id}" ${m.warmup.providers.includes(id) ? "checked" : ""} ${custom ? "" : "disabled"}>${name}</label>`,
    )
    .join(
      "",
    )}</fieldset></div><p class="hint">Автоматический план: 14 активных дней, старт 2 письма, рост на 1 до максимума 10. Сброс не стирает уже набранный прогресс.</p><div class="actions"><button class="primary">Сохранить прогрев</button></div></form></section>`;
}
// Mount the rich editor when its form approaches the viewport. Keeping the
// observer on the element also releases it when the user leaves the mailbox.
customElements.define(
  "mailbox-signature",
  class extends HTMLElement {
    connectedCallback() {
      if (this.querySelector(".rich-editor")) return;
      this.observer = new IntersectionObserver(
        async (entries) => {
          if (
            !this.isConnected ||
            !entries.some((entry) => entry.isIntersecting)
          )
            return;
          this.observer.disconnect();
          const entrance =
            this.closest("#mailbox-detail-content")?.getAnimations() || [];
          await Promise.allSettled(
            entrance.map((animation) => animation.finished),
          );
          if (this.isConnected) this.prepare();
        },
        { rootMargin: "100px" },
      );
      this.observer.observe(this);
    }
    disconnectedCallback() {
      this.observer?.disconnect();
    }
  },
);

function renderMailboxSettings(m) {
  const content = document.querySelector("#mailbox-detail-content");
  content.innerHTML = mailboxSettingsMarkup(m);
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
  let signatureEditor;
  const editor = () =>
    (signatureEditor ??= mountEditor(signatureArea, {
      api,
      notify: notice,
      format: signatureFormat,
      onFormat: (value) => {
        signatureFormat = value;
      },
    }));
  const signature = document.createElement("mailbox-signature");
  signature.prepare = editor;
  signatureArea.replaceWith(signature);
  signature.append(signatureArea);
  signatureArea.addEventListener("focus", () => editor().focus(), {
    once: true,
  });
  click("detail-signature-example", async () => {
    if (signatureArea.value.trim() && !confirm("Заменить подпись примером?"))
      return;
    signatureArea.value = `С уважением,\n**${[m.name, m.surname].filter(Boolean).join(" ") || "Ваше имя"}**\n\n[${m.email}](mailto:${m.email}) · [Telegram](https://t.me/username)`;
    await editor().setContent(signatureArea.value);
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
  const penalty = m.dispatchPolicy?.blocked
    ? m.dispatchPolicy.reason === "AUTH_REQUIRED"
      ? "−35 · ошибка SMTP-авторизации"
      : "−35 · активная спам/RBL-блокировка"
    : m.diagnostics?.critical > 0
      ? "−25 · критические проблемы доставляемости"
      : "";
  const notice = penalty
    ? `<div class="diag-banner critical"><strong>${escape(penalty)}</strong>${m.health.score === 0 ? "<p>Минимальная оценка — 0 баллов.</p>" : ""}</div>`
    : "";
  return `<div class="health-total"><strong>${escape(m.health.score)}</strong><span>из 100</span></div><div class="health-parts">${parts.map(([name, value, max]) => `<div><div class="row spaced"><span>${escape(name)}</span><strong>${escape(value)}/${escape(max)}</strong></div><div class="progress"><span style="width:${escape(Math.round((value / max) * 100))}%"></span></div></div>`).join("")}</div>${notice}<p class="hint">Это техническая оценка Dmailio: подключение, свежесть синхронизации и результаты контрольного обмена. Она не измеряет репутацию домена и не гарантирует попадание во входящие.</p>`;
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
function exitCampaignLink() {
  if (location.hash.startsWith("#campaigns/"))
    history.pushState(null, "", "#campaigns");
}
async function openInboxCampaign(id, messageId = null) {
  clearNotice();
  campaignOriginMessage = messageId;
  if (location.hash.split("?")[0] === "#inbox")
    history.pushState(null, "", location.pathname + location.search);
  page = "campaigns";
  progressRevision++;
  detailTrail.length = 0;
  const revision = ++screenRevision;
  beginScreenLoad(
    state.campaigns.find((item) => item.id === id)?.status === "draft"
      ? "campaign-detail-draft"
      : "campaign-detail",
    revision,
  );
  let result;
  try {
    result = await api("/campaigns/" + id);
  } catch (err) {
    if (revision !== screenRevision) return;
    if (err.status === 404 || err.message === "Кампания не найдена")
      return shell(
        '<section class="panel"><h1 role="alert">Кампания не найдена</h1><a href="#campaigns">К списку кампаний</a></section>',
      );
    screenLoadFailed(err, () => openInboxCampaign(id, messageId));
    return;
  }
  if (revision !== screenRevision) return;
  current = result;
  beginDraft();
  activeTab = "leads";
  stepIndex = 0;
  importCSV = "";
  parsed = null;
  importSession = null;
  renderCampaign();
}
async function inbox(query = new URLSearchParams()) {
  shell('<div id="full-mail-root"></div>');
  await mountFullInbox({
    api,
    root: document.querySelector("#full-mail-root"),
    openCampaign: openInboxCampaign,
    restoreMessage: campaignOriginMessage,
    initialThreadId: query.get("thread"),
    initialStatus: query.get("status") || "",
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
try {
  const saved = JSON.parse(localStorage.getItem("dmailio.report-period.v1"));
  if (
    saved &&
    /^\d{4}-\d{2}-\d{2}$/.test(saved.from) &&
    /^\d{4}-\d{2}-\d{2}$/.test(saved.to)
  )
    customRange = saved;
} catch {}
const chartDate = new Intl.DateTimeFormat("ru-RU", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});
const formatChartDay = (date) =>
  chartDate.format(new Date(date + "T00:00:00Z"));
let journalModule;
function loadJournal() {
  journalModule ??= import("/activity-journal.js")
    .then(({ registerJournal }) =>
      registerJournal({ api, escape, deliveryNote, labels }),
    )
    .catch((error) => {
      journalModule = null;
      notice(error.message, "error");
    });
}
let reportLink;
function applyAnalyticsLink(query) {
  if (reportLink) {
    analyticsCampaign = reportLink.previousCampaign;
    customRange = reportLink.previousRange;
    reportLink = null;
  }
  if (!query) return;
  const from = query.get("from"),
    to = query.get("to"),
    campaign = query.get("campaign");
  const validRange =
    /^\d{4}-\d{2}-\d{2}$/.test(from) &&
    /^\d{4}-\d{2}-\d{2}$/.test(to) &&
    from <= to;
  const params = {};
  if (query.get("tz")) params.tz = query.get("tz");
  if (query.get("scope") === "all") params.scope = "all";
  if (!validRange && !campaign && !params.tz && !params.scope) return;
  reportLink = {
    previousCampaign: analyticsCampaign,
    previousRange: customRange,
    params,
  };
  analyticsCampaign = campaign || "";
  customRange = validRange
    ? { from, to }
    : params.scope || campaign
      ? null
      : customRange;
}
function reportParams(campaign, linkParams = {}) {
  const preset =
    customRange?.rolling &&
    reportPresets().find(([name]) => name === customRange.preset);
  const range = preset ? { from: preset[1], to: preset[2] } : customRange;
  return new URLSearchParams({
    campaign,
    ...linkParams,
    ...(range
      ? { from: range.from, to: range.to }
      : linkParams.scope === "all"
        ? {}
        : { days: analyticsDays, period: "preset" }),
  }).toString();
}
const dayMs = 86400000;
const iso = (d) => new Date(d).toISOString().slice(0, 10);
const utc = (s) => new Date(s + "T00:00:00Z");
const displayDate = (s) => s.split("-").reverse().join(".");
const monthNames = [
  "Январь",
  "Февраль",
  "Март",
  "Апрель",
  "Май",
  "Июнь",
  "Июль",
  "Август",
  "Сентябрь",
  "Октябрь",
  "Ноябрь",
  "Декабрь",
];
const shortMonths = [
  "янв",
  "фев",
  "мар",
  "апр",
  "май",
  "июн",
  "июл",
  "авг",
  "сен",
  "окт",
  "ноя",
  "дек",
];
const dateKey = (y, m, d = 1) => iso(Date.UTC(y, m, d));
const monthStart = (s, offset = 0) =>
  dateKey(utc(s).getUTCFullYear(), utc(s).getUTCMonth() + offset);
function parseDate(text) {
  if (!/^\d{2}\.\d{2}\.\d{4}$/.test(text)) return null;
  const value = text.split(".").reverse().join("-");
  const d = utc(value);
  return !isNaN(d) && iso(d) === value ? value : null;
}
function reportPresets(today = iso(Date.now())) {
  const now = utc(today),
    y = now.getUTCFullYear(),
    m = now.getUTCMonth();
  const before = (n) => iso(now.getTime() - n * dayMs);
  const week = (now.getUTCDay() + 6) % 7,
    quarter = m - (m % 3);
  const lastYearDay = Math.min(
    now.getUTCDate(),
    utc(dateKey(y - 1, m + 1, 0)).getUTCDate(),
  );
  return [
    ["Сегодня", today, today],
    ["Вчера", before(1), before(1)],
    ["Эта неделя", before(week), today],
    ["Последние 7 дней", before(7), before(1)],
    ["Прошлая неделя", before(week + 7), before(week + 1)],
    ["Этот месяц", dateKey(y, m), today],
    ["Последние 30 дней", before(30), before(1)],
    ["Последние 90 дней", before(90), before(1)],
    ["Прошлый месяц", dateKey(y, m - 1), dateKey(y, m, 0)],
    ["Этот квартал", dateKey(y, quarter), today],
    ["Прошлый квартал", dateKey(y, quarter - 3), dateKey(y, quarter, 0)],
    ["Этот год", dateKey(y, 0), today],
    ["Последний год", dateKey(y - 1, m, lastYearDay), today],
  ];
}

class ReportCalendar extends HTMLElement {
  connectedCallback() {
    const { from, to } = this.dataset;
    const format = new Intl.DateTimeFormat("ru-RU", {
      day: "numeric",
      month: "short",
      year: "numeric",
      timeZone: "UTC",
    });
    this.innerHTML =
      '<button type="button" class="range-trigger" aria-haspopup="dialog" aria-expanded="false"></button><div popover="auto" class="range-panel" role="dialog" aria-label="Период отчёта"></div>';
    const trigger = this.firstElementChild,
      panel = this.lastElementChild;
    trigger.textContent = format.formatRange(utc(from), utc(to));
    trigger.setAttribute("aria-label", "Диапазон дат: " + trigger.textContent);
    trigger.popoverTargetElement = panel;
    const position = () => {
      const r = trigger.getBoundingClientRect();
      const width = panel.offsetWidth,
        height = panel.offsetHeight;
      panel.style.left =
        Math.max(8, Math.min(innerWidth - width - 8, r.right - width)) + "px";
      const below = r.bottom + 6,
        above = r.top - height - 6;
      panel.style.top =
        Math.max(
          8,
          Math.min(
            innerHeight - height - 8,
            below + height <= innerHeight - 8 || above < 8 ? below : above,
          ),
        ) + "px";
    };
    panel.addEventListener("beforetoggle", (e) => {
      if (e.newState === "open") {
        panel.removeAttribute("data-positioned");
        this.openCalendar();
      }
      trigger.setAttribute("aria-expanded", String(e.newState === "open"));
    });
    panel.addEventListener("toggle", (e) => {
      this.positionListeners?.abort();
      if (e.newState !== "open") return;
      position();
      panel.setAttribute("data-positioned", "");
      this.positionListeners = new AbortController();
      for (const type of ["resize", "scroll"])
        window.addEventListener(type, position, {
          capture: true,
          passive: true,
          signal: this.positionListeners.signal,
        });
    });
    this.onkeydown = (e) => {
      if (e.key === "Escape" && panel.matches(":popover-open")) {
        e.stopPropagation();
        e.preventDefault();
        const more = panel.querySelector(".range-more");
        if (more.open) {
          more.open = false;
          more.querySelector("summary").focus();
        } else {
          panel.hidePopover();
          trigger.focus();
        }
      }
    };
  }
  disconnectedCallback() {
    this.positionListeners?.abort();
  }
  openCalendar() {
    const panel = this.lastElementChild,
      today = iso(Date.now()),
      latest = monthStart(today);
    const presets = reportPresets(today);
    let { from, to, preset } = this.dataset,
      month = monthStart(from),
      waiting = false;
    panel.innerHTML = `<aside class="range-presets" aria-label="Готовые периоды">${presets.map(([name], i) => `<button type="button" data-preset="${i}">${name}</button>`).join("")}</aside>
      <div class="range-main"><header class="range-inputs"><input aria-label="Начало периода" placeholder="ДД.ММ.ГГГГ" maxlength="10"><span>—</span><input aria-label="Конец периода" placeholder="ДД.ММ.ГГГГ" maxlength="10">
      <details class="range-more"><summary aria-label="Настройки периода" title="Настройки периода">•••</summary><label><input type="checkbox"> Сдвигать дату автоматически</label></details></header>
      <div class="range-nav"><button type="button" data-move="-1" aria-label="Предыдущий месяц">❮</button><div><select aria-label="Месяц"></select><select aria-label="Год"></select></div><button type="button" data-move="1" aria-label="Следующий месяц">❯</button></div>
      <div class="range-months"></div><p class="range-error" role="status"></p>
      <footer><button type="button" data-cancel>Отменить</button><button type="button" class="primary" data-apply>Применить</button></footer></div>`;
    const [start, end] = panel.querySelectorAll(".range-inputs > input"),
      [months, years] = panel.querySelectorAll("select");
    const auto = panel.querySelector(".range-more input"),
      apply = panel.querySelector("[data-apply]"),
      error = panel.querySelector(".range-error");
    auto.checked = this.dataset.rolling === "true";
    const earliestYear = Math.min(
      utc(from).getUTCFullYear(),
      utc(today).getUTCFullYear() - 10,
    );
    const earliest = dateKey(earliestYear, 0);
    const previous = panel.querySelector('[data-move="-1"]'),
      next = panel.querySelector('[data-move="1"]');
    function syncFields() {
      start.value = displayDate(from);
      end.value = displayDate(to);
    }
    function validate() {
      const a = parseDate(start.value),
        b = parseDate(end.value);
      const problem =
        !a || !b
          ? "Введите даты в формате ДД.ММ.ГГГГ"
          : b < a
            ? "Конец периода раньше начала"
            : b > today
              ? "Можно выбрать даты до сегодняшнего дня"
              : utc(b) - utc(a) >= 3660 * dayMs
                ? "Выберите период до десяти лет"
                : "";
      error.textContent = problem;
      apply.disabled = Boolean(problem);
      return !problem;
    }
    function draw() {
      const d = utc(month),
        year = d.getUTCFullYear(),
        index = d.getUTCMonth(),
        current = utc(today);
      months.innerHTML = monthNames
        .map(
          (name, i) =>
            `<option value="${i}" ${i === index ? "selected" : ""} ${year === current.getUTCFullYear() && i > current.getUTCMonth() ? "disabled" : ""}>${name}</option>`,
        )
        .join("");
      years.innerHTML = Array.from(
        { length: current.getUTCFullYear() - Math.min(earliestYear, year) + 1 },
        (_, i) => current.getUTCFullYear() - i,
      )
        .map((y) => `<option ${year === y ? "selected" : ""}>${y}</option>`)
        .join("");
      previous.disabled = month <= earliest;
      next.disabled = month >= latest;
      panel
        .querySelectorAll("[data-preset]")
        .forEach((btn) =>
          btn.setAttribute(
            "aria-pressed",
            String(presets[btn.dataset.preset][0] === preset),
          ),
        );
      auto.disabled = !preset;
      if (!preset) auto.checked = false;
      panel.querySelector(".range-months").innerHTML = [0, 1]
        .map((offset) => {
          const base = utc(monthStart(month, offset));
          const lead = (base.getUTCDay() + 6) % 7;
          const total = utc(dateKey(year, index + offset + 1, 0)).getUTCDate();
          const cells = Array.from(
            { length: Math.ceil((lead + total) / 7) * 7 },
            (_, i) => {
              const key = iso(base.getTime() + (i - lead) * dayMs),
                outside = key.slice(0, 7) !== iso(base).slice(0, 7);
              return `<button type="button" data-day="${key}" aria-label="${displayDate(key)}" class="${outside ? "outside " : ""}${key === from ? " first" : ""}${key === to ? " last" : ""}${key >= from && key <= to ? " in-range" : ""}" ${key === today ? 'aria-current="date"' : ""} aria-pressed="${key >= from && key <= to}" ${key > today ? "disabled" : ""}>${utc(key).getUTCDate()}</button>`;
            },
          ).join("");
          return `<section aria-label="${monthNames[base.getUTCMonth()]} ${base.getUTCFullYear()}"><h3>${shortMonths[base.getUTCMonth()]} ${base.getUTCFullYear()}</h3><div class="range-grid">${"Пн Вт Ср Чт Пт Сб Вс"
            .split(" ")
            .map((day) => `<b>${day}</b>`)
            .join("")}${cells}</div></section>`;
        })
        .join("");
      validate();
    }
    function navigate(value) {
      month = value > latest ? latest : value;
      draw();
    }
    panel.onclick = (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      if (b.hasAttribute("data-preset")) {
        [preset, from, to] = presets[b.dataset.preset];
        waiting = false;
        syncFields();
        navigate(monthStart(from));
      } else if (b.dataset.move)
        navigate(monthStart(month, Number(b.dataset.move)));
      else if (b.dataset.day) {
        const day = b.dataset.day,
          section = b.closest("section").getAttribute("aria-label");
        if (!waiting) from = to = day;
        else {
          to = day;
          if (from > to) [from, to] = [to, from];
        }
        waiting = !waiting;
        preset = "";
        syncFields();
        draw();
        panel
          .querySelector(`section[aria-label="${section}"] [data-day="${day}"]`)
          ?.focus({ preventScroll: true });
      } else if (b.hasAttribute("data-cancel")) {
        panel.hidePopover();
        panel.previousElementSibling.focus();
      } else if (b === apply && validate()) {
        panel.hidePopover();
        this.dispatchEvent(
          new CustomEvent("report-period", {
            bubbles: true,
            detail: {
              from: parseDate(start.value),
              to: parseDate(end.value),
              preset: preset || "",
              rolling: auto.checked,
            },
          }),
        );
      }
    };
    panel.onpointerover = (e) => {
      const cell = e.target.closest("[data-day]");
      if (!waiting || !cell || cell.disabled) return;
      const [a, b] = [from, cell.dataset.day].sort();
      panel
        .querySelectorAll("[data-day]")
        .forEach((el) =>
          el.classList.toggle(
            "preview",
            el.dataset.day >= a && el.dataset.day <= b,
          ),
        );
    };
    panel.querySelector(".range-months").onpointerleave = () => {
      for (const cell of panel.querySelectorAll(".range-grid .preview"))
        cell.classList.remove("preview");
    };
    months.onchange = years.onchange = () =>
      navigate(dateKey(Number(years.value), Number(months.value)));
    for (const field of [start, end]) {
      field.oninput = () => {
        preset = "";
        waiting = false;
        auto.checked = false;
        auto.disabled = true;
        panel
          .querySelector('[data-preset][aria-pressed="true"]')
          ?.setAttribute("aria-pressed", "false");
        if (validate()) {
          from = parseDate(start.value);
          to = parseDate(end.value);
          navigate(monthStart(field === start ? from : to));
        }
      };
      field.onkeydown = (e) => {
        if (e.key === "Enter" && validate()) apply.click();
      };
    }
    syncFields();
    draw();
  }
}
customElements.define("report-calendar", ReportCalendar);

function dateControls(first, last) {
  return `<report-calendar data-from="${first}" data-to="${last}" data-preset="${escape(customRange?.preset || "")}" data-rolling="${customRange?.rolling === true}"></report-calendar>`;
}
function analyticsChart(a) {
  if (!a.daily?.length) return "";
  return `<daily-activity class="panel analytics-history" data-days="${a.days}" data-rows="${escape(JSON.stringify(a.daily))}"></daily-activity>`;
}
const tooltipDate = new Intl.DateTimeFormat("ru-RU", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

class ChartInspector extends HTMLElement {
  configure(rows, metrics, centers, reveal) {
    if (!rows.length) return;
    this.plot = this.firstElementChild;
    this.index = rows.length - 1;
    this.plot.tabIndex = 0;
    this.plot.setAttribute("role", "slider");
    this.plot.setAttribute("aria-valuemin", "1");
    this.plot.setAttribute("aria-valuemax", rows.length);
    this.insertAdjacentHTML(
      "beforeend",
      '<div class="chart-guide" hidden></div><div class="chart-tooltip" role="tooltip" hidden></div>',
    );
    this.tip = this.lastElementChild;
    this.guide = this.tip.previousElementSibling;
    const update = (index) => {
      const row = rows[index];
      const day = tooltipDate.format(new Date(row.date + "T00:00:00Z"));
      this.tip.innerHTML = `<strong>${day}</strong><dl>${metrics
        .map(
          ([key, label, color]) =>
            `<div style="--metric:${color}"><dt>${label}</dt><dd>${row[key].toLocaleString("ru-RU")}</dd></div>`,
        )
        .join("")}</dl>`;
      this.plot.setAttribute("aria-valuenow", index + 1);
      this.plot.setAttribute(
        "aria-valuetext",
        [day, ...metrics.map(([key, label]) => label + " " + row[key])].join(
          ", ",
        ),
      );
    };
    update(this.index);
    const show = (index, start, end) => {
      if (index !== this.index) update(index);
      this.index = index;
      this.tip.hidden = this.guide.hidden = false;
      const x =
        (rows.length === 1
          ? (start + end) / 2
          : start + ((end - start) * index) / (rows.length - 1)) -
        this.getBoundingClientRect().left;
      const width = this.tip.offsetWidth;
      const right = this.clientWidth - width;
      this.tip.style.left =
        Math.max(
          0,
          Math.min(right, x + 12 <= right ? x + 12 : x - width - 12),
        ) + "px";
      this.guide.style.left = x + "px";
    };
    const inspect = (event) => {
      const [start, end] = centers();
      const ratio = end > start ? (event.clientX - start) / (end - start) : 0;
      show(
        Math.max(
          0,
          Math.min(rows.length - 1, Math.round(ratio * (rows.length - 1))),
        ),
        start,
        end,
      );
    };
    this.plot.onpointermove = (event) => {
      if (event.pointerType !== "touch") inspect(event);
    };
    this.plot.onpointerup = (event) => {
      if (event.pointerType === "touch") inspect(event);
    };
    this.plot.onpointerleave = (event) => {
      if (event.pointerType !== "touch") this.hide();
    };
    this.plot.onpointercancel = this.plot.onblur = () => this.hide();
    this.plot.onfocus = () => {
      if (this.plot.matches(":focus-visible")) keyboardDay(this.index);
    };
    const keyboardDay = (index) => {
      reveal?.(index);
      show(index, ...centers());
    };
    this.plot.onkeydown = (event) => {
      const keys = {
        Home: 0,
        End: rows.length - 1,
        ArrowLeft: this.index - 1,
        ArrowRight: this.index + 1,
        ArrowDown: this.index - 1,
        ArrowUp: this.index + 1,
      };
      if (Object.hasOwn(keys, event.key)) {
        event.preventDefault();
        keyboardDay(Math.max(0, Math.min(rows.length - 1, keys[event.key])));
      }
    };
    this.cleanup = new AbortController();
    document.addEventListener(
      "keydown",
      (event) => {
        if (
          event.key === "Escape" &&
          !this.tip.hidden &&
          !document.querySelector("dialog[open]")
        ) {
          event.preventDefault();
          this.hide();
        }
      },
      { signal: this.cleanup.signal },
    );
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (!this.contains(event.target)) this.hide();
      },
      { capture: true, signal: this.cleanup.signal },
    );
    window.addEventListener("resize", () => this.hide(), {
      signal: this.cleanup.signal,
    });
  }
  hide() {
    if (this.tip) this.tip.hidden = this.guide.hidden = true;
  }
  disconnectedCallback() {
    this.cleanup?.abort();
  }
}
customElements.define("chart-inspector", ChartInspector);

class DailyActivity extends HTMLElement {
  connectedCallback() {
    this.rows = JSON.parse(this.dataset.rows);
    this.innerHTML = `<div class="analytics-section-head"><div><h2>Динамика по дням</h2><p class="hint">${formatChartDay(this.rows[0].date)} — ${formatChartDay(this.rows.at(-1).date)} · UTC</p></div><div class="chart-tools">${dateControls(this.rows[0].date, this.rows.at(-1).date)}<details class="chart-settings"><summary>${icon("gear")}Настроить</summary><div class="chart-settings-body"><fieldset><legend>Вид графика</legend>${["Линии", "Столбцы"].map((name, i) => `<label><input type="radio" name="chart-view" value="${i}" ${Boolean(i) === chartSettings.bars ? "checked" : ""}>${name}</label>`).join("")}</fieldset><fieldset><legend>Разделы дашборда</legend>${[
      ["summary", "Сводка за период"],
      ["steps", "Результаты писем"],
    ]
      .map(
        ([key, name]) =>
          `<label><input type="checkbox" data-section="${key}" ${chartSettings[key] ? "checked" : ""}>${name}</label>`,
      )
      .join("")}</fieldset></div></details></div></div>
    <div class="chart-metrics" role="group" aria-label="Показатели на графике">${chartMetrics.map(([key, name, color]) => `<button type="button" data-metric="${key}" style="--metric:${color}" title="Показать или скрыть: ${name}"><i></i>${name}<strong>${this.rows.reduce((total, row) => total + row[key], 0).toLocaleString("ru-RU")}</strong></button>`).join("")}</div>
    <chart-inspector><div class="daily-plot" tabindex="0" role="slider" aria-label="Дата на графике" aria-valuemin="1" aria-valuemax="${this.rows.length}"></div>
    </chart-inspector><p class="hint chart-empty" hidden>За выбранный период по этим показателям событий нет.</p><details class="analytics-data"><summary>Данные графика</summary><div class="table-scroll"></div><p class="hint">Отправки учитываются при принятии письма SMTP. Открытия и переходы учитываются по первому событию для письма, ответы — по входящим сообщениям. Недоставки привязаны к дате уведомления, ошибки — к дате создания письма.</p></details>`;
    this.plot = this.querySelector(".daily-plot");
    const settings = this.querySelector(".chart-settings");
    settings.onkeydown = (event) => {
      if (event.key === "Escape" && settings.open) {
        event.preventDefault();
        settings.open = false;
        settings.querySelector("summary").focus();
      }
    };
    settings.onfocusout = (event) => {
      if (event.relatedTarget && !settings.contains(event.relatedTarget))
        settings.open = false;
    };
    this.dataTable = this.querySelector(".analytics-data");
    this.dataTable.ontoggle = () => {
      if (this.dataTable.open) this.drawTable();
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
      if (target.dataset.section) {
        chartSettings[target.dataset.section] = target.checked;
        saveChartSettings();
        this.updateSections();
        return;
      }
      if (target.name === "chart-view")
        chartSettings.bars = target.value === "1";
      else return;
      saveChartSettings();
      this.draw();
    };
    this.inspector = this.querySelector("chart-inspector");
    this.inspector.configure(this.rows, chartMetrics, () => {
      const bounds = this.plot.getBoundingClientRect();
      return [this.left, this.right].map(
        (fraction) => bounds.left + fraction * bounds.width,
      );
    });
    this.draw();
  }
  draw() {
    const active = chartMetrics.filter(([key]) =>
      chartSettings.metrics.includes(key),
    );
    this.inspector.hide();
    this.querySelector(".chart-empty").hidden = this.rows.some((r) =>
      active.some(([key]) => r[key] > 0),
    );
    this.querySelectorAll("[data-metric]").forEach((b) => {
      const selected = chartSettings.metrics.includes(b.dataset.metric);
      b.setAttribute("aria-pressed", selected);
      b.setAttribute("aria-disabled", selected && active.length === 1);
    });
    this.updateSections();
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
      this.rows.length === 1
        ? 50
        : 100 *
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
        return `<svg width="100%" height="224" viewBox="0 0 100 224" preserveAspectRatio="none"><polyline points="${line}" vector-effect="non-scaling-stroke" stroke-width="2.4" stroke="${color}" stroke-dasharray="${dash}" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>${this.rows.map((r, i) => (r[key] || this.rows.length === 1 ? `<circle cx="${x(i)}%" cy="${y(r[key])}" r="2.5" fill="${color}"/>` : "")).join("")}`;
      })
      .join("");
    const labels = [
      ...new Set(
        [0, 1, 2, 3].map((n) => Math.round((n * (this.rows.length - 1)) / 3)),
      ),
    ]
      .map(
        (i) =>
          `<text x="${x(i)}%" y="218" text-anchor="middle">${this.rows[i].date.slice(8)}.${this.rows[i].date.slice(5, 7)}</text>`,
      )
      .join("");
    const seriesMotion = this.plot.firstElementChild ? "change" : "initial";
    this.plot.innerHTML = `<svg class="analytics-chart" width="100%" height="224" aria-hidden="true">${guides}<g class="report-series" data-motion="${seriesMotion}">${plot}</g>${labels}</svg>`;
    if (this.dataTable.open) this.drawTable();
    else this.dataTable.querySelector(".table-scroll").replaceChildren();
  }
  updateSections() {
    const dashboard = this.closest(".outreach-analytics");
    dashboard?.classList.toggle("hide-summary", !chartSettings.summary);
    dashboard?.classList.toggle("hide-steps", !chartSettings.steps);
  }
  drawTable() {
    const active = chartMetrics.filter(([key]) =>
      chartSettings.metrics.includes(key),
    );
    this.dataTable.querySelector(".table-scroll").innerHTML =
      `<table><caption class="sr-only">События по дням UTC</caption><thead><tr><th scope="col">Дата</th>${active.map(([, name]) => `<th scope="col">${name}</th>`).join("")}</tr></thead><tbody>${this.rows.map((r) => `<tr><th scope="row">${r.date}</th>${active.map(([key]) => `<td>${r[key]}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
  }
}
customElements.define("daily-activity", DailyActivity);
const variantChanges = new Map();

function renderCampaignReport(box, report, update = false) {
  box.innerHTML = analyticsBody(report, update);
  const anchor = box.querySelector(".analytics-steps");
  loadVariantResults(anchor, current);
}

async function loadVariantResults(anchor, campaign) {
  const id = campaign.id;
  const path = "/campaigns/" + encodeURIComponent(id);
  const valid = () =>
    anchor.isConnected && current?.id === id && activeTab === "results";
  let steps;
  try {
    if (
      campaign.status === "draft" &&
      draftEditor &&
      !(await draftEditor.flush())
    )
      return;
    await variantChanges.get(id);
    if (!valid()) return;
    ({ steps } = await api(path + "/ab-stats"));
    if (!valid() || !Array.isArray(steps)) return;
    steps = steps.filter((s) => Number.isInteger(s?.step) && hasVariants(s));
    if (!steps.length) return;
  } catch (error) {
    if (valid() && campaign.steps.some(hasVariants))
      notice(
        "Не удалось загрузить результаты A/B-теста. " + error.message,
        "error",
      );
    return;
  }

  const card = document.createElement("section");
  card.className = "panel ab-results";
  anchor.after(card);
  const metric = (value, rate) =>
    rate == null ? escape(value ?? "—") : `${escape(value)} (${escape(rate)}%)`;
  function draw() {
    card.innerHTML = `<div class="analytics-section-head"><h2>Результаты A/B-теста</h2><p class="hint">За всё время</p></div>${steps
      .map(
        ({ step, variants }) =>
          `<table data-ab-step="${Number(step)}"><caption>Письмо ${Number(step) + 1}</caption>
        <thead><tr><th>Вариант</th><th>Статус</th><th>Отправлено</th><th>Открытия</th><th>Ответы</th><th>Отказы</th><th>Действие</th></tr></thead>
        <tbody>${variants
          .map(
            (v) => `<tr>
          <th scope="row"><div class="ab-name"><span class="ab-badge">${escape(v.id)}</span><span title="${escape(v.subject)}">${escape(v.subject || "Тема предыдущего письма")}</span>${v.isWinner === true ? '<span class="badge sent">Лидер</span>' : ""}</div></th>
          <td data-label="Статус">${v.enabled ? "Активен" : "Выключен"}</td>
          <td data-label="Отправлено">${metric(v.sent)}</td>
          <td data-label="Открытия">${metric(v.opens, v.openRate)}</td>
          <td data-label="Ответы">${metric(v.replies, v.replyRate)}</td>
          <td data-label="Отказы">${metric(v.bounced)}</td>
          <td>${variantToggle(variants, v, escape)}</td></tr>`,
          )
          .join("")}</tbody>
      </table>`,
      )
      .join("")}`;
  }
  draw();
  card.onclick = async (event) => {
    const button = event.target.closest("[data-toggle-variant]");
    if (!button || button.disabled || variantChanges.has(id)) return;
    const index = Number(button.closest("table").dataset.abStep);
    const row = steps.find((s) => s.step === index);
    const variant = row.variants.find(
      (v) => v.id === button.dataset.toggleVariant,
    );
    const enabled = !variant.enabled;
    const step = campaign.steps[index];
    card.setAttribute("aria-busy", "true");
    card.querySelectorAll("button").forEach((b) => (b.disabled = true));
    const change = api(
      `${path}/steps/${index}/variants/${encodeURIComponent(variant.id)}`,
      { enabled },
      "PATCH",
    );
    variantChanges.set(id, change);
    try {
      const result = await change;
      if (!result.ok || !Array.isArray(result.variants))
        throw new Error("Не удалось изменить вариант");
      const apply = (variants) => {
        for (const v of variants) {
          const saved = result.variants.find((item) => item.id === v.id);
          if (saved) v.enabled = saved.enabled;
        }
      };
      apply(row.variants);
      if (step === campaign.steps[index] && hasVariants(step)) {
        apply(step.variants);
        syncLetter(step);
        if (current === campaign && campaign.status === "draft")
          draftEditor?.acceptSavedSteps(campaign.steps);
      }
      if (valid())
        notice(
          `Вариант ${variant.id} ${enabled ? "включён" : "выключен"}`,
          "success",
        );
    } catch (error) {
      if (valid()) notice(error.message, "error");
    } finally {
      variantChanges.delete(id);
      card.removeAttribute("aria-busy");
      if (valid()) {
        draw();
        card
          .querySelectorAll("table")
          [steps.indexOf(row)].querySelectorAll("button")
          [row.variants.indexOf(variant)].focus({ preventScroll: true });
      }
    }
  };
}

function analyticsBody(a, update = false) {
  loadJournal();
  return `<section class="outreach-analytics" data-motion="${update ? "update" : "enter"}">${analyticsChart(a)}<h2 class="analytics-overview">Сводка <small>За выбранный период</small></h2><dl class="analytics-totals">${[
    ["Связались", a.contacted],
    ["Отправлено", a.sent],
    ["Ответили", a.replies],
    ["Открытия", a.opens],
    ["Недоставки", a.bounces],
  ]
    .map(([label, n]) => `<div><dt>${label}</dt><dd>${n ?? 0}</dd></div>`)
    .join(
      "",
    )}</dl>${a.uncertain ? `<div class="alert">${a.uncertain} отправок с неизвестным результатом. Сверьтесь с журналом почтового провайдера. Затем подтвердите отправку или остановите цепочку в журнале ниже. Повторной отправки этого письма не будет.</div>` : ""}<div class="panel analytics-steps"><div class="analytics-section-head"><h2>Результаты писем</h2><p class="hint">За выбранный период · по письмам цепочки</p></div><div class="table-scroll"><table><caption class="sr-only">Результаты каждого письма цепочки</caption>
      <thead><tr><th scope="col">Письмо</th><th scope="col" class="num">Отправлено</th><th scope="col" class="num">Открытия</th><th scope="col" class="num">Ответы на письмо</th><th scope="col" class="num">Переходы</th><th scope="col" class="num">Недоставки</th></tr></thead>
      <tbody>${a.steps.map((s) => `<tr><td>Письмо ${s.step}</td><td class="num">${s.sent}</td><td class="num">${s.opens ?? "—"}</td><td class="num">${s.replies}</td><td class="num">${s.clicks ?? "—"}</td><td class="num">${s.bounces ?? "—"}</td></tr>`).join("") || '<tr><td colspan="6">За выбранный период событий по письмам нет.</td></tr>'}</tbody>
    </table></div></div><details class="panel analytics-events" ${a.uncertain ? "open" : ""}><summary>Журнал отправок</summary><activity-journal data-campaign="${escape(a.campaign || "")}" data-from="${escape(a.from)}" data-to="${escape(a.to)}" data-senders="${escape(JSON.stringify(a.senders || []))}"></activity-journal></details><p class="hint analytics-definition">«Связались» и «Ответили» — уникальные контакты кампаний. «Отправлено» — сообщения, принятые SMTP. Открытия — уникальные сообщения с загрузкой пикселя. Прогрев исключён.</p></section>`;
}
let analyticsRequest = 0;
let displayedReport;
async function analytics() {
  const request = ++analyticsRequest;
  const revision = screenRevision;
  const campaign = analyticsCampaign;
  const params = reportParams(campaign, reportLink?.params);
  const previous = root.querySelector(
    "main:not([inert]) > .analytics-header + .outreach-analytics",
  );
  previous?.setAttribute("aria-busy", "true");
  let a;
  try {
    a = await api("/analytics?" + params);
  } finally {
    if (request === analyticsRequest) previous?.removeAttribute("aria-busy");
  }
  if (
    request !== analyticsRequest ||
    revision !== screenRevision ||
    page !== "analytics" ||
    campaign !== analyticsCampaign ||
    params !== reportParams(campaign, reportLink?.params)
  )
    return;
  // All-time totals can arrive without the date bounds needed by the activity journal.
  if (reportLink?.params.scope === "all" && a.daily?.length) {
    a.campaign ??= campaign;
    a.from ??= a.daily[0].date;
    a.to ??= a.daily.at(-1).date;
  }
  displayedReport = { data: a, params };
  if (previous?.isConnected) {
    previous.outerHTML = analyticsBody(a, true);
    mountAnalyticsExtras(params, revision);
    const filter = root.querySelector("#analytics-filter");
    const choice = Array.from(
      filter.querySelectorAll("[data-filter-value]"),
    ).find((option) => option.dataset.filterValue === campaign);
    if (choice) {
      const trigger = filter.querySelector(".campaign-filter-trigger");
      trigger.firstElementChild.textContent = choice.textContent;
      trigger.setAttribute("aria-label", "Кампания: " + choice.textContent);
      filter
        .querySelector('[aria-selected="true"]')
        ?.setAttribute("aria-selected", "false");
      choice.setAttribute("aria-selected", "true");
    }
    return;
  }
  shell(
    `<div class="top analytics-header"><h1>Аналитика</h1><div class="analytics-tools"><button type="button" id="export" class="icon-button" aria-label="Экспорт JSON" title="Экспорт JSON">${icon("file-export")}</button><button type="button" id="export-xlsx" class="icon-button" aria-label="Экспорт Excel" title="Экспорт Excel">${icon("file-table")}</button>${campaignFilter("analytics-filter", campaign)}</div></div>${analyticsBody(a)}`,
  );
  mountAnalyticsExtras(params, revision);
  bindCampaignFilter("analytics-filter", async (value) => {
    root
      .querySelector("#analytics-filter .campaign-filter-trigger")
      .focus({ preventScroll: true });
    const previousCampaign = analyticsCampaign;
    analyticsCampaign = value;
    try {
      await analytics();
    } catch (error) {
      if (analyticsCampaign === value) analyticsCampaign = previousCampaign;
      throw error;
    }
  });
  function download(blob, extension) {
    const aTag = document.createElement("a");
    aTag.href = URL.createObjectURL(blob);
    aTag.download = `dmailio-analytics.${extension}`;
    aTag.click();
    setTimeout(() => URL.revokeObjectURL(aTag.href), 1000);
  }
  click("export", async () => {
    const { data: report, params: exportParams } = displayedReport;
    const events = [];
    let pageNumber = 1;
    let batch;
    do {
      batch = await api(
        "/analytics/journal?" + exportParams + "&page=" + pageNumber++,
      );
      events.push(...batch.events);
    } while (batch.more);
    download(
      new Blob([JSON.stringify({ ...report, events }, null, 2)], {
        type: "application/json",
      }),
      "json",
    );
  });
  click("export-xlsx", async () => {
    const button = document.querySelector("#export-xlsx");
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    try {
      const response = await fetch(
        "/api/analytics.xlsx?" + displayedReport.params,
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
refresh({ transition: true }).catch((e) => {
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
  "report-period",
  action(async (event) => {
    const previous = customRange;
    customRange = event.detail;
    const link = reportLink;
    const scope = link?.params.scope;
    if (link) delete link.params.scope;
    try {
      await updateReport(event.target.querySelector(".range-trigger"));
      try {
        localStorage.setItem(
          "dmailio.report-period.v1",
          JSON.stringify(customRange),
        );
      } catch {}
      document
        .querySelector("report-calendar .range-trigger")
        ?.focus({ preventScroll: true });
    } catch (err) {
      if (scope) link.params.scope = scope;
      customRange = previous;
      throw err;
    }
  }),
);
async function updateReport(button) {
  button.disabled = true;
  const previous = button.closest(".outreach-analytics");
  if (current && activeTab === "results")
    previous?.setAttribute("aria-busy", "true");
  try {
    if (current && activeTab === "results") {
      const id = current.id;
      const params = reportParams(id);
      const result = await api("/analytics?" + params);
      if (
        previous?.isConnected &&
        current?.id === id &&
        params === reportParams(id) &&
        activeTab === "results"
      )
        renderCampaignReport(previous.parentElement, result, true);
    } else await analytics();
  } finally {
    if (current && activeTab === "results")
      previous?.removeAttribute("aria-busy");
    button.disabled = false;
  }
}

const changedForms = new WeakSet();
document.addEventListener("input", (event) => {
  const form = event.target.closest(
    "dialog:not(.lead-filter-dialog), #mailbox-detail-content, #new-lead-list",
  );
  if (form && root.querySelector(".outreach-workspace")) changedForms.add(form);
});
document.addEventListener(
  "cancel",
  (event) => {
    const dialog = event.target;
    if (
      dialog.matches("dialog") &&
      changedForms.has(dialog) &&
      !confirm("Закрыть окно и отменить изменения?")
    )
      event.preventDefault();
  },
  true,
);

// Native dialogs, pickers and focused widgets get the first chance to consume Escape.
function closeDisclosure(event) {
  const visible = (el) => el && el.getClientRects().length > 0;
  const focused = event.target.closest?.("details[open]");
  const details = visible(focused)
    ? focused
    : [
        ...root.querySelectorAll(
          ".chat-more[open], .chart-settings[open], .list-add[open], .chat-choice[open]",
        ),
      ]
        .filter(visible)
        .at(-1);
  if (details) {
    details.open = false;
    details.querySelector(":scope > summary")?.focus({ preventScroll: true });
    return true;
  }
  const trigger = root.querySelector(
    '.campaign-filter-trigger[aria-expanded="true"], .outreach-menu[aria-expanded="true"]',
  );
  if (visible(trigger)) {
    trigger.click();
    trigger.focus();
    return true;
  }
  return false;
}
async function backWithinApp() {
  if (await root.querySelector("#full-mail-root")?.escapeInbox?.()) return;
  const cancelImport = root.querySelector("#import-cancel");
  if (cancelImport) {
    if (confirm("Отменить подготовку импорта?")) cancelImport.click();
    return;
  }
  if (current || mailboxDetailId) {
    const tab = detailTrail.at(-1);
    if (
      mailboxDetailId &&
      changedForms.has(root.querySelector("#mailbox-detail-content")) &&
      !confirm("Выйти из настроек без сохранения?")
    )
      return;
    if (tab) {
      detailTrail.pop();
      if (current) {
        readEditor();
        activeTab = tab.tab;
        stepIndex = Math.min(tab.step, current.steps.length - 1);
        renderCampaign();
        root.querySelector(`[data-tab="${activeTab}"]`)?.focus();
      } else {
        mailboxDetailTab = tab.tab;
        if (
          visibleMailboxDetail?.mailbox.id === mailboxDetailId &&
          root.querySelector("#mailbox-detail-content")
        )
          await showMailboxTab(visibleMailboxDetail);
        else await renderMailboxDetail();
        root.querySelector(`[data-detail-tab="${mailboxDetailTab}"]`)?.focus();
      }
      return;
    }
    if (
      current &&
      changedCampaign === current &&
      !confirm("Выйти из кампании без сохранения настроек?")
    )
      return;
    if (current) {
      if (campaignActionsPending.has(current.id)) return;
      const id = current.id;
      if (current.status === "draft") await draftEditor?.flush();
      current = null;
      if (campaignOriginMessage) {
        clearNotice();
        history.replaceState(
          null,
          "",
          location.pathname + location.search + "#inbox",
        );
        try {
          await refresh();
        } finally {
          campaignOriginMessage = null;
        }
        return;
      }
      exitCampaignLink();
      await refresh();
      root.querySelector(`[data-campaign="${CSS.escape(id)}"]`)?.focus();
    } else {
      const id = mailboxDetailId;
      root.querySelector("#mailbox-back")?.click();
      root.querySelector(`[data-mailbox-detail="${CSS.escape(id)}"]`)?.focus();
    }
    return;
  }
  if (openedLeadList && listInput) {
    location.hash = listHash(openedLeadList.id);
    return;
  }
  if (openedLeadList) {
    root.querySelector("#back-to-lists")?.click();
    return;
  }
  if (sectionTrail.length) {
    if (
      changedForms.has(root.querySelector("#new-lead-list")) &&
      !confirm("Выйти без сохранения списка?")
    )
      return;
    await navigateSection(sectionTrail.at(-1), true);
    root.querySelector("[aria-current=page]")?.focus();
  }
}
let escapeNavigation = Promise.resolve();
window.addEventListener(
  "keydown",
  action(async (event) => {
    if (
      event.key !== "Escape" ||
      root.querySelector(
        "#stop-menu:popover-open,#snippet-picker:popover-open",
      ) ||
      event.defaultPrevented ||
      event.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      !root.querySelector(".outreach-workspace")
    )
      return;
    if (event.repeat) {
      event.preventDefault();
      return;
    }
    if (
      CSS.supports("selector(select:open)") &&
      event.target.closest?.("select:open")
    )
      return;
    const modal = document.querySelector("dialog[open]");
    const insert = (modal || root).querySelector(
      ".compose-tools [data-insert-panel]:not([inert]):not(:empty)",
    );
    if (closeEditorPanel(insert)) {
      event.preventDefault();
      return;
    }
    if (modal) return;
    if (event.target.matches?.('input[type="search"]') && event.target.value) {
      event.preventDefault();
      event.target.value = "";
      event.target.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
    event.preventDefault();
    if (closeDisclosure(event)) return;
    escapeNavigation = escapeNavigation.then(action(backWithinApp));
    await escapeNavigation;
  }),
);

const telegramGroups = [
  [
    "Входящие и продажи",
    {
      newReply: "Ответы на аутрич-кампании",
      inboxIncoming: "Новые входящие в Инбокс",
      warmLead: "Тёплый лид (смена статуса в кабинете)",
    },
  ],
  [
    "Отчёты и кампании",
    {
      weeklyDigest: "Еженедельный отчёт (Weekly Digest)",
      campaignCompleted: "Завершение кампании",
    },
  ],
  [
    "Ящики и система",
    {
      authRequired: "Ошибка входа (AUTH_REQUIRED)",
      spamRblBlock: "Спам-блокировка (RBL)",
      policyBlock: "Блокировка политикой",
      syncError: "Длительный сбой IMAP",
      bounceSpike: "Всплеск отказов (bounce)",
      spamSpike: "Попадания в спам",
      warmupComplete: "Прогрев ≥ 14 дней",
      workerHealth: "Остановка воркера",
    },
  ],
];
const telegramEvents = Object.assign(
  {},
  ...telegramGroups.map(([, events]) => events),
);
function telegramSchedule(digest) {
  const zones = new Set([
    digest.timezone,
    "Europe/Moscow",
    "UTC",
    ...(Intl.supportedValuesOf?.("timeZone") || []),
  ]);
  const option = (value, label, current) =>
    `<option value="${escape(value)}" ${value === current ? "selected" : ""}>${escape(label)}</option>`;
  return `<fieldset class="notify-schedule"><legend>Расписание отчёта</legend>
 <label>День недели<select name="weekday">${["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"].map((day, index) => option(index + 1, day, digest.weekday)).join("")}</select></label>
 <label>Время<input type="time" required name="time" value="${escape(digest.time)}"></label>
 <label>Часовой пояс<select name="timezone">${Array.from(zones, (z) => option(z, z, digest.timezone)).join("")}</select></label>
 <label>Если неделя пустая<select name="empty">${option("skip", "Пропускать", digest.empty)}${option("compact", "Короткий статус", digest.empty)}</select></label></fieldset>`;
}
function telegramConnected(tg) {
  return tg.webhookState === "active" && tg.interactiveEnabled;
}
function telegramStatus(tg) {
  const state = tg.webhookState;
  const status =
    state === "active"
      ? "Активен"
      : state === "conflict"
        ? "Конфликт"
        : "Не подключён";
  return `<p><strong data-webhook="${escape(state)}">${status}</strong> ${tg.botUsername ? " · @" + escape(tg.botUsername) : ""}</p>
 <div class="hint">Последняя отправка · ${date(tg.lastOutboundAt)}<br>Последний входящий сигнал от бота · ${date(tg.lastInboundAt)}</div>
 ${tg.lastError ? `<p data-ok="false">${escape(tg.lastError)}</p>` : ""}`;
}

const notificationEvents = {
  newReply: "Новый ответ лида",
  warmLead: "Тёплый лид (статус «Интересно» или «Созвон»)",
  mailboxAlert: "Авария почтового ящика (ошибка входа, спам-блокировка)",
};
function notificationLog(log) {
  if (!log.length)
    return '<p class="hint">Отправок пока нет. Проверьте канал кнопкой «Отправить тест».</p>';
  const labels = {
    ...telegramEvents,
    weeklyDigest: "Еженедельный отчёт",
    campaignCompleted: "Кампания завершена",
    warmupComplete: "Прогрев от 14 дней",
    syncError: "Сбой синхронизации IMAP",
    bounceSpike: "Рост отказов",
    spamSpike: "Попадания в спам",
    workerHealth: "Сбой воркера",
    test: "Тест",
    tgReplySent: "Ответ из Telegram",
    tgAction: "Действие в Telegram",
    inboxIncoming: "Входящее в Инбокс",
    newReply: "Новый ответ лида",
    warmLead: "Тёплый лид",
    mailboxAlert: "Авария почтового ящика",
  };
  return `<table aria-label="Последние отправки"><thead><tr><th>Дата и время</th><th>Канал</th><th>Событие</th><th>Статус</th><th>Детали</th></tr></thead><tbody>${log
    .map((row) => {
      const event = row.event.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
      return `<tr><td>${escape(date(row.created))}</td><td>${row.channel === "telegram" ? "Telegram" : "Webhook"}</td><td>${escape(labels[event] || row.event)}</td><td data-ok="${Boolean(row.ok)}">${row.ok ? "Доставлено" : "Ошибка"}</td><td>${escape(row.detail)}</td></tr>`;
    })
    .join("")}</tbody></table>`;
}

async function renderNotifications(revision) {
  shell(`<div class="top"><div><h1>Уведомления</h1><div class="hint">Мгновенные оповещения о новых ответах лидов и сбоях почтовых ящиков</div></div></div>
    <div class="notifications"><p role="status">Загружаем настройки…</p></div>`);
  const host = root.querySelector(".notifications");
  const active = () => host.isConnected && screenRevision === revision;
  const testButton = (channel) =>
    `<div class="notify-test"><button type="button" data-test-channel="${channel}">Отправить тест</button><output></output></div>`;
  function draw({ config, log }) {
    const checked = (value) => (value ? "checked" : "");
    const tg = config.telegram;
    const toggle = (key, label, value) =>
      `<label class="check"><input type="checkbox" role="switch" name="${key}" ${checked(value)}>${label}</label>`;
    host.innerHTML = `<form>
    <section class="panel notify-channels">
      <div aria-label="Telegram">
        <h2>Telegram-бот</h2>
        <label class="check"><input type="checkbox" role="switch" name="telegramEnabled" ${checked(config.telegramEnabled)}>Включить уведомления в Telegram</label>
        <label>Bot Token<input type="password" autocomplete="new-password" name="telegramBotToken" placeholder="${config.hasTelegramToken ? "Токен сохранён (введите новый для замены)" : "Токен от BotFather"}"></label>
        ${config.hasTelegramToken ? '<button type="button" name="clearTelegramToken" aria-pressed="false">Очистить токен</button>' : ""}
        <label>Chat ID<input name="telegramChatId" value="${escape(config.telegramChatId)}" aria-describedby="chat-hint"></label>
        <small class="hint" id="chat-hint">Например, 123456789 или -100... для группы</small>
        ${testButton("telegram")}
      </div>
      ${
        tg
          ? `<div>
        <h3>Интерактивный режим и Webhook Telegram</h3>
        <div data-connection-status>${telegramStatus(tg)}</div>
        <div class="notify-test"><button type="button" data-connection="check">Проверить связь</button>
        <button type="button" data-connection="${telegramConnected(tg) ? "remove" : "register"}">${telegramConnected(tg) ? "Отключить" : "Подключить"} Webhook</button>
        <output aria-live="polite"></output></div>
        ${toggle("interactiveEnabled", "Интерактивный режим", tg.interactiveEnabled)}
        <label class="check"><input type="checkbox" name="hideBody" ${checked(tg.hideBody)}>Скрывать текст писем в уведомлениях</label>
        <small class="hint">В Telegram придут только тема, отправитель и ссылка в кабинет — удобно для общих чатов.</small>
      </div>`
          : '<p class="hint">Интерактивный режим недоступен в этой версии сервера.</p>'
      }
    </section>
    ${
      tg
        ? `<section class="panel"><h2>События Telegram</h2><div class="notify-groups">${telegramGroups
            .map(
              ([title, events]) =>
                `<div><h3>${title}</h3>${Object.entries(events)
                  .map(([key, label]) =>
                    toggle("tg-" + key, label, tg.events[key]),
                  )
                  .join(
                    "",
                  )}${events.weeklyDigest ? telegramSchedule(tg.digest) : ""}</div>`,
            )
            .join("")}</div></section>`
        : ""
    }
    <section class="panel" aria-label="Webhook">
        <h2>Внешний HTTP Webhook</h2><div class="notify-channels"><div>
        <label class="check"><input type="checkbox" role="switch" name="webhookEnabled" ${checked(config.webhookEnabled)}>Включить Webhook</label>
        <label>URL<input type="url" name="webhookUrl" placeholder="https://..." value="${escape(config.webhookUrl)}"></label>
        <label>Секрет подписи (HMAC-SHA256, опционально)<input type="password" autocomplete="new-password" name="webhookSecret" placeholder="${config.hasWebhookSecret ? "Секрет сохранён" : "Необязательно"}"></label>
        ${config.hasWebhookSecret ? '<button type="button" name="clearWebhookSecret" aria-pressed="false">Очистить</button>' : ""}
        ${testButton("webhook")}
      </div><div><h3>Какие события отправлять</h3>
      ${Object.entries(notificationEvents)
        .map(
          ([key, label]) =>
            `<label class="check"><input type="checkbox" name="${key}" ${checked(config.events[key])}>${label}</label>`,
        )
        .join("")}
      </div></div></section>
      <div class="notify-save"><button class="primary">Сохранить настройки</button><output></output></div>
    </form>
    <section class="panel"><h2>Последние отправки</h2><div data-log>${notificationLog(log)}</div></section>`;
    const form = host.querySelector("form");
    const fields = form.elements;
    const message = form.querySelector(".notify-save output");
    const tests = form.querySelectorAll("[data-test-channel]");
    const connections = form.querySelectorAll("[data-connection]");
    const hookButton = form.querySelector(
      "[data-connection]:not([data-connection=check])",
    );
    const actions = [...tests, ...connections];
    let dirty = false,
      busy = false;
    function update() {
      for (const button of actions) button.disabled = dirty || busy;
      message.removeAttribute("data-ok");
      message.textContent = dirty
        ? "Сохраните изменения перед проверкой или подключением."
        : "";
    }
    form.oninput = () => {
      dirty = true;
      update();
    };
    const secrets = {
      clearTelegramToken: "telegramBotToken",
      clearWebhookSecret: "webhookSecret",
    };
    for (const [flag, name] of Object.entries(secrets)) {
      const button = fields[flag];
      if (!button) continue;
      const field = fields[name],
        label = button.textContent,
        placeholder = field.placeholder;
      button.onclick = () => {
        const clear = !field.disabled;
        field.disabled = clear;
        field.value = "";
        field.placeholder = clear ? "Будет удалён при сохранении" : placeholder;
        button.setAttribute("aria-pressed", String(clear));
        button.textContent = clear ? "Отменить очистку" : label;
        form.oninput();
      };
    }
    async function runRequest(output, task) {
      if (busy || !active()) return;
      busy = true;
      form.inert = true;
      form.setAttribute("aria-busy", "true");
      update();
      output.removeAttribute("data-ok");
      output.textContent = "Подождите…";
      try {
        await task();
      } catch (error) {
        if (active()) {
          output.dataset.ok = "false";
          output.textContent = error.message;
        }
      } finally {
        busy = false;
        form.inert = false;
        form.removeAttribute("aria-busy");
        for (const button of actions) button.disabled = dirty;
      }
    }
    form.onsubmit = (event) => {
      event.preventDefault();
      const data = {
        telegramEnabled: fields.telegramEnabled.checked,
        telegramChatId: fields.telegramChatId.value.trim(),
        webhookEnabled: fields.webhookEnabled.checked,
        webhookUrl: fields.webhookUrl.value.trim(),
        events: Object.fromEntries(
          Object.keys(notificationEvents).map((key) => [
            key,
            fields[key].checked,
          ]),
        ),
      };
      if (tg)
        data.telegram = {
          interactiveEnabled: fields.interactiveEnabled.checked,
          hideBody: fields.hideBody.checked,
          events: Object.fromEntries(
            Object.keys(telegramEvents).map((key) => [
              key,
              fields["tg-" + key].checked,
            ]),
          ),
          digest: {
            weekday: Number(fields.weekday.value),
            time: fields.time.value,
            timezone: fields.timezone.value,
            empty: fields.empty.value,
          },
        };
      for (const [flag, name] of Object.entries(secrets)) {
        if (fields[name].disabled) data[flag] = true;
        else if (fields[name].value.trim()) data[name] = fields[name].value;
      }
      runRequest(message, async () => {
        const result = await api("/notifications", data, "PUT");
        if (!active()) return;
        if (!result.ok) throw new Error("Не удалось сохранить настройки");
        draw({ config: result.config, log });
        const saved = host.querySelector(".notify-save output");
        saved.dataset.ok = "true";
        saved.textContent = "Настройки уведомлений сохранены";
      });
    };
    for (const button of connections)
      button.onclick = () => {
        const output = button.parentElement.querySelector("output");
        runRequest(output, async () => {
          let result;
          try {
            result = await api("/telegram/connection", {
              action: button.dataset.connection,
            });
          } catch (err) {
            if (err.code !== "WEBHOOK_CONFLICT") throw err;
            result = {
              ok: false,
              webhookState: "conflict",
              detail: err.message,
            };
          }
          if (!active()) return;
          let settings = result.config?.telegram;
          if (button.dataset.connection === "check" && !settings) {
            const latest = await api("/notifications");
            if (!active()) return;
            settings = latest.config.telegram;
          }
          if (result.botUsername) tg.botUsername = result.botUsername;
          tg.webhookState = result.webhookState;
          Object.assign(tg, settings);
          fields.interactiveEnabled.checked = tg.interactiveEnabled;
          form.querySelector("[data-connection-status]").innerHTML =
            telegramStatus(tg);
          const activeHook = telegramConnected(tg);
          hookButton.dataset.connection = activeHook ? "remove" : "register";
          hookButton.textContent = activeHook
            ? "Отключить Webhook"
            : "Подключить Webhook";
          output.dataset.ok = String(result.ok);
          output.textContent = [
            result.detail || (result.ok ? "Готово" : "Ошибка подключения"),
            result.chatAccessible === false
              ? "Чат недоступен"
              : result.chatTitle,
          ]
            .filter(Boolean)
            .join(" · ");
        });
      };
    for (const button of tests)
      button.onclick = () => {
        const output = button.nextElementSibling;
        runRequest(output, async () => {
          const result = await api("/notifications/test", {
            channel: button.dataset.testChannel,
          });
          if (!active()) return;
          output.dataset.ok = String(result.ok);
          output.textContent = result.ok
            ? ["Доставлено", result.detail].filter(Boolean).join(" · ")
            : result.detail?.trim() || "Ошибка отправки";
          if (result.ok && tg && button.dataset.testChannel === "telegram") {
            const sent = result.log.find(
              (row) =>
                row.channel === "telegram" && row.ok && row.event === "test",
            );
            if (sent) tg.lastOutboundAt = sent.created;
            form.querySelector("[data-connection-status]").innerHTML =
              telegramStatus(tg);
          }
          log = result.log;
          host.querySelector("[data-log]").innerHTML = notificationLog(log);
        });
      };
  }
  try {
    const data = await api("/notifications");
    if (active()) draw(data);
  } catch (error) {
    if (active())
      loadingFailure(host, error, () => renderNotifications(revision));
  }
}

function renderSuppressions() {
  const reasons = {
    bounce: "Отказ доставки",
    unsubscribe: "Отписка",
    manual: "Вручную",
  };
  const filters = (key, labels) =>
    `<div class="stop-filters" role="group" aria-label="${key === "scope" ? "Тип" : "Причина"}">${Object.entries(
      labels,
    )
      .map(
        ([value, label]) =>
          `<button data-key="${key}" value="${value}" aria-pressed="${value === "all"}">${label} <span class="badge"></span></button>`,
      )
      .join("")}</div>`;
  shell(`<div class="top"><div><h1>Стоп-лист</h1><div class="hint">Заблокированные адреса и домены исключаются из всех кампаний</div></div><a href="/api/suppressions/export.csv" download>Скачать CSV</a></div>
<form class="panel stop-add"><label>Адреса или домены, по одному в строке<textarea required rows="2" placeholder="user@company.ru&#10;@competitor.ru"></textarea></label><label>Заметка (необязательно)<input placeholder="Просил не писать"></label><button class="primary">Добавить в стоп-лист</button><output role="alert"></output></form>
<section class="panel stop-list"><input type="search" placeholder="Поиск по адресу, домену или заметке" aria-label="Поиск по адресу, домену или заметке">${filters("scope", { all: "Все", email: "Адреса", domain: "Домены" })}${filters("reason", { all: "Все причины", ...reasons })}<div class="stop-results" aria-live="polite"></div></section>`);
  const form = root.querySelector(".stop-add"),
    list = root.querySelector(".stop-list"),
    results = list.querySelector(".stop-results"),
    search = list.querySelector("input");
  let revision = 0,
    timer;
  const query = { scope: "", reason: "", limit: 50, offset: 0 };
  function reload(delay = 0, offset = 0) {
    clearTimeout(timer);
    const token = ++revision;
    query.offset = offset;
    results.textContent = "Загружаем стоп-лист…";
    timer = setTimeout(async () => {
      if (!list.isConnected) return;
      try {
        const { items, total, counts } = await api(
          "/suppressions?" +
            new URLSearchParams({ ...query, q: search.value.trim() }),
        );
        if (token !== revision || !list.isConnected) return;
        if (!items.length && offset)
          return reload(0, Math.max(0, offset - query.limit));
        for (const b of list.querySelectorAll("[data-key]"))
          b.querySelector("span").textContent = counts[b.value];
        results.innerHTML = items.length
          ? `<table><thead><tr><th>Адрес или домен</th><th>Причина</th><th>Заметка</th><th>Дата добавления</th><th></th></tr></thead><tbody>${items.map((i) => `<tr><td>${escape(i.entry)} ${i.scope === "domain" ? '<span class="badge">Домен</span>' : ""}</td><td><span class="badge ${i.reason === "bounce" ? "failed" : ""}">${escape(reasons[i.reason] || i.reason)}</span></td><td>${escape(i.note || "")}</td><td>${i.created > 0 ? new Date(i.created).toLocaleDateString("ru-RU") : ""}</td><td><button data-remove="${escape(i.entry)}">Удалить</button></td></tr>`).join("")}</tbody></table>${total > query.limit ? `<div class="row"><button data-page="-1" ${offset ? "" : "disabled"}>Назад</button>${offset + 1}–${offset + items.length} из ${total}<button data-page="1" ${offset + items.length >= total ? "disabled" : ""}>Далее</button></div>` : ""}`
          : `<p class="hint">${search.value || query.reason || query.scope ? "Нет совпадений. Измените поиск или фильтры." : "Стоп-лист пуст. Добавьте адрес или домен выше."}</p>`;
      } catch (err) {
        if (token === revision)
          loadingFailure(results, err, () => reload(0, offset));
      }
    }, delay);
  }
  search.oninput = () => reload(250);
  list.onclick = action(async (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    const { key, remove, page } = b.dataset;
    if (key) {
      query[key] = b.value === "all" ? "" : b.value;
      for (const option of list.querySelectorAll("[data-key=" + key + "]"))
        option.setAttribute("aria-pressed", String(b === option));
      reload();
    } else if (page) reload(0, query.offset + Number(page) * query.limit);
    else if (
      remove &&
      confirm(
        "Удалить запись из стоп-листа? Правило блокировки будет снято (уже отписанные контакты и блокировки по домену не изменятся).",
      )
    ) {
      b.disabled = true;
      try {
        const result = await api(
          "/suppressions/" + encodeURIComponent(remove),
          undefined,
          "DELETE",
        );
        if (list.isConnected) {
          notice(result.removed ? "Запись удалена" : "Запись уже отсутствует");
          reload(0, query.offset);
        }
      } finally {
        b.disabled = false;
      }
    }
  });
  form.onsubmit = action(async (e) => {
    e.preventDefault();
    const [field, note, submit] = form.elements,
      output = form.querySelector("output");
    const entries = field.value
      .split(/[\n,;]+/)
      .map((x) => x.trim())
      .filter(Boolean);
    output.textContent = "";
    if (!entries.length) {
      output.textContent = "Введите адрес или домен с @";
      field.focus();
      return;
    }
    field.disabled = note.disabled = submit.disabled = true;
    try {
      const { added, skipped, invalid } = await api("/suppressions", {
        entries,
        note: note.value.trim(),
        reason: "manual",
      });
      if (!form.isConnected) return;
      field.value = invalid.join("\n");
      if (invalid.length)
        output.textContent =
          "Проверьте адреса и домены (@company.ru): " + invalid.join(", ");
      else note.value = "";
      notice(
        `Добавлено: ${added}. Пропущено: ${skipped}`,
        added ? "success" : "info",
      );
      reload();
    } finally {
      field.disabled = note.disabled = submit.disabled = false;
    }
  });
  reload();
}

function checkBadge(label, tone) {
  const color =
    {
      high: "sent",
      medium: "waiting",
      low: "failed",
      critical: "failed",
      error: "failed",
      warn: "waiting",
    }[tone] || "";
  return `<span class="badge ${color}">${escape(label)}</span>`;
}
function healthReport({
  counts: c,
  issues,
  checkedDns,
  checkedDomains,
  truncatedDomains,
}) {
  const labels = {
    suppressed: "В стоп-листе",
    role: "Ролевой адрес",
    no_mx: "Нет MX",
    null_mx: "Null MX",
    implicit_mx: "Без MX (есть A)",
    dns_unavailable: "DNS недоступен",
    invalid: "Некорректный адрес",
  };
  const summary = [
    checkBadge(
      "В стоп-листе: " + c.suppressed,
      c.suppressed ? "critical" : "idle",
    ),
    checkBadge("Ролевые: " + c.role, c.role ? "warn" : "idle"),
  ];
  if (checkedDns) {
    summary.push(
      checkBadge("Нет MX / Null MX: " + (c.noMx + c.nullMx), "idle"),
      checkBadge("Без MX (есть A): " + c.implicitMx, "idle"),
    );
    if (c.dnsUnavailable)
      summary.push(checkBadge("DNS недоступен: " + c.dnsUnavailable, "warn"));
    summary.push(
      "Проверено доменов: " +
        checkedDomains +
        (truncatedDomains ? " (частичная проверка)" : ""),
    );
  }
  return [
    summary.join(" "),
    issues
      .map(
        (i) =>
          `<p><strong>${escape(i.email)}</strong> ${i.flags.map((f) => checkBadge(labels[f] || f, i.severity)).join(" ")} ${escape(i.detail)}</p>`,
      )
      .join(""),
  ];
}
function sequenceReport(data) {
  const factors = (items) =>
    items
      .map(
        (f) =>
          `<p>${checkBadge(f.label + (f.delta ? ` (${f.delta > 0 ? "+" : ""}${f.delta})` : ""), f.severity)} ${escape(f.detail)}</p>`,
      )
      .join("");
  const score = (i) =>
    checkBadge(i.score == null ? "Нет оценки" : i.score + "%", i.level);
  const senders = data.senders
    .map(
      (m) =>
        `<p>${escape(m.email)} ${checkBadge(m.ok ? "Готов" : "Требует внимания", m.ok ? "high" : "critical")} ${escape(m.issues.join(", "))}</p>`,
    )
    .join("");
  return [
    score(data) + " " + escape(data.summary),
    senders +
      factors(data.factors) +
      data.steps
        .map(
          (s, i) =>
            `<p><strong>Шаг ${i + 1}</strong> ${score(s)} ${escape(s.subject)}</p>${factors(s.factors || [])}${Array.isArray(s.variants) ? s.variants.map((v) => `<p>${escape(v.label || "Вариант " + v.id)} ${score(v)} ${escape(v.subject)}</p>`).join("") : ""}`,
        )
        .join(""),
  ];
}
function mountCampaignCheck(anchor, health) {
  const campaign = current;
  const panel = document.createElement("section");
  panel.className = "panel campaign-audit";
  panel.innerHTML = `<div class="row"><strong>${health ? "Качество базы перед запуском" : "Доставляемость цепочки"}</strong><span role="status"></span><button type="button"></button></div><details hidden><summary>Подробнее</summary><div></div></details>`;
  anchor.before(panel);
  const status = panel.querySelector("[role=status]"),
    button = panel.querySelector("button"),
    details = panel.querySelector("details");
  let revision = 0,
    timer;
  function check(mx = false, delay = 0) {
    clearTimeout(timer);
    const token = ++revision;
    button.disabled = true;
    button.textContent = mx
      ? "Проверяем MX…"
      : health
        ? "Проверить MX доменов"
        : "Проверяем…";
    status.textContent = health && !mx ? "Загрузка…" : "";
    details.hidden = true;
    const valid = () =>
      panel.isConnected && token === revision && current?.id === campaign.id;
    timer = setTimeout(async () => {
      if (!valid()) return;
      try {
        const base = "/campaigns/" + encodeURIComponent(campaign.id);
        const data = health
          ? await api(base + "/leads-health?checkDns=" + Number(mx))
          : await api(base + "/deliverability", {
              steps: current.steps,
              mailboxes: current.mailboxIds,
            });
        if (!valid()) return;
        const [summary, body] = health
          ? healthReport(data)
          : sequenceReport(data);
        status.innerHTML = summary;
        details.querySelector("div").innerHTML = body;
        details.hidden = !body;
        button.textContent = health ? "Проверить MX доменов" : "Обновить";
        button.onclick = () => check(health);
      } catch (err) {
        if (!valid()) return;
        status.textContent = "Проверка недоступна. " + err.message;
        button.textContent = "Повторить";
        button.onclick = () => check(mx);
      } finally {
        if (valid()) button.disabled = false;
      }
    }, delay);
  }
  if (!health) {
    anchor.addEventListener("input", () => check(false, 600));
  }
  check();
}

let responderStatus = "all";
function funnelMarkup(f) {
  const percent = (value) => Math.min(100, Math.max(0, Number(value) || 0));
  const stages = [
    ["Отправлено", f.sent, f.sent > 0 ? 100 : 0, ""],
    [
      "Доставлено",
      f.delivered,
      f.sent > 0 ? percent((f.delivered / f.sent) * 100) : 0,
      `Отказы: ${f.bounced} (${f.bounceRate}%)`,
    ],
    ["Ответили", f.replied, percent(f.replyRate), ""],
    [
      "Тёплые лиды",
      f.warm,
      percent(f.warmRate),
      `Интересно: ${f.interested} · Созвон: ${f.call}`,
    ],
  ];
  return `<div class="analytics-section-head"><h2>Воронка ответов</h2>
    <div class="responder-tools" role="group" aria-label="Экспорт ответивших">
      <select aria-label="Статус ответивших">
        <option value="all">Все ответившие</option>
        <option value="warm">Только тёплые (Интересно + Созвон)</option>
        <option value="interested">Интересно</option>
        <option value="call">Созвон</option>
        <option value="later">Позже</option>
      </select>
      <a download data-format="csv">Экспорт CSV</a><a download data-format="xlsx">Экспорт XLSX</a>
    </div></div>
    ${stages
      .map(
        ([
          name,
          count,
          rate,
          note,
        ]) => `<div class="funnel-row"><span>${name}</span><strong>${escape(count)}</strong>
      <progress aria-hidden="true" max="100" value="${rate}"></progress>
      <span>${f.sent ? Math.round(rate * 10) / 10 + "%" : "—"}</span><small>${escape(note)}</small></div>`,
      )
      .join("")}`;
}

function mailboxHealthLabel(m) {
  if (m.blocked) return '<span class="box-blocked">Заблокирован</span>';
  if (!m.enabled) return "Выключен";
  if (!m.verified) return "Не проверен";
  if (new Date(m.pausedUntil) > new Date()) return "На паузе";
  return '<span class="box-active">Активен</span>';
}

function breakdownMarkup(rows, mailbox = false) {
  const title = mailbox ? "По почтовым ящикам" : "По кампаниям";
  const metrics = [
    ["Отправлено", "sent"],
    ["Отказы", "bounced", "bounceRate"],
    ["Ответы", "replied", "replyRate"],
    ["Тёплых", "warm", mailbox ? null : "warmRate"],
  ];
  return `<section class="panel breakdown"><h2>${title}</h2>${
    !rows.length
      ? '<p class="hint">За выбранный период данных нет.</p>'
      : `<table aria-label="${title}"><thead><tr><th>${mailbox ? "Ящик" : "Кампания"}</th><th>Статус</th>${metrics.map(([label]) => `<th>${label}</th>`).join("")}</tr></thead>
    <tbody>${rows
      .map(
        (
          r,
        ) => `<tr><td><button data-open-${mailbox ? "box" : "campaign"}="${escape(r.id)}">${escape(mailbox ? r.email : r.name)}</button></td>
    <td>${mailbox ? mailboxHealthLabel(r) : campaignBadge(r.status)}</td>
    ${metrics.map(([label, key, rate]) => `<td data-label="${label}">${escape(r[key])}${rate ? ` <span>(${escape(r[rate])}%)</span>` : ""}</td>`).join("")}</tr>`,
      )
      .join("")}</tbody></table>`
  }</section>`;
}

const mailboxReasonLabels = new Map([
  ["SPAM_RBL_BLOCK", "Спам-блокировка (RBL)"],
  ["POLICY_BLOCK", "Блокировка политикой провайдера"],
  ["AUTH_REQUIRED", "Ошибка авторизации"],
  ["RATE_LIMIT", "Временная пауза по лимиту"],
]);

function mailboxHealthErrors(m) {
  const messages = [m.blockedReason, m.lastError]
    .filter(Boolean)
    .map((reason) => mailboxReasonLabels.get(reason) || reason);
  return [...new Set(messages)]
    .map((message) => `<div class="box-blocked">${escape(message)}</div>`)
    .join("");
}

function healthMarkup({ status, worker, mailboxes: m }) {
  const stopped = worker?.running === false;
  const warning = stopped || status === "degraded" || m.blocked > 0;
  const issues = [];
  if (stopped) issues.push("Воркер остановлен");
  else if (worker?.stale) issues.push("Воркер задержался");
  if (m.blocked) issues.push("Заблокировано ящиков: " + m.blocked);
  if (status === "degraded" && worker?.lastError) issues.push(worker.lastError);
  const label = warning
    ? issues.join(" · ") || "Сервис работает с перебоями"
    : worker
      ? "Воркер активен · последний цикл " + date(worker.lastTickAt)
      : "Сервис работает";
  return `<span class="health-line ${warning ? "warning" : ""}">${escape(label)} · Ящиков активно: ${escape(m.active)}/${escape(m.total)}</span>`;
}

function mountAnalyticsExtras(params, revision) {
  const dashboard = root.querySelector(
    ".analytics-header + .outreach-analytics",
  );
  const currentScreen = () =>
    dashboard.isConnected && revision === screenRevision;
  const query = new URLSearchParams(params);
  query.delete("period");
  dashboard.querySelector(".analytics-overview").insertAdjacentHTML(
    "beforebegin",
    `
    <details class="panel system-health"><summary><span class="sr-only">Состояние системы и воркера. </span><span role="status">Проверяем состояние системы…</span></summary>
    <div class="health-list"></div><button disabled>Обновить статус</button></details>
    <section class="panel response-funnel">Загружаем воронку…</section>`,
  );
  const health = dashboard.querySelector(".system-health");
  const refresh = health.querySelector("button");
  const summary = health.querySelector("[role=status]");
  const list = health.querySelector(".health-list");
  async function loadHealth() {
    refresh.disabled = true;
    summary.textContent = "Проверяем состояние системы…";
    try {
      const data = await api("/system/health");
      if (!currentScreen()) return;
      summary.innerHTML = healthMarkup(data);
      list.innerHTML =
        data.mailboxesList
          .map(
            (
              m,
            ) => `<div><strong>${escape(m.email)}</strong> · ${mailboxHealthLabel(m)} · Синхронизация: ${escape(date(m.lastSyncAt))}
        ${mailboxHealthErrors(m)}</div>`,
          )
          .join("") || "Нет подключённых ящиков";
    } catch {
      if (!currentScreen()) return;
      summary.textContent = "Не удалось проверить состояние системы";
      list.replaceChildren();
    } finally {
      if (currentScreen()) refresh.disabled = false;
    }
  }
  refresh.onclick = loadHealth;
  void loadHealth();
  const funnel = dashboard.querySelector(".response-funnel");
  async function loadOverview() {
    funnel.textContent = "Загружаем воронку…";
    try {
      const data = await api("/analytics/overview?" + query);
      if (!currentScreen()) return;
      funnel.innerHTML = funnelMarkup(data.funnel);
      const select = funnel.querySelector("select");
      select.value = responderStatus;
      select.onchange = () => {
        responderStatus = select.value;
        const filters = new URLSearchParams(query);
        filters.set("status", responderStatus);
        for (const link of funnel.querySelectorAll("[data-format]"))
          link.href =
            "/api/analytics/responders." + link.dataset.format + "?" + filters;
      };
      select.onchange();
      dashboard
        .querySelector(".analytics-steps")
        .insertAdjacentHTML(
          "beforebegin",
          (query.get("campaign") ? "" : breakdownMarkup(data.byCampaign)) +
            breakdownMarkup(data.byMailbox, true),
        );
      for (const button of dashboard.querySelectorAll(".breakdown button")) {
        button.onclick = action(async () => {
          const hash = button.dataset.openBox ? "#mailboxes" : "";
          history.pushState(
            null,
            "",
            location.pathname + location.search + hash,
          );
          if (button.dataset.openCampaign)
            return openInboxCampaign(button.dataset.openCampaign);
          page = "mailboxes";
          detailTrail.length = 0;
          mailboxDetailId = button.dataset.openBox;
          mailboxDetailTab = "stats";
          await renderMailboxDetail();
        });
      }
    } catch {
      if (!currentScreen()) return;
      funnel.innerHTML =
        "Не удалось загрузить воронку и разбивку. <button>Повторить</button>";
      funnel.querySelector("button").onclick = loadOverview;
    }
  }
  void loadOverview();
}
