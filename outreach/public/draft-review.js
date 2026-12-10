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
