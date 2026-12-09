import { createClockSync } from "./clock-sync.js";
import { getOtpDom } from "./dom.js";
import {
  CLOCK_SYNC_MAX_AGE_MS,
  COPY_NOTIFICATION_DURATION_MS,
  LOOKUP_WAIT_MS,
  MODE_2FA,
  MODE_CONFIG,
  MODE_HIGGSFIELD,
  MODE_MICROSOFT,
  OTP_CLOCK_SYNC_ERROR_TEXT,
  OTP_DEFAULT_PERIOD_SECONDS,
  OTP_EMPTY_CODE,
  OTP_INVALID_SECRET_TEXT,
  POLL_INTERVAL_MS,
  UI_TICK_MAX_DELAY_MS,
} from "./constants.js";
import { parseLookupInput, runMailLookup } from "./mail-client.js";
import { parseInputToTotp } from "./totp.js";
import { createOtpView } from "./view.js";

const ALT_MODE_KEYS = Object.freeze({
  1: MODE_2FA,
  2: MODE_HIGGSFIELD,
  3: MODE_MICROSOFT,
});

function readInitialMode() {
  try {
    const param = new URL(window.location.href).searchParams.get("mode");
    if (param === MODE_HIGGSFIELD || param === MODE_MICROSOFT) {
      return param;
    }
  } catch {
  }
  return MODE_2FA;
}

function syncModeUrl(mode) {
  try {
    const url = new URL(window.location.href);
    if (mode === MODE_2FA) {
      url.searchParams.delete("mode");
    } else {
      url.searchParams.set("mode", mode);
    }
    window.history.replaceState(null, "", url);
  } catch {
  }
}

