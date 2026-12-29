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
  function workdaysThrough(last) {
    const span = last - first + 1;
    let count = Math.floor(span / 7) * days.size;
    for (let i = 0; i < span % 7; i++)
      if (days.has((first + i + 4) % 7)) count++;
    return count;
  }
  const capacity = new Map();
  let earliest = Infinity;
  for (const id of campaign.mailboxIds) {
    const budget = budgetFor(id);
    if (budget.nextAvailableAt === null || !budget.limit) continue;
    const availableAt = Math.max(now, budget.nextAvailableAt ?? now);
    const ready = localTime(availableAt);
    const day = nextWorkday(ready.day + Number(ready.minute >= end));
    const firstWindow =
      end - (day === ready.day ? Math.max(ready.minute, start) : start);
    const interval = Math.max(schedule.interval, budget.intervalSeconds / 60);
    const full = Math.min(budget.limit, Math.ceil((end - start) / interval));
    const initial = Math.min(
      day === today.day ? budget.remaining : budget.limit,
      Math.ceil(firstWindow / interval),
    );
    capacity.set(id, {
      full,
      initial,
      availableAt,
      offset: workdaysThrough(day) - 1,
    });
    earliest = Math.min(earliest, availableAt);
  }
  if (!capacity.size) return null;

  // Senders can resume on different workdays. Between those days capacity
  // stays constant, so skip whole spans without simulating individual sends.
  function workdaysFor(volume, senders) {
    if (volume <= 0) return 0;
    const starts = Map.groupBy(senders, (sender) => sender.offset);
    const limit = campaign.dailyLimit || Infinity;
    let daily = 0,
      elapsed = 0;
    for (const offset of [...starts.keys()].sort((a, b) => a - b)) {
      const before = (offset - elapsed) * daily;
      if (volume <= before) return elapsed + Math.ceil(volume / daily);
      volume -= before;
      let slots = daily;
      for (const sender of starts.get(offset)) {
        slots += sender.initial;
        daily = Math.min(limit, daily + sender.full);
      }
      const recent =
        first === today.day && offset === 0 ? campaign.recentSends || 0 : 0;
      volume -= Math.min(slots, Math.max(0, limit - recent));
      elapsed = offset + 1;
      if (volume <= 0) return elapsed;
    }
    return elapsed + Math.ceil(volume / daily);
  }
  let volume = 0,
    last = first;
  const assigned = new Map(),
    domains = new Map();
  for (const group of groups) {
    const remaining = (campaign.delays.length - group.step) * group.contacts;
    volume += remaining;
    if (schedule.domainCap && group.domain)
      domains.set(
        group.domain,
        (domains.get(group.domain) || 0) + remaining - (group.sending || 0),
      );
    if (campaign.mailboxIds.includes(group.mailbox_id)) {
      if (!capacity.has(group.mailbox_id)) return null;
      assigned.set(
        group.mailbox_id,
        (assigned.get(group.mailbox_id) || 0) + remaining,
      );
    }
    const availableAt = capacity.get(group.mailbox_id)?.availableAt ?? earliest;
    const due = localTime(Math.max(availableAt, group.latestDue));
    let date = nextWorkday(due.day + Number(due.minute >= end));
    for (const delay of campaign.delays.slice(group.step + 1))
      date = nextWorkday(date + delay);
    last = Math.max(last, date);
  }
  let estimate = Math.max(
    workdaysThrough(last),
    workdaysFor(volume, capacity.values()),
  );
  for (const [id, count] of assigned) {
    estimate = Math.max(estimate, workdaysFor(count, [capacity.get(id)]));
  }
  for (const [domain, count] of domains) {
    const used =
      first === today.day
        ? Math.min(schedule.domainCap, campaign.domainUsage?.get(domain) || 0)
        : 0;
    estimate = Math.max(
      estimate,
      Math.ceil((count + used) / schedule.domainCap),
    );
  }
  return estimate;
}
