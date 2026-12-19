import { testDmPerformance } from "../../../tests/surface/native/dm-performance-fixture";

for (const count of [1_000, 10_000]) testDmPerformance(count);
