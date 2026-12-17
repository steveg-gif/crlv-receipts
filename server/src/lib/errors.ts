export class HttpError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string,
    public extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export const notFound = (what = "Not found") => new HttpError(404, "not_found", what);
export const forbidden = (msg = "You do not have access to this company") => new HttpError(403, "forbidden", msg);
export const badRequest = (msg: string, extra?: Record<string, unknown>) => new HttpError(400, "bad_request", msg, extra);
export const conflict = (code: string, msg: string, extra?: Record<string, unknown>) => new HttpError(409, code, msg, extra);
