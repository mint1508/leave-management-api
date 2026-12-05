import type { ValueTransformer } from 'typeorm';

/** node-postgres returns NUMERIC as a string to avoid precision loss; day counts fit in a double. */
export const numeric: ValueTransformer = {
  to: (value?: number | null) => value,
  from: (value?: string | null) => (value == null ? value : Number(value)),
};
