import type { Staple } from "@/domain/trip";

export const staple = (patch: Partial<Staple>): Staple => ({
  id: "x",
  name: "X",
  qty: 1,
  cadence: "per trip",
  category: "Other essentials",
  packLast: false,
  ...patch,
});
