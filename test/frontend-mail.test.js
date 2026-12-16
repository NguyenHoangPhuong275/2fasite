import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  buildPreviewUrl,
  parseLookupInput,
  parseSenderInfo,
  pollDelayMs,
  runMailLookup,
} from "../src/js/otp/mail-client.js";
import { createOtpView } from "../src/js/otp/view.js";

function createMockElement(tagName = "div") {
  const classes = new Set();
  const listeners = new Map();
  const children = [];

  const el = {
    tagName: tagName.toUpperCase(),
    id: "",
    textContent: "",
    innerHTML: "",
    placeholder: "",
    className: "",
    title: "",
    src: "",
    referrerPolicy: "",
    dateTime: "",
    hidden: false,
    disabled: false,
    open: false,
    checked: false,
    focused: false,
    value: "",
    style: {},
    dataset: {},
    attributes: {},
    children,
    offsetWidth: 0,
    classList: {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      toggle: (n, force) => (force === undefined
        ? (classes.has(n) ? classes.delete(n) : classes.add(n))
        : (force ? classes.add(n) : classes.delete(n))),
      contains: (n) => classes.has(n),
    },
    setAttribute(k, v) {
      this.attributes[k] = String(v);
    },
    getAttribute(k) {
      return this.attributes[k] ?? null;
    },
    removeAttribute(k) {
      delete this.attributes[k];
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) {
        listeners.set(type, []);
      }
      listeners.get(type).push(fn);
    },
    dispatchEvent(type, event = {}) {
      const fns = listeners.get(type) || [];
      for (const fn of [...fns]) {
        fn({ target: el, ...event });
      }
    },
    click() {
      this.dispatchEvent("click");
    },
    focus() {
      this.focused = true;
    },
    append(...nodes) {
      for (const node of nodes) {
        if (node && node.tagName === "FRAGMENT") {
          children.push(...node.children);
        } else if (node) {
          children.push(node);
        }
      }
    },
    replaceChildren(...nodes) {
      children.length = 0;
      this.append(...nodes);
    },
    showModal() {
      this.open = true;
    },
    close() {
      const wasOpen = this.open;
      this.open = false;
      if (wasOpen) {
        this.dispatchEvent("close");
      }
    },
  };
  return el;
}

function findAll(node, predicate, acc = []) {
  if (!node || typeof node !== "object") {
    return acc;
  }
  if (predicate(node)) {
    acc.push(node);
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      findAll(child, predicate, acc);
    }
  }
  return acc;
}

function createMockDom() {
  return {
    otpTool: createMockElement("section"),
    modeTitleLead: createMockElement("span"),
    modeTitleAccent: createMockElement("span"),
    rawInput: createMockElement("input"),
    rawInputLabel: createMockElement("label"),
    cancelLookupBtn: createMockElement("button"),
    stageBadge: createMockElement("span"),
    stageActionNote: createMockElement("span"),
    otpDigits: createMockElement("span"),
    otpContainer: createMockElement("button"),
    otpSection: createMockElement("div"),
    inboxPanel: createMockElement("div"),
    mailMeta: createMockElement("div"),
    mailSubject: createMockElement("span"),
    mailRecipient: createMockElement("span"),
    mailReceived: createMockElement("time"),
    inboxReader: createMockElement("dialog"),
    copyToast: createMockElement("div"),
    copyHint: createMockElement("p"),
    progressBar: createMockElement("div"),
    countdownBox: createMockElement("div"),
    ringText: createMockElement("span"),
    submitBtn: createMockElement("button"),
    submitBtnText: createMockElement("span"),
    modeIndicator: createMockElement("span"),
    modeInputs: ["2fa", "higgsfield", "muse", "microsoft"].map((val) => Object.assign(createMockElement("input"), { value: val })),
  };
}

