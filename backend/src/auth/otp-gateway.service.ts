import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import type { Env } from '../config/env';
import { maskPhoneNumber, toVietnamDomesticPhone } from './phone';

export type GatewayVerifyResult = {
  ok: boolean;
  httpStatus: number;
  message: string;
  code: 'ok' | 'invalid_otp' | 'request_not_found' | 'provider_error';
};

const parseBody = (raw: string): Record<string, unknown> | null => {
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/**
 * Port of frontend/utils/auth/sms.ts. OTP_GATEWAY_MODE=stub (local/tests) never calls the network:
 * send returns a fake request id; verify accepts only OTP_STUB_CODE.
 */
@Injectable()
export class OtpGatewayService {
  private readonly logger = new Logger('otp-auth');

  constructor(private readonly config: ConfigService<Env, true>) {}

  private get mode() {
    return this.config.get('OTP_GATEWAY_MODE', { infer: true });
  }

  private apiKey(): string {
    const key =
      this.config.get('OTP_GATEWAY_API_KEY', { infer: true }) ||
      this.config.get('SPEEDSMS_ACCESS_TOKEN', { infer: true });
    if (!key) throw new Error('Missing OTP_GATEWAY_API_KEY.');
    return key;
  }

  async send(phoneNumber: string, traceId: string): Promise<{ requestId: string }> {
    if (this.mode === 'stub') {
      const requestId = `stub-${randomUUID()}`;
      this.logger.log(JSON.stringify({ event: 'otp_provider.stub_send', traceId, maskedPhone: maskPhoneNumber(phoneNumber) }));
      return { requestId };
    }

    const res = await fetch(this.config.get('OTP_GATEWAY_REQUEST_URL', { infer: true }), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': this.apiKey() },
      body: JSON.stringify({ phone: toVietnamDomesticPhone(phoneNumber) }),
    });
    const raw = await res.text();
    const body = parseBody(raw);
    const status = str(body?.status);
    const success = body?.success === true;
    if (!res.ok || (!success && status !== 'success')) {
      const msg = str(body?.message) ?? raw;
      if (res.status === 401) throw new Error(`OTP Gateway unauthorized: ${msg}`);
      if (res.status === 402) throw new Error(`OTP Gateway insufficient balance: ${msg}`);
      if (res.status === 404) throw new Error(`OTP Gateway not found: ${msg}`);
      if (res.status === 429) throw new Error(`OTP Gateway rate limited: ${msg}`);
      throw new Error(`OTP Gateway send failed: HTTP ${res.status}, body: ${raw}`);
    }
    const data = (body?.data && typeof body.data === 'object' ? body.data : {}) as Record<string, unknown>;
    const requestId =
      str(body?.request_id) ?? str(body?.requestId) ?? str(data.request_id) ?? str(data.requestId);
    if (!requestId) {
      throw new Error(`OTP Gateway response missing request_id: HTTP ${res.status}, body: ${raw}`);
    }
    return { requestId };
  }

  async verify(requestId: string, otp: string): Promise<GatewayVerifyResult> {
    if (this.mode === 'stub') {
      if (!requestId.startsWith('stub-')) {
        return { ok: false, httpStatus: 404, message: 'not found', code: 'request_not_found' };
      }
      return otp === this.config.get('OTP_STUB_CODE', { infer: true })
        ? { ok: true, httpStatus: 200, message: 'ok', code: 'ok' }
        : { ok: false, httpStatus: 400, message: 'invalid otp', code: 'invalid_otp' };
    }

    const res = await fetch(this.config.get('OTP_GATEWAY_VERIFY_URL', { infer: true }), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': this.apiKey() },
      body: JSON.stringify({ request_id: requestId, otp }),
    });
    const raw = await res.text();
    const body = parseBody(raw);
    const message = str(body?.message) ?? raw;
    if (res.ok && (body?.success === true || str(body?.status) === 'success')) {
      return { ok: true, httpStatus: res.status, message, code: 'ok' };
    }
    if (res.status === 400) return { ok: false, httpStatus: 400, message, code: 'invalid_otp' };
    if (res.status === 404) return { ok: false, httpStatus: 404, message, code: 'request_not_found' };
    return { ok: false, httpStatus: res.status, message, code: 'provider_error' };
  }
}
