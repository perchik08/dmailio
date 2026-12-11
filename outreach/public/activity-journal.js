const actions = {
  sent: "Письмо отправлено",
  open: "Письмо открыто",
  reply: "Получен ответ",
  click: "Переход по ссылке",
  bounce: "Недоставка",
  failed: "Ошибка отправки",
  auto: "Автоответ",
  unknown: "Результат неизвестен",
  delivered: "Доставлено · есть ответ",
  no_open: "Открытие не зафиксировано",
};

// The placeholders use the same responsive panel/grid classes as the loaded views.
const shape = (width, height = 14) =>
  `<span class="sk-shape cmp-shape" style="width:${width};height:${height}px"></span>`;
const lineGroup = (...lines) =>
  `<div class="cmp-lines">${lines.join("")}</div>`;
const strip = (...items) => `<div class="cmp-strip">${items.join("")}</div>`;

function tablePreview(kind, rows = 4) {
  const widths = {
    list: ["76%", "72%", "35%", "40%", "56%", "62%", "58%", "32%", "46%"],
    leads: ["84%", "76%", "45%", "83%", "60%", "57%"],
    journal: ["72%", "78%", "66%", "83%"],
    steps: ["64%", "40%", "42%", "46%", "41%", "55%"],
    mapping: ["74%", "82%", "68%"],
  }[kind];
  const cells = widths.map((width) => shape(width)).join("");
  return `<div class="cmp-rows cmp-rows-${kind}"><div class="cmp-skel-head">${cells}</div>${Array.from({ length: rows }, () => `<div class="cmp-skel-row">${cells}</div>`).join("")}</div>`;
}

function campaignListPreview(campaigns) {
  const header = `<div class="top">${shape(campaigns?.length === 0 ? "132px" : "152px", 28)}${shape("174px", 45)}</div>`;
  if (campaigns?.length === 0)
    return `<div class="cmp-route">${header}<div class="empty"><h2>${shape("230px", 21)}</h2><p>${shape("min(400px, 90%)")}</p>${shape("135px")}</div></div>`;
  return `<div class="cmp-route">${header}
    <section class="outreach-campaigns panel"><header><div class="campaign-query">${shape("min(290px, 55%)", 46)}${shape("135px", 46)}${strip(shape("25px", 24), shape("25px", 24))}</div>${strip(shape("165px"), shape("42px", 42))}</header>
    ${tablePreview("list", Math.min(12, campaigns?.length ?? 4))}</section></div>`;
}

function leadResultsPreview() {
  return `<div class="cmp-leads"><div class="cmp-note">${lineGroup(shape("96%"), shape("81%"))}</div>${tablePreview("leads")}</div>`;
}

function detailPreview(draft) {
  return `<div class="cmp-route cmp-detail${draft ? " cmp-detail-draft" : ""}"><div class="top">${strip(shape("115px", 45), shape("170px", 26), shape("76px", 25))}${strip(...(draft ? [shape("138px", 14)] : []), shape("110px", 45), shape("93px", 45))}</div>
    <div class="cmp-strip cmp-progress">${shape("153px")}${shape("182px")}${shape("42px", 42)}${shape("182px")}</div>
    <div class="tabs">${["79px", "99px", "119px", "113px"].map((width) => shape(width, 24)).join("")}</div>
    <section class="panel cmp-import">${lineGroup(shape("167px", 20), shape("95%"), shape("82%"), shape("49%"))}${draft ? strip(shape("47%", 63), shape("47%", 44)) : ""}</section>
    <section class="panel"><div class="lead-toolbar">${shape("115px", 20)}${strip(shape("110px", 44), shape("260px", 44), shape("92px", 44))}</div>${leadResultsPreview()}</section></div>`;
}

function reportPreview() {
  const metrics = ["132px", "113px", "99px", "112px", "135px", "105px"];
  return `<div class="outreach-analytics cmp-report"><div class="panel analytics-history"><div class="analytics-section-head">
    ${lineGroup(shape("165px", 20), shape("221px"))}<div class="chart-tools">${shape("174px", 38)}${shape("118px", 38)}</div></div>
    <div class="chart-metrics">${metrics.map((w) => shape(w, 38)).join("")}</div>
    <div class="cmp-plot">${shape("100%", 224)}</div><div class="analytics-data">${shape("128px", 16)}</div></div>
    <div class="analytics-overview">${shape("73px", 21)}${shape("118px", 12)}</div>
    <div class="analytics-totals">${metrics
      .slice(0, 5)
      .map(
        () => `<div>${lineGroup(shape("77px", 13), shape("35px", 28))}</div>`,
      )
      .join("")}</div>
    <div class="panel analytics-steps"><div class="analytics-section-head">${shape("173px", 20)}${shape("195px")}</div>${tablePreview("steps", 2)}</div>
    <div class="panel analytics-events">${shape("161px", 20)}<div class="journal-filters">${metrics
      .slice(0, 3)
      .map(() => lineGroup(shape("86px", 13), shape("100%", 44)))
      .join("")}</div>${tablePreview("journal", 2)}</div></div>`;
}

export function campaignSkeleton(layout, campaigns) {
  switch (layout) {
    case "campaign-list":
      return campaignListPreview(campaigns);
    case "campaign-detail":
    case "campaign-detail-draft":
      return detailPreview(layout === "campaign-detail-draft");
    case "analytics":
      return `<div class="cmp-route"><div class="top analytics-header">${shape("141px", 27)}<div class="analytics-tools">${shape("38px", 38)}${shape("38px", 38)}${shape("135px", 38)}</div></div>${reportPreview()}</div>`;
    case "campaign-report":
      return reportPreview();
    case "campaign-leads":
      return leadResultsPreview();
    case "campaign-journal":
      return tablePreview("journal");
    case "campaign-import":
      return `<div>${shape("180px", 19)}${tablePreview("mapping", 3)}</div>`;
    case "campaign-preview":
      return lineGroup(shape("56%", 18), shape("88%"), shape("77%"));
    default:
      return null;
  }
}

