import { createChromeEffects } from "./chrome-effects.js";
import {
  DESKTOP_SPLIT_MEDIA_QUERY,
  MODE_2FA,
  MODE_CONFIG,
  MODE_MICROSOFT,
  OTP_COPY_HINT_TEXT,
  OTP_EMPTY_CODE,
  OTP_REMAINING_PREFIX,
} from "./constants.js";
import { SVG_ICONS, cancelFrame, createIconSpan, el } from "./dom-utils.js";
import { createInboxView } from "./inbox-view.js";
import { formatMailDate } from "./mail-client.js";

const OTP_STATE_META = Object.freeze({
  danger: Object.freeze({
    className: "otp-section state-danger",
    badge: Object.freeze({ text: "Đổi ngay", tone: "danger", icon: "alert" }),
  }),
  warning: Object.freeze({
    className: "otp-section state-warning",
    badge: Object.freeze({ text: "Sắp đổi", tone: "warning", icon: "clock" }),
  }),
  normal: Object.freeze({
    className: "otp-section",
    badge: Object.freeze({ text: MODE_CONFIG[MODE_2FA].stageActiveBadge, tone: "neutral", icon: "lock" }),
  }),
});

function digitSepIndex(length) {
  return length === 8 ? 4 : 3;
}

function formatCodeForAria(code) {
  if (code.length >= 6 && code.length <= 8) {
    const sep = digitSepIndex(code.length);
    return `${code.slice(0, sep)} ${code.slice(sep)}`;
  }
  return code;
}

function buildDigitsMarkup(code, withPop) {
  const len = code.length;
  const sepIndex = digitSepIndex(len);
  const digitClass = withPop ? "otp-digit pop" : "otp-digit";
  let html = "";
  for (let i = 0; i < len; i += 1) {
    if (len >= 6 && i === sepIndex) {
      html += '<span class="otp-digit-sep" aria-hidden="true"></span>';
    }
    html += `<span class="${digitClass}"><span class="otp-digit-value">${code[i]}</span></span>`;
  }
  return html;
}