export function initOtpApp() {
  const dom = getOtpDom();
  const view = createOtpView(dom);
  const clockSync = createClockSync();

  let activeMode = readInitialMode();
  let currentTotp = null;
  let currentCode = "";
  let hasCompletedMailResult = false;
  let isIdle = false;
  let lastStep = -1;
  let copyTimeout = 0;
  let tickerId = 0;
  let clockRefreshId = 0;
  let submissionId = 0;
  let mailController = null;
  let mailWaitTimerId = 0;
  let mailWaitTimeoutId = 0;

  function clearCopyTimeout() {
    if (copyTimeout) {
      clearTimeout(copyTimeout);
      copyTimeout = 0;
    }
  }

  function stopTotpTicker() {
    if (tickerId) {
      clearTimeout(tickerId);
      tickerId = 0;
    }
  }

  function stopClockRefresh() {
    if (clockRefreshId) {
      clearInterval(clockRefreshId);
      clockRefreshId = 0;
    }
  }

  function startClockRefresh() {
    if (clockRefreshId || document.hidden || activeMode !== MODE_2FA) {
      return;
    }
    clockRefreshId = setInterval(() => {
      if (!document.hidden && activeMode === MODE_2FA) {
        void clockSync.ensureFresh();
      }
    }, CLOCK_SYNC_MAX_AGE_MS);
  }

  function stopMailPolling() {
    if (mailWaitTimerId) {
      clearTimeout(mailWaitTimerId);
      mailWaitTimerId = 0;
    }
    if (mailWaitTimeoutId) {
      clearTimeout(mailWaitTimeoutId);
      mailWaitTimeoutId = 0;
    }
    if (mailController) {
      mailController.abort();
      mailController = null;
    }
  }

  function resetAllState() {
    submissionId += 1;
    stopTotpTicker();
    stopMailPolling();
    clearCopyTimeout();
    currentTotp = null;
    currentCode = "";
    hasCompletedMailResult = false;
    lastStep = -1;
    isIdle = true;
    if (activeMode !== MODE_MICROSOFT) {
      view.renderEmptyDigits(activeMode);
    }
    view.setIdleView(activeMode);
  }

  function showMailFailure(mode, { inboxMessage, badge, hint, isError = true }) {
    hasCompletedMailResult = false;
    currentCode = "";
    if (mode === MODE_MICROSOFT) {
      view.renderInboxEmpty(inboxMessage);
    } else {
      view.renderEmptyDigits(mode);
      if (badge) view.setStageBadge(badge);
    }
    view.setHintMessage(hint, { visible: true, isError });
  }

  function cancelActiveLookup() {
    if (!mailController || activeMode === MODE_2FA) return;
    submissionId += 1;
    stopMailPolling();
    isIdle = false;
    view.setLoadingState(false, activeMode);

    const cfg = MODE_CONFIG[activeMode] || MODE_CONFIG[MODE_HIGGSFIELD];
    showMailFailure(activeMode, {
      inboxMessage: "Đã hủy.",
      badge: { text: cfg.stageIdleBadge, tone: "neutral", icon: "mail" },
      hint: "Đã hủy.",
      isError: false,
    });
    dom.rawInput.focus();
  }

  async function copyCodeWithToast(code) {
    if (!code || code === OTP_EMPTY_CODE) {
      return;
    }
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
      return;
    }
    try {
      await navigator.clipboard.writeText(code);
      view.showCopyToast();
      clearCopyTimeout();
      copyTimeout = setTimeout(() => {
        copyTimeout = 0;
        view.hideCopyToast();
      }, COPY_NOTIFICATION_DURATION_MS);
    } catch {
    }
  }

  function analyzeNow() {
    if (activeMode !== MODE_2FA || !currentTotp) {
      return;
    }

    if (!clockSync.hasAuthoritativeTime()) {
      stopTotpTicker();
      currentCode = OTP_EMPTY_CODE;
      lastStep = -1;
      view.renderEmptyDigits(MODE_2FA);
      view.setIdleView(MODE_2FA);
      view.setHintMessage(OTP_CLOCK_SYNC_ERROR_TEXT, { visible: true, isError: true });
      return;
    }

    const now = clockSync.getSyncedNow();
    const periodMs = (currentTotp.period || OTP_DEFAULT_PERIOD_SECONDS) * 1000;
    const elapsed = ((now % periodMs) + periodMs) % periodMs;
    const remainMs = periodMs - elapsed;
    const remainSec = Math.max(0, Math.ceil(remainMs / 1000));
    const step = Math.floor(now / periodMs);

    if (step !== lastStep) {
      lastStep = step;
      currentCode = currentTotp.generate({ timestamp: now });
      view.renderDigits(currentCode);
      view.setHintMessage("", { visible: false, isError: false });
    }

    view.setRingProgress(elapsed / periodMs, remainSec);
    view.setOtpStateClass(remainSec);
  }

  function startTotpTicker() {
    stopTotpTicker();
    if (document.hidden || activeMode !== MODE_2FA || !currentTotp) {
      return;
    }

    const scheduleNext = () => {
      if (document.hidden || activeMode !== MODE_2FA || !currentTotp) {
        tickerId = 0;
        return;
      }
      const now = clockSync.getSyncedNow();
      const untilNextSecond = 1000 - (((now % 1000) + 1000) % 1000);
      const delay = Math.min(UI_TICK_MAX_DELAY_MS, untilNextSecond + 5);
      tickerId = setTimeout(() => {
        tickerId = 0;
        if (document.hidden || activeMode !== MODE_2FA || !currentTotp) {
          return;
        }
        analyzeNow();
        scheduleNext();
      }, delay);
    };

    scheduleNext();
  }

  async function submitTotp(input, requestId) {
    try {
      view.setInputInvalid(false);
      view.setHintMessage("", { visible: false, isError: false });
      const nextTotp = parseInputToTotp(input);
      const syncOk = await clockSync.ensureFresh();

      if (requestId !== submissionId || activeMode !== MODE_2FA) {
        return;
      }

      if (!syncOk || !clockSync.hasAuthoritativeTime()) {
        resetAllState();
        isIdle = false;
        view.setHintMessage(OTP_CLOCK_SYNC_ERROR_TEXT, { visible: true, isError: true });
        return;
      }

      currentTotp = nextTotp;
      lastStep = -1;
      isIdle = false;
      analyzeNow();
      startTotpTicker();
    } catch (error) {
      if (requestId !== submissionId || activeMode !== MODE_2FA) {
        return;
      }
      resetAllState();
      isIdle = false;
      view.setInputInvalid(true);
      view.setHintMessage(
        error instanceof Error && error.message ? error.message : OTP_INVALID_SECRET_TEXT,
        { visible: true, isError: true },
      );
    }
  }

  function startMailElapsedTimer(requestId, startedAt, mode) {
    const maxSec = Math.floor(LOOKUP_WAIT_MS / 1000);
    const indeterminate = mode === MODE_MICROSOFT;
    const tickInterval = indeterminate ? POLL_INTERVAL_MS : UI_TICK_MAX_DELAY_MS;
    view.setMailElapsed(0, maxSec, { indeterminate });
    const tick = () => {
      mailWaitTimerId = 0;
      if (requestId !== submissionId || !mailController) {
        return;
      }
      const elapsedMs = Date.now() - startedAt;
      const elapsedSec = Math.min(maxSec, elapsedMs / 1000);
      view.setMailElapsed(elapsedSec, maxSec, { indeterminate });
      if (elapsedSec >= maxSec) {
        return;
      }
      const untilNextSecond = ((Math.floor(elapsedSec) + 1) * 1000) - elapsedMs + 5;
      const nextDelay = Math.max(50, Math.min(tickInterval, untilNextSecond));
      mailWaitTimerId = setTimeout(tick, nextDelay);
    };
    mailWaitTimerId = setTimeout(tick, tickInterval);
  }

  async function submitMail(input, mode, requestId) {
    const parsed = parseLookupInput(input);
    if (!parsed) {
      resetAllState();
      isIdle = false;
      view.setInputInvalid(true);
      const message = input.includes("|")
        ? "Chuỗi Outlook không hợp lệ."
        : "Email không hợp lệ.";
      if (mode === MODE_MICROSOFT) {
        view.renderInboxEmpty("Chưa mở được hộp thư.");
      }
      view.setHintMessage(message, { visible: true, isError: true });
      dom.rawInput.focus();
      return;
    }

    isIdle = false;

    const controller = new AbortController();
    mailController = controller;
    let expired = false;
    const startedAt = Date.now();

    mailWaitTimeoutId = setTimeout(() => {
      expired = true;
      controller.abort();
    }, LOOKUP_WAIT_MS);

    view.setInputInvalid(false);
    view.setStale(false, mode);
    view.clearMailMeta();
    view.renderEmptyDigits(mode);
    view.setLoadingState(true, mode);

    if (mode === MODE_MICROSOFT) {
      view.renderInboxLoading();
      view.setHintMessage("Đang tải hộp thư…", { visible: true, isError: false });
    } else {
      view.setHintMessage("Đang tìm mã…", { visible: true, isError: false });
    }
    startMailElapsedTimer(requestId, startedAt, mode);

    try {
      const outcome = await runMailLookup({
        parsed,
        mode,
        signal: controller.signal,
        timeoutMs: LOOKUP_WAIT_MS,
        onStatus: (message) => {
          if (requestId !== submissionId) return;
          view.setHintMessage(message, { visible: true, isError: false });
        },
      });

      if (requestId !== submissionId || activeMode !== mode) {
        return;
      }

      if (outcome.status === "empty") {
        showMailFailure(mode, {
          inboxMessage: "Hộp thư trống.",
          badge: { text: "Chưa có mã", tone: "warning", icon: "alert" },
          hint: outcome.message,
          isError: false,
        });
        return;
      }

      if (outcome.status === "error") {
        showMailFailure(mode, {
          inboxMessage: "Chưa mở được hộp thư.",
          badge: { text: "Lỗi tra cứu", tone: "danger", icon: "alert" },
          hint: outcome.message,
          isError: true,
        });
        return;
      }

      hasCompletedMailResult = true;
      if (mode === MODE_MICROSOFT) {
        currentCode = "";
        view.renderInbox({
          emails: outcome.data.emails,
          target: parsed.email,
          mailToken: typeof outcome.data.mailToken === "string" ? outcome.data.mailToken : "",
          onCopyOtp: copyCodeWithToast,
        });
        view.setHintMessage("", { visible: false, isError: false });
        return;
      }

      currentCode = outcome.data.otp;
      view.renderDigits(currentCode);
      view.setStageBadge({
        text: MODE_CONFIG[MODE_HIGGSFIELD].stageActiveBadge,
        tone: "success",
        icon: "check",
      });
      view.setMailMeta({
        subject: outcome.data.subject,
        recipient: parsed.email,
        receivedAt: outcome.data.receivedAt,
        date: outcome.data.date,
      });
      view.setHintMessage("", { visible: false, isError: false });
    } catch (error) {
      if (requestId !== submissionId || activeMode !== mode) {
        return;
      }
      if (expired) {
        showMailFailure(mode, {
          inboxMessage: "Chưa mở được hộp thư.",
          badge: { text: "Hết giờ", tone: "warning", icon: "clock" },
          hint: mode === MODE_MICROSOFT
            ? "Hết 120s, không đọc được hộp thư."
            : "Hết 120s, chưa có mã.",
          isError: mode === MODE_MICROSOFT,
        });
      } else if (error?.name !== "AbortError") {
        showMailFailure(mode, {
          inboxMessage: "Chưa mở được hộp thư.",
          badge: { text: "Lỗi tra cứu", tone: "danger", icon: "alert" },
          hint: error instanceof Error && error.message ? error.message : "Không thể kết nối.",
          isError: true,
        });
      }
    } finally {
      if (requestId === submissionId) {
        stopMailPolling();
        view.setLoadingState(false, mode);
      }
    }
  }

  async function onInputSubmit() {
    if (mailController && activeMode !== MODE_2FA) {
      return;
    }
    const input = String(dom.rawInput.value ?? "").trim();
    dom.rawInput.value = input;

    if (!input) {
      resetAllState();
      return;
    }

    stopTotpTicker();
    stopMailPolling();
    const requestId = ++submissionId;
    currentTotp = null;
    currentCode = "";
    hasCompletedMailResult = false;
    lastStep = -1;
    isIdle = false;

    if (activeMode === MODE_2FA) {
      await submitTotp(input, requestId);
    } else {
      await submitMail(input, activeMode, requestId);
    }
  }

  function onRawInputChange() {
    view.setInputInvalid(false);
    if (activeMode === MODE_2FA) {
      return;
    }
    if (mailController) {
      resetAllState();
    } else if (hasCompletedMailResult) {
      view.setStale(true, activeMode);
    } else if (!isIdle) {
      resetAllState();
    }
  }

  function switchMode(nextMode) {
    if (nextMode !== MODE_2FA && nextMode !== MODE_HIGGSFIELD && nextMode !== MODE_MICROSOFT) {
      return;
    }
    if (nextMode === activeMode) {
      return;
    }
    activeMode = nextMode;
    syncModeUrl(activeMode);
    dom.rawInput.value = "";
    view.setModeView(activeMode);
    resetAllState();
    if (activeMode === MODE_2FA) {
      void clockSync.ensureFresh();
      startClockRefresh();
    } else {
      stopClockRefresh();
    }
  }

  async function onCopyClick() {
    if (activeMode === MODE_MICROSOFT) {
      return;
    }
    if (activeMode === MODE_2FA && !currentTotp) {
      return;
    }
    if (!currentCode || currentCode === OTP_EMPTY_CODE) {
      return;
    }
    await copyCodeWithToast(currentCode);
  }

  function resumeActiveTimers() {
    if (document.hidden) {
      return;
    }
    startClockRefresh();
    if (activeMode !== MODE_2FA) {
      return;
    }
    void clockSync.ensureFresh().then(() => {
      if (document.hidden || activeMode !== MODE_2FA) {
        return;
      }
      if (currentTotp) {
        analyzeNow();
        startTotpTicker();
      }
    });
  }

  for (const radio of dom.modeInputs) {
    radio.addEventListener("change", () => {
      if (radio.checked) {
        switchMode(radio.value);
      }
    });
  }

  dom.submitBtn.addEventListener("click", () => {
    void onInputSubmit();
  });

  dom.cancelLookupBtn.addEventListener("click", () => {
    cancelActiveLookup();
  });

  dom.rawInput.addEventListener("input", onRawInputChange);

  dom.rawInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void onInputSubmit();
      return;
    }
    if (event.key === "Escape") {
      if (mailController && activeMode !== MODE_2FA) {
        event.preventDefault();
        cancelActiveLookup();
      } else if (dom.rawInput.value) {
        event.preventDefault();
        dom.rawInput.value = "";
        resetAllState();
      }
    }
  });

  dom.rawInput.addEventListener("paste", (event) => {
    const pasted = (event.clipboardData || window.clipboardData)?.getData("text");
    if (typeof pasted === "string") {
      event.preventDefault();
      dom.rawInput.value = pasted.trim();
      onRawInputChange();
    }
  });

  dom.otpContainer.addEventListener("click", () => {
    void onCopyClick();
  });

  document.addEventListener("keydown", (event) => {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || dom.inboxReader.open) {
      return;
    }
    const targetMode = ALT_MODE_KEYS[event.key];
    if (targetMode) {
      event.preventDefault();
      switchMode(targetMode);
    }
  });

  window.addEventListener("pagehide", () => {
    stopTotpTicker();
    stopClockRefresh();
    stopMailPolling();
    clearCopyTimeout();
    view.closeInboxReader({ restoreFocus: false });
  });

  window.addEventListener("pageshow", (event) => {
    if (event.persisted) {
      resumeActiveTimers();
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      stopTotpTicker();
      stopClockRefresh();
      return;
    }
    resumeActiveTimers();
  });

  view.setModeView(activeMode);
  resetAllState();
  if (activeMode === MODE_2FA) {
    void clockSync.syncClock();
    startClockRefresh();
  }
}
