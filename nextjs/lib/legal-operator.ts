type Environment = Readonly<Record<string, string | undefined>>;

export type LegalOperator = {
  businessName: string;
  representative: string;
  businessNumber: string;
  address: string;
  phone: string;
  email: string;
  /**
   * Korean mail-order business registration number (통신판매업 신고번호), when one has been
   * issued and configured. Optional on purpose: the rest of the operator record must keep
   * rendering before the number exists, and the row appears by setting
   * TAVONEL_LEGAL_MAIL_ORDER_NUMBER alone. A malformed value drops only this field, never
   * the whole disclosure.
   */
  mailOrderNumber: string | null;
};

export function readLegalOperator(env: Environment = process.env): LegalOperator | null {
  const operator = {
    businessName: env.TAVONEL_LEGAL_BUSINESS_NAME?.trim() ?? "",
    representative: env.TAVONEL_LEGAL_REPRESENTATIVE?.trim() ?? "",
    businessNumber: env.TAVONEL_LEGAL_BUSINESS_NUMBER?.trim() ?? "",
    address: env.TAVONEL_LEGAL_ADDRESS?.trim() ?? "",
    phone: env.TAVONEL_LEGAL_PHONE?.trim() ?? "",
    email: env.TAVONEL_LEGAL_EMAIL?.trim().toLowerCase() ?? "",
  };
  if (Object.values(operator).some((value) => !value)) return null;
  if (!/^\d{3}-\d{2}-\d{5}$/.test(operator.businessNumber)) return null;
  if (!/^\+?[0-9][0-9 ()-]{7,24}$/.test(operator.phone)) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(operator.email)) return null;
  // Issued numbers look like "제2026-서울강남-01234호" and the district spelling varies, so the
  // shape check stays permissive: Hangul, digits, hyphens and spaces, with at least one digit
  // and one hyphen. Anything else is treated as not configured.
  const mailOrder = env.TAVONEL_LEGAL_MAIL_ORDER_NUMBER?.trim() ?? "";
  const mailOrderNumber =
    /^[0-9가-힣][0-9가-힣 -]{3,38}$/.test(mailOrder) &&
    /\d/.test(mailOrder) &&
    mailOrder.includes("-")
      ? mailOrder
      : null;
  return { ...operator, mailOrderNumber };
}
