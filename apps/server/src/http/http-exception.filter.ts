import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  Logger,
} from '@nestjs/common';

interface JsonErrorResponse {
  headersSent?: boolean;
  writableEnded?: boolean;
  setHeader(name: string, value: string): void;
  status(code: number): JsonErrorResponse;
  json(body: unknown): void;
}

interface HttpRequestLike {
  method?: string;
  url?: string;
}

function isBodyParserFailure(exception: unknown): { status: number; type: string } | null {
  if (typeof exception !== 'object' || exception === null) return null;
  const record = exception as Record<string, unknown>;
  const type = typeof record.type === 'string' ? record.type : '';
  const status = typeof record.status === 'number' ? record.status : 0;
  if (type === 'entity.parse.failed' || (exception instanceof SyntaxError && status === 400)) {
    return { status: 400, type: 'entity.parse.failed' };
  }
  if (type === 'entity.too.large' || status === 413) {
    return { status: 413, type: 'entity.too.large' };
  }
  return null;
}

function frameworkErrorBody(status: number): { error: string; error_description: string } {
  switch (status) {
    case 400:
      return { error: 'invalid_request', error_description: 'Malformed request payload or parameters' };
    case 401:
      return { error: 'unauthorized', error_description: 'Authentication is required' };
    case 403:
      return { error: 'forbidden', error_description: 'Request is not allowed' };
    case 404:
      return { error: 'not_found', error_description: 'The requested endpoint does not exist' };
    case 405:
      return { error: 'method_not_allowed', error_description: 'HTTP method is not allowed for this endpoint' };
    case 413:
      return { error: 'payload_too_large', error_description: 'Request body exceeds the maximum allowed size' };
    case 415:
      return { error: 'invalid_request', error_description: 'Unsupported Content-Type' };
    case 429:
      return { error: 'rate_limited', error_description: 'Too many requests' };
    default:
      return status >= 500
        ? { error: 'server_error', error_description: 'Internal server error' }
        : { error: 'invalid_request', error_description: 'Request could not be processed' };
  }
}

/**
 * Ensures every HTTP error response—including framework 400/404/405/413/500—uses a uniform,
 * non-leaky JSON error envelope ({ error, error_description }) instead of HTML or parser internals.
 */
@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const res = http.getResponse<JsonErrorResponse>();
    const req = http.getRequest<HttpRequestLike>();
    if (res.headersSent || res.writableEnded) return;

    res.setHeader('Cache-Control', 'no-store');

    const bodyFailure = isBodyParserFailure(exception);
    if (bodyFailure) {
      res.status(bodyFailure.status).json(frameworkErrorBody(bodyFailure.status));
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const payload = exception.getResponse();
      if (
        typeof payload === 'object' &&
        payload !== null &&
        typeof (payload as Record<string, unknown>).error === 'string' &&
        !('statusCode' in payload)
      ) {
        res.status(status).json(payload);
        return;
      }
      if (status >= 500) {
        this.logger.error(
          `HTTP ${status} on ${req.method ?? 'UNKNOWN'} ${req.url ?? '/'}`,
          exception.stack,
        );
      }
      res.status(status).json(frameworkErrorBody(status));
      return;
    }

    this.logger.error(
      `Unhandled error on ${req.method ?? 'UNKNOWN'} ${req.url ?? '/'}`,
      exception instanceof Error ? exception.stack : String(exception),
    );
    res.status(500).json(frameworkErrorBody(500));
  }
}