export function registerJournal({ api, escape, deliveryNote, labels }) {
  customElements.define(
    "activity-journal",
    class extends HTMLElement {
      connectedCallback() {
        this.page = 1;
        this.revision = 0;
        const senders = JSON.parse(this.dataset.senders);
        this.innerHTML = `<div class="journal-filters">
        <label>Контакт<input type="search" placeholder="Имя или email" name="search"></label>
        <label>Отправитель<select name="sender"><option value="">Все отправители</option>${senders.map((s) => `<option value="${escape(s.id)}">${escape(s.email)}</option>`).join("")}</select></label>
        <label>Действие или статус<select name="action"><option value="">Все действия</option>${Object.entries(
          actions,
        )
          .map(([key, name]) => `<option value="${key}">${name}</option>`)
          .join("")}</select></label>
      </div><p class="hint journal-note">«Доставлено» подтверждаем ответом на письмо. Открытие фиксируется при загрузке пикселя.</p>
      <div class="journal-result" aria-live="polite"></div>
      <div class="journal-pages" hidden><button type="button" data-page="-1">Назад</button><span></span><button type="button" data-page="1">Далее</button></div>`;
        this.querySelector("input").oninput = () => {
          clearTimeout(this.timer);
          this.revision++;
          this.timer = setTimeout(() => this.load(1), 220);
        };
        this.onchange = ({ target }) => {
          if (target.matches("select")) this.load(1);
        };
        this.onclick = ({ target }) => {
          if (target.closest("[data-retry]")) this.load(this.page);
          const navigation = target.closest("[data-page]");
          if (navigation)
            this.load(this.page + Number(navigation.dataset.page));
        };
        this.load(1);
      }
      disconnectedCallback() {
        clearTimeout(this.timer);
        this.revision++;
      }
      async load(page) {
        clearTimeout(this.timer);
        const revision = ++this.revision;
        this.page = page;
        const params = new URLSearchParams({
          campaign: this.dataset.campaign,
          from: this.dataset.from,
          to: this.dataset.to,
          page,
        });
        for (const field of this.querySelectorAll("[name]"))
          params.set(field.name, field.value);
        const result = this.querySelector(".journal-result");
        const nav = this.querySelector(".journal-pages");
        result.setAttribute("aria-busy", "true");
        result.inert = true;
        nav.querySelectorAll("button").forEach((button) => {
          button.disabled = true;
        });
        if (!result.firstElementChild)
          result.innerHTML =
            '<screen-skeleton layout="campaign-journal"></screen-skeleton>';
        try {
          const data = await api("/analytics/journal?" + params);
          if (revision !== this.revision) return;
          result.innerHTML = data.events.length
            ? `<div class="table-scroll"><table><caption class="sr-only">Действия с письмами</caption>
          <thead><tr><th>Действие</th><th>Контакт</th><th>Время (UTC)</th><th>Отправитель</th></tr></thead>
          <tbody>${data.events.map((row) => this.row(row)).join("")}</tbody></table></div>`
            : '<p class="journal-empty">Событий по выбранным условиям нет.</p>';
          nav.hidden = page === 1 && !data.more;
          nav.querySelector("span").textContent = "Страница " + page;
          nav.firstElementChild.disabled = page === 1;
          nav.lastElementChild.disabled = !data.more;
        } catch (err) {
          if (revision === this.revision) {
            nav.hidden = true;
            result.innerHTML = `<p role="alert">${escape(err.message)} <button type="button" data-retry>Повторить</button></p>`;
          }
        } finally {
          if (revision === this.revision) {
            result.inert = false;
            result.removeAttribute("aria-busy");
          }
        }
      }
      row(r) {
        const note =
          r.action === "sent"
            ? [
                r.bounced
                  ? "Недоставка"
                  : r.delivered && "Доставлено · есть ответ",
                r.opened
                  ? "Открытие зафиксировано"
                  : "Открытие не зафиксировано",
              ]
                .filter(Boolean)
                .join(" · ")
            : "";
        const reconcile =
          r.action === "unknown"
            ? `<p><button data-resolve="${escape(r.id)}" data-outcome="sent">Подтвердить отправку</button> <button data-resolve="${escape(r.id)}" data-outcome="cancel">Остановить цепочку</button></p>`
            : "";
        const smtp = r.delivery
          ? `<details class="journal-evidence"><summary>Данные SMTP и копии</summary>${deliveryNote(r.delivery)}</details>`
          : "";
        return `<tr><td><span class="journal-action" data-kind="${escape(r.action)}">${escape(actions[r.action] || labels[r.action] || r.action)}</span>
        ${note ? `<small>${note}</small>` : ""}${r.error ? `<small>${escape(r.error)}</small>` : ""}${smtp}${reconcile}</td>
        <td>${escape(r.contact)}<small>${r.step ? "Письмо " + r.step + " · " : ""}${escape(r.subject)}</small></td>
        <td>${new Date(r.time).toLocaleString("ru-RU", { timeZone: "UTC", dateStyle: "short", timeStyle: "short" })}</td><td>${escape(r.sender)}</td></tr>`;
      }
    },
  );
}
