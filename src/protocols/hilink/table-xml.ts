import { huaweiXssDecode } from "./crypto.ts";
import { MAX_XML_BYTES } from "./xml.ts";

/**
 * A replacement POST must account for the entire GET, including empty containers. The tolerant
 * telemetry scanners deliberately ignore unknown fields. Here we accept only the small subset of
 * XML used by HiLink tables (no attributes, mixed content, declarations other than XML, or DTDs).
 * Walk once, with bounded depth and node count. A missing child is distinct from an empty one.
 */
export interface TableNode {
  tag: string;
  text: string;
  children: TableNode[];
}

export function readTableXml(xml: string): TableNode | null {
  if (!xml || Buffer.byteLength(xml) > MAX_XML_BYTES) return null;
  let input = xml.trim();
  if (input.startsWith("<?xml ")) {
    const end = input.indexOf("?>");
    if (end < 0 || end > 128) return null;
    input = input.slice(end + 2).trimStart();
  }
  const doc: TableNode = { tag: "", text: "", children: [] };
  const stack = [doc];
  let cursor = 0;
  let count = 0;
  while (cursor < input.length) {
    const parent = stack.at(-1);
    const start = input.indexOf("<", cursor);
    if (!parent || start < 0) return null;
    const end = input.indexOf(">", start + 1);
    if (end < 0 || end - start > 80) return null;
    const value = input.slice(cursor, start);
    const text = value.trim();
    const raw = input.slice(start + 1, end);
    if (raw.startsWith("/")) {
      if (parent === doc || raw.slice(1) !== parent.tag || (text && parent.children.length)) return null;
      parent.text = huaweiXssDecode(text ? value : "");
      stack.pop();
    } else {
      const empty = raw.endsWith("/");
      const tag = empty ? raw.slice(0, -1).trimEnd() : raw;
      if (text || !/^[a-zA-Z_][\w.-]*$/.test(tag) || ["__proto__", "constructor", "prototype"].includes(tag)) return null;
      if (++count > 8192 || stack.length > 10) return null;
      const child: TableNode = { tag, text: "", children: [] };
      parent.children.push(child);
      if (!empty) stack.push(child);
    }
    cursor = end + 1;
  }
  const root = doc.children[0];
  return stack.length === 1 && doc.children.length === 1 && root?.tag === "response" && !root.text ? root : null;
}

/** All fields are singletons, except lists explicitly handled by the caller. */
export function tableFields(node: TableNode | null, tags: readonly string[]): Map<string, TableNode> | null {
  if (!node || node.text) return null;
  const fields = new Map<string, TableNode>();
  for (const child of node.children) {
    if (!tags.includes(child.tag) || fields.has(child.tag)) return null;
    fields.set(child.tag, child);
  }
  return fields;
}

export function leaf(fields: Map<string, TableNode> | null, tag: string): string | undefined {
  const child = fields?.get(tag);
  return child && !child.children.length ? child.text : undefined;
}

/** A top-level field can be absent (undefined) or ambiguous (null). Neither is a switch value. */
export function singleField(root: TableNode | null, tag: string): string | undefined | null {
  const values = root?.children.filter(field => field.tag === tag);
  if (!values?.length) return undefined;
  return values.length === 1 && !values[0]!.children.length ? values[0]!.text.trim() : null;
}