test("parseLookupInput validates bare emails, strips password for 2-part non-Outlook, and accepts OAuth2 lines", () => {
  assert.deepEqual(parseLookupInput(" Reader@Kenjaku.Online "), {
    raw: "reader@kenjaku.online",
    email: "reader@kenjaku.online",
    hasCredentials: false,
  });

  assert.deepEqual(parseLookupInput("Reader@icloud.com|MyPass123!"), {
    raw: "reader@icloud.com",
    email: "reader@icloud.com",
    hasCredentials: false,
  });

  assert.equal(parseLookupInput("reader@outlook.com|onlypass"), null);
  assert.equal(parseLookupInput("reader+tag@kenjaku.online"), null);
  assert.equal(parseLookupInput("reader@outlook.com|pass|M.TOKEN|not-a-uuid"), null);

  const line = "reader@outlook.com|pass|M.C549_TOKEN|9e5f94bc-e8a4-4e73-b8be-63364c29d753";
  assert.deepEqual(parseLookupInput(line), {
    raw: line,
    email: "reader@outlook.com",
    hasCredentials: true,
  });

  const threePart = "reader@outlook.com|pass|M.C549_TOKEN";
  assert.deepEqual(parseLookupInput(threePart), {
    raw: threePart,
    email: "reader@outlook.com",
    hasCredentials: true,
  });
});

test("pollDelayMs implements adaptive fast-start backoff", () => {
  assert.equal(pollDelayMs(1, false), 550);
  assert.equal(pollDelayMs(6, false), 550);
  assert.equal(pollDelayMs(7, false), 750);
  assert.equal(pollDelayMs(14, false), 750);
  assert.equal(pollDelayMs(15, false), 1000);
  assert.equal(pollDelayMs(1, true), 1000);
});

test("runMailLookup polls Higgsfield, retries 503/TypeError, stops immediately on 400 and Microsoft empty", async () => {
  const parsed = parseLookupInput("reader@kenjaku.online");
  const waits = [];
  let attempt = 0;

  const outcome = await runMailLookup({
    parsed,
    mode: "higgsfield",
    signal: new AbortController().signal,
    waitFn: async (_signal, delay) => { waits.push(delay); },
    fetchFn: async () => {
      attempt += 1;
      if (attempt === 1) return { ok: false, status: 503, json: async () => ({}) };
      if (attempt === 2) throw new TypeError("offline");
      if (attempt === 3) return { ok: true, json: async () => ({ found: false, target: parsed.email }) };
      return { ok: true, json: async () => ({ found: true, target: parsed.email, otp: "019283", receivedAt: 1792700000 }) };
    },
  });

  assert.equal(outcome.status, "success");
  assert.equal(outcome.data.otp, "019283");
  assert.deepEqual(waits, [1000, 1000, 550]);

  await assert.rejects(
    () => runMailLookup({
      parsed,
      mode: "higgsfield",
      signal: new AbortController().signal,
      fetchFn: async () => ({ ok: false, status: 400, json: async () => ({ detail: "Tên miền kenjaku.online đã hết hạn." }) }),
    }),
    /Tên miền kenjaku\.online đã hết hạn\./,
  );

  const msEmpty = await runMailLookup({
    parsed,
    mode: "microsoft",
    signal: new AbortController().signal,
    fetchFn: async () => ({
      ok: true,
      json: async () => ({ found: false, target: parsed.email, emails: [], message: "Hộp thư Microsoft hiện chưa có thư." }),
    }),
  });
  assert.equal(msEmpty.status, "empty");
  assert.equal(msEmpty.message, "Hộp thư Microsoft hiện chưa có thư.");
});

test("parseSenderInfo strips RFC 5322 quotes and buildPreviewUrl encodes parameters", () => {
  assert.deepEqual(parseSenderInfo('"Higgsfield AI" <noreply@higgsfield.ai>'), {
    name: "Higgsfield AI",
    address: "noreply@higgsfield.ai",
    initial: "H",
  });

  const url = buildPreviewUrl({
    target: "reader@outlook.com",
    messageId: "AQMk01==",
    mailToken: "tok_1234567890123456",
  });
  assert.equal(
    url,
    "/api/otp/preview?target=reader%40outlook.com&mode=microsoft&message_id=AQMk01%3D%3D&mail_token=tok_1234567890123456&text_fallback=true",
  );
});

