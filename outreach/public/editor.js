export function variableRange(text, key) {
  for (const match of text.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)) {
    if (match[1] === key)
      return { index: match.index, length: match[0].length };
  }
  return null;
}

const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );

// Keep the editor in flow while the tool below its toolbar changes height.
function changeEditorPanel(panel, tool, markup) {
  const fromHeight = panel.getBoundingClientRect().height;
  let fromOpacity = fromHeight ? Number(getComputedStyle(panel).opacity) : 0;
  if (tool && panel.dataset.panelTool && panel.dataset.panelTool !== tool) {
    fromOpacity = Math.min(fromOpacity, 0.6);
  }
  for (const animation of panel.getAnimations()) animation.cancel();
  panel.inert = !tool;
  panel.dataset.panelTool = tool;
  if (tool) panel.innerHTML = markup;
  for (const trigger of panel.parentElement.querySelectorAll(
    "[data-tool][aria-expanded]",
  )) {
    trigger.setAttribute(
      "aria-expanded",
      String(trigger.dataset.tool === tool),
    );
  }
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
    if (!tool) panel.replaceChildren();
    return;
  }
  const toHeight = tool ? panel.getBoundingClientRect().height : 0;
  const motion = panel.animate(
    [
      { height: fromHeight + "px", opacity: fromOpacity, overflow: "clip" },
      { height: toHeight + "px", opacity: tool ? 1 : 0, overflow: "clip" },
    ],
    { duration: tool ? 320 : 200, easing: "cubic-bezier(0.25, 0.65, 0.25, 1)" },
  );
  if (!tool)
    motion.onfinish = () => {
      if (panel.inert && !panel.dataset.panelTool) panel.replaceChildren();
    };
}

export function closeEditorPanel(panel, restoreFocus = true) {
  const tool = panel?.dataset.panelTool;
  if (!tool) return false;
  if (restoreFocus)
    panel.parentElement
      .querySelector(`[data-tool="${tool}"]`)
      .focus({ preventScroll: true });
  changeEditorPanel(panel, "", "");
  return true;
}

