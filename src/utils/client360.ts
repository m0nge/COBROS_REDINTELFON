import type { Country, RealClient360Data } from '../types';

export function getCurrentClient360(
  data: RealClient360Data | null,
  clientCode: string,
  country: Country,
): RealClient360Data | null {
  if (
    data?.clientCode.trim().toUpperCase() !== clientCode.trim().toUpperCase()
    || data.country !== country
  ) {
    return null;
  }
  return data;
}
