import { SVG_ICONS, createIconSpan, el } from "./dom-utils.js";
import {
  OTP_BADGE_RE,
  buildPreviewUrl,
  formatMailDate,
  parseSenderInfo,
} from "./mail-client.js";

const PREVIEW_SKELETON_WIDTHS = ["w-72", "w-92", "w-84", "w-58"];

export function createInboxView(dom, { splitMedia }) {
  let activeFrame = null;
  let activeFrameOwner = null;
  let inboxState = null;
  let lastFocusedTrigger = null;
  let suppressFocusRestore = false;
  let lastInboxEmptyMessage = null;

  const isDesktopSplit = () => Boolean(splitMedia?.matches);

  function detachPreviewFrame(owner = null) {
    if (!activeFrame || (owner && activeFrameOwner !== owner)) return;
    activeFrame.src = "about:blank";
    activeFrame = null;
    activeFrameOwner = null;
  }

  function closeInboxReader({ restoreFocus = false } = {}) {
    detachPreviewFrame(restoreFocus ? "dialog" : null);
    if (dom.inboxReader.open) {
      suppressFocusRestore = !restoreFocus;
      dom.inboxReader.close();
    } else {
      suppressFocusRestore = false;
    }
    if (dom.inboxReader.children.length) {
      dom.inboxReader.replaceChildren();
    }
  }

  function resetInbox({ clearPanel = false, hidePanel = false } = {}) {
    inboxState = null;
    lastFocusedTrigger = null;
    lastInboxEmptyMessage = null;
    detachPreviewFrame();
    closeInboxReader({ restoreFocus: false });
    if (clearPanel && dom.inboxPanel.children.length) {
      dom.inboxPanel.replaceChildren();
    }
    if (hidePanel) {
      dom.inboxPanel.hidden = true;
    }
  }

  function renderDetailIdle(detailPane) {
    detailPane.replaceChildren(
      el(
        "div",
        { className: "inbox-detail-empty" },
        createIconSpan("mailOpen", "inbox-empty-icon"),
        el("p", { className: "inbox-detail-empty-title", text: "Chọn thư để xem nội dung." }),
      ),
    );
  }

  function createPreviewContent(email, target, mailToken, subjectText, owner) {
    detachPreviewFrame();

    const skeletonGroup = el(
      "div",
      { className: "preview-skeleton-lines", attrs: { "aria-hidden": "true" } },
      ...PREVIEW_SKELETON_WIDTHS.map((w) => el("span", { className: `preview-skeleton-line ${w}` })),
    );

    const loader = el(
      "div",
      { className: "preview-loader", attrs: { role: "status", "aria-live": "polite" } },
      skeletonGroup,
      el("p", { className: "preview-loader-text", text: "Đang tải thư…" }),
    );

    const content = el("div", { className: "inbox-reader-content", attrs: { "aria-busy": "true" } });
    const frame = el("iframe", {
      className: "inbox-preview-frame",
      title: subjectText,
      attrs: { sandbox: "allow-popups allow-popups-to-escape-sandbox" },
    });
    frame.dataset.loading = "true";
    frame.addEventListener("load", () => {
      if (frame !== activeFrame) return;
      delete frame.dataset.loading;
      content.setAttribute("aria-busy", "false");
      loader.classList.add("is-done");
    }, { once: true });
    frame.referrerPolicy = "no-referrer";
    frame.src = buildPreviewUrl({ target, messageId: email.id, mailToken });
    activeFrame = frame;
    activeFrameOwner = owner;

    content.append(loader, frame);
    return content;
  }

  function buildReaderParts(email, target, mailToken, onCopyOtp, { isDialog }) {
    const subjectText = email.subject || "(Không có tiêu đề)";
    const actions = el("div", { className: "inbox-reader-actions" });

    let focusTarget = null;
    let expandBtn = null;
    if (typeof email.otp === "string" && OTP_BADGE_RE.test(email.otp)) {
      const copyBtn = el(
        "button",
        {
          type: "button",
          className: "inbox-modal-otp",
          onClick: () => { void onCopyOtp(email.otp); },
        },
        createIconSpan("copy", "btn-icon"),
        el("span", { text: `Sao chép ${email.otp}` }),
      );
      actions.append(copyBtn);
      focusTarget = copyBtn;
    }

    if (isDialog) {
      const closeBtn = el("button", {
        type: "button",
        className: "inbox-close",
        attrs: { "aria-label": "Đóng", title: "Đóng" },
        html: SVG_ICONS.close,
        onClick: () => closeInboxReader({ restoreFocus: true }),
      });
      actions.append(closeBtn);
      if (!focusTarget) focusTarget = closeBtn;
    } else {
      expandBtn = el("button", {
        type: "button",
        className: "inbox-expand",
        attrs: { "aria-label": "Mở rộng cửa sổ đọc thư", title: "Mở rộng" },
        html: SVG_ICONS.expand,
        onClick: () => {
          lastFocusedTrigger = expandBtn;
          openInboxReader(email, target, mailToken, onCopyOtp, expandBtn);
        },
      });
      actions.append(expandBtn);
    }

    const titleBar = el(
      "div",
      { className: "inbox-reader-title" },
      el("h2", { id: isDialog ? "inboxReaderSubject" : "inboxDetailSubject", text: subjectText }),
      actions,
    );

    const senderInfo = parseSenderInfo(email.from);
    const formatted = formatMailDate(email, true);
    const meta = el(
      "div",
      { className: "inbox-reader-meta" },
      el("span", { className: "inbox-reader-avatar", attrs: { "aria-hidden": "true" }, text: senderInfo.initial }),
      el(
        "div",
        { className: "inbox-reader-addresses" },
        el(
          "p",
          { className: "inbox-sender" },
          el("strong", { text: senderInfo.name }),
          senderInfo.address ? el("span", { text: senderInfo.address }) : null,
        ),
        el("p", { className: "inbox-recipient", text: `Đến: ${target}` }),
      ),
      el("time", {
        className: "inbox-date",
        dateTime: formatted.text ? formatted.iso : "",
        text: formatted.text || "",
      }),
    );

    const header = el("header", { className: "inbox-reader-header" }, titleBar, meta);
    const content = createPreviewContent(email, target, mailToken, subjectText, isDialog ? "dialog" : "detail");
    return { header, content, focusTarget, expandBtn };
  }

  function mountDetailPane(email) {
    if (!inboxState?.detailPane) return;
    const { target, mailToken, onCopyOtp, detailPane } = inboxState;
    const { header, content, expandBtn } = buildReaderParts(email, target, mailToken, onCopyOtp, { isDialog: false });
    inboxState.expandBtn = expandBtn;
    detailPane.replaceChildren(header, content);
  }

  function openInboxReader(email, target, mailToken, onCopyOtp, triggerEl = null) {
    if (triggerEl) lastFocusedTrigger = triggerEl;
    const { header, content, focusTarget } = buildReaderParts(email, target, mailToken, onCopyOtp, { isDialog: true });
    dom.inboxReader.replaceChildren(header, content);
    if (typeof dom.inboxReader.showModal === "function") {
      dom.inboxReader.showModal();
    }
    focusTarget?.focus?.();
  }

  function syncRowAriaForViewport() {
    if (!inboxState) return;
    const desktop = isDesktopSplit();
    for (const row of inboxState.rows) {
      if (desktop) {
        row.setAttribute("aria-controls", "inboxDetailPane");
        row.removeAttribute("aria-haspopup");
      } else {
        row.setAttribute("aria-controls", "inboxReader");
        row.setAttribute("aria-haspopup", "dialog");
      }
    }
  }

  function renderInboxEmpty(message) {
    if (
      inboxState === null
      && !activeFrame
      && !dom.inboxReader.open
      && !dom.inboxPanel.hidden
      && lastInboxEmptyMessage === message
    ) {
      return;
    }
    resetInbox({ clearPanel: true });
    dom.inboxPanel.append(
      el(
        "div",
        { className: "inbox-header-bar" },
        el("span", { className: "inbox-header-title", text: "Hộp thư đến" }),
        el("span", { className: "inbox-count", text: "0 thư" }),
      ),
      el(
        "div",
        { className: "inbox-empty" },
        createIconSpan("mailOpen", "inbox-empty-icon"),
        el("p", { className: "inbox-empty-title", text: message }),
      ),
    );
    dom.inboxPanel.hidden = false;
    lastInboxEmptyMessage = message;
  }

  function renderInboxLoading() {
    resetInbox({ clearPanel: true });
    const skeletonList = el("div", {
      className: "inbox-skeleton-list",
      attrs: { role: "status", "aria-label": "Đang tải hộp thư Microsoft" },
    });
    for (let i = 0; i < 5; i += 1) {
      skeletonList.append(
        el(
          "div",
          { className: "inbox-skeleton-row", attrs: { "aria-hidden": "true" } },
          el(
            "div",
            { className: "inbox-skeleton-top" },
            el("span", { className: "skeleton-bar w-34" }),
            el("span", { className: "skeleton-bar w-14" }),
          ),
          el("span", { className: "skeleton-bar w-68" }),
          el("span", { className: "skeleton-bar w-88" }),
        ),
      );
    }
    dom.inboxPanel.append(
      el(
        "div",
        { className: "inbox-header-bar" },
        el("span", { className: "inbox-header-title", text: "Hộp thư đến" }),
        el("span", { className: "inbox-count", text: "Đang tải…" }),
      ),
      skeletonList,
    );
    dom.inboxPanel.hidden = false;
  }

  function renderInbox({ emails, target, mailToken = "", onCopyOtp }) {
    resetInbox({ clearPanel: true });

    const header = el(
      "div",
      { className: "inbox-header-bar" },
      el(
        "div",
        { className: "inbox-header-main" },
        el("span", { className: "inbox-header-title", text: "Hộp thư đến" }),
        target ? el("span", { className: "inbox-target-label", text: target }) : null,
        el("span", { className: "inbox-stale-label", text: "Dữ liệu cũ" }),
      ),
      el("span", { className: "inbox-count", text: `${emails.length} thư` }),
    );

    const detailPane = el("section", {
      id: "inboxDetailPane",
      className: "inbox-detail-pane",
      attrs: { "aria-label": "Nội dung thư đã chọn" },
    });
    renderDetailIdle(detailPane);

    const rows = [];
    const state = {
      emails,
      target,
      mailToken,
      onCopyOtp,
      detailPane,
      rows,
      activeRow: null,
      expandBtn: null,
      selectedEmail: null,
    };
    inboxState = state;

    const fragment = document.createDocumentFragment();
    const desktopInitial = isDesktopSplit();

    for (const email of emails) {
      const unreadLabel = el("span", { className: "sr-only", text: "Chưa đọc: " });
      const senderInfo = parseSenderInfo(email.from);
      const formatted = formatMailDate(email, false);
      const hasOtp = typeof email.otp === "string" && OTP_BADGE_RE.test(email.otp);
      const snippetText = typeof email.snippet === "string" ? email.snippet.trim() : "";

      const row = el(
        "button",
        {
          type: "button",
          className: "inbox-row",
          attrs: desktopInitial
            ? { "aria-controls": "inboxDetailPane" }
            : { "aria-controls": "inboxReader", "aria-haspopup": "dialog" },
        },
        el(
          "span",
          { className: "inbox-row-top" },
          el(
            "span",
            { className: "inbox-row-sender-wrap" },
            el("span", { className: "inbox-unread-dot", attrs: { "aria-hidden": "true" } }),
            unreadLabel,
            el("span", { className: "inbox-row-sender", text: senderInfo.name }),
          ),
          el("time", {
            className: "inbox-date",
            dateTime: formatted.text ? formatted.iso : "",
            text: formatted.text || "",
          }),
        ),
        el(
          "span",
          { className: "inbox-row-main" },
          el("span", { className: "inbox-row-subject", text: email.subject || "(Không có tiêu đề)" }),
          hasOtp ? el("span", { className: "inbox-row-otp", text: email.otp }) : null,
        ),
        snippetText ? el("span", { className: "inbox-row-snippet", text: snippetText }) : null,
      );

      row.addEventListener("click", () => {
        row.dataset.read = "true";
        unreadLabel.textContent = "";
        if (state.activeRow && state.activeRow !== row) {
          delete state.activeRow.dataset.active;
          state.activeRow.removeAttribute("aria-current");
        }
        row.dataset.active = "true";
        row.setAttribute("aria-current", "true");
        state.activeRow = row;
        state.selectedEmail = email;
        lastFocusedTrigger = row;

        if (isDesktopSplit()) {
          mountDetailPane(email);
        } else {
          openInboxReader(email, target, mailToken, onCopyOtp, row);
        }
      });

      rows.push(row);
      fragment.append(el("li", { className: "inbox-item" }, row));
    }

    const list = el("ul", { className: "inbox-list", attrs: { "aria-label": "Danh sách thư Microsoft" } });
    list.append(fragment);
    dom.inboxPanel.append(
      header,
      el("div", { className: "inbox-workbench" }, el("div", { className: "inbox-list-pane" }, list), detailPane),
    );
    dom.inboxPanel.hidden = false;
  }

  dom.inboxReader.addEventListener("close", () => {
    detachPreviewFrame("dialog");
    dom.inboxReader.replaceChildren();
    const shouldRestore = !suppressFocusRestore;
    suppressFocusRestore = false;
    const wasExpandTrigger = Boolean(
      inboxState && lastFocusedTrigger && lastFocusedTrigger === inboxState.expandBtn,
    );
    if (!activeFrame && inboxState?.selectedEmail && isDesktopSplit() && inboxState.detailPane) {
      mountDetailPane(inboxState.selectedEmail);
    }
    if (shouldRestore) {
      if (wasExpandTrigger && inboxState?.expandBtn) {
        lastFocusedTrigger = inboxState.expandBtn;
        inboxState.expandBtn.focus?.();
      } else if (lastFocusedTrigger && lastFocusedTrigger.isConnected !== false) {
        lastFocusedTrigger.focus?.();
      } else {
        inboxState?.activeRow?.focus?.();
      }
    }
  });

  dom.inboxReader.addEventListener("click", (event) => {
    if (event.target !== dom.inboxReader) return;
    const rect = dom.inboxReader.getBoundingClientRect();
    if (
      event.clientX < rect.left
      || event.clientX > rect.right
      || event.clientY < rect.top
      || event.clientY > rect.bottom
    ) {
      closeInboxReader({ restoreFocus: true });
    }
  });

  if (splitMedia && typeof splitMedia.addEventListener === "function") {
    splitMedia.addEventListener("change", (event) => {
      if (!inboxState) return;
      syncRowAriaForViewport();
      if (event.matches) {
        if (dom.inboxReader.open) closeInboxReader({ restoreFocus: false });
        if (!activeFrame && inboxState.selectedEmail && inboxState.detailPane) {
          mountDetailPane(inboxState.selectedEmail);
        }
      } else if (!dom.inboxReader.open) {
        detachPreviewFrame();
        inboxState.expandBtn = null;
        if (inboxState.detailPane) renderDetailIdle(inboxState.detailPane);
      }
    });
  }

  return {
    closeInboxReader,
    renderInbox,
    renderInboxEmpty,
    renderInboxLoading,
    resetInbox,
  };
}