function loadCombinedCss(entryUrl) {
  const css = fs.readFileSync(entryUrl, "utf8");
  return css.replace(/@import\s+"([^"]+)";/g, (_match, relPath) => (
    fs.readFileSync(new URL(relPath, entryUrl), "utf8")
  ));
}

test("index.html provides every DOM id required by dom.js, wraps status alerts, and avoids nested buttons", () => {
  const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const domJs = fs.readFileSync(new URL("../src/js/otp/dom.js", import.meta.url), "utf8");
  const css = loadCombinedCss(new URL("../src/css/style.css", import.meta.url));
  const ids = [...domJs.matchAll(/requireElement\("([^"]+)"\)/g)].map((m) => m[1]);

  assert.ok(ids.length >= 24);
  for (const id of ids) {
    assert.ok(html.includes(`id="${id}"`), `Expected index.html to contain id="${id}"`);
  }
  assert.ok(html.includes('id="mode-muse"'));
  assert.ok(html.includes('value="muse"'));
  assert.ok(html.includes('class="status-message-wrap"'));
  assert.ok(html.includes('class="status-alert-icon"'));
  assert.equal(html.includes('id="clearInputBtn"'), false);
  assert.equal(html.includes('id="copyBtn"'), false);
  assert.equal(html.includes('id="formatHint"'), false);
  assert.equal(html.includes('id="modeSubtitle"'), false);
  // Header must exist and have no bottom underline border on .brand-row or .mode-option
  const brandRowBlock = css.match(/\.brand-row\s*\{[^}]*\}/)?.[0] || "";
  const modeOptionBlock = css.match(/\.mode-option\s*\{[^}]*\}/)?.[0] || "";
  assert.ok(brandRowBlock.length > 0);
  assert.ok(modeOptionBlock.length > 0);
  assert.equal(brandRowBlock.includes("border-bottom"), false);
  assert.equal(modeOptionBlock.includes("border-bottom"), false);
});

