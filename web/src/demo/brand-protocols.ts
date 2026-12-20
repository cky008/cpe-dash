import { dlinkProtocol } from "../../../src/drivers/dlink/driver.ts";
import { zteGoformProtocol } from "../../../src/drivers/zte/goform.ts";
import type { DriverProtocol } from "../../../src/drivers/client.ts";
import type { DriverFamily } from "../../../src/router-family.ts";

/** Only these non-HiLink families have a simulated router in the page. See routerOf in runtime.ts. */
export const BRAND_PROTOCOLS = {
  "zte-goform": zteGoformProtocol,
  dlink: dlinkProtocol,
} as const satisfies Partial<Record<DriverFamily, DriverProtocol>>;

export type DemoFamily = "huawei" | keyof typeof BRAND_PROTOCOLS;
