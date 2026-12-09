function requireElement(id) {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`Missing required DOM element: #${id}`);
  }
  return element;
}

export function getOtpDom() {
  return {
    otpTool: requireElement("otpTool"),
    modeTitleLead: requireElement("modeTitleLead"),
    modeTitleAccent: requireElement("modeTitleAccent"),
    rawInput: requireElement("rawInput"),
    rawInputLabel: requireElement("rawInputLabel"),
    cancelLookupBtn: requireElement("cancelLookupBtn"),
    stageBadge: requireElement("stageBadge"),
    stageActionNote: requireElement("stageActionNote"),
    otpDigits: requireElement("otpDigits"),
    otpContainer: requireElement("otpContainer"),
    otpSection: requireElement("otpSection"),
    inboxPanel: requireElement("inboxPanel"),
    mailMeta: requireElement("mailMeta"),
    mailSubject: requireElement("mailSubject"),
    mailRecipient: requireElement("mailRecipient"),
    mailReceived: requireElement("mailReceived"),
    inboxReader: requireElement("inboxReader"),
    copyToast: requireElement("copyToast"),
    copyHint: requireElement("copyHint"),
    progressBar: requireElement("progressBar"),
    countdownBox: requireElement("countdownBox"),
    ringText: requireElement("ringText"),
    submitBtn: requireElement("submitBtn"),
    submitBtnText: requireElement("submitBtnText"),
    modeIndicator: requireElement("modeIndicator"),
    modeInputs: Array.from(document.querySelectorAll('input[name="mode"]')),
  };
}