test("createOtpView switches modes, manages cancel/stale/warning/danger states without DOM thrashing", () => {
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: (tag) => createMockElement(tag),
    createDocumentFragment: () => createMockElement("fragment"),
  };

  try {
    const dom = createMockDom();
    const view = createOtpView(dom);

    for (const mode of ["2fa", "higgsfield", "muse", "microsoft"]) {
      view.setModeView(mode);
      view.setIdleView(mode);
      assert.equal(dom.otpTool.dataset.mode, mode);
      assert.equal(dom.cancelLookupBtn.hidden, true);
    }
    assert.equal(dom.otpContainer.hidden, true);
    assert.equal(dom.inboxPanel.hidden, false);

    // Muse mode renders OTP stage card, hides inbox panel, and supports loading/cancel/stale states
    view.setModeView("muse");
    view.setIdleView("muse");
    assert.equal(dom.modeTitleLead.textContent, "OTP");
    assert.equal(dom.modeTitleAccent.textContent, "Muse");
    assert.equal(dom.otpContainer.hidden, false);
    assert.equal(dom.inboxPanel.hidden, true);
    view.setLoadingState(true, "muse");
    assert.equal(dom.cancelLookupBtn.hidden, false);
    assert.equal(dom.stageBadge.dataset.tone, "polling");
    view.setLoadingState(false, "muse");
    assert.equal(dom.cancelLookupBtn.hidden, true);

    // 2FA digits, single click-to-copy surface, and non-color warning/danger states
    view.setModeView("2fa");
    view.setIdleView("2fa");
    view.renderEmptyDigits("2fa");
    assert.equal(dom.otpContainer.getAttribute("aria-disabled"), "true");
    assert.equal(dom.otpContainer.dataset.empty, "true");
    assert.equal(dom.stageActionNote.textContent, "");

    view.renderDigits("482910");
    assert.equal(dom.otpContainer.getAttribute("aria-disabled"), null);
    assert.equal(dom.otpContainer.dataset.empty, "false");
    assert.equal(dom.otpContainer.getAttribute("aria-label"), "Sao chép mã OTP 482 910");
    assert.equal(dom.stageActionNote.textContent, "Bấm vào mã để sao chép");

    // 7-digit and 8-digit OTP rendering + aria formatting stay consistent
    view.renderDigits("7392018");
    assert.equal(dom.otpDigits.dataset.length, "7");
    assert.equal(dom.otpContainer.getAttribute("aria-label"), "Sao chép mã OTP 739 2018");
    view.renderDigits("44560072");
    assert.equal(dom.otpDigits.dataset.length, "8");
    assert.equal(dom.otpContainer.getAttribute("aria-label"), "Sao chép mã OTP 4456 0072");
    view.renderDigits("482910");

    view.setOtpStateClass(15);
    assert.equal(dom.countdownBox.dataset.state, "normal");
    assert.equal(dom.stageBadge.dataset.tone, "neutral");

    view.setOtpStateClass(6);
    assert.equal(dom.countdownBox.dataset.state, "warning");
    assert.equal(dom.stageBadge.dataset.tone, "warning");

    // Repeated ticks at same state must not thrash #stageBadge DOM
    const prevBadgeChildren = [...dom.stageBadge.children];
    view.setOtpStateClass(5);
    assert.deepEqual(dom.stageBadge.children, prevBadgeChildren);

    view.setOtpStateClass(2);
    assert.equal(dom.countdownBox.dataset.state, "danger");
    assert.equal(dom.stageBadge.dataset.tone, "danger");

    // Loading cancel button, stale state, and alert role
    view.setModeView("higgsfield");
    view.setLoadingState(true, "higgsfield");
    assert.equal(dom.cancelLookupBtn.hidden, false);
    assert.equal(dom.stageBadge.dataset.tone, "polling");

    view.setLoadingState(false, "higgsfield");
    assert.equal(dom.cancelLookupBtn.hidden, true);

    view.setStale(true, "higgsfield");
    assert.equal(dom.otpSection.dataset.stale, "true");
    assert.equal(dom.stageBadge.dataset.tone, "warning");

    view.setHintMessage("Email không hợp lệ.", { visible: true, isError: true });
    assert.equal(dom.copyHint.getAttribute("role"), "alert");
    assert.equal(dom.copyHint.getAttribute("aria-live"), "assertive");
    assert.equal(dom.copyHint.classList.contains("is-error"), true);
  } finally {
    globalThis.document = prevDoc;
  }
});

