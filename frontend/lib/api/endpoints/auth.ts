export const authEndpoints = {
  phoneCheck: "/auth/phone/check",
  phoneLogin: "/auth/phone/login",
  phoneRegister: "/auth/phone/register",
  otpSend: "/auth/otp/send",
  otpVerify: "/auth/otp/verify",
  passwordChange: "/auth/password/change",
  passwordReset: "/auth/password/reset",
  profileComplete: "/auth/profile/complete",
  refresh: "/auth/refresh",
  logout: "/auth/logout",
  me: "/auth/me",
} as const;
