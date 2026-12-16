export const CLOCK_SYNC_MAX_AGE_MS = 5 * 60 * 1000;
export const CLOCK_TIMEOUT_MS = 3500;
export const SERVER_TIME_ENDPOINT = "/api/time";
export const UI_TICK_MAX_DELAY_MS = 250;
export const COPY_NOTIFICATION_DURATION_MS = 800;

export const OTP_EMPTY_CODE = "------";
export const OTP_DEFAULT_PERIOD_SECONDS = 30;
export const OTP_CLOCK_SYNC_ERROR_TEXT = "Không đồng bộ được giờ chuẩn.";

export const OTP_COPY_HINT_TEXT = "Bấm vào mã để sao chép";
export const OTP_INVALID_SECRET_TEXT = "Khóa không hợp lệ";
export const OTP_REMAINING_PREFIX = "Còn";

export const MODE_2FA = "2fa";
export const MODE_HIGGSFIELD = "higgsfield";
export const MODE_MUSE = "muse";
export const MODE_MICROSOFT = "microsoft";

export const MAIL_API_ENDPOINT = "/api/otp/latest";
export const MAIL_PREVIEW_ENDPOINT = "/api/otp/preview";
export const DEFAULT_OUTLOOK_CLIENT_ID = "9e5f94bc-e8a4-4e73-b8be-63364c29d753";

export const LOOKUP_WAIT_MS = 120_000;
export const FAST_POLL_MS = 550;
export const MID_POLL_MS = 750;
export const POLL_INTERVAL_MS = 1000;

export const DESKTOP_SPLIT_MEDIA_QUERY = "(min-width: 1080px)";

export const MODE_ORDER = Object.freeze([
  MODE_2FA,
  MODE_HIGGSFIELD,
  MODE_MUSE,
  MODE_MICROSOFT,
]);

function createMailOtpModeConfig(titleAccent, { allowExtendedOtp = false } = {}) {
  return Object.freeze({
    titleLead: "OTP",
    titleAccent,
    label: "Email nhận mã",
    placeholder: "Email hoặc email|pass|token|client_id",
    button: "Tìm mã",
    loadingButton: "Đang tìm",
    idleHint: "",
    stageIdleBadge: "Chờ tra cứu",
    stageActiveBadge: "Đã nhận",
    stageIdleNote: "",
    stageActiveNote: OTP_COPY_HINT_TEXT,
    autocapitalize: "none",
    allowExtendedOtp,
  });
}

export const MODE_CONFIG = Object.freeze({
  [MODE_2FA]: Object.freeze({
    titleLead: "Xác thực",
    titleAccent: "2FA",
    label: "Khóa bảo mật",
    placeholder: "Dán khóa bảo mật",
    button: "Lấy mã",
    loadingButton: "Lấy mã",
    idleHint: "",
    stageIdleBadge: "Chờ khóa",
    stageActiveBadge: "Cục bộ",
    stageIdleNote: "",
    stageActiveNote: OTP_COPY_HINT_TEXT,
    autocapitalize: "characters",
  }),
  [MODE_HIGGSFIELD]: createMailOtpModeConfig("Higgsfield", { allowExtendedOtp: false }),
  [MODE_MUSE]: createMailOtpModeConfig("Muse", { allowExtendedOtp: true }),
  [MODE_MICROSOFT]: Object.freeze({
    titleLead: "Hộp thư",
    titleAccent: "Microsoft",
    label: "Tài khoản Microsoft",
    placeholder: "Email hoặc email|pass|token|client_id",
    button: "Đọc thư",
    loadingButton: "Đang tải",
    idleHint: "Chưa có thư.",
    stageIdleBadge: "",
    stageActiveBadge: "",
    stageIdleNote: "",
    stageActiveNote: "",
    autocapitalize: "none",
  }),
});

export function isValidMode(mode) {
  return typeof mode === "string" && Object.prototype.hasOwnProperty.call(MODE_CONFIG, mode);
}