test("createOtpView renders flat Microsoft rows with non-interactive OTP badges, modal copy button, and restores focus", () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = {
    createElement: (tag) => createMockElement(tag),
    createDocumentFragment: () => createMockElement("fragment"),
  };
  globalThis.window = {
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };

  try {
    const dom = createMockDom();
    const view = createOtpView(dom);
    const copied = [];

    view.setModeView("microsoft");
    view.renderInboxLoading();
    assert.equal(findAll(dom.inboxPanel, (el) => el.className === "inbox-skeleton-row").length, 5);

    view.renderInbox({
      target: "reader@outlook.com",
      mailToken: "tok_abc123",
      onCopyOtp: (code) => { copied.push(code); },
      emails: [
        {
          id: "msg-1",
          from: '"Microsoft" <account@microsoft.com>',
          subject: "Security code",
          snippet: "Your code is 654321",
          otp: "654321",
          receivedAt: 1792700000,
        },
        {
          id: "msg-2",
          from: "team@example.com",
          subject: "Welcome",
          snippet: "Hello there",
          receivedAt: 1792600000,
        },
      ],
    });

    const rows = findAll(dom.inboxPanel, (el) => el.className === "inbox-row");
    const rowButtons = findAll(dom.inboxPanel, (el) => el.tagName === "BUTTON");
    const otpBadges = findAll(dom.inboxPanel, (el) => el.className === "inbox-row-otp");
    assert.equal(rows.length, 2);
    assert.equal(rowButtons.length, 2);
    assert.equal(otpBadges.length, 1);
    assert.equal(otpBadges[0].tagName, "SPAN");
    assert.equal(otpBadges[0].textContent, "654321");

    // Clicking row opens dialog with sandboxed iframe, skeleton loader, and modal OTP copy button
    rows[0].click();
    assert.equal(rows[0].dataset.read, "true");
    assert.equal(rows[0].dataset.active, "true");
    assert.equal(dom.inboxReader.open, true);

    const modalOtpBtn = findAll(dom.inboxReader, (el) => el.className === "inbox-modal-otp")[0];
    assert.ok(modalOtpBtn);
    modalOtpBtn.click();
    assert.deepEqual(copied, ["654321"]);

    const iframes = findAll(dom.inboxReader, (el) => el.tagName === "IFRAME");
    assert.equal(iframes.length, 1);
    assert.equal(iframes[0].getAttribute("sandbox"), "allow-popups allow-popups-to-escape-sandbox");
    assert.equal(iframes[0].referrerPolicy, "no-referrer");
    assert.ok(iframes[0].src.startsWith("/api/otp/preview?"));
    assert.equal(iframes[0].dataset.loading, "true");

    // Loading finishes smoothly
    iframes[0].dispatchEvent("load");
    assert.equal(iframes[0].dataset.loading, undefined);

    // Closing dialog detaches iframe to about:blank and restores focus to triggering row
    const closeBtn = findAll(dom.inboxReader, (el) => el.className === "inbox-close")[0];
    assert.ok(closeBtn);
    closeBtn.click();
    assert.equal(dom.inboxReader.open, false);
    assert.equal(iframes[0].src, "about:blank");
    assert.equal(rows[0].focused, true);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test("createOtpView renders Microsoft desktop split-pane with single-iframe invariant and expand-to-dialog", () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = {
    createElement: (tag) => createMockElement(tag),
    createDocumentFragment: () => createMockElement("fragment"),
  };
  globalThis.window = {
    matchMedia: () => ({ matches: true, addEventListener() {} }),
  };

  try {
    const dom = createMockDom();
    const view = createOtpView(dom);

    view.setModeView("microsoft");
    view.renderInbox({
      target: "reader@outlook.com",
      mailToken: "tok_split",
      onCopyOtp: () => {},
      emails: [
        { id: "m1", from: "a@example.com", subject: "First", otp: "111222", receivedAt: 1792700000 },
        { id: "m2", from: "b@example.com", subject: "Second", receivedAt: 1792600000 },
      ],
    });

    const rows = findAll(dom.inboxPanel, (el) => el.className === "inbox-row");
    const detailPane = findAll(dom.inboxPanel, (el) => el.id === "inboxDetailPane")[0];
    assert.ok(detailPane);

    // First selection mounts directly in detail pane without opening dialog
    rows[0].click();
    assert.equal(dom.inboxReader.open, false);
    const firstFrame = findAll(detailPane, (el) => el.tagName === "IFRAME")[0];
    assert.ok(firstFrame);
    assert.equal(firstFrame.getAttribute("sandbox"), "allow-popups allow-popups-to-escape-sandbox");
    assert.equal(firstFrame.referrerPolicy, "no-referrer");

    // Selecting second row detaches first frame to about:blank before creating second
    rows[1].click();
    assert.equal(firstFrame.src, "about:blank");
    const secondFrame = findAll(detailPane, (el) => el.tagName === "IFRAME")[0];
    assert.ok(secondFrame);
    assert.notEqual(secondFrame, firstFrame);

    // Expanding detail pane detaches inline frame and opens modal dialog
    const expandBtn = findAll(detailPane, (el) => el.className === "inbox-expand")[0];
    assert.ok(expandBtn);
    expandBtn.click();
    assert.equal(secondFrame.src, "about:blank");
    assert.equal(dom.inboxReader.open, true);
    const modalFrame = findAll(dom.inboxReader, (el) => el.tagName === "IFRAME")[0];
    assert.ok(modalFrame);

    // Closing modal detaches modal frame, re-mounts detail pane, and focuses the newly mounted expand button
    const closeBtn = findAll(dom.inboxReader, (el) => el.className === "inbox-close")[0];
    closeBtn.click();
    assert.equal(modalFrame.src, "about:blank");
    const remountedExpandBtn = findAll(detailPane, (el) => el.className === "inbox-expand")[0];
    assert.ok(remountedExpandBtn);
    assert.notEqual(remountedExpandBtn, expandBtn);
    assert.equal(remountedExpandBtn.focused, true);
    assert.equal(expandBtn.focused, false);
    const remountedFrame = findAll(detailPane, (el) => el.tagName === "IFRAME")[0];
    assert.ok(remountedFrame);
    assert.ok(remountedFrame.src.includes("message_id=m2"));

    // Non-restoring close (e.g. pagehide) also resets inline desktop detail iframe to about:blank
    view.closeInboxReader({ restoreFocus: false });
    assert.equal(remountedFrame.src, "about:blank");
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test("runMailLookup uses POST for Outlook OAuth2 pipe strings, validates payloads, and cancels cleanly on abort", async () => {
  const pipe = "reader@outlook.com|pass|M.C549_TOKEN|9e5f94bc-e8a4-4e73-b8be-63364c29d753";
  const parsed = parseLookupInput(pipe);
  const calls = [];

  const msOutcome = await runMailLookup({
    parsed,
    mode: "microsoft",
    signal: new AbortController().signal,
    fetchFn: async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        json: async () => ({
          found: true,
          target: parsed.email,
          emails: [{ id: "m1", subject: "Code", from: "ms@microsoft.com" }],
          mailToken: "tok_123",
        }),
      };
    },
  });
  assert.equal(msOutcome.status, "success");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/otp/latest");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    target: pipe,
    mode: "microsoft",
    summary_only: true,
  });

  // Rejects mismatched target and malformed OTP
  await assert.rejects(
    () => runMailLookup({
      parsed,
      mode: "higgsfield",
      signal: new AbortController().signal,
      fetchFn: async () => ({ ok: true, json: async () => ({ found: true, target: "other@outlook.com", otp: "123456" }) }),
    }),
    /không khớp email/i,
  );
  await assert.rejects(
    () => runMailLookup({
      parsed,
      mode: "higgsfield",
      signal: new AbortController().signal,
      fetchFn: async () => ({ ok: true, json: async () => ({ found: true, target: parsed.email, otp: "abc" }) }),
    }),
    /không hợp lệ/i,
  );

  // Aborting during default wait rejects cleanly with AbortError
  const controller = new AbortController();
  let fetchCount = 0;
  await assert.rejects(
    () => runMailLookup({
      parsed: parseLookupInput("reader@kenjaku.online"),
      mode: "higgsfield",
      signal: controller.signal,
      fetchFn: async () => {
        fetchCount += 1;
        setTimeout(() => controller.abort(), 15);
        return { ok: true, json: async () => ({ found: false, target: "reader@kenjaku.online" }) };
      },
    }),
    (err) => err?.name === "AbortError",
  );
  assert.equal(fetchCount, 1);
});

