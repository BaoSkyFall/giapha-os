// Ported verbatim from frontend/utils/auth/phone.ts (+ buildOtpAliasEmail from otp.ts).
const E164_VIETNAM_PREFIX = '+84';

export const normalizeVietnamPhone = (input: string): string => {
  const trimmed = input.trim();
  if (!trimmed) throw new Error('Vui lòng nhập số điện thoại.');

  const hasLeadingPlus = trimmed.startsWith('+');
  const digitsOnly = trimmed.replace(/\D/g, '');
  let nationalNumber = digitsOnly;

  if (hasLeadingPlus) {
    if (!trimmed.startsWith(E164_VIETNAM_PREFIX)) {
      throw new Error('Hiện tại chỉ hỗ trợ số điện thoại Việt Nam (+84).');
    }
    nationalNumber = digitsOnly.slice(2);
  } else if (digitsOnly.startsWith('84')) {
    nationalNumber = digitsOnly.slice(2);
  } else if (digitsOnly.startsWith('0')) {
    nationalNumber = digitsOnly.slice(1);
  }

  if (!/^\d{9,10}$/.test(nationalNumber)) throw new Error('Số điện thoại không hợp lệ.');
  return `${E164_VIETNAM_PREFIX}${nationalNumber}`;
};

export const maskPhoneNumber = (phoneNumber: string): string => {
  const digits = phoneNumber.replace(/\D/g, '');
  return `+84 *** *** ${digits.slice(-3)}`;
};

export const toVietnamDomesticPhone = (phoneNumber: string): string =>
  `0${normalizeVietnamPhone(phoneNumber).replace(/^\+84/, '')}`;

export const buildOtpAliasEmail = (phoneNumber: string): string =>
  `member-${phoneNumber.replace(/\D/g, '')}@otp.giapha.local`;
