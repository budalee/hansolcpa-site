// Fixed-price items that can be paid online. Amounts are integer US cents and must match
// src/prices.json (checked by tools/check_prices.py). Annual plans are not listed on purpose:
// their fees are "from" prices agreed in writing, so they are billed by invoice instead.
export const PRODUCTS = {
  REVIEW: { cents: 14900, en: "Tax Return Review", ko: "세금보고서 리뷰" },
  NOTICE: { cents: 14900, en: "IRS Notice Review", ko: "IRS 통지서 리뷰" },
  CALL20: { cents: 9000, en: "Phone consultation, 20 minutes", ko: "전화 상담 20분" },
  CALL45: { cents: 18000, en: "Phone consultation, 45 minutes", ko: "전화 상담 45분" },
} as const;

export type ProductCode = keyof typeof PRODUCTS;
export const CURRENCY = "usd";

export const isProduct = (p: unknown): p is ProductCode =>
  typeof p === "string" && Object.prototype.hasOwnProperty.call(PRODUCTS, p);