test("createOtpView throttles pointermove spotlight with rAF + cached rect and syncs modeIndicator via ResizeObserver", () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const prevRO = globalThis.ResizeObserver;

  const rafQueue = new Map();
  let nextRafId = 1;
  const flushRaf = () => {
    const batch = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, fn] of batch) {
      fn();
    }
  };

  globalThis.requestAnimationFrame = (fn) => {
    const id = nextRafId++;
    rafQueue.set(id, fn);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    rafQueue.delete(id);
  };

  const roCallbacks = [];
  globalThis.ResizeObserver = class MockResizeObserver {
    constructor(cb) {
      this.cb = cb;
      roCallbacks.push(cb);
    }
    observe() {}
  };

  const winListeners = new Map();
  globalThis.document = {
    createElement: (tag) => createMockElement(tag),
    createDocumentFragment: () => createMockElement("fragment"),
  };
  globalThis.window = {
    matchMedia: (query) => ({
      matches: query === "(pointer: fine)",
      addEventListener() {},
    }),
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
  };

  try {
    const dom = createMockDom();
    const modeOptions = createMockElement("div");
    dom.modeIndicator.parentElement = modeOptions;
    const indicatorProps = {};
    dom.modeIndicator.style.setProperty = (k, v) => { indicatorProps[k] = v; };

    const labels = [
      { offsetLeft: 0, offsetWidth: 60 },
      { offsetLeft: 64, offsetWidth: 100 },
      { offsetLeft: 168, offsetWidth: 68 },
      { offsetLeft: 240, offsetWidth: 96 },
    ];
    dom.modeInputs.forEach((input, idx) => {
      input.parentElement = labels[idx];
    });

    let rectReads = 0;
    const cardProps = {};
    const card = createMockElement("div");
    card.style.setProperty = (k, v) => { cardProps[k] = v; };
    card.getBoundingClientRect = () => {
      rectReads += 1;
      return { left: 100, top: 50, width: 400, height: 260 };
    };
    dom.otpTool.querySelectorAll = () => [card];

    const view = createOtpView(dom);

    // Initial mode sets indicator instantly and clears data-instant after 2 rAFs
    view.setModeView("2fa");
    assert.equal(indicatorProps["--indicator-x"], "0px");
    assert.equal(indicatorProps["--indicator-w"], "60px");
    assert.equal(dom.modeIndicator.dataset.ready, "true");
    assert.equal(dom.modeIndicator.dataset.instant, "true");
    flushRaf();
    assert.equal(dom.modeIndicator.dataset.instant, "true");
    flushRaf();
    assert.equal(dom.modeIndicator.dataset.instant, undefined);

    // ResizeObserver updates indicator when label geometry changes
    labels[0].offsetWidth = 72;
    roCallbacks[0]();
    flushRaf();
    assert.equal(indicatorProps["--indicator-w"], "72px");
    flushRaf();
    flushRaf();
    assert.equal(dom.modeIndicator.dataset.instant, undefined);

    // Animated switch removes instant and glides to new tab
    view.setModeView("higgsfield");
    assert.equal(indicatorProps["--indicator-x"], "64px");
    assert.equal(indicatorProps["--indicator-w"], "100px");
    assert.equal(dom.modeIndicator.dataset.instant, undefined);

    // Rapid pointermove events coalesce to 1 rAF and cache getBoundingClientRect across frames
    card.dispatchEvent("pointermove", { clientX: 120, clientY: 80 });
    card.dispatchEvent("pointermove", { clientX: 150, clientY: 95 });
    card.dispatchEvent("pointermove", { clientX: 180, clientY: 110 });
    assert.equal(rectReads, 0);
    flushRaf();
    assert.equal(rectReads, 1);
    assert.equal(cardProps["--mx"], "80.0px");
    assert.equal(cardProps["--my"], "60.0px");

    // Next frame reuses cached rect without additional layout reads
    card.dispatchEvent("pointermove", { clientX: 200, clientY: 130 });
    flushRaf();
    assert.equal(rectReads, 1);
    assert.equal(cardProps["--mx"], "100.0px");
    assert.equal(cardProps["--my"], "80.0px");

    // Scroll invalidates cached rect so next move re-reads once
    for (const fn of winListeners.get("scroll") || []) fn();
    card.dispatchEvent("pointermove", { clientX: 210, clientY: 140 });
    flushRaf();
    assert.equal(rectReads, 2);

    // Ring progress rollover toggles is-resetting on rollover tick and clears on next tick without forced reflow
    view.setRingProgress(0.95, 2);
    assert.equal(dom.progressBar.classList.contains("is-resetting"), false);
    assert.equal(dom.countdownBox.classList.contains("tick"), true);
    dom.countdownBox.dispatchEvent("animationend", { animationName: "time-pulse" });
    assert.equal(dom.countdownBox.classList.contains("tick"), false);

    view.setRingProgress(0.02, 30);
    assert.equal(dom.progressBar.classList.contains("is-resetting"), true);
    view.setRingProgress(0.05, 29);
    assert.equal(dom.progressBar.classList.contains("is-resetting"), false);

    // Loading=false resets countdown & progressBar cleanly
    view.setLoadingState(false, "higgsfield");
    assert.equal(dom.countdownBox.classList.contains("is-hidden"), true);
    assert.equal(dom.progressBar.style.transform, "scaleX(0)");
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
    globalThis.ResizeObserver = prevRO;
  }
});

