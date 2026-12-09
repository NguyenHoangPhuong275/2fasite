import { cancelFrame } from "./dom-utils.js";

export function createChromeEffects(dom, { reducedMotionMedia, finePointerMedia }) {
  let lastIndicatorX = null;
  let lastIndicatorW = null;
  let indicatorRafId = 0;
  let indicatorClearRafId = 0;

  const modeOptionsEl = dom.modeIndicator?.parentElement || null;
  const swapTargets = typeof dom.otpTool.querySelector === "function"
    ? [dom.otpTool.querySelector(".mode-intro"), dom.otpTool.querySelector(".stage-pane")].filter(Boolean)
    : [];

  let invalidateCardRects = () => {};
  let cancelSpotlightFrames = () => {};

  function syncIndicator(animate = true) {
    const indicator = dom.modeIndicator;
    if (!indicator) return;
    indicatorRafId = cancelFrame(indicatorRafId);
    const activeInput = dom.modeInputs.find((radio) => radio.checked) || dom.modeInputs[0];
    const activeLabel = activeInput?.parentElement;
    if (!activeLabel || typeof activeLabel.offsetWidth !== "number" || activeLabel.offsetWidth <= 0) {
      return;
    }
    const nextX = activeLabel.offsetLeft;
    const nextW = activeLabel.offsetWidth;
    if (indicator.dataset.ready === "true" && nextX === lastIndicatorX && nextW === lastIndicatorW) {
      return;
    }
    lastIndicatorX = nextX;
    lastIndicatorW = nextW;

    indicatorClearRafId = cancelFrame(indicatorClearRafId);
    if (!animate) {
      indicator.dataset.instant = "true";
    } else {
      delete indicator.dataset.instant;
    }
    indicator.style.setProperty?.("--indicator-x", `${nextX}px`);
    indicator.style.setProperty?.("--indicator-w", `${nextW}px`);
    indicator.dataset.ready = "true";
    if (!animate) {
      if (typeof requestAnimationFrame === "function") {
        indicatorClearRafId = requestAnimationFrame(() => {
          indicatorClearRafId = requestAnimationFrame(() => {
            indicatorClearRafId = 0;
            delete indicator.dataset.instant;
          });
        });
      } else {
        delete indicator.dataset.instant;
      }
    }
  }

  function scheduleIndicatorSync(animate = false) {
    if (typeof requestAnimationFrame !== "function") {
      syncIndicator(animate);
      return;
    }
    if (indicatorRafId) return;
    indicatorRafId = requestAnimationFrame(() => {
      indicatorRafId = 0;
      syncIndicator(animate);
    });
  }

  function replaySwap() {
    if (!swapTargets.length || reducedMotionMedia?.matches) return;
    const fallbackTargets = [];
    for (const element of swapTargets) {
      if (!element.classList.contains("is-swapping")) {
        element.classList.add("is-swapping");
        continue;
      }
      if (typeof element.getAnimations === "function") {
        const swapAnim = element.getAnimations().find(
          (anim) => anim.animationName === "mode-text-enter" || anim.animationName === "stage-swap",
        );
        if (swapAnim) {
          swapAnim.currentTime = 0;
          swapAnim.play();
          continue;
        }
      }
      fallbackTargets.push(element);
    }
    if (fallbackTargets.length) {
      for (const element of fallbackTargets) element.classList.remove("is-swapping");
      void fallbackTargets[0].offsetWidth;
      for (const element of fallbackTargets) element.classList.add("is-swapping");
    }
  }

  if (modeOptionsEl && typeof ResizeObserver === "function") {
    const indicatorObserver = new ResizeObserver(() => scheduleIndicatorSync(false));
    indicatorObserver.observe(modeOptionsEl);
    for (const radio of dom.modeInputs) {
      if (radio.parentElement) indicatorObserver.observe(radio.parentElement);
    }
  } else if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("resize", () => scheduleIndicatorSync(false), { passive: true });
  }

  if (typeof document !== "undefined" && typeof document.fonts?.ready?.then === "function") {
    void document.fonts.ready.then(() => scheduleIndicatorSync(false));
  }

  if (
    typeof dom.otpTool.querySelectorAll === "function"
    && finePointerMedia?.matches
    && !reducedMotionMedia?.matches
  ) {
    const interactiveCards = Array.from(dom.otpTool.querySelectorAll(".control-pane, .otp-stage-card"));
    if (interactiveCards.length) {
      const cardStates = interactiveCards.map((card) => ({
        card,
        rect: null,
        rafId: 0,
        clientX: 0,
        clientY: 0,
      }));

      invalidateCardRects = () => {
        for (const state of cardStates) state.rect = null;
      };

      cancelSpotlightFrames = () => {
        for (const state of cardStates) {
          state.rafId = cancelFrame(state.rafId);
          state.rect = null;
        }
      };

      for (const state of cardStates) {
        const { card } = state;
        const flushSpotlight = () => {
          state.rafId = 0;
          if (reducedMotionMedia?.matches) return;
          if (!state.rect) state.rect = card.getBoundingClientRect();
          card.style.setProperty("--mx", `${(state.clientX - state.rect.left).toFixed(1)}px`);
          card.style.setProperty("--my", `${(state.clientY - state.rect.top).toFixed(1)}px`);
        };

        card.addEventListener("pointerleave", () => {
          state.rect = null;
          state.rafId = cancelFrame(state.rafId);
        }, { passive: true });

        card.addEventListener("pointermove", (event) => {
          if (reducedMotionMedia?.matches) return;
          state.clientX = event.clientX;
          state.clientY = event.clientY;
          if (typeof requestAnimationFrame !== "function") {
            flushSpotlight();
            return;
          }
          if (!state.rafId) state.rafId = requestAnimationFrame(flushSpotlight);
        }, { passive: true });
      }

      if (typeof ResizeObserver === "function") {
        const cardRectObserver = new ResizeObserver(invalidateCardRects);
        for (const { card } of cardStates) cardRectObserver.observe(card);
      }
      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("scroll", invalidateCardRects, { passive: true });
        window.addEventListener("resize", invalidateCardRects, { passive: true });
      }
    }
  }

  function cancelPendingFrames() {
    indicatorRafId = cancelFrame(indicatorRafId);
    if (indicatorClearRafId) {
      indicatorClearRafId = cancelFrame(indicatorClearRafId);
      delete dom.modeIndicator?.dataset.instant;
    }
    cancelSpotlightFrames();
  }

  return {
    cancelPendingFrames,
    invalidateCardRects: () => invalidateCardRects(),
    replaySwap,
    syncIndicator,
  };
}
