import { testDmPerformance } from "./dm-performance-fixture";

for (const count of [1_000, 10_000]) testDmPerformance(count);
