import { promisify } from "node:util";
import zlib from "node:zlib";
import type { TimeSeriesCompression } from "./timeseries-store.ts";

const gzip = promisify(zlib.gzip);

/** The daemon's compression of `timeseries.json`: gzip on libuv's thread pool, so the main thread does not wait for it. */
export const gzipTimeSeries: TimeSeriesCompression = {
  async compress(text: string): Promise<string> {
    return (await gzip(text)).toString("base64");
  },
  decompress(base64: string, limit = 192 * 1024 * 1024): string {
    return zlib.gunzipSync(Buffer.from(base64, "base64"), { maxOutputLength: limit }).toString("utf8");
  },
};