export function createOtpView(dom) {
  let currentMode = MODE_2FA;
  let hasInitializedMode = false;
  let lastShownSecond = null;
  let lastRemainingProgress = null;
  let lastProgressTransform = "";
  let lastStageBadgeKey = "";
  let lastHintKey = "";
  let isEmptyDigitsRendered = false;
  let tickRafId = 0;
  let toastRafId = 0;

  const hasMatchMedia = typeof window !== "undefined" && typeof window.matchMedia === "function";
  const splitMedia = hasMatchMedia ? window.matchMedia(DESKTOP_SPLIT_MEDIA_QUERY) : null;
  const reducedMotionMedia = hasMatchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  const finePointerMedia = hasMatchMedia ? window.matchMedia("(pointer: fine)") : null;

  const chrome = createChromeEffects(dom, { reducedMotionMedia, finePointerMedia });
  const inbox = createInboxView(dom, { splitMedia });

  function setStageBadge({ text, tone = "neutral", icon = "lock" }) {
    if (!dom.stageBadge) return;
    const nextKey = `${tone}|${icon}|${text}`;
    if (nextKey === lastStageBadgeKey) return;
    lastStageBadgeKey = nextKey;
    dom.stageBadge.dataset.tone = tone;
    const lead = icon === "dot"
      ? el("span", { className: "stage-badge-dot", attrs: { "aria-hidden": "true" } })
      : (SVG_ICONS[icon] ? createIconSpan(icon, "stage-badge-icon") : null);
    const label = el("span", { className: "stage-badge-text", text });
    dom.stageBadge.replaceChildren(...(lead ? [lead, label] : [label]));
  }

  function setStageActionNote(text) {
    if (dom.stageActionNote && dom.stageActionNote.textContent !== text) {
      dom.stageActionNote.textContent = text;
    }
  }

  function setProgressScale(ratio) {
    const nextTransform = `scaleX(${ratio.toFixed(4)})`;
    if (nextTransform !== lastProgressTransform) {
      dom.progressBar.style.transform = nextTransform;
      lastProgressTransform = nextTransform;
    }
  }

  function renderDigits(code) {
    const cfg = MODE_CONFIG[currentMode] || MODE_CONFIG[MODE_2FA];
    isEmptyDigitsRendered = false;
    dom.otpDigits.dataset.length = String(code.length);
    dom.otpDigits.innerHTML = buildDigitsMarkup(code, true);
    dom.otpContainer.removeAttribute("aria-disabled");
    dom.otpContainer.dataset.empty = "false";
    dom.otpContainer.title = "Bấm để sao chép";
    dom.otpContainer.setAttribute("aria-label", `Sao chép mã OTP ${formatCodeForAria(code)}`);
    setStageActionNote(cfg.stageActiveNote || OTP_COPY_HINT_TEXT);
  }

  function renderEmptyDigits(mode = currentMode) {
    const cfg = MODE_CONFIG[mode] || MODE_CONFIG[MODE_2FA];
    if (!isEmptyDigitsRendered) {
      dom.otpDigits.dataset.length = "6";
      dom.otpDigits.innerHTML = buildDigitsMarkup(OTP_EMPTY_CODE, false);
      dom.otpContainer.setAttribute("aria-disabled", "true");
      dom.otpContainer.dataset.empty = "true";
      dom.otpContainer.removeAttribute("title");
      dom.otpContainer.setAttribute("aria-label", "Chưa có mã OTP");
      isEmptyDigitsRendered = true;
    }
    setStageActionNote(cfg.stageIdleNote);
  }

  function triggerTickAnimation() {
    tickRafId = cancelFrame(tickRafId);
    if (!dom.countdownBox.classList.contains("tick")) {
      dom.countdownBox.classList.add("tick");
      return;
    }
    dom.countdownBox.classList.remove("tick");
    if (typeof requestAnimationFrame === "function") {
      tickRafId = requestAnimationFrame(() => {
        tickRafId = 0;
        if (!dom.countdownBox.classList.contains("is-hidden")) {
          dom.countdownBox.classList.add("tick");
        }
      });
    } else {
      dom.countdownBox.classList.add("tick");
    }
  }

  function resetProgressAndTimer() {
    tickRafId = cancelFrame(tickRafId);
    dom.countdownBox.classList.remove("tick");
    dom.countdownBox.classList.add("is-hidden");
    dom.countdownBox.dataset.state = "normal";
    dom.progressBar.classList.remove("is-indeterminate", "is-resetting");
    dom.progressBar.style.transform = "scaleX(0)";
    lastProgressTransform = "scaleX(0)";
    lastShownSecond = null;
    lastRemainingProgress = null;
  }

  function setRingProgress(progress, remainSec) {
    const safeProgress = Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0;
    const remainingProgress = 1 - safeProgress;
    const second = Math.max(0, Math.ceil(remainSec));

    if (dom.countdownBox.classList.contains("is-hidden")) {
      dom.countdownBox.classList.remove("is-hidden");
    }
    if (second !== lastShownSecond) {
      lastShownSecond = second;
      dom.ringText.textContent = `${OTP_REMAINING_PREFIX} ${second}s`;
      triggerTickAnimation();
    }

    const isNewCycle = lastRemainingProgress !== null && remainingProgress > lastRemainingProgress + 0.5;
    dom.progressBar.classList.remove("is-indeterminate");
    dom.progressBar.classList.toggle("is-resetting", isNewCycle);
    setProgressScale(remainingProgress);
    lastRemainingProgress = remainingProgress;
  }

  function setMailElapsed(elapsedSec, maxSec, { indeterminate = false } = {}) {
    const safeElapsed = Number.isFinite(elapsedSec) ? Math.max(0, Math.min(maxSec, elapsedSec)) : 0;
    const clamped = Math.floor(safeElapsed);
    if (dom.countdownBox.classList.contains("is-hidden")) {
      dom.countdownBox.classList.remove("is-hidden");
    }
    if (dom.countdownBox.dataset.state !== "polling") {
      dom.countdownBox.dataset.state = "polling";
    }
    if (clamped !== lastShownSecond) {
      lastShownSecond = clamped;
      dom.ringText.textContent = `${clamped}s / ${maxSec}s`;
      triggerTickAnimation();
    }
    lastRemainingProgress = null;
    if (!indeterminate) {
      const ratio = maxSec > 0 ? Math.min(1, Math.max(0, safeElapsed / maxSec)) : 0;
      dom.progressBar.classList.remove("is-indeterminate", "is-resetting");
      setProgressScale(ratio);
    }
  }

  function setLoadingState(loading, mode) {
    const cfg = MODE_CONFIG[mode] || MODE_CONFIG[MODE_2FA];
    dom.submitBtn.disabled = loading;
    dom.submitBtn.setAttribute("aria-busy", String(loading));
    dom.submitBtnText.textContent = loading ? cfg.loadingButton : cfg.button;
    if (dom.cancelLookupBtn) {
      dom.cancelLookupBtn.hidden = !(loading && mode !== MODE_2FA);
    }
    dom.otpContainer.classList.toggle("is-loading", loading && mode !== MODE_MICROSOFT);
    if (loading) {
      lastShownSecond = null;
      lastRemainingProgress = null;
      if (mode !== MODE_MICROSOFT) {
        isEmptyDigitsRendered = false;
        dom.otpContainer.setAttribute("aria-disabled", "true");
        dom.otpContainer.dataset.empty = "true";
        dom.otpContainer.removeAttribute("title");
        dom.otpContainer.setAttribute("aria-label", "Đang chờ mã OTP");
        setStageBadge({ text: "Đang tìm mã…", tone: "polling", icon: "dot" });
        setStageActionNote("Tối đa 120s");
      } else {
        dom.progressBar.style.transform = "";
        lastProgressTransform = "";
        dom.progressBar.classList.add("is-indeterminate");
      }
    } else {
      resetProgressAndTimer();
    }
  }

  function setHintMessage(text, { visible = true, isError = false } = {}) {
    const show = Boolean(visible && text);
    const err = Boolean(isError && text);
    const nextKey = `${show}|${err}|${text}`;
    if (nextKey === lastHintKey) return;
    lastHintKey = nextKey;
    dom.copyHint.textContent = text;
    dom.copyHint.setAttribute("role", isError ? "alert" : "status");
    dom.copyHint.setAttribute("aria-live", isError ? "assertive" : "polite");
    dom.copyHint.classList.toggle("visible", show);
    dom.copyHint.classList.toggle("is-error", err);
  }

  function setInputInvalid(invalid) {
    const currentlyInvalid = dom.rawInput.getAttribute("aria-invalid") === "true";
    if (invalid === currentlyInvalid) return;
    if (invalid) dom.rawInput.setAttribute("aria-invalid", "true");
    else dom.rawInput.removeAttribute("aria-invalid");
  }

  function setStale(stale, mode = currentMode) {
    if (stale) {
      if (dom.otpSection.dataset.stale === "true") return;
      dom.otpSection.dataset.stale = "true";
      if (mode !== MODE_MICROSOFT) {
        setStageBadge({ text: "Dữ liệu cũ", tone: "warning", icon: "alert" });
        setStageActionNote("Ô nhập đã đổi");
      }
    } else if (dom.otpSection.dataset.stale !== undefined) {
      delete dom.otpSection.dataset.stale;
    }
  }

  function clearMailMeta() {
    dom.mailSubject.textContent = "";
    dom.mailSubject.hidden = true;
    dom.mailRecipient.textContent = "";
    dom.mailReceived.textContent = "";
    dom.mailReceived.removeAttribute("datetime");
    dom.mailReceived.hidden = true;
    dom.mailMeta.hidden = true;
  }

  function setMailMeta({ subject = "", recipient = "", receivedAt = null, date = "" }) {
    const cleanSubject = typeof subject === "string" ? subject.trim() : "";
    dom.mailSubject.textContent = cleanSubject;
    dom.mailSubject.hidden = !cleanSubject;
    dom.mailRecipient.textContent = recipient || "";

    const formatted = formatMailDate({ receivedAt, date }, true);
    if (formatted.text) {
      dom.mailReceived.textContent = `Nhận lúc ${formatted.text}`;
      dom.mailReceived.dateTime = formatted.iso;
      dom.mailReceived.hidden = false;
    } else {
      dom.mailReceived.textContent = "";
      dom.mailReceived.removeAttribute("datetime");
      dom.mailReceived.hidden = true;
    }
    dom.mailMeta.hidden = !cleanSubject && !recipient && !formatted.text;
  }

  function showCopyToast() {
    toastRafId = cancelFrame(toastRafId);
    if (!dom.copyToast.classList.contains("show")) {
      dom.copyToast.classList.add("show");
      return;
    }
    dom.copyToast.classList.remove("show");
    if (typeof requestAnimationFrame === "function") {
      toastRafId = requestAnimationFrame(() => {
        toastRafId = 0;
        dom.copyToast.classList.add("show");
      });
    } else {
      dom.copyToast.classList.add("show");
    }
  }

  function hideCopyToast() {
    toastRafId = cancelFrame(toastRafId);
    dom.copyToast.classList.remove("show");
  }

  function setModeView(mode) {
    currentMode = mode;
    const cfg = MODE_CONFIG[mode] || MODE_CONFIG[MODE_2FA];
    const isMicrosoft = mode === MODE_MICROSOFT;
    dom.otpTool.dataset.mode = mode;
    dom.modeTitleLead.textContent = cfg.titleLead;
    dom.modeTitleAccent.textContent = cfg.titleAccent;
    dom.rawInputLabel.textContent = cfg.label;
    dom.rawInput.placeholder = cfg.placeholder;
    dom.rawInput.setAttribute("autocapitalize", cfg.autocapitalize);
    dom.submitBtnText.textContent = cfg.button;
    dom.otpContainer.hidden = isMicrosoft;
    if (isMicrosoft) {
      inbox.renderInboxEmpty(cfg.idleHint);
    } else {
      inbox.resetInbox({ clearPanel: true, hidePanel: true });
    }
    for (const radio of dom.modeInputs) {
      radio.checked = radio.value === mode;
    }
    const animateIndicator = hasInitializedMode;
    hasInitializedMode = true;
    chrome.syncIndicator(animateIndicator);
    chrome.invalidateCardRects();
    if (animateIndicator) chrome.replaySwap();
  }

  function setIdleView(mode = MODE_2FA) {
    currentMode = mode;
    const cfg = MODE_CONFIG[mode] || MODE_CONFIG[MODE_2FA];
    dom.ringText.textContent = "--";
    resetProgressAndTimer();
    if (dom.otpSection.className !== "otp-section") {
      dom.otpSection.className = "otp-section";
    }
    delete dom.otpSection.dataset.stale;
    dom.otpContainer.classList.remove("is-loading");
    setHintMessage("", { visible: false, isError: false });
    hideCopyToast();
    dom.submitBtn.disabled = false;
    dom.submitBtn.setAttribute("aria-busy", "false");
    dom.submitBtnText.textContent = cfg.button;
    if (dom.cancelLookupBtn) dom.cancelLookupBtn.hidden = true;
    setStageBadge({
      text: cfg.stageIdleBadge,
      tone: "neutral",
      icon: mode === MODE_2FA ? "lock" : "mail",
    });
    setStageActionNote(cfg.stageIdleNote);
    setInputInvalid(false);
    clearMailMeta();
    if (mode === MODE_MICROSOFT) {
      inbox.renderInboxEmpty(cfg.idleHint);
    } else {
      inbox.resetInbox();
    }
  }

  function setOtpStateClass(remainSec) {
    const nextState = remainSec <= 3 ? "danger" : (remainSec <= 7 ? "warning" : "normal");
    const meta = OTP_STATE_META[nextState];
    if (dom.countdownBox.dataset.state !== nextState) {
      dom.countdownBox.dataset.state = nextState;
    }
    setStageBadge(meta.badge);
    if (dom.otpSection.className !== meta.className) {
      dom.otpSection.className = meta.className;
    }
  }

  dom.countdownBox.addEventListener("animationend", (event) => {
    if (!event?.animationName || event.animationName === "time-pulse") {
      dom.countdownBox.classList.remove("tick");
    }
  });

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", () => {
      tickRafId = cancelFrame(tickRafId);
      toastRafId = cancelFrame(toastRafId);
      chrome.cancelPendingFrames();
    });
  }

  return {
    clearMailMeta,
    closeInboxReader: inbox.closeInboxReader,
    hideCopyToast,
    renderDigits,
    renderEmptyDigits,
    renderInbox: inbox.renderInbox,
    renderInboxEmpty: inbox.renderInboxEmpty,
    renderInboxLoading: inbox.renderInboxLoading,
    setHintMessage,
    setIdleView,
    setInputInvalid,
    setLoadingState,
    setMailElapsed,
    setMailMeta,
    setModeView,
    setOtpStateClass,
    setRingProgress,
    setStageBadge,
    setStale,
    showCopyToast,
  };
}
