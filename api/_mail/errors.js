const CONNECTION_ERROR_CODES = new Set([
  "IMAP_ABORT",
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EPIPE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

export class ServiceError extends Error {
  constructor(message, { code = "service_error", status = 502, retryable = false } = {}) {
    super(message);
    this.name = "ServiceError";
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

export class ConfigurationError extends ServiceError {
  constructor(message) {
    super(message, { code: "configuration", status: 400, retryable: false });
    this.name = "ConfigurationError";
  }
}

export function mailboxError(error) {
  if (error instanceof ServiceError) {
    return error;
  }
  if (error?.name === "ConfigurationError" || error instanceof RangeError) {
    return new ConfigurationError("Thông tin kết nối hộp thư chưa hợp lệ hoặc chưa đầy đủ.");
  }
  if (error?.code === "IMAP_TIMEOUT" || error?.name === "TimeoutError" || error?.code === "ETIMEDOUT") {
    return new ServiceError("Hộp thư phản hồi quá lâu. Vui lòng thử lại.", {
      code: "timeout",
      status: 504,
      retryable: true,
    });
  }
  if (error?.code === "IMAP_AUTH" || error?.code === "IMAP_ERROR") {
    return new ServiceError("Không thể đăng nhập hộp thư. Kiểm tra tài khoản và mật khẩu.", {
      code: "mailbox_auth",
      status: 401,
      retryable: false,
    });
  }
  if (CONNECTION_ERROR_CODES.has(error?.code)) {
    return new ServiceError("Kết nối hộp thư bị gián đoạn. Vui lòng thử lại.", {
      code: "connection",
      status: 502,
      retryable: true,
    });
  }
  return new ServiceError("Chưa đọc được hộp thư. Vui lòng thử lại.", {
    code: "mailbox",
    status: 502,
    retryable: true,
  });
}