test("createOtpView avoids double-mounting detail pane iframe when resizing from mobile dialog to desktop split", () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  let isDesktop = false;
  let mediaListener = null;

  globalThis.document = {
    createElement: (tag) => createMockElement(tag),
    createDocumentFragment: () => createMockElement("fragment"),
  };
  globalThis.window = {
    matchMedia: () => ({
      get matches() { return isDesktop; },
      addEventListener(_type, fn) { mediaListener = fn; },
    }),
  };

  try {
    const dom = createMockDom();
    const view = createOtpView(dom);

    view.setModeView("microsoft");
    view.renderInbox({
      target: "reader@outlook.com",
      mailToken: "tok_resize",
      onCopyOtp: () => {},
      emails: [{ id: "m1", from: "a@example.com", subject: "First", receivedAt: 1792700000 }],
    });

    const row = findAll(dom.inboxPanel, (el) => el.className === "inbox-row")[0];
    const detailPane = findAll(dom.inboxPanel, (el) => el.id === "inboxDetailPane")[0];

    row.click();
    assert.equal(dom.inboxReader.open, true);
    const modalFrame = findAll(dom.inboxReader, (el) => el.tagName === "IFRAME")[0];
    assert.ok(modalFrame);

    let replaceCalls = 0;
    const origReplace = detailPane.replaceChildren.bind(detailPane);
    detailPane.replaceChildren = (...nodes) => {
      replaceCalls += 1;
      return origReplace(...nodes);
    };

    // Transition to desktop split-pane
    isDesktop = true;
    mediaListener({ matches: true });

    assert.equal(dom.inboxReader.open, false);
    assert.equal(modalFrame.src, "about:blank");
    assert.equal(replaceCalls, 1);
    const detailFrame = findAll(detailPane, (el) => el.tagName === "IFRAME")[0];
    assert.ok(detailFrame);
    assert.equal(detailFrame.src.includes("message_id=m1"), true);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test("runMailLookup sends mode=muse on GET and POST, polls until found, and returns 6-digit OTP", async () => {
  const bare = parseLookupInput("reader@kenjaku.online");
  const getCalls = [];
  let attempt = 0;

  const getOutcome = await runMailLookup({
    parsed: bare,
    mode: "muse",
    signal: new AbortController().signal,
    waitFn: async () => {},
    fetchFn: async (url, init) => {
      getCalls.push({ url, init });
      attempt += 1;
      if (attempt === 1) {
        return { ok: true, json: async () => ({ found: false, target: bare.email }) };
      }
      return { ok: true, json: async () => ({ found: true, target: bare.email, otp: "384920", receivedAt: 1792700000 }) };
    },
  });
  assert.equal(getOutcome.status, "success");
  assert.equal(getOutcome.data.otp, "384920");
  assert.equal(getCalls.length, 2);
  assert.equal(getCalls[0].url, "/api/otp/latest?target=reader%40kenjaku.online&mode=muse");

  const pipe = "reader@outlook.com|pass|M.C549_TOKEN|9e5f94bc-e8a4-4e73-b8be-63364c29d753";
  const parsedPipe = parseLookupInput(pipe);
  const postCalls = [];
  const postOutcome = await runMailLookup({
    parsed: parsedPipe,
    mode: "muse",
    signal: new AbortController().signal,
    fetchFn: async (url, init) => {
      postCalls.push({ url, init });
      return { ok: true, json: async () => ({ found: true, target: parsedPipe.email, otp: "44560072", receivedAt: 1792700000 }) };
    },
  });
  assert.equal(postOutcome.status, "success");
  assert.equal(postOutcome.data.otp, "44560072");
  assert.equal(postCalls.length, 1);
  assert.equal(postCalls[0].url, "/api/otp/latest");
  assert.equal(postCalls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(postCalls[0].init.body), {
    target: pipe,
    mode: "muse",
    summary_only: false,
  });
});
