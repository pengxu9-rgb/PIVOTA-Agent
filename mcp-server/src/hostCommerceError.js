// Only locally authored, buyer-safe messages belong in this error type.
export class HostCommerceError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
