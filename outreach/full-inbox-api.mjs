import { requireValue } from "./core.mjs";

// Called only after the existing login and same-origin checks.
export async function handleFullInbox({
  path,
  method,
  url,
  data,
  send,
  res,
  store,
  gateway,
  worker,
  scoreDeliverability,
}) {
  if (!path.startsWith("/api/mailbox/")) return false;
  const inbox = store.fullInbox;
  if (
    ["/api/mailbox/chats", "/api/mailbox/conversations"].includes(path) &&
    method === "GET"
  ) {
    send(inbox.chats(Object.fromEntries(url.searchParams)));
    return true;
  }
  if (path === "/api/mailbox/messages" && method === "GET") {
    send(inbox.list(Object.fromEntries(url.searchParams)));
    return true;
  }
  const note = path.match(/^\/api\/mailbox\/conversations\/([^/]+)\/note$/);
  if (note && method === "PUT") {
    const saved = inbox.saveNote(decodeURIComponent(note[1]), data?.note);
    send(saved || { error: "Переписка не найдена" }, saved ? 200 : 404);
    return true;
  }
  const conversation =
    path.match(/^\/api\/mailbox\/conversations\/([^/]+)$/) ||
    path.match(/^\/api\/mailbox\/messages\/([^/]+)\/conversation$/);
  if (conversation && method === "GET") {
    const result = inbox.conversation(
      decodeURIComponent(conversation[1]),
      url.searchParams.get("mailboxId"),
    );
    send(result || { error: "Письмо не найдено" }, result ? 200 : 404);
    return true;
  }
  if (conversation && method === "POST") {
    send(
      inbox.changeChat(
        decodeURIComponent(conversation[1]),
        data.action,
        data.status,
      ),
    );
    return true;
  }
  const message = path.match(
    /^\/api\/mailbox\/messages\/([^/]+)(?:\/(action))?$/,
  );
  if (message) {
    const detail = inbox.get(message[1]);
    if (!detail) {
      send({ error: "Письмо не найдено" }, 404);
      return true;
    }
    if (method === "GET" && !message[2]) {
      send(detail);
      return true;
    }
    if (method === "POST" && message[2]) {
      const action = data.action;
      requireValue(
        [
          "read",
          "unread",
          "star",
          "unstar",
          "archive",
          "trash",
          "spam",
        ].includes(action),
        "Неизвестное действие с письмом",
      );
      const detached = store.mailbox(detail.mailboxId).detached;
      if (detached)
        requireValue(
          ["read", "unread", "star", "unstar"].includes(action),
          "Почта отключена: действия у провайдера недоступны. История остаётся доступной.",
        );
      if (detail.locations?.length && !detached) {
        const remoteAction = ["read", "unread"].includes(action)
          ? { read: action === "read" }
          : ["star", "unstar"].includes(action)
            ? { starred: action === "star" }
            : action;
        const result = await gateway.updateFullMessage(
          store.mailbox(detail.mailboxId, true),
          detail.locations,
          remoteAction,
        );
        for (const moved of result?.moves ||
          (result?.oldFolder ? [result] : []))
          inbox.relocate(detail.id, moved.oldFolder, moved.folder, moved);
      } else if (!detached)
        requireValue(
          ["read", "unread", "star", "unstar"].includes(action),
          "У письма нет доступного расположения у провайдера. Дождитесь синхронизации.",
        );
      if (["read", "unread"].includes(action))
        inbox.setLocalFlags(detail.id, { read: action === "read" });
      if (["star", "unstar"].includes(action))
        inbox.setLocalFlags(detail.id, { starred: action === "star" });
      send(inbox.get(detail.id));
      return true;
    }
  }
  const attachment = path.match(/^\/api\/mailbox\/attachments\/([^/]+)$/);
  if (attachment && method === "GET") {
    const asset = inbox.attachment(decodeURIComponent(attachment[1]));
    if (!asset) send({ error: "Вложение не найдено" }, 404);
    else {
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="attachment"; filename*=UTF-8''${encodeURIComponent(String(asset.name || "attachment").toWellFormed())}`,
      );
      send(Buffer.from(asset.data), 200, "application/octet-stream");
    }
    return true;
  }
  if (path === "/api/mailbox/drafts") {
    if (method === "GET") {
      send(inbox.drafts());
      return true;
    }
    if (method === "POST") {
      send(inbox.saveDraft(data), 201);
      return true;
    }
  }
  const draft = path.match(/^\/api\/mailbox\/drafts\/([^/]+)(?:\/delete)?$/);
  if (draft && ["POST", "DELETE"].includes(method)) {
    inbox.deleteDraft(draft[1]);
    send({ ok: true });
    return true;
  }
  if (path === "/api/mailbox/deliverability" && method === "POST") {
    requireValue(
      typeof scoreDeliverability === "function",
      "Оценка доставляемости недоступна",
    );
    const bodyText = String(data?.body || "");
    requireValue(bodyText.length <= 250000, "Текст письма слишком длинный");
    const result = await scoreDeliverability(store, {
      mailboxId: data?.mailboxId,
      to: Array.isArray(data?.to) ? data.to.slice(0, 50) : [],
      cc: Array.isArray(data?.cc) ? data.cc.slice(0, 50) : [],
      bcc: Array.isArray(data?.bcc) ? data.bcc.slice(0, 50) : [],
      subject: String(data?.subject || "").slice(0, 2000),
      body: bodyText,
      format: data?.format,
      attachments: Array.isArray(data?.attachments)
        ? data.attachments.slice(0, 30).map((item) => ({
            name: String(item?.name || "").slice(0, 255),
            size: Math.max(0, Number(item?.size) || 0),
            type: String(item?.type || "").slice(0, 100),
          }))
        : [],
    });
    send(result);
    return true;
  }
  const cancelScheduled = path.match(
    /^\/api\/mailbox\/scheduled\/([^/]+)\/cancel$/,
  );
  if (cancelScheduled && method === "POST") {
    send(inbox.cancelScheduled(cancelScheduled[1]));
    return true;
  }
  if (
    ["/api/mailbox/send", "/api/mailbox/schedule"].includes(path) &&
    method === "POST"
  ) {
    const schedule = path === "/api/mailbox/schedule";
    requireValue(
      schedule === (data.scheduledAt != null),
      "Укажите время для отложенной отправки",
    );
    send(await sendInboxMessage(store, worker, data));
    return true;
  }
  send({ error: "Метод не найден" }, 404);
  return true;
}

export async function sendInboxMessage(store, worker, data) {
  const inbox = store.fullInbox;
  const reserved = inbox.reserveOutgoing(data);
  if (data.scheduledAt == null && reserved.reservationFresh)
    await worker.deliver(reserved);
  return {
    ...store.message(reserved.id),
    sentCopyError: inbox.outgoing(reserved.id)?.sentCopyError || "",
    deliveryWarning: inbox.outgoing(reserved.id)?.deliveryWarning || "",
  };
}
