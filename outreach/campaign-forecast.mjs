const dayMs = 86400000;
const minutes = (value) =>
  Number(value.slice(0, 2)) * 60 + Number(value.slice(3));

// Estimate in scheduled working days, with separate bounds for sending capacity
// and the calendar delays on the longest outstanding sequence.
export function remainingWorkdays(campaign, groups, budgetFor, now) {
  if (campaign.status === "completed") return 0;
  if (
    campaign.status !== "active" ||
    campaign.attentionContacts ||
    !groups.length
  )
    return null;
  const schedule = campaign.schedule;
  const days = new Set(schedule.days);
  const start = minutes(schedule.start),
    end = minutes(schedule.end);
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: schedule.timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  function localTime(time) {
    const parts = Object.fromEntries(
      formatter.formatToParts(time).map((p) => [p.type, p.value]),
    );
    return {
      day: Date.UTC(+parts.year, +parts.month - 1, +parts.day) / dayMs,
      minute: Number(parts.hour) * 60 + Number(parts.minute),
    };
  }
  function nextWorkday(day) {
    while (!days.has((day + 4) % 7)) day++;
    return day;
  }
  const today = localTime(now);
  const first = nextWorkday(today.day + Number(today.minute >= end));
  const firstWindow =
    end - (first === today.day ? Math.max(today.minute, start) : start);
  let daily = 0,
    firstDay = 0;
  const capacity = new Map();
  for (const id of campaign.mailboxIds) {
    const budget = budgetFor(id);
    if (budget.nextAvailableAt === null || !budget.limit) continue;
    const interval = Math.max(schedule.interval, budget.intervalSeconds / 60);
    const full = Math.min(budget.limit, Math.ceil((end - start) / interval));
    const initial =
      first === today.day
        ? Math.min(budget.remaining, Math.ceil(firstWindow / interval))
        : full;
    capacity.set(id, { full, initial });
    daily += full;
    firstDay += initial;
  }
  if (!daily) return null;
  if (campaign.dailyLimit) {
    daily = Math.min(daily, campaign.dailyLimit);
    firstDay = Math.min(
      firstDay,
      first === today.day
        ? Math.max(0, campaign.dailyLimit - campaign.recentSends)
        : campaign.dailyLimit,
    );
  }
  const workdaysFor = (volume, full, initial) =>
    1 + Math.ceil(Math.max(0, volume - initial) / full);
  let volume = 0,
    last = first;
  const assigned = new Map();
  for (const group of groups) {
    const remaining = (campaign.delays.length - group.step) * group.contacts;
    volume += remaining;
    if (campaign.mailboxIds.includes(group.mailbox_id)) {
      if (!capacity.has(group.mailbox_id)) return null;
      assigned.set(
        group.mailbox_id,
        (assigned.get(group.mailbox_id) || 0) + remaining,
      );
    }
    const due = localTime(Math.max(now, group.latestDue));
    let date = nextWorkday(due.day + Number(due.minute >= end));
    for (const delay of campaign.delays.slice(group.step + 1))
      date = nextWorkday(date + delay);
    last = Math.max(last, date);
  }
  const span = last - first + 1;
  let delayDays = Math.floor(span / 7) * days.size;
  for (let i = 0; i < span % 7; i++)
    if (days.has((first + i + 4) % 7)) delayDays++;
  let estimate = Math.max(delayDays, workdaysFor(volume, daily, firstDay));
  for (const [id, count] of assigned) {
    const { full, initial } = capacity.get(id);
    estimate = Math.max(estimate, workdaysFor(count, full, initial));
  }
  return estimate;
}
