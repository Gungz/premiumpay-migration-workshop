import { ValidationError } from '../errors.ts';

export type Market = 'SG' | 'ID';
export type Currency = 'SGD' | 'IDR';

export interface MarketInfo {
  currency: Currency;
  /** Couchbase scope that holds this market's collections. */
  scope: string;
  timezone: string;
}

export const MARKETS: Record<Market, MarketInfo> = {
  SG: { currency: 'SGD', scope: 'sg', timezone: 'Asia/Singapore' },
  ID: { currency: 'IDR', scope: 'id', timezone: 'Asia/Jakarta' },
};

export function isMarket(v: unknown): v is Market {
  return v === 'SG' || v === 'ID';
}

export function requireMarket(v: unknown): Market {
  const m = typeof v === 'string' ? v.toUpperCase() : v;
  if (!isMarket(m)) throw new ValidationError(`market must be SG or ID (got ${String(v)})`);
  return m;
}

/** Every business identifier starts with its market code, e.g. SG-POL-000123. */
export function marketOf(id: string): Market {
  return requireMarket(String(id).slice(0, 2));
}

export function currencyOf(market: Market): Currency {
  return MARKETS[market].currency;
}