// Keep the existing textarea as the form value. Rich HTML uses the existing
// Markdown transport so old drafts stay readable without a data migration.
export function mountEditor(
  area,
  {
    api,
    notify,
    format = "markdown",
    onFormat = () => {},
    disabled = false,
    inbox = false,
    onBusy = () => {},
    signature = false,
    includeSignature = true,
    onSignature = () => {},
  },
) {
  const editorLabel =
    area.getAttribute("aria-label") ||
    area.previousElementSibling?.textContent?.trim() ||
    "Текст письма";
  const Quill = window.Quill;
  if (!Quill) throw new Error("Не удалось загрузить редактор писем");
  const Font = Quill.import("attributors/style/font");
  Font.whitelist = [
    "Arial",
    "Verdana",
    "Tahoma",
    "Georgia",
    "Times New Roman",
    "Courier New",
  ];
  Quill.register(Font, true);
  const Size = Quill.import("attributors/style/size");
  Size.whitelist = ["12px", "14px", "16px", "18px", "24px"];
  Quill.register(Size, true);
  Quill.register(Quill.import("attributors/style/align"), true);
  const tools = document.createElement("div");
  tools.className = "compose-tools";
  tools.innerHTML = `<div class="compose-toolbar" role="toolbar" aria-label="Оформление текста">
    <span class="ql-formats"><button type="button" data-tool="undo" title="Отменить" aria-label="Отменить">↶</button><button type="button" data-tool="redo" title="Повторить" aria-label="Повторить">↷</button></span>
    <span class="ql-formats"><button type="button" class="ql-bold" title="Жирный" aria-label="Жирный"></button><button type="button" class="ql-italic" title="Курсив" aria-label="Курсив"></button><button type="button" class="ql-underline" title="Подчёркнутый" aria-label="Подчёркнутый"></button><button type="button" class="ql-strike" title="Зачёркнутый" aria-label="Зачёркнутый"></button></span>
    <span class="ql-formats"><select class="ql-font" title="Шрифт" aria-label="Шрифт">${Font.whitelist.map((name) => `<option value="${name}" ${name === "Arial" ? "selected" : ""}>${name}</option>`).join("")}</select><select class="ql-size" title="Размер" aria-label="Размер"><option value="12px">12</option><option value="14px" selected>14</option><option value="16px">16</option><option value="18px">18</option><option value="24px">24</option></select>${inbox ? '<select class="ql-header" title="Стиль абзаца" aria-label="Стиль абзаца"><option selected>Текст</option><option value="1">Заголовок 1</option><option value="2">Заголовок 2</option><option value="3">Заголовок 3</option></select>' : ""}</span>
    <span class="ql-formats"><select class="ql-background" title="Цвет выделения" aria-label="Цвет выделения"></select><select class="ql-color" title="Цвет текста" aria-label="Цвет текста"></select><button type="button" class="ql-clean" title="Очистить оформление" aria-label="Очистить оформление"></button></span>
    <span class="ql-formats"><button type="button" data-tool="emoji" title="Эмодзи" aria-label="Эмодзи">☺</button><button type="button" data-tool="link" title="Вставить ссылку" aria-label="Вставить ссылку">🔗</button><button type="button" data-tool="unlink" title="Удалить ссылку" aria-label="Удалить ссылку">⌫</button><button type="button" data-tool="image" title="Вставить картинку" aria-label="Вставить картинку"></button><button type="button" class="ql-blockquote" title="Цитата" aria-label="Цитата"></button></span>
    <span class="ql-formats"><select class="ql-align" title="Выравнивание" aria-label="Выравнивание"></select><button type="button" class="ql-list" value="bullet" title="Маркированный список" aria-label="Маркированный список"></button><button type="button" class="ql-list" value="ordered" title="Нумерованный список" aria-label="Нумерованный список"></button></span>
    <span class="ql-formats"><button type="button" data-tool="md" title="Загрузить Markdown" aria-label="Загрузить Markdown">MD</button></span>
  </div><div data-insert-panel></div><input data-md type="file" accept=".md,.markdown,text/markdown,text/plain" hidden><input data-image type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden>${signature ? `<label class="check"><input data-signature type="checkbox" ${includeSignature ? "checked" : ""} ${disabled ? "disabled" : ""}>Добавлять подпись отправителя</label>` : ""}`;
  area.before(tools);
  tools.querySelector('[data-tool="link"]').innerHTML =
    Quill.import("ui/icons").link;
  tools.querySelector('[data-tool="image"]').innerHTML =
    Quill.import("ui/icons").image;
  const host = document.createElement("div");
  host.className = "rich-editor";
  area.after(host);
  const signatureInput = tools.querySelector("[data-signature]");
  const signatureLabel = signatureInput?.closest("label");
  if (signatureLabel) host.after(signatureLabel);
  area.classList.add("rich-source");
  area.removeAttribute("required");
  const quill = new Quill(host, {
    theme: "snow",
    modules: {
      toolbar: tools.querySelector(".compose-toolbar"),
      history: { delay: 500, maxStack: 100 },
    },
    placeholder: area.placeholder || "Введите текст письма…",
    readOnly: disabled,
  });
  quill.root.setAttribute("aria-label", editorLabel);
  quill.root.setAttribute("role", "textbox");
  quill.root.setAttribute("aria-multiline", "true");
  tools.inert = disabled;
  for (const picker of tools.querySelectorAll(".ql-picker")) {
    picker
      .querySelector(".ql-picker-label")
      .setAttribute("aria-label", picker.title);
    for (const item of picker.querySelectorAll(".ql-picker-item")) {
      const alignment = {
        center: "По центру",
        right: "По правому краю",
        justify: "По ширине",
      };
      const name = picker.classList.contains("ql-align")
        ? alignment[item.dataset.value] || "По левому краю"
        : item.dataset.label || item.dataset.value;
      if (name) item.setAttribute("aria-label", name);
    }
  }
  if (disabled)
    tools.querySelectorAll("button,select").forEach((el) => {
      el.disabled = true;
    });
  const panel = tools.querySelector("[data-insert-panel]");
  for (const tool of ["link", "image", "emoji"]) {
    tools
      .querySelector(`[data-tool="${tool}"]`)
      .setAttribute("aria-expanded", "false");
  }
  let loading = false,
    edited = false;
  const sync = () => {
    if (loading) return;
    edited = true;
    const hasContent = quill
      .getContents()
      .ops.some((op) => typeof op.insert !== "string" || op.insert.trim());
    area.value = hasContent
      ? quill.getSemanticHTML().replace(/&nbsp;|\u00a0/g, " ")
      : "";
    format = "markdown";
    onFormat(format);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  };
  quill.on("text-change", sync);
  const render = (body, bodyFormat) =>
    api("/content/preview", {
      body,
      format: bodyFormat,
      includeSignature: false,
    });
  let readOnly = disabled;
  const documents = new WeakMap();
  let initialRender;
  if (inbox && area.value && format === "plain") {
    quill.setText(area.value, "silent");
    quill.history.clear();
  } else if (area.value) {
    if (inbox) {
      loading = true;
      quill.disable();
      tools.inert = true;
      host.setAttribute("aria-busy", "true");
    }
    initialRender = render(area.value, format)
      .then((p) => {
        if (!host.isConnected || edited) return;
        loading = true;
        const contents = quill.clipboard.convert({
          html: p.html || "",
          text: "",
        });
        quill.setContents(contents, "silent");
        quill.history.clear();
        loading = false;
      })
      .catch((e) => {
        if (inbox && host.isConnected) quill.setText(area.value, "silent");
        notify(e.message);
      })
      .finally(() => {
        loading = false;
        if (inbox) {
          host.removeAttribute("aria-busy");
          quill.enable(!readOnly);
          tools.inert = readOnly;
        }
      });
  }
  const safe = (fn) => async (e) => {
    try {
      await fn(e);
    } catch (err) {
      notify(err.message);
    }
  };
  const insert = (value, embed = null, savedRange = null) => {
    const range = savedRange ||
      quill.getSelection(true) || { index: quill.getLength() - 1, length: 0 };
    const Delta = Quill.import("delta");
    const attributes = quill.getContents(range.index, 1).ops[0]?.attributes;
    const content = embed ? { [embed]: value } : value;
    quill.history.cutoff();
    quill.updateContents(
      new Delta()
        .retain(range.index)
        .delete(range.length)
        .insert(content, attributes),
      "user",
    );
    quill.history.cutoff();
    quill.setSelection(range.index + (embed ? 1 : value.length), 0);
  };
  const openInsert = (kind, clickedLink = null) => {
    const image = kind === "image";
    quill.focus({ preventScroll: true });
    const selected = quill.getSelection() || {
      index: quill.getLength() - 1,
      length: 0,
    };
    const [leaf] = quill.getLeaf(selected.index);
    const anchor =
      clickedLink || (!image && leaf?.domNode?.parentElement?.closest("a"));
    if (anchor && (clickedLink || !selected.length)) {
      selected.index = quill.getIndex(Quill.find(anchor));
      selected.length = anchor.textContent.length;
    }
    const caption = selected.length
      ? quill.getText(selected.index, selected.length)
      : "";
    changeEditorPanel(
      panel,
      kind,
      `<div class="insert-panel"><label>${image ? "Описание картинки" : "Текст ссылки"}<input data-caption value="${esc(caption)}" placeholder="${image ? "Логотип" : "Telegram"}"></label><label>${image ? "HTTPS-ссылка на картинку" : "Адрес ссылки"}<input data-url placeholder="https://${image ? "example.com/logo.png" : "t.me/username"}"></label><button type="button" data-confirm>Вставить</button>${image ? '<button type="button" data-upload>Загрузить с компьютера</button>' : ""}<button type="button" data-cancel>Закрыть</button></div>`,
    );
    const urlInput = panel.querySelector("[data-url]");
    if (anchor) urlInput.defaultValue = anchor.getAttribute("href") || "";
    urlInput.focus({ preventScroll: true });
    panel.onkeydown = (event) => {
      if (event.key === "Enter" && event.target.tagName === "INPUT") {
        event.preventDefault();
        panel.querySelector("[data-confirm]").click();
      }
    };
    const put = (url) => {
      const label =
        panel.querySelector("[data-caption]").value.trim() ||
        (image ? "Изображение" : url);
      if (image) {
        const range = selected;
        if (range.length) quill.deleteText(range.index, range.length, "user");
        quill.insertEmbed(range.index, "image", url, "user");
        quill.formatText(range.index, 1, "alt", label, "user");
        quill.setSelection(range.index + 1, 0);
      } else {
        quill.deleteText(selected.index, selected.length, "user");
        quill.insertText(selected.index, label, { link: url }, "user");
        quill.setSelection(selected.index + label.length, 0);
      }
      closeEditorPanel(panel, false);
      sync();
    };
    panel.querySelector("[data-confirm]").onclick = safe(() => {
      const url = panel.querySelector("[data-url]").value.trim();
      if (!(image ? /^https:\/\//i : /^(https?:\/\/|mailto:|tel:)/i).test(url))
        throw new Error(
          image
            ? "Нужна HTTPS-ссылка"
            : "Нужна ссылка https://, mailto: или tel:",
        );
      put(url);
    });
    panel.querySelector("[data-cancel]").onclick = () =>
      closeEditorPanel(panel);
    if (image)
      panel.querySelector("[data-upload]").onclick = () =>
        tools.querySelector("[data-image]").click();
    tools.querySelector("[data-image]").onchange = safe(async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      e.target.value = "";
      const caption = panel.querySelector("[data-caption]");
      await uploadImages(async () => {
        const url = await upload(file);
        if (host.isConnected && !panel.inert && panel.contains(caption))
          put(url);
      });
    });
  };
  async function upload(file) {
    if (file.size > 2_000_000) throw new Error("Картинка: максимум 2 МБ");
    const data = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.onerror = () => reject(new Error("Не удалось прочитать картинку"));
      reader.readAsDataURL(file);
    });
    return (await api("/images", { base64: data, mime: file.type })).url;
  }
  let pendingUploads = 0;
  async function uploadImages(action) {
    pendingUploads++;
    onBusy(true);
    try {
      await action();
    } finally {
      onBusy(--pendingUploads > 0);
    }
  }
  if (inbox) {
    const uploader = quill.getModule("uploader");
    uploader.options.mimetypes = [
      "image/png",
      "image/jpeg",
      "image/gif",
      "image/webp",
    ];
    uploader.options.handler = (range, files) =>
      uploadImages(async () => {
        const urls = await Promise.all(files.map(upload));
        if (!host.isConnected) return;
        for (const [offset, url] of urls.entries())
          insert(url, "image", {
            index: range.index + offset,
            length: offset ? 0 : range.length,
          });
      }).catch((err) => notify(err.message));
    quill.root.addEventListener("click", (event) => {
      const link = event.target.closest("a");
      if (link && quill.isEnabled()) {
        event.preventDefault();
        openInsert("link", link);
      }
    });
  }
  tools.querySelectorAll("[data-tool]").forEach(
    (button) =>
      (button.onclick = safe(() => {
        if (disabled) return;
        const kind = button.dataset.tool;
        if (kind === "link" && panel.dataset.panelTool === "link") {
          const fields = Array.from(panel.querySelectorAll("input"));
          if (fields.every((field) => field.value === field.defaultValue))
            closeEditorPanel(panel);
          return;
        }
        if (kind === "undo") quill.history.undo();
        if (kind === "redo") quill.history.redo();
        if (kind === "link" || kind === "image") openInsert(kind);
        if (kind === "unlink") {
          const range = quill.getSelection(true);
          if (range)
            quill.formatText(
              range.index,
              range.length || 1,
              "link",
              false,
              "user",
            );
        }
        if (kind === "emoji") {
          quill.focus({ preventScroll: true });
          const range = quill.getSelection();
          changeEditorPanel(
            panel,
            kind,
            `<div class="emoji-panel" role="group" aria-label="Эмодзи">${["🙂", "😊", "👋", "👍", "❤️", "✨", "🎉", "📩"].map((s) => `<button type="button" data-emoji="${s}">${s}</button>`).join("")}</div>`,
          );
          panel.querySelector("[data-emoji]").focus({ preventScroll: true });
          panel.querySelectorAll("[data-emoji]").forEach(
            (b) =>
              (b.onclick = () => {
                insert(b.dataset.emoji, null, range);
                closeEditorPanel(panel, false);
              }),
          );
        }
        if (kind === "md") {
          const input = tools.querySelector("[data-md]");
          input.value = "";
          input.click();
        }
      })),
  );
  tools.querySelector("[data-md]").onchange = safe(async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    if (file.size > 100000) throw new Error("Markdown-файл: максимум 100 КБ");
    if (
      area.value.trim() &&
      !confirm("Заменить текущий текст содержимым Markdown-файла?")
    )
      return;
    const body = (await file.text()).replace(/^\uFEFF/, "");
    const result = await render(body, "markdown");
    quill.clipboard.dangerouslyPasteHTML(result.html || "", "user");
    sync();
    notify("Markdown загружен. Проверьте оформление и сохраните изменения.");
  });
  signatureInput?.addEventListener("change", (e) =>
    onSignature(e.target.checked),
  );
  return {
    insertText: (value) => insert(value),
    findVariable(key) {
      // Quill counts each embedded image as one position in its document.
      const text = quill
        .getContents()
        .ops.map(({ insert }) =>
          typeof insert === "string" ? insert : "\uFFFC",
        )
        .join("");
      const range = variableRange(text, key);
      return (
        range && (() => quill.setSelection(range.index, range.length, "user"))
      );
    },
    setContent: async (body, bodyFormat = "markdown") => {
      const result = await render(body, bodyFormat);
      quill.clipboard.dangerouslyPasteHTML(result.html || "", "user");
      sync();
    },
    // Keep at most one Quill document per variant, with independent undo boundaries.
    async switchDocument(from, to) {
      await initialRender;
      if (!host.isConnected) return;
      documents.set(from, quill.getContents());
      let contents = documents.get(to);
      const nextFormat = to.format || "markdown";
      if (!contents && to.body === area.value && nextFormat === format)
        contents = documents.get(from);
      if (!contents && to.body) {
        const result = await render(to.body, nextFormat);
        if (!host.isConnected) return;
        contents = quill.clipboard.convert({
          html: result.html || "",
          text: "",
        });
      }
      closeEditorPanel(panel, false);
      if (contents !== documents.get(from))
        quill.setContents(contents || [], "silent");
      quill.history.clear();
      area.value = to.body;
      format = nextFormat;
    },
    getFormat: () => format,
    setDisabled: (value) => {
      readOnly = value;
      tools.inert = value || loading;
      quill.enable(!value && !loading);
    },
    focus: () => quill.focus(),
  };
}
